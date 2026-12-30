import { execFileSync, spawnSync } from "node:child_process";
import {
  copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve, sep } from "node:path";
import { expect, it } from "vitest";

import { releaseFields } from "../scripts/release";

const inputs = [
  "agent/instrumentation/diagnostics.ts", "agent/lib/diagnostics.ts", "agent/lib/tool-diagnostics.ts",
  "agent/agent.ts", "apps/web/app/page.tsx", "apps/web/next.config.ts", "prompts/manual.md",
  "types/files.d.ts", "triggers/manual.yaml", "memory-snapshot/snapshot.json", "package.json",
  "package-lock.json", "tsconfig.json", ".dockerignore", ".railwayignore", "Dockerfile",
  "scripts/start.mjs", "scripts/runtime.ts", "scripts/connect.mjs", "scripts/release.ts", "scripts/release-build.mjs",
  "scripts/hub.mjs", "scripts/hub-worker.ts", "scripts/build-hub.mjs", "scripts/ledger-snapshot.ts",
  "t3-connect/bundle/client.mjs", "t3-connect/bundle/NOTICE.txt", "scripts/snapshot-memory.mjs", "scripts/bundle-triggers.mjs",
];

function fixture(app: string, extra: string[]) {
  for (const file of [...inputs, ...extra]) {
    const path = join(app, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, file === "package.json" ? '{"type":"module"}' : "fixture");
  }
  for (const file of [
    ".gitignore", "scripts/railway.mjs", "scripts/release.ts", "scripts/release-build.mjs", "scripts/snapshot-memory.mjs",
  ]) {
    copyFileSync(resolve(file), join(app, file));
  }
  execFileSync("git", ["init", "--quiet"], { cwd: dirname(app) });
}

