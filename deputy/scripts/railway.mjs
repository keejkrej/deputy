import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { stageMemory } from "./snapshot-memory.mjs";
import { buildFiles, checkSource, clientFiles, sourceDigest, sourceDirs } from "./release-build.mjs";

process.chdir(fileURLToPath(new URL("..", import.meta.url)));
const args = process.argv.slice(2);
const stagingOnly = args[0] === "--stage";
if (stagingOnly && (args.length !== 2 || !args[1])) throw new Error("Usage: --stage <new directory>");
if (!stagingOnly && !["--project", "--service", "--environment"].every((flag) => args.includes(flag))) {
  throw new Error("Specify --project <id> --service <id> --environment <name> to deploy the private snapshot");
}

function git(...args) {
  try {
    return execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  } catch {
    throw new Error("Railway staging requires a readable Git checkout");
  }
}

const controls = [".dockerignore", ".railwayignore"];

// Compare the copied bytes directly to committed blobs. An index check alone misses
// edits, ignored changes and files swapped during staging. Never inspect profile data.
function sourceRevision(dir, copied) {
  const dirty = { revisionStatus: "dirty" };
  try {
    const revision = git("rev-parse", "--verify", "HEAD^{commit}").trim();
    if (!/^[0-9a-f]{40}$/.test(revision)) return { revisionStatus: "unknown" };
    const inputs = [...sourceDirs, ...buildFiles, ...controls, "scripts/railway.mjs", "t3-connect"];
    if (git("diff", "--cached", "--name-only", "-z", revision, "--", ...inputs) ||
        git("ls-files", "-z", "--others", "--exclude-standard", "--", "t3-connect")) return dirty;
    const remaining = new Set(copied);
    const tree = git("ls-tree", "-r", "-z", revision, "--", ...inputs);
    for (const entry of tree.split("\0").filter(Boolean)) {
      const match = /^100(?:644|755) blob ([a-f0-9]{40})\t(.+)$/s.exec(entry);
      if (!match) return dirty;
      const [, oid, file] = match;
      const local = file === "scripts/railway.mjs" || file.startsWith("t3-connect/");
      if (!local && !remaining.delete(file)) return dirty;
      const path = local ? file : join(dir, file);
      if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) return dirty;
      const bytes = readFileSync(path);
      if (createHash("sha1").update("blob " + bytes.length + "\0").update(bytes).digest("hex") !== oid) return dirty;
    }
    return remaining.size ? dirty : { revisionStatus: "verified", revision };
  } catch {
    return { revisionStatus: "unknown" };
  }
}

// Never pass the memory repository or the working tree to the uploader. Include the
// consolidated snapshot index once, plus versioned application sources and build inputs.
function stage(dir) {
  const source = process.env.DEPUTY_PRIVATE_MEMORY_DIR;
  const empty = process.env.DEPUTY_EMPTY_MEMORY === "1";
  if ((source && empty) || (!stagingOnly && !source && !empty)) {
    throw new Error("Choose DEPUTY_PRIVATE_MEMORY_DIR or explicitly set DEPUTY_EMPTY_MEMORY=1");
  }
  if (git("rev-parse", "--show-prefix").trim() !== "deputy/" || git("ls-files", "--cached", "--", "memory-snapshot")) {
    throw new Error("Use the deputy/ subdirectory with an untracked memory snapshot");
  }
  if (!stagingOnly && git("ls-files", "-z", "--others", "--exclude-standard", "--", ...sourceDirs, "t3-connect")) {
    throw new Error("Untracked application sources. Add the files to git before deploying.");
  }
  const sources = git("ls-files", "-z", "--cached", ...(stagingOnly ? ["--others", "--exclude-standard"] : []),
    "--", ...sourceDirs).split("\0").filter((file) => file && existsSync(file));
  for (const file of sources) checkSource(file);
  const copied = [...sources, ...controls, ...buildFiles];
  const files = [...copied, ...clientFiles];
  for (const file of files) {
    const parts = file.split("/");
    let path = "";
    for (const [index, part] of parts.entries()) {
      path = join(path, part);
      const stat = lstatSync(path);
      if (!(index === parts.length - 1 ? stat.isFile() : stat.isDirectory())) {
        throw new Error("Railway staging requires regular files");
      }
    }
    const target = join(dir, file);
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(file, target);
  }
  const release = { ...sourceRevision(dir, copied), sourceDigest: sourceDigest(dir) };
  if (!release.revision && !stagingOnly) throw new Error("Commit application changes before deploying");
  stageMemory(dir, source);
  if (!release.revision) console.warn("Unverified Deputy release (" + release.revisionStatus + "). No commit will be reported.");
  writeFileSync(join(dir, "scripts/release.json"), JSON.stringify(release), { flag: "wx" });
  console.log("Staged " + (files.length + 2) + " files including memory-snapshot/snapshot.json");
}

if (stagingOnly) {
  const dir = resolve(args[1]);
  mkdirSync(dir, { mode: 0o700 });
  stage(dir);
} else {
  const dir = mkdtempSync(join(tmpdir(), "deputy-railway-"));
  try {
    stage(dir);
    const child = spawnSync("railway", ["up", dir, "--path-as-root", ...args], { stdio: "inherit" });
    if (child.error) throw child.error;
    process.exitCode = child.status ?? 1;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
