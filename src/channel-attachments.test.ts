import { describe, expect, it } from "vitest";
import {
  extractSlackFiles,
  extractTeamsFiles,
  extractTelegramFiles,
  extractWorkspaceChatAttachments,
  type TelegramMessageLike,
  type WorkspaceChatMessageLike,
} from "./channel-attachments.js";

// A message as a platform delivers it carries fields the extractor does not
// read, such as its text. The types below add those fields to what each
// extractor reads, so a message is written out whole and still checked.
type SlackMessageLike = NonNullable<Parameters<typeof extractSlackFiles>[0]>;
type WorkspaceChatAttachment = NonNullable<WorkspaceChatMessageLike["attachment"]>[number];

describe("extractTelegramFiles", () => {
  it("takes the largest photo size and defaults the name", () => {
    const refs = extractTelegramFiles({
      photo: [{ file_id: "small" }, { file_id: "big" }],
    });
    expect(refs).toEqual([{ fileId: "big", name: "photo.jpg" }]);
  });
  it("uses document file_name when present, falls back otherwise", () => {
    expect(extractTelegramFiles({ document: { file_id: "d", file_name: "report.pdf" } })).toEqual([
      { fileId: "d", name: "report.pdf" },
    ]);
    expect(extractTelegramFiles({ document: { file_id: "d" } })).toEqual([{ fileId: "d", name: "document" }]);
  });
  it("handles voice / audio / video", () => {
    expect(extractTelegramFiles({ voice: { file_id: "v" } })).toEqual([{ fileId: "v", name: "voice.ogg" }]);
    expect(extractTelegramFiles({ audio: { file_id: "a", file_name: "song.mp3" } })).toEqual([
      { fileId: "a", name: "song.mp3" },
    ]);
    expect(extractTelegramFiles({ video: { file_id: "vid" } })).toEqual([{ fileId: "vid", name: "video.mp4" }]);
  });
  it("returns [] for a text-only or empty message", () => {
    const textOnly: TelegramMessageLike & { text: string } = { text: "ciao" };
    expect(extractTelegramFiles(textOnly)).toEqual([]);
    expect(extractTelegramFiles(undefined)).toEqual([]);
  });
});

describe("extractSlackFiles", () => {
  it("prefers url_private_download and keeps the name", () => {
    expect(
      extractSlackFiles({
        files: [
          {
            name: "a.pdf",
            url_private_download: "https://files.slack.com/dl",
            url_private: "https://files.slack.com/p",
          },
        ],
      }),
    ).toEqual([{ name: "a.pdf", url: "https://files.slack.com/dl" }]);
  });
  it("falls back to url_private and a default name", () => {
    expect(extractSlackFiles({ files: [{ url_private: "https://files.slack.com/p" }] })).toEqual([
      { name: "file", url: "https://files.slack.com/p" },
    ]);
  });
  it("skips files without a private URL; [] when no files", () => {
    expect(extractSlackFiles({ files: [{ name: "x" }] })).toEqual([]);
    expect(extractSlackFiles({ files: [{ name: "x", url_private: "https://files.example.org/x" }] })).toEqual([]);
    const textOnly: SlackMessageLike & { text: string } = { text: "hi" };
    expect(extractSlackFiles(textOnly)).toEqual([]);
  });
});

describe("extractWorkspaceChatAttachments", () => {
  it("pulls uploaded-content attachments by resourceName", () => {
    expect(
      extractWorkspaceChatAttachments({
        attachment: [{ contentName: "invoice.pdf", attachmentDataRef: { resourceName: "spaces/x/att/1" } }],
      }),
    ).toEqual([{ name: "invoice.pdf", resourceName: "spaces/x/att/1" }]);
  });
  it("skips drive-only attachments (no resourceName); [] when none", () => {
    const fromDrive: WorkspaceChatAttachment & { driveDataRef: { driveFileId: string } } = {
      driveDataRef: { driveFileId: "abc" },
    };
    expect(extractWorkspaceChatAttachments({ attachment: [fromDrive] })).toEqual([]);
    const textOnly: WorkspaceChatMessageLike & { text: string } = { text: "hi" };
    expect(extractWorkspaceChatAttachments(textOnly)).toEqual([]);
  });
});

