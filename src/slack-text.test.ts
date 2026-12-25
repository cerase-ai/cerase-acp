import { describe, expect, it } from "vitest";
import { readSlackText } from "./slack-text.js";

describe("readSlackText: what the person sees, not Slack's markup", () => {
  it("joins the labels of a link and an address Slack split apart", () => {
    expect(readSlackText("write to <http://ada.rossi.mc|ada.rossi.mc><mailto:p@example.com|p@example.com> today")).toBe(
      "write to ada.rossi.mcp@example.com today",
    );
  });

  it("reads mailto: and tel: links", () => {
    expect(readSlackText("<mailto:anna@example.com|anna@example.com>")).toBe("anna@example.com");
    expect(readSlackText("<mailto:anna@example.com|anna@example.com (work)>")).toBe("anna@example.com (work)");
    expect(readSlackText("<mailto:anna@example.com|Anna>")).toBe("Anna (anna@example.com)");
    expect(readSlackText("<mailto:anna@example.com>")).toBe("anna@example.com");
    expect(readSlackText("<tel:+15551234567|+15551234567>")).toBe("+15551234567");
    expect(readSlackText("<tel:+15551234567|Call>")).toBe("Call (+15551234567)");
    expect(readSlackText("<tel:+15551234567>")).toBe("+15551234567");
  });

  it("reads URLs: the label alone when Slack made it from what was typed, else label and URL", () => {
    expect(readSlackText("<https://example.com/a|https://example.com/a>")).toBe("https://example.com/a");
    expect(readSlackText("<http://ada.rossi.mc|ada.rossi.mc>")).toBe("ada.rossi.mc");
    expect(readSlackText("<https://example.com/|example.com>")).toBe("example.com");
    expect(readSlackText("<https://example.com/|example.com/>")).toBe("example.com/");
    expect(readSlackText("<https://example.com/a|Apri>")).toBe("Apri (https://example.com/a)");
    expect(readSlackText("<https://example.com/a>")).toBe("https://example.com/a");
  });

  it("reads user, channel and special mentions", () => {
    expect(readSlackText("<@U1|name>")).toBe("@name");
    expect(readSlackText("<@U1>")).toBe("@U1");
    expect(readSlackText("<#C1|name>")).toBe("#name");
    expect(readSlackText("<#C1>")).toBe("#C1");
    expect(readSlackText("<#C1|>")).toBe("#C1");
    expect(readSlackText("<!here>")).toBe("@here");
    expect(readSlackText("<!channel>")).toBe("@channel");
    expect(readSlackText("<!everyone>")).toBe("@everyone");
    expect(readSlackText("<!subteam^S1|@group>")).toBe("@group");
    expect(readSlackText("<!other|label>")).toBe("label");
  });

  it("decodes Slack's entities exactly once, inside labels and URLs too", () => {
    expect(readSlackText("a &lt; b &amp;&amp; c")).toBe("a < b && c");
    expect(readSlackText("&amp;lt;")).toBe("&lt;");
    expect(readSlackText("&amp;gt;")).toBe("&gt;");
    expect(readSlackText("&amp;amp;")).toBe("&amp;");
    expect(readSlackText("<@U1|A &amp; B>")).toBe("@A & B");
    expect(readSlackText("<mailto:a&amp;b@example.com|A &amp; B>")).toBe("A & B (a&b@example.com)");
    expect(readSlackText("<https://x.example/?a=1&amp;b=2|https://x.example/?a=1&amp;b=2>")).toBe(
      "https://x.example/?a=1&b=2",
    );
  });

  it("leaves everything else untouched, line breaks included", () => {
    expect(readSlackText("one &lt; two\nthree &amp; four")).toBe("one < two\nthree & four");
    expect(readSlackText("&nbsp; &#39; &quot;")).toBe("&nbsp; &#39; &quot;");
    expect(readSlackText("a < b > c <> <not a link>")).toBe("a < b > c <> <not a link>");
  });
});
