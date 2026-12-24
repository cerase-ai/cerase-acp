// Per-channel inbound-attachment extraction. Pure functions over each
// channel's raw message shape → a normalised list the adapter feeds to the
// shared ingest. Kept separate from the adapter glue so they're unit-tested
// without the channel SDKs.

/** A Telegram attachment reference: a file_id to resolve via getFileLink. */
export interface TelegramFileRef {
  fileId: string;
  name: string;
  /** `file_size` as Telegram reports it, when it does. */
  sizeBytes?: number;
}

/**
 * Structural view of a Telegram message for attachment extraction.
 * The index signature lets callers pass full SDK message objects (which
 * carry many extra fields) without excess-property friction, while the
 * named fields stay precisely typed.
 */
export interface TelegramMessageLike {
  photo?: Array<{ file_id: string; file_size?: number }>;
  document?: { file_id: string; file_name?: string; file_size?: number };
  voice?: { file_id: string; file_size?: number };
  audio?: { file_id: string; file_name?: string; file_size?: number };
  video?: { file_id: string; file_name?: string; file_size?: number };
}

/** A reported size, kept only when it is one: a whole number of bytes. */
function reportedSize(value: unknown): { sizeBytes: number } | Record<string, never> {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? { sizeBytes: value } : {};
}

/**
 * Pull attachment file_ids out of a Telegram message. Handles the common DM
 * media kinds (document / photo / voice / audio / video); a photo is an array
 * of sizes — take the largest (last). Names fall back to a type default when
 * Telegram omits `file_name` (photos/voice always do).
 */
export function extractTelegramFiles(message: TelegramMessageLike | undefined): TelegramFileRef[] {
  if (!message) return [];
  const out: TelegramFileRef[] = [];

  if (Array.isArray(message.photo) && message.photo.length > 0) {
    const largest = message.photo[message.photo.length - 1];
    if (largest?.file_id) out.push({ fileId: largest.file_id, name: "photo.jpg", ...reportedSize(largest.file_size) });
  }
  if (message.document?.file_id) {
    out.push({
      fileId: message.document.file_id,
      name: message.document.file_name ?? "document",
      ...reportedSize(message.document.file_size),
    });
  }
  if (message.voice?.file_id) {
    out.push({ fileId: message.voice.file_id, name: "voice.ogg", ...reportedSize(message.voice.file_size) });
  }
  if (message.audio?.file_id) {
    out.push({
      fileId: message.audio.file_id,
      name: message.audio.file_name ?? "audio",
      ...reportedSize(message.audio.file_size),
    });
  }
  if (message.video?.file_id) {
    out.push({
      fileId: message.video.file_id,
      name: message.video.file_name ?? "video.mp4",
      ...reportedSize(message.video.file_size),
    });
  }
  return out;
}

/** A Discord attachment: its CDN URL and the size Discord reports. */
export interface DiscordFileRef {
  name: string;
  url: string;
  sizeBytes?: number;
}

/**
 * The attachments of a Discord message, with the size Discord reports for
 * each, so one over the cap is refused before it is downloaded.
 */
export function extractDiscordFiles(
  attachments: Iterable<{ name?: string | null; url: string; size?: number }>,
): DiscordFileRef[] {
  return [...attachments].map((a) => ({ name: a.name ?? "file", url: a.url, ...reportedSize(a.size) }));
}

/** A Slack file: a private URL that needs the bot token to download. */
export interface SlackFileRef {
  name: string;
  url: string;
  sizeBytes?: number;
}

/**
 * Whether Slack hosts this file. The address of a remote file is chosen by
 * whoever shared it, and the bot token must not be sent there.
 */
export function isSlackFile(url: string): boolean {
  try {
    const { protocol, hostname } = new URL(url);
    return protocol === "https:" && (hostname === "slack.com" || hostname.endsWith(".slack.com"));
  } catch {
    return false;
  }
}

/** Structural view of a Slack message event for attachment extraction. */
interface SlackMessageLike {
  files?: Array<{
    name?: string | null;
    url_private_download?: string;
    url_private?: string;
    size?: number;
  }>;
}

/**
 * Pull downloadable files out of a Slack message event. Slack attaches them as
 * `files[]` with `url_private_download` (preferred) / `url_private`, both of
 * which require `Authorization: Bearer <bot token>`. A file Slack does not
 * host is left out.
 */
