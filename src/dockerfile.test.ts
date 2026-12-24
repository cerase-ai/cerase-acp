import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";

// dockerfile.test.ts lives at src/dockerfile.test.ts → repo root is one dir up.
const repoRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const dockerfile = readFileSync(join(repoRoot, "Dockerfile"), "utf8");
const relayDockerfile = readFileSync(join(repoRoot, "Dockerfile.relay"), "utf8");
const dockerignore = readFileSync(join(repoRoot, ".dockerignore"), "utf8");

// Lightweight Dockerfile lint — locks in the structural decisions
// without requiring a real `docker build` in the test loop. The real
// build is exercised manually + in the cerase repo's e2e-discord
// tier (B5).

describe("Dockerfile", () => {
  it("uses a multi-stage build (build stage + runtime stage)", () => {
    const fromLines = dockerfile.split("\n").filter((l) => /^FROM\s/i.test(l));
    expect(fromLines.length).toBeGreaterThanOrEqual(2);
  });

  it("runtime stage is node 22 slim (OPT-22 LTS bump)", () => {
    const fromLines = dockerfile.split("\n").filter((l) => /^FROM\s/i.test(l));
    const last = fromLines.at(-1)!;
    expect(last).toMatch(/node:22[.\d]*-slim/);
  });

  // Locks in three findings: an immutable digest pin, npm stripped from the
  // runtime image, and a scan gate that would catch a regression.
  it("pins every base image to an immutable digest", () => {
    // `node:22-slim` is a mutable tag: it can be re-pushed, so the same
    // Dockerfile silently builds a different image tomorrow. cerase-agent
    // pins by digest; this image was left unpinned and nobody noticed,
    // because it has no scan gate either (see below).
    const fromLines = dockerfile.split("\n").filter((l) => /^FROM\s/i.test(l));
    for (const line of fromLines) {
      expect(line, `unpinned base image: ${line.trim()}`).toMatch(/@sha256:[0-9a-f]{64}/);
    }
  });

  it("strips the bundled npm from the RUNTIME stage", () => {
    // The runtime CMD is `node dist/index.js` — npm is used only in the
    // discarded build stage. Left in the runtime layer it is dead weight that
    // carries the whole npm-bundled CVE class (npm 10.9.8 / sigstore 3.1.0 /
    // picomatch), which is exactly what blocked cerase-agent's Trivy gate.
    const runtime = dockerfile.slice(dockerfile.lastIndexOf("\nFROM "));
    expect(runtime).toMatch(/rm -rf[^\n]*\/usr\/local\/lib\/node_modules\/npm/s);
    expect(runtime).toMatch(/\/usr\/local\/bin\/npx/s);
  });

  it("keeps npm in the BUILD stage, which needs it", () => {
    // The strip must not be so eager it breaks `npm ci` / `npm run build`.
    const build = dockerfile.slice(0, dockerfile.lastIndexOf("\nFROM "));
    expect(build).toMatch(/npm ci/);
    expect(build).not.toMatch(/rm -rf[^\n]*node_modules\/npm/s);
  });
});

describe("the runtime stage builds the same packages twice, and says when it is healthy", () => {
  const runtimeStage = dockerfile.slice(dockerfile.lastIndexOf("\nFROM "));

  it("pins every apt package it installs to an exact version", () => {
    // The base is pinned by digest, but an unpinned `apt-get install` takes
    // whatever the mirror holds that day. A package named without `=version`
    // is a build that differs from the one before it, and the scan cannot say
    // which of the two it approved.
    const install = /apt-get install([\s\S]*?)&&/.exec(runtimeStage)?.[1] ?? "";
    const packages = install
      .replace(/\\\n/g, " ")
      .split(/\s+/)
      .filter((word) => word !== "" && !word.startsWith("-"));
    expect(packages.length).toBeGreaterThan(0);
    for (const pkg of packages) {
      expect(pkg, `unpinned apt package: ${pkg}`).toMatch(/^[a-z0-9][a-z0-9.+-]*=\S+$/);
    }
  });

  it("declares a HEALTHCHECK that reads the internal server's /healthz", () => {
    // The same probe the appliance's compose file declares, so the image is
    // judged the same way under `docker run`. Compose overrides this one when
    // it runs the service; the two must stay the same command.
    expect(runtimeStage).toMatch(/^HEALTHCHECK\b/m);
    expect(runtimeStage).toMatch(/HEALTHCHECK[^\n]*(?:\\\n[^\n]*)*\/healthz/);
    expect(runtimeStage).toMatch(/CERASE_ACP_INTERNAL_PORT\|\|7476/);
    // Uses node, which the image has; curl and wget are not installed.
    expect(runtimeStage).toMatch(/HEALTHCHECK[^\n]*(?:\\\n[^\n]*)*"node",\s*"-e"/);
  });

  it("gives a cold start room before it counts failures", () => {
    expect(runtimeStage).toMatch(/--start-period=30s/);
  });
});