describe("extractTeamsFiles", () => {
  it("reads a personal-chat file from its downloadUrl", () => {
    expect(
      extractTeamsFiles([
        {
          contentType: "application/vnd.microsoft.teams.file.download.info",
          name: "preventivo.pdf",
          content: { downloadUrl: "https://x.example/download?tempauth=t", fileType: "pdf" },
        },
      ]),
    ).toEqual([{ name: "preventivo.pdf", url: "https://x.example/download?tempauth=t", kind: "file" }]);
  });

  it("appends the file type when the name has no extension, and falls back to file", () => {
    expect(
      extractTeamsFiles([
        {
          contentType: "application/vnd.microsoft.teams.file.download.info",
          name: "preventivo",
          content: { downloadUrl: "https://x.example/download", fileType: "pdf" },
        },
      ]),
    ).toEqual([{ name: "preventivo.pdf", url: "https://x.example/download", kind: "file" }]);
    expect(
      extractTeamsFiles([
        {
          contentType: "application/vnd.microsoft.teams.file.download.info",
          content: { downloadUrl: "https://x.example/download", fileType: "docx" },
        },
      ]),
    ).toEqual([{ name: "file.docx", url: "https://x.example/download", kind: "file" }]);
    expect(
      extractTeamsFiles([
        {
          contentType: "application/vnd.microsoft.teams.file.download.info",
          name: "preventivo",
          content: { downloadUrl: "https://x.example/download", fileType: "not an extension!" },
        },
      ]),
    ).toEqual([{ name: "preventivo", url: "https://x.example/download", kind: "file" }]);
  });

  it("reads a pasted image from its contentUrl and names it from the subtype", () => {
    expect(extractTeamsFiles([{ contentType: "image/png", contentUrl: "https://x.example/img" }])).toEqual([
      { name: "image.png", url: "https://x.example/img", kind: "image" },
    ]);
    expect(extractTeamsFiles([{ contentType: "image/jpeg", contentUrl: "https://x.example/img" }])).toEqual([
      { name: "image.jpg", url: "https://x.example/img", kind: "image" },
    ]);
    expect(extractTeamsFiles([{ contentType: "image/gif", contentUrl: "https://x.example/img" }])).toEqual([
      { name: "image.gif", url: "https://x.example/img", kind: "image" },
    ]);
    expect(extractTeamsFiles([{ contentType: "image/webp", contentUrl: "https://x.example/img" }])).toEqual([
      { name: "image.webp", url: "https://x.example/img", kind: "image" },
    ]);
    expect(extractTeamsFiles([{ contentType: "image/svg+xml", contentUrl: "https://x.example/img" }])).toEqual([
      { name: "image", url: "https://x.example/img", kind: "image" },
    ]);
    expect(
      extractTeamsFiles([{ contentType: "image/png", contentUrl: "https://x.example/img", name: "screenshot.png" }]),
    ).toEqual([{ name: "screenshot.png", url: "https://x.example/img", kind: "image" }]);
  });

  it("skips the HTML twin of a pasted image, cards, a consent card and any other shape", () => {
    expect(
      extractTeamsFiles([
        { contentType: "text/html", content: "<p>x</p>" },
        { contentType: "application/vnd.microsoft.card.adaptive", content: {} },
        { contentType: "application/vnd.microsoft.teams.card.file.consent", content: {} },
        { contentType: "application/vnd.microsoft.teams.file.download.info", content: {} },
        { contentType: "image/png" },
      ]),
    ).toEqual([]);
    expect(extractTeamsFiles(undefined)).toEqual([]);
    expect(extractTeamsFiles("not an array")).toEqual([]);
  });
});