export function extractSlackFiles(message: SlackMessageLike | undefined): SlackFileRef[] {
  if (!message || !Array.isArray(message.files)) return [];
  const out: SlackFileRef[] = [];
  for (const f of message.files) {
    const url = f?.url_private_download ?? f?.url_private;
    if (typeof url === "string" && isSlackFile(url)) {
      out.push({ name: typeof f.name === "string" && f.name !== "" ? f.name : "file", url, ...reportedSize(f.size) });
    }
  }
  return out;
}

/** A Workspace Chat attachment: a Chat-API media resourceName to download. */
export interface WorkspaceChatAttachmentRef {
  name: string;
  resourceName: string;
}

/** Structural view of a Google Chat message for attachment extraction. */
export interface WorkspaceChatMessageLike {
  attachment?: Array<{
    contentName?: string;
    attachmentDataRef?: { resourceName?: string };
  }>;
}

/**
 * Pull uploaded-content attachments out of a Google Chat message. Each carries
 * `attachmentDataRef.resourceName`, downloaded via the Chat media API. Drive
 * attachments (driveDataRef, no resourceName) are skipped — they live in the
 * user's Drive, not fetchable as bot-uploaded media.
 */
export function extractWorkspaceChatAttachments(
  message: WorkspaceChatMessageLike | undefined,
): WorkspaceChatAttachmentRef[] {
  if (!message || !Array.isArray(message.attachment)) return [];
  const out: WorkspaceChatAttachmentRef[] = [];
  for (const a of message.attachment) {
    const resourceName = a?.attachmentDataRef?.resourceName;
    if (typeof resourceName === "string" && resourceName !== "") {
      out.push({
        name: typeof a.contentName === "string" && a.contentName !== "" ? a.contentName : "file",
        resourceName,
      });
    }
  }
  return out;
}

/** A Teams attachment that can be downloaded: a personal-chat file or a pasted image. */
export interface TeamsInboundFile {
  name: string;
  url: string;
  kind: "file" | "image";
}

const TEAMS_FILE_CONTENT_TYPE = "application/vnd.microsoft.teams.file.download.info";

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : undefined;
}

/** Whether a name already ends in an extension, so the file type is not appended twice. */
function hasExtension(name: string): boolean {
  return /\.[^./\\]+$/.test(name);
}

/** The name a pasted image takes when Teams gives none, from the subtype. */
function teamsImageName(contentType: string): string {
  switch (contentType.slice("image/".length).toLowerCase()) {
    case "png":
      return "image.png";
    case "jpeg":
      return "image.jpg";
    case "gif":
      return "image.gif";
    case "webp":
      return "image.webp";
    default:
      return "image";
  }
}

/**
 * Pull the downloadable attachments out of a Teams message. A file arrives as
 * `application/vnd.microsoft.teams.file.download.info`, its `content.downloadUrl`
 * carrying the short-lived credential; a pasted image arrives as `image/*`, its
 * `contentUrl` a Bot Framework address. Everything else — the HTML twin of a
 * pasted image, cards, a file consent card — is not a download. Any shape is
 * tolerated, since the activity is raw JSON from the service.
 */
export function extractTeamsFiles(attachments: unknown): TeamsInboundFile[] {
  if (!Array.isArray(attachments)) return [];
  const out: TeamsInboundFile[] = [];
  for (const item of attachments) {
    const a = asRecord(item);
    if (a === undefined) continue;
    const contentType = typeof a.contentType === "string" ? a.contentType : "";
    const content = asRecord(a.content);
    if (contentType === TEAMS_FILE_CONTENT_TYPE) {
      const downloadUrl = content?.downloadUrl;
      if (typeof downloadUrl !== "string" || downloadUrl === "") continue;
      let name = typeof a.name === "string" && a.name !== "" ? a.name : "file";
      const fileType = content?.fileType;
      if (!hasExtension(name) && typeof fileType === "string" && /^[A-Za-z0-9]{1,10}$/.test(fileType)) {
        name = `${name}.${fileType}`;
      }
      out.push({ name, url: downloadUrl, kind: "file" });
      continue;
    }
    if (contentType.startsWith("image/")) {
      const contentUrl = a.contentUrl;
      if (typeof contentUrl !== "string" || contentUrl === "") continue;
      const name = typeof a.name === "string" && a.name !== "" ? a.name : teamsImageName(contentType);
      out.push({ name, url: contentUrl, kind: "image" });
    }
  }
  return out;
}
