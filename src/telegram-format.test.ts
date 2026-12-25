// Telegram reads HTML, not Markdown: every mark the assistant writes is
// translated here, and anything that is not a mark stays literal text.

import { describe, expect, it } from "vitest";
import {
  escapeTelegramHtml,
  TELEGRAM_MESSAGE_MAX_CHARS,
  telegramVisibleText,
  toTelegramHtml,
} from "./telegram-format.js";

describe("escapeTelegramHtml", () => {
  it("escapes the characters Telegram reads as markup", () => {
    expect(escapeTelegramHtml("a < b && c > d")).toBe("a &lt; b &amp;&amp; c &gt; d");
    expect(escapeTelegramHtml("<script>alert(1)</script>")).toBe("&lt;script&gt;alert(1)&lt;/script&gt;");
  });
});

describe("toTelegramHtml", () => {
  it("turns Markdown bold into b tags", () => {
    expect(toTelegramHtml("the note was **not** created")).toBe("the note was <b>not</b> created");
    expect(toTelegramHtml("__done__")).toBe("<b>done</b>");
  });

  it("turns Markdown italics into i tags, without touching bold or snake_case", () => {
    expect(toTelegramHtml("an *important* point and **a bold one**")).toBe(
      "an <i>important</i> point and <b>a bold one</b>",
    );
    expect(toTelegramHtml("call snake_case_name")).toBe("call snake_case_name");
    expect(toTelegramHtml("_also_")).toBe("<i>also</i>");
  });

  it("turns strikethrough into s tags", () => {
    expect(toTelegramHtml("~~old~~ price")).toBe("<s>old</s> price");
  });

  it("leaves a multiplication or a lone mark as text", () => {
    expect(toTelegramHtml("3 * 4 = 12")).toBe("3 * 4 = 12");
    expect(toTelegramHtml("note*")).toBe("note*");
  });

  it("keeps inline code escaped and untouched", () => {
    expect(toTelegramHtml("run `a **b**` now, **then** stop")).toBe("run <code>a **b**</code> now, <b>then</b> stop");
    expect(toTelegramHtml("`<tag>`")).toBe("<code>&lt;tag&gt;</code>");
  });

  it("turns a fenced block into pre, drops its language and escapes its content", () => {
    const markdown = "```ts\nconst x = **not** <b> & y;\n```";
    expect(toTelegramHtml(markdown)).toBe("<pre>const x = **not** &lt;b&gt; &amp; y;</pre>");
  });

  it("leaves a fence with no closing mark as escaped text", () => {
    expect(toTelegramHtml("```js\na **b** <c>")).toBe("```js\na **b** &lt;c&gt;");
  });

  it("turns headings into a bold line without nesting bold", () => {
    expect(toTelegramHtml("# Title")).toBe("<b>Title</b>");
    expect(toTelegramHtml("###### Last")).toBe("<b>Last</b>");
    expect(toTelegramHtml("## **Contacts**")).toBe("<b>Contacts</b>");
    expect(toTelegramHtml("# **Bold** and _italic_")).toBe("<b>Bold and <i>italic</i></b>");
  });

  it("turns bullets into a dot, keeping indentation, and leaves numbered lists alone", () => {
    expect(toTelegramHtml("- Brian\n* Maria\n+ Ada\n  - nested")).toBe("• Brian\n• Maria\n• Ada\n  • nested");
    expect(toTelegramHtml("1. first\n2. second")).toBe("1. first\n2. second");
  });

  it("turns http, https and mailto links into anchors with an escaped href", () => {
    expect(toTelegramHtml("see [the record](https://app.example.com/r/1?a=1&b=2)")).toBe(
      'see <a href="https://app.example.com/r/1?a=1&amp;b=2">the record</a>',
    );
    expect(toTelegramHtml("[write](mailto:ada@example.com)")).toBe('<a href="mailto:ada@example.com">write</a>');
    expect(toTelegramHtml("see [a](http://example.com)")).toBe('see <a href="http://example.com">a</a>');
    expect(toTelegramHtml("[bad](ftp://example.com)")).toBe("[bad](ftp://example.com)");
  });

  it("escapes a quote in an href", () => {
    expect(toTelegramHtml('[q](https://example.com/?x="y")')).toBe(
      '<a href="https://example.com/?x=&quot;y&quot;">q</a>',
    );
  });

  it("turns a table into pre with padded columns, no separator row and no cell marks", () => {
    const markdown = "| Name | Value |\n| --- | :---: |\n| **a** | 1 |\n| `b` | [two](https://e.com) |";
    expect(toTelegramHtml(markdown)).toBe("<pre>| Name | Value |\n| a    | 1     |\n| b    | two   |</pre>");
  });

  it("keeps a pipe inside code in one table cell", () => {
    const markdown = "| Expr | Out |\n| --- | --- |\n| `a|b` | 1 |";
    expect(toTelegramHtml(markdown)).toBe("<pre>| Expr | Out |\n| a|b  | 1   |</pre>");
  });

  it("escapes hostile text everywhere", () => {
    expect(toTelegramHtml("<script>alert(1)</script>")).toBe("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(toTelegramHtml("a < b && c")).toBe("a &lt; b &amp;&amp; c");
    expect(toTelegramHtml("| <x> | & |\n| --- | --- |\n| `a<b` | c |")).toBe(
      "<pre>| &lt;x&gt; | &amp; |\n| a&lt;b | c |</pre>",
    );
  });

  it("nests marks and never lets tags overlap", () => {
    expect(toTelegramHtml("**bold and _italic_**")).toBe("<b>bold and <i>italic</i></b>");
    expect(toTelegramHtml("**bold *italic***")).toBe("<b>bold <i>italic</i></b>");
    expect(toTelegramHtml("**a `code` b**")).toBe("<b>a <code>code</code> b</b>");
    expect(toTelegramHtml("***both***")).toBe("<b><i>both</i></b>");
  });

  it("leaves unbalanced marks as literal text", () => {
    expect(toTelegramHtml("**unclosed")).toBe("**unclosed");
    expect(toTelegramHtml("_unclosed")).toBe("_unclosed");
    expect(toTelegramHtml("~~unclosed")).toBe("~~unclosed");
    expect(toTelegramHtml("**bold *italic**")).toBe("**bold <i>italic</i>*");
  });

  it("produces only the tags Telegram allows", () => {
    const html = toTelegramHtml(
      "# Title\n**bold** _italic_ ~~gone~~ `code` [link](https://e.com)\n```\nblock\n```\n| a | b |\n|---|---|\n| 1 | 2 |",
    );
    const tags = html.match(/<\/?[a-z]+/g) ?? [];
    expect(tags.every((tag) => /^<\/?(b|i|s|code|pre|a)$/.test(tag))).toBe(true);
  });
});

describe("telegramVisibleText", () => {
  it("counts the characters Telegram shows, not the markup", () => {
    const html = toTelegramHtml("**a** & <b>");
    expect(html).toBe("<b>a</b> &amp; &lt;b&gt;");
    expect(telegramVisibleText(html)).toBe("a & <b>");
    expect(TELEGRAM_MESSAGE_MAX_CHARS).toBe(4096);
  });
});
