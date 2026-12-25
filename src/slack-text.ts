// Slack writes what a person typed in its own markup: links in angle brackets
// and `&`, `<`, `>` as entities. The assistant reads what the person sees.

/** Decodes Slack's three entities once, `&amp;` last so `&amp;lt;` stays `&lt;`. */
function decodeEntities(text: string): string {
  return text.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
}

/** A mailto: or tel: link: its label alone when it is the address or an email. */
function addressText(rest: string): string {
  const bar = rest.indexOf("|");
  if (bar === -1) return rest;
  const addr = rest.slice(0, bar);
  const label = rest.slice(bar + 1);
  if (label === "") return addr;
  if (label === addr || label.includes("@")) return label;
  return `${label} (${addr})`;
}

/** A user or channel mention, labelled when Slack gives a name. */
function mentionText(rest: string, prefix: string): string {
  const bar = rest.indexOf("|");
  if (bar === -1) return `${prefix}${rest}`;
  const id = rest.slice(0, bar);
  const label = rest.slice(bar + 1);
  return `${prefix}${label === "" ? id : label}`;
}

/** A special mention: `here`, `channel`, `everyone`, a group, or any labelled one. */
function specialText(inner: string): string | undefined {
  const bar = inner.indexOf("|");
  const bare = bar === -1 ? inner : inner.slice(0, bar);
  if (bare === "!here" || bare === "!channel" || bare === "!everyone") return `@${bare.slice(1)}`;
  if (bar !== -1) {
    const label = inner.slice(bar + 1);
    if (label !== "") return label;
  }
  return undefined;
}

/** Whether Slack's label is the link as typed, not a different name. */
function linkIsTyped(url: string, label: string): boolean {
  if (label === url) return true;
  const bare = url.replace(/^https?:\/\//i, "").replace(/\/$/, "");
  const labelBare = label.replace(/\/$/, "");
  return labelBare === bare;
}

/** The text of one `<...>` token, or undefined when it is not Slack markup. */
function tokenText(inner: string): string | undefined {
  if (inner.startsWith("mailto:")) return addressText(inner.slice("mailto:".length));
  if (inner.startsWith("tel:")) return addressText(inner.slice("tel:".length));
  if (inner.startsWith("@")) return mentionText(inner.slice(1), "@");
  if (inner.startsWith("#")) return mentionText(inner.slice(1), "#");
  if (inner.startsWith("!")) return specialText(inner);
  const bar = inner.indexOf("|");
  const url = bar === -1 ? inner : inner.slice(0, bar);
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(url)) return undefined;
  if (bar === -1) return url;
  const label = inner.slice(bar + 1);
  if (label === "") return url;
  return linkIsTyped(url, label) ? label : `${label} (${url})`;
}

/** What a person sees in a Slack message's text, its markup and entities read. */
export function readSlackText(text: string): string {
  let out = "";
  let last = 0;
  for (const match of text.matchAll(/<([^<>]*)>/g)) {
    const at = match.index ?? 0;
    out += decodeEntities(text.slice(last, at));
    const inner = decodeEntities(match[1]!);
    out += tokenText(inner) ?? `<${inner}>`;
    last = at + match[0].length;
  }
  return out + decodeEntities(text.slice(last));
}
