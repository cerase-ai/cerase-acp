import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

const model = readFileSync(new URL("../devplan/THREATS.md", import.meta.url), "utf8").replace(/\s+/g, " ");

it("names, for each threat, tests that exist", () => {
  const threats = model
    .split(" ### ")
    .slice(1)
    .map((part) => part.split(" ## ")[0] ?? "");
  expect(threats.length).toBeGreaterThan(0);
  for (const threat of threats) {
    const verify = threat.split("**Verify:**")[1] ?? "";
    const files = verify.split(/(?=`src\/)/).filter((part) => part.startsWith("`src/"));
    expect(files.length, threat.slice(0, 40)).toBeGreaterThan(0);
    for (const entry of files) {
      const path = entry.split("`")[1] ?? "";
      const source = readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
      const cases = [...entry.matchAll(/«([^»]+)»/g)].map((match) => match[1] ?? "");
      expect(cases.length, path).toBeGreaterThan(0);
      for (const name of cases) expect(source.includes(name), `${path}: ${name}`).toBe(true);
    }
  }
});