it("stages the agent and one memory index, leaving local secrets, history and build output behind", () => {
  const temp = mkdtempSync(join(tmpdir(), "deputy-stage-"));
  const app = join(temp, "public", "deputy");
  const stage = join(temp, "stage");
  const memory = join(temp, "private");
  try {
    fixture(app, [
      "../devices/test/threads.jsonl", ".env.local", "apps/web/.env.local",
      ".vercel/project.json", "memory-snapshot/profile/README.md", "apps/web/.next/server/page.js",
      "test/fixture.ts", ".eve/.workflow-data/world.db", "scripts/local-only.mjs",
      "scripts/hub-local.ts", ".eve/hub-local/local.key", ".eve/hub-local/deputy.db", "generated/hub-worker.mjs",
      "scripts/build-apple-triage.mjs", "scripts/apple-triage.swift", "generated/apple-triage",
      "t3-connect/index.ts", "t3-connect/node_modules/cache/.env.example",
      "t3-connect/bundle/client.mjs.map", "t3-connect/credentials.v1", "scripts/release.json", "scripts/release-built.json",
    ]);
    const approved = [
      "profile/README.md", "skills/shared/README.md", "repos/owner__repo.md",
      "devices/test/README.md", "devices/test/repos/owner__repo.md", "devices/test/skills/local.md",
    ];
    const excluded = [
      "AGENTS.md", "profile/ignored.md", "profile/.private.md", "profile/outside.txt",
      "repos/nested/private.md", "devices/test/raw.md", "devices/test/threads.jsonl",
    ];
    if (process.platform !== "win32") excluded.push("profile/replaced.md", "skills/replaced/leak.md");
    mkdirSync(memory);
    execFileSync("git", ["init", "--quiet"], { cwd: memory });
    for (const path of [...approved, ...excluded]) {
      mkdirSync(dirname(join(memory, path)), { recursive: true });
      writeFileSync(join(memory, path), path);
    }
    writeFileSync(join(memory, ".gitignore"), "profile/ignored.md\n");
    execFileSync("git", ["add", "-f", "--", ...approved, ...excluded], { cwd: memory });
    execFileSync("git", ["-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid",
      "-c", "commit.gpgSign=false", "-c", "core.hooksPath=/dev/null", "commit", "-qm", "memory notes"], { cwd: memory });
    writeFileSync(join(memory, "profile/untracked.md"), "private");
    writeFileSync(join(memory, "profile/README.md"), "local draft");
    if (process.platform !== "win32") {
      const local = join(memory, "local");
      mkdirSync(local);
      writeFileSync(join(local, "leak.md"), "private");
      rmSync(join(memory, "profile/replaced.md"));
      symlinkSync(join(local, "leak.md"), join(memory, "profile/replaced.md"));
      rmSync(join(memory, "skills/replaced"), { recursive: true });
      symlinkSync(local, join(memory, "skills/replaced"));
      symlinkSync(join(local, "leak.md"), join(memory, "profile/link.md"));
      execFileSync("git", ["add", "--", "profile/link.md"], { cwd: memory });
    }
    execFileSync("git", ["add", "profile/README.md"], { cwd: memory });
    const env = { ...process.env, DEPUTY_PRIVATE_MEMORY_DIR: memory, DEPUTY_EMPTY_MEMORY: undefined };
    execFileSync(process.execPath, ["scripts/snapshot-memory.mjs"], { cwd: app, env });
    const snapshotPath = "memory-snapshot/snapshot.json";
    expect(JSON.parse(readFileSync(join(app, snapshotPath), "utf8"))).toMatchObject({ commit: null, files: {} });
    execFileSync(process.execPath, ["scripts/railway.mjs", "--stage", stage], { cwd: app, env, stdio: "pipe" });
    expect(JSON.parse(readFileSync(join(app, snapshotPath), "utf8")).files).toEqual({});
    const files = readdirSync(stage, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => relative(stage, join(entry.parentPath, entry.name)).split(sep).join("/"));
    expect(files.sort()).toEqual([...inputs, "scripts/release.json"].sort());
    expect(JSON.parse(readFileSync(join(stage, "scripts/release.json"), "utf8"))).toEqual({
      revisionStatus: "unknown", sourceDigest: expect.stringMatching(/^[0-9a-f]{64}$/),
    });
    const snapshot = JSON.parse(readFileSync(join(stage, "memory-snapshot/snapshot.json"), "utf8"));
    expect(snapshot.files).toEqual(Object.fromEntries(approved.map((path) => [path, path])));
    expect(snapshot.commit).toEqual(execFileSync("git", ["rev-parse", "HEAD"], { cwd: memory, encoding: "utf8" }).trim());
    execFileSync(process.execPath, ["scripts/release-build.mjs"], { cwd: stage });
    execFileSync(process.execPath, ["scripts/snapshot-memory.mjs"], { cwd: stage, env: { DEPUTY_STAGED_RELEASE: "1" } });
    expect(JSON.parse(readFileSync(join(stage, snapshotPath), "utf8"))).toEqual(snapshot);
    for (const [source, target] of [["relative", join(temp, "relative")], [dirname(app), join(temp, "nested")],
      [memory, join(app, "private-stage")]]) {
      const result = spawnSync(process.execPath, ["scripts/railway.mjs", "--stage", target], {
        cwd: app, env: { ...env, DEPUTY_PRIVATE_MEMORY_DIR: source },
      });
      expect(result.status).not.toBe(0);
      expect(existsSync(join(target, snapshotPath))).toBe(false);
    }
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

it("pins only committed inputs and checks the independent package before the Docker build", () => {
  const temp = mkdtempSync(join(tmpdir(), "deputy-release-"));
  const app = join(temp, "deputy");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: temp, encoding: "utf8" }).trim();
  function stage(name: string) {
    const path = join(temp, name);
    const result = spawnSync(process.execPath, ["scripts/railway.mjs", "--stage", path], {
      cwd: app, env: { ...process.env, DEPUTY_PRIVATE_MEMORY_DIR: undefined }, encoding: "utf8",
    });
    expect(result.status, result.stderr).toBe(0);
    const text = readFileSync(join(path, "scripts/release.json"), "utf8");
    for (const value of ["private-marker", temp]) expect(text + result.stdout + result.stderr).not.toContain(value);
    return { path, record: JSON.parse(text), warning: result.stderr };
  }
  const verify = (cwd: string) => spawnSync(process.execPath, ["scripts/release-build.mjs"], {
    cwd, env: { PATH: temp }, encoding: "utf8",
  });
  try {
    fixture(app, ["t3-connect/index.ts", ".env.local", "../profile/README.md"]);
    git("add", "deputy", "profile");
    git("-c", "user.name=fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgSign=false",
      "-c", "core.hooksPath=/dev/null", "commit", "-qm", "test application");
    const revision = git("rev-parse", "HEAD");
    const withoutMode = spawnSync(process.execPath, ["scripts/railway.mjs", "--project", "test",
      "--service", "test", "--environment", "test"], { cwd: app, env: { PATH: temp }, encoding: "utf8" });
    expect(withoutMode.stderr).toContain("Choose DEPUTY_PRIVATE_MEMORY_DIR");
    const clean = stage("clean");
    expect(JSON.parse(readFileSync(join(clean.path, "memory-snapshot/snapshot.json"), "utf8")).files).toEqual({});
    expect(clean.record).toEqual({ revisionStatus: "verified", revision, sourceDigest: expect.stringMatching(/^[a-f0-9]{64}$/) });
    expect(verify(clean.path).status).toBe(0);
    expect(JSON.parse(readFileSync(join(clean.path, "scripts/release-built.json"), "utf8"))).toEqual(clean.record);

    for (const file of [".env.local", "../profile/README.md", "memory-snapshot/snapshot.json"]) {
      writeFileSync(join(app, file), "private-marker");
    }
    git("add", "profile");
    const repeat = stage("repeat");
    expect(repeat.record).toEqual(clean.record);
    writeFileSync(join(repeat.path, "t3-connect/bundle/client.mjs"), "private-marker");
    const changed = verify(repeat.path);
    expect(changed.status).not.toBe(0);
    expect(changed.stderr).toContain("does not match");
    expect(changed.stderr).not.toContain("private-marker");
    expect(existsSync(join(repeat.path, "scripts/release-built.json"))).toBe(false);

    writeFileSync(join(app, "agent/agent.ts"), "private-marker");
    const draft = stage("draft");
    expect(draft.record).toEqual({ revisionStatus: "dirty", sourceDigest: expect.not.stringMatching(clean.record.sourceDigest) });
    expect(draft.warning).toContain("Unverified");
    expect(verify(draft.path).status).toBe(0);
    git("add", "deputy/agent");
    expect(stage("indexed").record).toEqual(draft.record);
    writeFileSync(join(app, "agent/agent.ts"), "fixture");
    expect(stage("index-only").record).toEqual({ revisionStatus: "dirty", sourceDigest: clean.record.sourceDigest });

    git("reset", "--quiet", "HEAD", "--", "deputy/agent");
    writeFileSync(join(app, "t3-connect/index.ts"), "private-marker");
    expect(stage("client-source").record).toEqual({ revisionStatus: "dirty", sourceDigest: clean.record.sourceDigest });

    const missingGit = join(temp, "ungated");
    const unavailable = spawnSync(process.execPath, ["scripts/railway.mjs", "--stage", missingGit], {
      cwd: app, env: { PATH: temp }, encoding: "utf8",
    });
    expect(unavailable.status).not.toBe(0);
    expect(unavailable.stderr).toContain("requires a readable Git checkout");
    expect(readdirSync(missingGit)).toEqual([]);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

it("keeps commit hints, unverified revision claims and malformed deployment data out of diagnostic fields", () => {
  const sourceDigest = "d".repeat(64);
  const hint = "9".repeat(40);
  for (const text of [undefined, "{", "null", JSON.stringify({ revisionStatus: "verified", revision: "secret", sourceDigest })]) {
    expect(releaseFields({
      RAILWAY_DEPLOYMENT_ID: "not-an-id", RAILWAY_GIT_COMMIT_SHA: hint, DEPUTY_RELEASE: text,
    })).toEqual({ revisionStatus: "unknown" });
  }
  expect(releaseFields({ DEPUTY_RELEASE: JSON.stringify({
    revisionStatus: "dirty", revision: hint, sourceDigest, comment: "secret",
  }) })).toEqual({ revisionStatus: "dirty", sourceDigest });
});