describe("the runtime stage and the scan that holds it", () => {
  type Step = { name?: string; uses?: string; with?: Record<string, unknown> };
  const publish = parse(readFileSync(join(repoRoot, ".github/workflows/docker-publish.yml"), "utf8"));
  const ci = parse(readFileSync(join(repoRoot, ".github/workflows/ci.yml"), "utf8"));
  const steps = publish.jobs["build-and-push"].steps as Step[];
  const isBuild = (s: Step) => String(s.uses ?? "").startsWith("docker/build-push-action");
  const scanBuildAt = steps.findIndex((s) => isBuild(s) && s.with?.load === true);
  const trivyAt = steps.findIndex((s) => String(s.uses ?? "").startsWith("aquasecurity/trivy-action"));
  const pushBuildAt = steps.findIndex((s) => isBuild(s) && s.with?.push !== undefined);
  const runtimeStage = dockerfile.slice(dockerfile.lastIndexOf("\nFROM "));
  const runtimeAlias = /^\nFROM\s+\S+\s+AS\s+(\S+)/i.exec(runtimeStage)?.[1];

  // The digest pin freezes the base, and debian publishes security fixes
  // against it every week: a pinned image that never upgrades reds the
  // blocking scan on the first advisory with a fix, and stays red until the
  // pin moves.
  it("applies the published debian security upgrades in the runtime stage", () => {
    expect(runtimeStage).toMatch(/apt-get update[\s\S]*?apt-get -y upgrade[\s\S]*?apt-get install/);
  });

  it("scans the image before it is pushed, and blocks on a fixable HIGH or CRITICAL", () => {
    expect(scanBuildAt).toBeGreaterThanOrEqual(0);
    expect(trivyAt).toBeGreaterThan(scanBuildAt);
    expect(pushBuildAt).toBeGreaterThan(trivyAt);
    const trivy = steps[trivyAt]!.with!;
    expect(trivy["image-ref"]).toBe(steps[scanBuildAt]!.with!.tags);
    expect(trivy.severity).toBe("HIGH,CRITICAL");
    expect(trivy["ignore-unfixed"]).toBe(true);
    expect(String(trivy["exit-code"])).toBe("1");
  });

  // A cached apt layer keeps the packages of the day it was first built, so a
  // scan build that reads it can never see a fix debian has published since.
  // The filter names a stage by alias; an alias that no longer exists makes it
  // a no-op that nothing reports.
  it("builds the scanned image without the cached runtime stage", () => {
    expect(runtimeAlias).toBe("runtime");
    expect(steps[scanBuildAt]!.with!["no-cache-filters"]).toBe(runtimeAlias);
    expect(String(steps[scanBuildAt]!.with!["cache-to"])).toMatch(/^type=gha/);
  });

  // The push build must reproduce the image Trivy approved. It does that by
  // reading the cache the scan build has just written; a second apt run could
  // meet a different mirror and push packages nobody scanned.
  it("pushes the image it scanned, from the cache the scan build wrote", () => {
    const push = steps[pushBuildAt]!.with!;
    expect(push["no-cache-filters"]).toBeUndefined();
    expect(push["cache-from"]).toBe(steps[scanBuildAt]!.with!["cache-from"]);
  });

  // The gate is called by the publish, so a scan there on a push is a second
  // build of an image that is not the one pushed, billed on every commit.
  it("leaves the gate's image scan to pull requests, which push nothing", () => {
    const gateScan = Object.values(ci.jobs as Record<string, { steps: Step[]; if?: string }>).find((job) =>
      job.steps.some((s) => String(s.uses ?? "").startsWith("aquasecurity/trivy-action")),
    );
    expect(gateScan?.if).toBe("github.event_name == 'pull_request'");
  });
});

