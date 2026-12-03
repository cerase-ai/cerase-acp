import { describe, expect, it } from "vitest";
import {
  pickEmptyMessage,
  pickErrorMessage,
  pickNoCreditsMessage,
  pickRefusalMessage,
  pickSlowMessage,
} from "./dispatcher.js";
import {
  attachmentDeclinedNotice,
  attachmentFailedNotice,
  attachmentUnreadableNotice,
  compactionNotice,
  deliveryFailureNotice,
  directMessagesOnlyNotice,
  displayFileName,
  fileConsentDescription,
  fileLinkNotice,
  keptMessagesExpiredNotice,
  oversizeUploadNotice,
} from "./platform-notices.js";
import { TurnMetaTracker } from "./turn-meta.js";

const ALL = [attachmentFailedNotice, attachmentUnreadableNotice, attachmentDeclinedNotice];

describe("platform notices", () => {
  it("speaks the reader's language, not always Italian", () => {
    expect(attachmentFailedNotice("report.md", "en")).toContain("could not attach");
    expect(attachmentFailedNotice("report.md", "es")).toContain("No he podido");
    expect(attachmentFailedNotice("report.md", "fr")).toContain("réussi");
    expect(attachmentFailedNotice("report.md", "it")).toContain("Non sono riuscita");
  });

  it("falls back to Italian when the language was never determined", () => {
    for (const notice of ALL) {
      expect(notice("report.md", "unknown")).toBe(notice("report.md", "it"));
    }
  });

  it("names the file in every language and never an emoji", () => {
    for (const notice of ALL) {
      for (const lang of ["it", "en", "es", "fr", "unknown"] as const) {
        const text = notice("preventivo.pdf", lang);
        expect(text).toContain("preventivo.pdf");
        // The house style leaves emoji to the user; two notices shipped with one.
        expect(text).not.toMatch(/\p{Extended_Pictographic}/u);
        // A notice is a sentence, not a parenthetical fragment.
        expect(text.trim().startsWith("(")).toBe(false);
      }
    }
  });

  it("shows the file name and never the workspace path", () => {
    expect(displayFileName("bozze/2026/preventivo-acme.md")).toBe("preventivo-acme.md");
    expect(displayFileName("report.md")).toBe("report.md");
    expect(displayFileName("")).toBe("");
    expect(attachmentUnreadableNotice(displayFileName("a/b/c.md"), "it")).not.toContain("a/b");
  });

  it("describes the consent card and the declined file in the reader's language", () => {
    expect(fileConsentDescription("it")).toBe(
      "Per mandarti il file, Teams ti chiede il permesso di salvarlo nel tuo OneDrive.",
    );
    expect(fileConsentDescription("unknown")).toBe(fileConsentDescription("it"));
    expect(attachmentDeclinedNotice("relazione.pdf", "it")).toBe(
      "Non ti ho mandato relazione.pdf perché l'hai rifiutato. Il file è pronto: se lo vuoi, chiedimelo e te lo ripropongo.",
    );
    expect(attachmentDeclinedNotice("relazione.pdf", "unknown")).toBe(attachmentDeclinedNotice("relazione.pdf", "it"));
    for (const lang of ["it", "en", "es", "fr", "unknown"] as const) {
      expect(attachmentDeclinedNotice("relazione.pdf", lang)).toContain("relazione.pdf");
      expect(attachmentDeclinedNotice("relazione.pdf", lang)).not.toMatch(/\p{Extended_Pictographic}/u);
      expect(fileConsentDescription(lang)).not.toBe("");
      expect(fileConsentDescription(lang)).not.toMatch(/\p{Extended_Pictographic}/u);
    }
  });
});

