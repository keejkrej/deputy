#!/usr/bin/env node
// Normal checkouts never discover, import or retain a private memory tree.
// Only the explicit release stage reads an external repository.
import { execFileSync } from "node:child_process";
import { lstatSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute, join, sep } from "node:path";

const app = join(import.meta.dirname, "..");
const checkout = join(app, "..");
const roots = ["profile", "skills", "repos", "devices"];

function capture(source) {
  if (!isAbsolute(source)) throw new Error("Provide an absolute memory repository root");
  const repo = realpathSync(source);
  const git = (...args) => execFileSync("git", args, {
    cwd: repo, encoding: "utf8", maxBuffer: 16 * 1024 * 1024, stdio: ["ignore", "pipe", "ignore"],
  });
  if ((repo + sep).startsWith(checkout + sep) || (checkout + sep).startsWith(repo + sep) ||
      realpathSync(git("rev-parse", "--show-toplevel").trim()) !== repo) {
    throw new Error("Use a separate private memory repository root outside the application checkout");
  }
  const commit = git("rev-parse", "--verify", "HEAD^{commit}").trim();
  const ignored = new Set(git("ls-files", "-z", "--cached", "--ignored", "--exclude-standard", "--", ...roots).split("\0"));

  function approved(path) {
    if (ignored.has(path) || !path.endsWith(".md")) return false;
    const parts = path.split("/");
    if (parts.some((part) => part.startsWith(".") || part.includes("\\"))) return false;
    if (parts[0] === "repos" && parts.length !== 2) return false;
    if (parts[0] === "devices") {
      const overview = parts.length === 3 && ["README.md", "preferences.md", "workflows.md"].includes(parts[2]);
      const note = parts.length === 4 && ["repos", "skills"].includes(parts[2]);
      if (!overview && !note) return false;
    }
    // Reject a local symlink or replacement directory at any level, even on a tracked path.
    let current = repo;
    return parts.every((part, i) => {
      current = join(current, part);
      const stat = lstatSync(current, { throwIfNoEntry: false });
      return i === parts.length - 1 ? stat?.isFile() : stat?.isDirectory();
    });
  }

  const sources = [];
  for (const entry of git("ls-tree", "-r", "-z", commit, "--", ...roots).split("\0")) {
    const match = /^100(?:644|755) blob ([0-9a-f]+)\t(.+)$/.exec(entry);
    if (match && approved(match[2])) sources.push({ oid: match[1], path: match[2] });
  }
  if (!sources.length) throw new Error("snapshot-memory: no versioned memory notes found");

  // Read the committed blobs in one go. A local edit or symlink swap cannot change what's uploaded.
  const blobs = execFileSync("git", ["cat-file", "--batch"], {
    cwd: repo, input: sources.map(({ oid }) => oid + "\n").join(""), maxBuffer: 64 * 1024 * 1024,
  });
  const files = {};
  let offset = 0;
  for (const { oid, path } of sources) {
    const end = blobs.indexOf(10, offset);
    const [id, type, size] = blobs.toString("ascii", offset, end).split(" ");
    const next = end + 1 + Number(size);
    if (id !== oid || type !== "blob" || blobs[next] !== 10) throw new Error("snapshot-memory: invalid Git object");
    files[path] = blobs.toString("utf8", end + 1, next);
    offset = next + 1;
  }

  return { commit, files };
}

export function stageMemory(target, source) {
  if (source && (realpathSync(target) + sep).startsWith(checkout + sep)) {
    throw new Error("Private staging must be outside the application checkout");
  }
  const { commit, files } = source ? capture(source) : { commit: null, files: {} };
  const out = join(target, "memory-snapshot");
  if (target === app) {
    mkdirSync(out, { mode: 0o700, recursive: true });
    if (!lstatSync(out).isDirectory()) throw new Error("Unsafe memory output directory");
    rmSync(join(out, "snapshot.json"), { force: true });
  } else mkdirSync(out, { mode: 0o700 });
  writeFileSync(join(out, "snapshot.json"), JSON.stringify({ createdAt: new Date().toISOString(), commit, files }),
    { flag: "wx", mode: 0o600 });
  console.log("snapshot-memory:", Object.keys(files).length, "files");
}

if (import.meta.main) {
  const built = lstatSync(join(app, "scripts/release-built.json"), { throwIfNoEntry: false });
  if (process.env.DEPUTY_STAGED_RELEASE === "1") {
    // The verified Docker stage already contains the explicitly selected snapshot.
    if (!built?.isFile() || !lstatSync(join(app, "memory-snapshot/snapshot.json")).isFile()) throw new Error("Missing staged memory");
  } else {
    stageMemory(app);
  }
}
