// Markdown to Telegram's HTML markup, and the escaping it shares with the
// platform notices.
//
// The assistant writes Markdown on every channel. Telegram reads a small set of
// HTML tags instead, so a reply is translated here on the way out. Every mark
// is matched before a tag is written: an unbalanced mark stays as literal text
// and tags never overlap.

/** Escapes the three characters Telegram's HTML parser reads as markup. */
export function escapeTelegramHtml(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

function escapeHref(url: string): string {
  return escapeTelegramHtml(url).replace(/"/g, "&quot;");
}

/** Telegram's limit is 4,096 characters of text after the markup is read. */
export const TELEGRAM_MESSAGE_MAX_CHARS = 4096;

/** The text Telegram shows for `html`, with the tags and entities resolved. */
export function telegramVisibleText(html: string): string {
  return html
    .replace(/<[^>]*>/g, "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&");
}

interface TextToken {
  kind: "text";
  value: string;
}

interface CodeToken {
  kind: "code";
  value: string;
}

interface LinkToken {
  kind: "link";
  label: string;
  url: string;
}

interface DelimToken {
  kind: "delim";
  char: "*" | "_" | "~";
  length: number;
  canOpen: boolean;
  canClose: boolean;
}

type Token = TextToken | CodeToken | LinkToken | DelimToken;

interface Frame {
  char: string;
  size: number;
  tag: "b" | "i" | "s";
  outIndex: number;
  literal: string;
  emitted: boolean;
}

interface RenderOptions {
  plain: boolean;
  suppressBold: boolean;
  allowLinks: boolean;
}

function matchLink(text: string, start: number): { label: string; url: string; end: number } | null {
  if (text[start] !== "[") return null;
  const close = text.indexOf("]", start + 1);
  if (close === -1 || text[close + 1] !== "(") return null;
  const end = text.indexOf(")", close + 2);
  if (end === -1) return null;
  const label = text.slice(start + 1, close);
  const url = text.slice(close + 2, end);
  if (label === "" || !/^(https?:\/\/|mailto:)\S+$/i.test(url)) return null;
  return { label, url, end: end + 1 };
}

function tokenize(text: string, allowLinks: boolean): Token[] {
  const tokens: Token[] = [];
  let buffer = "";
  const flush = () => {
    if (buffer !== "") {
      tokens.push({ kind: "text", value: buffer });
      buffer = "";
    }
  };
  let i = 0;
  while (i < text.length) {
    const char = text[i]!;
    if (char === "`") {
      const end = text.indexOf("`", i + 1);
      if (end !== -1) {
        flush();
        tokens.push({ kind: "code", value: text.slice(i + 1, end) });
        i = end + 1;
        continue;
      }
    }
    if (char === "[" && allowLinks) {
      const link = matchLink(text, i);
      if (link) {
        flush();
        tokens.push({ kind: "link", label: link.label, url: link.url });
        i = link.end;
        continue;
      }
    }
    if (char === "*" || char === "_" || char === "~") {
      let j = i;
      while (j < text.length && text[j] === char) j++;
      const length = j - i;
      const prev = i > 0 ? text[i - 1]! : "";
      const next = j < text.length ? text[j]! : "";
      const prevSpace = prev === "" || /\s/.test(prev);
      const nextSpace = next === "" || /\s/.test(next);
      const prevWord = /[\p{L}\p{N}_]/u.test(prev);
      const nextWord = /[\p{L}\p{N}_]/u.test(next);
      let canOpen: boolean;
      let canClose: boolean;
      if (char === "_") {
        // An underscore inside a word is part of the word, not a mark.
        canOpen = !nextSpace && !prevWord;
        canClose = !prevSpace && !nextWord;
      } else if (char === "*") {
        // A lone asterisk does not open or close inside a word; a pair may sit beside one.
        canOpen = !nextSpace && (length >= 2 || !prevWord);
        canClose = !prevSpace && (length >= 2 || !nextWord);
      } else {
        canOpen = !nextSpace;
        canClose = !prevSpace;
      }
      flush();
      tokens.push({ kind: "delim", char, length, canOpen, canClose });
      i = j;
      continue;
    }
    buffer += char;
    i++;
  }
  flush();
  return tokens;
}

function renderTokens(tokens: Token[], opts: RenderOptions): string {
  const out: string[] = [];
  const stack: Frame[] = [];
  const pushText = (value: string) => {
    out.push(opts.plain ? value : escapeTelegramHtml(value));
  };
  const open = (char: string, size: number) => {
    const tag: Frame["tag"] = char === "~" ? "s" : size === 2 ? "b" : "i";
    let emitted = !opts.plain;
    if (emitted && tag === "b" && (opts.suppressBold || stack.some((frame) => frame.tag === "b" && frame.emitted))) {
      emitted = false;
    }
    if (emitted && tag !== "b" && stack.some((frame) => frame.tag === tag && frame.emitted)) emitted = false;
    const outIndex = out.length;
    out.push(emitted ? `<${tag}>` : "");
    stack.push({ char, size, tag, outIndex, literal: char.repeat(size), emitted });
  };
  const closeSome = (char: string, available: number): number => {
    let left = available;
    while (left > 0) {
      let index = -1;
      for (let k = stack.length - 1; k >= 0; k--) {
        if (stack[k]!.char === char) {
          index = k;
          break;
        }
      }
      if (index === -1) break;
      const frame = stack[index]!;
      if (frame.size > left) break;
      // Marks opened inside this one with no closer of their own stay literal.
      while (stack.length - 1 > index) {
        const above = stack.pop()!;
        out[above.outIndex] = opts.plain ? above.literal : escapeTelegramHtml(above.literal);
      }
      stack.pop();
      if (frame.emitted) out.push(`</${frame.tag}>`);
      left -= frame.size;
    }
    return available - left;
  };

  for (const token of tokens) {
    if (token.kind === "text") {
      pushText(token.value);
    } else if (token.kind === "code") {
      out.push(opts.plain ? token.value : `<code>${escapeTelegramHtml(token.value)}</code>`);
    } else if (token.kind === "link") {
      const label = renderTokens(tokenize(token.label, false), { ...opts, allowLinks: false });
      out.push(opts.plain || !opts.allowLinks ? label : `<a href="${escapeHref(token.url)}">${label}</a>`);
    } else {
      const { char, length, canOpen, canClose } = token;
      if (char === "~") {
        if (length < 2) {
          pushText("~".repeat(length));
          continue;
        }
        let left = length;
        if (canClose) left -= closeSome("~", left);
        if (canOpen) {
          while (left >= 2) {
            open("~", 2);
            left -= 2;
          }
        }
        if (left > 0) pushText("~".repeat(left));
        continue;
      }
      let left = length;
      if (canClose) left -= closeSome(char, left);
      if (canOpen) {
        const sizes: number[] = [];
        let rest = left;
        while (rest >= 2) {
          sizes.push(2);
          rest -= 2;
        }
        if (rest === 1) sizes.push(1);
        for (const size of sizes) open(char, size);
        left = 0;
      }
      if (left > 0) pushText(char.repeat(left));
    }
  }
  while (stack.length > 0) {
    const frame = stack.pop()!;
    out[frame.outIndex] = opts.plain ? frame.literal : escapeTelegramHtml(frame.literal);
  }
  return out.join("");
}

function renderInline(text: string, suppressBold = false): string {
  return renderTokens(tokenize(text, true), { plain: false, suppressBold, allowLinks: true });
}

/** The visible text of one cell, with its Markdown marks removed. */
function plainInline(text: string): string {
  return renderTokens(tokenize(text, true), { plain: true, suppressBold: false, allowLinks: true });
}

/** Splits a table row on its pipes, leaving a pipe inside a code span in its cell. */
function splitRow(line: string): string[] {
  let row = line.trim();
  if (row.startsWith("|")) row = row.slice(1);
  if (row.endsWith("|") && !row.endsWith("\\|")) row = row.slice(0, -1);
  const cells: string[] = [];
  let cell = "";
  let i = 0;
  while (i < row.length) {
    const char = row[i]!;
    if (char === "`") {
      const end = row.indexOf("`", i + 1);
      if (end !== -1) {
        cell += row.slice(i, end + 1);
        i = end + 1;
        continue;
      }
    }
    if (char === "\\" && row[i + 1] === "|") {
      cell += "|";
      i += 2;
      continue;
    }
    if (char === "|") {
      cells.push(cell.trim());
      cell = "";
      i++;
      continue;
    }
    cell += char;
    i++;
  }
  cells.push(cell.trim());
  return cells;
}

interface ParsedTable {
  text: string;
  next: number;
}

function parseTable(lines: string[], start: number): ParsedTable | null {
  const headerLine = lines[start]!;
  const separatorLine = lines[start + 1];
  if (separatorLine === undefined) return null;
  if (!headerLine.includes("|") || !separatorLine.includes("|")) return null;
  const separator = splitRow(separatorLine);
  if (separator.length === 0 || !separator.every((cell) => /^:?-+:?$/.test(cell))) return null;
  const header = splitRow(headerLine);
  if (header.length !== separator.length) return null;
  const columns = header.length;
  const rows: string[][] = [header];
  let i = start + 2;
  while (i < lines.length) {
    const line = lines[i]!;
    if (line.trim() === "" || !line.includes("|")) break;
    rows.push(splitRow(line));
    i++;
  }
  const plainRows = rows.map((row) => Array.from({ length: columns }, (_, column) => plainInline(row[column] ?? "")));
  const widths = Array.from({ length: columns }, (_, column) =>
    Math.max(...plainRows.map((row) => row[column]!.length)),
  );
  const text = plainRows
    .map((row) => `| ${row.map((cell, column) => cell.padEnd(widths[column]!)).join(" | ")} |`)
    .join("\n");
  return { text, next: i };
}

const FENCE = /^ {0,3}(`{3,}|~{3,})[ \t]*[^`]*$/;
const CLOSING_FENCE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;

/** Translates one reply chunk from Markdown to Telegram's HTML markup. */
export function toTelegramHtml(markdown: string): string {
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  const out: string[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i]!;
    const fence = FENCE.exec(line);
    if (fence) {
      const marker = fence[1]!;
      const fenceChar = marker[0]!;
      let close = -1;
      for (let j = i + 1; j < lines.length; j++) {
        const found = CLOSING_FENCE.exec(lines[j]!);
        if (found && found[1]![0] === fenceChar && found[1]!.length >= marker.length) {
          close = j;
          break;
        }
      }
      if (close === -1) {
        // A fence with no closing mark stays as plain escaped text.
        for (let j = i; j < lines.length; j++) out.push(escapeTelegramHtml(lines[j]!));
        break;
      }
      out.push(`<pre>${escapeTelegramHtml(lines.slice(i + 1, close).join("\n"))}</pre>`);
      i = close + 1;
      continue;
    }
    const table = parseTable(lines, i);
    if (table) {
      out.push(`<pre>${escapeTelegramHtml(table.text)}</pre>`);
      i = table.next;
      continue;
    }
    const heading = /^ {0,3}(#{1,6})[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/.exec(line);
    if (heading) {
      out.push(`<b>${renderInline(heading[2]!, true)}</b>`);
      i++;
      continue;
    }
    const bullet = /^([ \t]*)[-*+][ \t]+(.*)$/.exec(line);
    if (bullet) {
      out.push(`${bullet[1]}• ${renderInline(bullet[2]!)}`);
      i++;
      continue;
    }
    out.push(renderInline(line));
    i++;
  }
  return out.join("\n");
}