describe("the language the platform writes in", () => {
  it("is the one detected on the pair's turns", () => {
    const t = new TurnMetaTracker();
    t.prefix("agent-1", "u1", "hello, can you help me with the document please");
    expect(t.languageFor("agent-1", "u1")).toBe("en");
  });

  it("is unknown for a pair nobody has spoken to", () => {
    expect(new TurnMetaTracker().languageFor("agent-1", "nobody")).toBe("unknown");
  });

  it("survives a short turn the detector cannot read", () => {
    const t = new TurnMetaTracker();
    t.prefix("agent-1", "u1", "hello, can you help me with the document please");
    t.prefix("agent-1", "u1", "ok");
    // A bare "ok" used to be indistinguishable from a conversation that had
    // never been read, which would switch the platform back to Italian.
    expect(t.languageFor("agent-1", "u1")).toBe("en");
  });

  it("is kept per pair, not per process", async () => {
    const t = new TurnMetaTracker();
    await t.prefixWithContext("agent-1", "u1", "hola, puedes ayudarme con este documento");
    await t.prefixWithContext("agent-1", "u2", "bonjour, peux-tu m'aider avec ce document");
    expect(t.languageFor("agent-1", "u1")).toBe("es");
    expect(t.languageFor("agent-1", "u2")).toBe("fr");
  });
});

describe("the notices that used to be Italian-only", () => {
  it("localises the oversize-upload notice", () => {
    const one = [{ name: "a.pdf", sizeBytes: 30 * 1024 * 1024 }];
    expect(oversizeUploadNotice(one, 25, "en")).toContain("the limit is 25 MB");
    expect(oversizeUploadNotice(one, 25, "fr")).toContain("25 Mo");
    expect(oversizeUploadNotice(one, 25, "fr")).toContain("30,0 Mo");
    expect(oversizeUploadNotice(one, 25, "unknown")).toBe(oversizeUploadNotice(one, 25, "it"));
  });

  it("says one file or several, and names them all", () => {
    const many = oversizeUploadNotice(
      [
        { name: "a.pdf", sizeBytes: 9 * 1024 * 1024 },
        { name: "b.png", sizeBytes: 10 * 1024 * 1024 },
      ],
      8,
      "en",
    );
    expect(many).toContain("«a.pdf»");
    expect(many).toContain("«b.png»");
    expect(many).toContain("are over");
    expect(oversizeUploadNotice([{ name: "a.pdf", sizeBytes: 9 * 1024 * 1024 }], 8, "en")).toContain("is 9.0 MB");
  });

  it("gives the delivery failure one language, not two joined by a slash", () => {
    for (const lang of ["it", "en", "es", "fr"] as const) {
      const text = deliveryFailureNotice(lang);
      expect(text).not.toContain(" / ");
      expect(text).not.toMatch(/\p{Extended_Pictographic}/u);
    }
    expect(deliveryFailureNotice("en")).toContain("did not get through");
  });
});

describe("the note on messages kept across a restart for too long", () => {
  it("says they were not handled and asks for them again, for one message and for several, in every language", () => {
    for (const lang of ["it", "en", "es", "fr"] as const) {
      const one = keptMessagesExpiredNotice(lang, 1);
      const several = keptMessagesExpiredNotice(lang, 3);
      expect(one).not.toBe(several);
      for (const text of [one, several]) {
        expect(text).not.toMatch(/\p{Extended_Pictographic}/u);
        expect(text.trim().startsWith("(")).toBe(false);
      }
    }
    expect(keptMessagesExpiredNotice("en", 1)).toContain("send it to me again");
    expect(keptMessagesExpiredNotice("en", 2)).toContain("send them to me again");
    expect(keptMessagesExpiredNotice("unknown", 1)).toBe(keptMessagesExpiredNotice("it", 1));
  });
});

describe("the direct-messages-only note", () => {
  it("is in the language of the message it answers, with Italian for an undetermined one", () => {
    expect(directMessagesOnlyNotice("en")).toBe("I only answer in direct messages: write to me there.");
    expect(directMessagesOnlyNotice("unknown")).toBe(directMessagesOnlyNotice("it"));
  });
});

