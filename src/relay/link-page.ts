// The HTML pages and browser cookie shared by the linking flows.

export interface Page {
  status: number;
  headers: Record<string, string>;
  html: string;
}

export const COOKIE = "__Host-cerase-link";
export const COOKIE_PATTERN = new RegExp(`(?:^|;\\s*)${COOKIE}=([A-Za-z0-9_-]{43})(?:;|$)`);

export type Language = "it" | "en";

export function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export function page(
  status: number,
  language: Language,
  paragraphs: string[],
  link?: { href: string; label: string },
  cookie?: string,
): Page {
  const body = paragraphs.map((paragraph) => `<p>${escapeHtml(paragraph)}</p>`).join("\n");
  const button = link ? `\n<p><a href="${escapeHtml(link.href)}">${escapeHtml(link.label)}</a></p>` : "";
  return {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Content-Security-Policy":
        "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
      ...(cookie ? { "Set-Cookie": `${COOKIE}=${cookie}; Path=/; Max-Age=600; Secure; HttpOnly; SameSite=Lax` } : {}),
    },
    html: `<!doctype html>
<html lang="${language}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Cerase</title>
<style>
body { font: 1.125rem/1.5 system-ui, sans-serif; max-width: 32rem; margin: 15vh auto; padding: 0 1.25rem; color: #1d1d1f; }
a { display: inline-block; padding: 0.7rem 1.4rem; border-radius: 0.5rem; background: #1d1d1f; color: #fff; text-decoration: none; }
</style>
</head>
<body>
${body}${button}
</body>
</html>
`,
  };
}