// The user a container starts as is the last USER of the stage the image is
// built from, which is the last stage when the build names no target. A stage
// that sets none has the user of the stage it is built FROM, and one built from
// an outside image has that image's, which no Dockerfile here states, so it is
// not taken as non-root. Comment lines are dropped wherever they sit, a
// continuation joins its lines, and instructions match in any case, as the
// builder reads them. Returns the defect, or undefined for a final stage that
// runs as a named user other than root.
function finalStageUserDefect(text: string): string | undefined {
  const instructions: string[] = [];
  let pending = "";
  for (const line of text.split("\n")) {
    if (/^\s*#/.test(line)) continue;
    if (line.endsWith("\\")) {
      pending += `${line.slice(0, -1)} `;
      continue;
    }
    instructions.push(pending + line);
    pending = "";
  }
  if (pending) instructions.push(pending);

  const stages: { base: string; name: string; user?: string }[] = [];
  for (const instruction of instructions) {
    const from = /^\s*FROM\s+(?:--\S+\s+)*(\S+)(?:\s+AS\s+(\S+))?\s*$/i.exec(instruction);
    if (from) {
      stages.push({ base: from[1]!.toLowerCase(), name: (from[2] ?? "").toLowerCase() });
      continue;
    }
    const user = /^\s*USER\s+(\S+)/i.exec(instruction);
    if (user && stages.length > 0) stages.at(-1)!.user = user[1];
  }
  if (stages.length === 0) return "the Dockerfile has no FROM";

  let stage = stages.length - 1;
  while (stages[stage]!.user === undefined) {
    const base = stages[stage]!.base;
    const earlier = stages
      .slice(0, stage)
      .map((s) => s.name)
      .lastIndexOf(base);
    if (earlier < 0) return `the final stage runs as the user of ${base}, which no USER here names`;
    stage = earlier;
  }
  const user = stages[stage]!.user!;
  const name = user.split(":")[0]!.toLowerCase();
  return name === "root" || name === "0" ? `the final stage runs as ${user}` : undefined;
}

describe("the relay's image", () => {
  const publish = parse(readFileSync(join(repoRoot, ".github/workflows/docker-publish.yml"), "utf8"));
  const lines = (text: string, word: string) => text.split("\n").filter((l) => new RegExp(`^${word}\\s`, "i").test(l));

  it("is published and scanned beside the bridge's, each from its own Dockerfile and cache", () => {
    const job = publish.jobs["build-and-push"];
    expect(job.strategy.matrix.include.map((e: { image: string; file: string }) => [e.image, e.file])).toEqual([
      ["cerase-acp", "./Dockerfile"],
      ["cerase-relay", "./Dockerfile.relay"],
    ]);
    const builds = (job.steps as { uses?: string; with?: Record<string, unknown> }[]).filter((s) =>
      String(s.uses ?? "").startsWith("docker/build-push-action"),
    );
    expect(builds).toHaveLength(2);
    for (const build of builds) {
      expect(build.with!.file).toBe("${{ matrix.file }}");
      expect(build.with!["cache-from"]).toBe("type=gha,scope=${{ matrix.image }}");
    }
  });

  it("starts from the same bases as the bridge's, so one advisory is fixed once", () => {
    expect(lines(relayDockerfile, "FROM")).toEqual(lines(dockerfile, "FROM"));
    expect(relayDockerfile).toMatch(/apt-get update[\s\S]*?apt-get -y upgrade[\s\S]*?apt-get install/);
  });

  it("carries no Docker client and no npm, and runs as a named user under tini", () => {
    const runtime = relayDockerfile.slice(relayDockerfile.lastIndexOf("\nFROM "));
    expect(runtime).not.toMatch(/docker\.io|docker\.sock/);
    expect(runtime).toMatch(/rm -rf[^\n]*\/usr\/local\/lib\/node_modules\/npm/);
    expect(finalStageUserDefect(relayDockerfile)).toBeUndefined();
    expect(runtime).toMatch(/ENTRYPOINT \["\/usr\/bin\/tini",\s*"--"\]/);
    expect(runtime).toMatch(/CMD \["node", "\/app\/dist\/relay\/main\.js"\]/);
  });

  it("asks the public port's /healthz whether the copy takes messages, and exposes that port alone", () => {
    expect(relayDockerfile).toMatch(/HEALTHCHECK[^\n]*(?:\\\n[^\n]*)*CERASE_RELAY_PORT\|\|7480[^\n]*\/healthz/);
    expect(lines(relayDockerfile, "EXPOSE")).toEqual(["EXPOSE 7480"]);
  });
});

describe("the image runs as a non-root user", () => {
  // The bridge mounts the docker socket; running it as root would hand that
  // access to every dependency in node_modules as well.
  it("the Dockerfile's final stage runs as a named user other than root, and the published build targets that stage", () => {
    expect(finalStageUserDefect(dockerfile)).toBeUndefined();
    const publish = parse(readFileSync(join(repoRoot, ".github/workflows/docker-publish.yml"), "utf8"));
    const builds = Object.values(publish.jobs as Record<string, { steps?: { uses?: string; with?: object }[] }>)
      .flatMap((job) => job.steps ?? [])
      .filter((s) => String(s.uses ?? "").startsWith("docker/build-push-action"));
    expect(builds.length).toBeGreaterThan(0);
    for (const build of builds) expect(build.with ?? {}).not.toHaveProperty("target");
  });

  it("names a final stage left on its base's user, a USER set only in a stage the image is not built from, and a later USER root", () => {
    expect(finalStageUserDefect("FROM node:22 AS build\nUSER node\nFROM node:22-slim AS runtime\nRUN true\n")).toBe(
      "the final stage runs as the user of node:22-slim, which no USER here names",
    );
    expect(finalStageUserDefect("FROM node:22-slim\nUSER node\nRUN true \\\n  && true\nuser root\n")).toBe(
      "the final stage runs as root",
    );
    expect(finalStageUserDefect("FROM node:22-slim\nUSER 0:0\n")).toBe("the final stage runs as 0:0");
    expect(finalStageUserDefect("FROM node:22-slim\n# USER node\nRUN true\n")).toBe(
      "the final stage runs as the user of node:22-slim, which no USER here names",
    );
    expect(finalStageUserDefect("FROM node:22 AS base\nUSER node\nFROM base AS runtime\nRUN true\n")).toBeUndefined();
    expect(
      finalStageUserDefect(
        "FROM node:22 AS base\nUSER root\nFROM base AS tools\nUSER node\nFROM base AS runtime\nRUN true\n",
      ),
    ).toBe("the final stage runs as root");
    expect(
      finalStageUserDefect("FROM node:22-slim\nUSER node\nRUN true \\\n# a comment inside a continuation\nUSER root\n"),
    ).toBeUndefined();
    expect(finalStageUserDefect("# no stage at all\n")).toBe("the Dockerfile has no FROM");
  });
});

describe("CI", () => {
  it("installs tini and runs it as PID 1", () => {
    expect(dockerfile).toMatch(/apt-get .*install.* tini/s);
    expect(dockerfile).toMatch(/ENTRYPOINT \["\/usr\/bin\/tini",\s*"--"\]/);
  });

  it("installs docker.io for spawning sibling-container opencode acp processes", () => {
    expect(dockerfile).toMatch(/apt-get .*install.* docker\.io/s);
  });

  it("runs the built bundle as the default CMD", () => {
    expect(dockerfile).toMatch(/CMD .*dist\/index\.js/);
  });

  it("does NOT copy node_modules from the host (build stage installs them)", () => {
    // The build stage runs `npm ci`; the runtime stage copies only the
    // dist + the prod node_modules subset from the build stage.
    expect(dockerfile).not.toMatch(/^COPY\s+node_modules/m);
  });

  it("runs `npm ci` in the build stage (not `npm install`)", () => {
    expect(dockerfile).toMatch(/npm ci/);
  });
});

describe(".dockerignore", () => {
  it("excludes node_modules, dist, .git, agents.yaml", () => {
    expect(dockerignore).toMatch(/^node_modules$/m);
    expect(dockerignore).toMatch(/^dist$/m);
    expect(dockerignore).toMatch(/^\.git$/m);
    expect(dockerignore).toMatch(/^agents\.yaml$/m);
  });

  // `.claude/worktrees/` holds a full checkout per background agent. It was
  // half a gigabyte in this repository, untracked, unignored, and therefore
  // inside the build context of every local `cli.sh build` — a checkout of a
  // DIFFERENT branch shipped to the docker daemon on every one of them.
  // It is in `.gitignore` too; this asserts the half that `git status` cannot
  // show, because a directory can be ignored by git and still be sent to
  // docker.
  it("excludes agent worktrees, which are a checkout inside the checkout", () => {
    expect(dockerignore).toMatch(/^\.claude$/m);
  });
});