describe("the note shown while a conversation is summarised", () => {
  it("says the assistant is thinking and needs minutes, in every language, with Italian for an undetermined one", () => {
    expect(compactionNotice("it")).toBe("Ci sto ragionando, mi serve qualche minuto.");
    expect(compactionNotice("en")).toBe("I'm thinking it over and need a few minutes.");
    expect(compactionNotice("es")).toBe("Lo estoy pensando, necesito unos minutos.");
    expect(compactionNotice("fr")).toBe("J'y réfléchis, il me faut quelques minutes.");
    expect(compactionNotice("unknown")).toBe(compactionNotice("it"));
  });
});

describe("the no-credits note", () => {
  it("sends the administrator to Cerase, never to a panel and never to a top-up of their own", () => {
    const samples = {
      it: "ciao, mi puoi aiutare a riassumere il documento?",
      en: "hello, can you help me summarise the document?",
      es: "hola, ¿puedes ayudarme con este documento?",
      fr: "bonjour, peux-tu m'aider avec ce document?",
      unknown: "",
    };
    for (const sample of Object.values(samples)) {
      const text = pickNoCreditsMessage(sample);
      expect(text).toContain("Cerase");
      // No panel lets a customer load credits: Cerase loads them on request.
      expect(text).not.toMatch(/pannello|panel|panneau/i);
      expect(text).not.toMatch(/ricaric|top up|recarg|recharg/i);
    }
  });
});

describe("one register across every platform notice", () => {
  it("carries no emoji in any language", () => {
    const everything = [
      ...(["it", "en", "es", "fr", "unknown"] as const).flatMap((l) => [
        attachmentFailedNotice("f", l),
        attachmentUnreadableNotice("f", l),
        attachmentDeclinedNotice("f", l),
        fileConsentDescription(l),
        fileLinkNotice("f", "https://box.example.test/f/0", "2026-11-05T09:00:00+01:00", l),
        deliveryFailureNotice(l),
        directMessagesOnlyNotice(l),
        keptMessagesExpiredNotice(l, 1),
        keptMessagesExpiredNotice(l, 2),
        oversizeUploadNotice([{ name: "f", sizeBytes: 11 * 1024 * 1024 }], 10, l),
        pickErrorMessage(l === "it" ? "ciao come stai grazie" : "hello how are you please"),
        pickEmptyMessage(l === "it" ? "ciao come stai grazie" : "hello how are you please"),
        pickSlowMessage(l === "it" ? "ciao come stai grazie" : "hello how are you please"),
        pickNoCreditsMessage(l === "it" ? "ciao come stai grazie" : "hello how are you please"),
        pickRefusalMessage(l === "it" ? "ciao come stai grazie" : "hello how are you please"),
      ]),
    ];
    for (const text of everything) {
      expect(text).not.toMatch(/\p{Extended_Pictographic}/u);
    }
  });
});

describe("the oversize notice when the download was stopped at the cap", () => {
  it("names the file without a size, in the reader's language", () => {
    const one = [{ name: "preventivo.pdf" }];
    expect(oversizeUploadNotice(one, 25, "it")).toBe(
      "«preventivo.pdf» supera il limite di 25 MB, quindi non l'ho ricevuto. Mandamelo più leggero, diviso in parti o esportato in PDF e lo guardo subito.",
    );
    expect(oversizeUploadNotice(one, 25, "en")).toBe(
      "«preventivo.pdf» is over the 25 MB limit, so it did not reach me. Send it smaller, split into parts or exported to PDF and I will look at it right away.",
    );
    expect(oversizeUploadNotice(one, 25, "unknown")).toBe(oversizeUploadNotice(one, 25, "it"));
  });

  it("lists a file with no size among files that have one, without a parenthesis", () => {
    const many = oversizeUploadNotice([{ name: "a.pdf", sizeBytes: 9 * 1024 * 1024 }, { name: "b.png" }], 8, "en");
    expect(many).toContain("«a.pdf» (9.0 MB)");
    expect(many).toContain("«b.png»");
    expect(many).not.toContain("«b.png» (");
  });
});
