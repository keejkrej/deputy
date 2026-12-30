import { execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { ok } from "node:assert/strict";

const editable = /^(?:agent|apps\/web|test)\/(?:[A-Za-z0-9_\[\]()-][A-Za-z0-9_.\[\]()-]*\/)*[A-Za-z0-9_\[\]()-][A-Za-z0-9_.\[\]()-]*\.(?:ts|tsx|css|md)$/;
export function allowed(path) {
  return typeof path === "string" && path.length <= 240 && editable.test(path) && !path.split("/").includes("node_modules");
}

function put(root, path, content) {
  const dst = join(root, path);
  mkdirSync(dirname(dst), { recursive: true });
  writeFileSync(dst, content);
}

// The checkout stays trusted. The temporary source directory never contains Git metadata,
// credentials, generated files, or a copy of the owner's memory.
export function stage(root) {
  const records = execFileSync("git", ["ls-files", "--stage", "-z", "--",
    "agent", "apps/web", "scripts", "types", "prompts", "triggers", "test",
    ".gitignore", "tsconfig.json", "package.json", "package-lock.json", "vitest.config.ts",
  ], { encoding: "utf8" });
  const paths = [];
  for (const record of records.split("\0").filter(Boolean)) {
    const [, path] = /^100(?:644|755) [a-f0-9]+ 0\t(.+)$/.exec(record) ?? [];
    ok(path && lstatSync(path).isFile());
    if (path !== ".gitignore" && path.split("/").some(part => part.startsWith(".") || part === "node_modules")) continue;
    const dst = join(root, "source", path);
    mkdirSync(dirname(dst), { recursive: true });
    copyFileSync(path, dst);
    if (allowed(path) && lstatSync(dst).size <= 60_000) paths.push(path);
  }
  put(root, "source/memory-snapshot/snapshot.json", JSON.stringify({ createdAt: new Date().toISOString(), commit: null, files: {} }));
  ok(paths.length > 0 && paths.length <= 3000 && paths.join("").length <= 150_000);
  return paths;
}

export function select(root, paths, selected) {
  ok(Array.isArray(selected) && selected.length <= 10 && new Set(selected).size === selected.length);
  const files = selected.map(path => {
    ok(paths.includes(path));
    const content = readFileSync(join(root, "source", path), "utf8");
    ok(!content.includes("\0") && !content.includes("\ufffd"));
    return { path, content };
  });
  ok(files.reduce((sum, file) => sum + file.content.length, 0) <= 150_000);
  return files;
}

// Resolve ranges in the original selection, never in the output of earlier edits.
export function apply(root, files, edits) {
  ok(Array.isArray(edits) && edits.length > 0 && edits.length <= 20);
  let size = 0;
  const changes = new Map();
  for (const { path, before, after } of edits) {
    ok(allowed(path) && typeof before === "string" && typeof after === "string");
    size += before.length + after.length;
    ok(before !== after && before.length <= 20_000 && after.length <= 20_000 && size <= 60_000);
    ok(after.isWellFormed() && !after.includes("\0"));
    const original = files.find(file => file.path === path)?.content;
    const ranges = changes.get(path) ?? [];
    if (!before) {
      ok(!ranges.length && original === undefined && !lstatSync(join(root, "source", path), { throwIfNoEntry: false }));
      ranges.push({ start: 0, end: 0, after });
    } else {
      ok(original !== undefined);
      const start = original.indexOf(before);
      ok(start >= 0 && start === original.lastIndexOf(before));
      ranges.push({ start, end: start + before.length, after });
    }
    changes.set(path, ranges);
  }
  const updated = [];
  mkdirSync(join(root, "a"));
  for (const [path, ranges] of changes) {
    const original = files.find(file => file.path === path)?.content;
    if (original !== undefined) put(root, "a/" + path, original);
    let content = original ?? "";
    let limit = content.length;
    for (const { start, end, after } of ranges.sort((a, b) => b.start - a.start)) {
      ok(end <= limit);
      content = content.slice(0, start) + after + content.slice(end);
      limit = start;
    }
    ok(content !== original && content.trim() && content.isWellFormed());
    put(root, "b/" + path, content);
    put(root, "source/" + path, content);
    updated.push({ path, content });
  }
  const result = spawnSync("git", ["diff", "--no-index", "--no-ext-diff", "--no-textconv", "--no-prefix", "-U12", "a", "b"],
    { cwd: root, encoding: "utf8" });
  ok(result.status === 1 && result.stdout.length > 0 && result.stdout.length <= 100_000);
  return { diff: result.stdout, updated };
}

// Only the original lockfile and package.json enter the networked install. There are
// no host credentials in the container. Generated code runs offline on a disposable copy.
export function sandbox(root) {
  const deps = join(root, "deps");
  mkdirSync(deps);
  for (const path of ["package.json", "package-lock.json"]) copyFileSync(path, join(deps, path));
  console.log("Installing locked dependencies");
  execFileSync("docker", ["build", "-t", "deputy-check", "-f", "-", deps], {
    timeout: 420_000, stdio: ["pipe", "ignore", "ignore"],
    input: `FROM node:26.13.1-bookworm
WORKDIR /work
RUN chown node:node /work
USER node
COPY --chown=node:node package*.json ./
RUN npm ci --no-audit --no-fund --include=dev
`,
  });
  console.log("Checking types and running Vitest offline");
  const check = spawnSync("docker", [
    "run", "--rm", "--network=none", "--cap-drop=ALL", "--security-opt=no-new-privileges",
    "--pids-limit=512", "--cpus=2", "--memory=5g", "--user=node", "--log-driver=none",
    "--mount", "type=bind,source=" + join(root, "source") + ",target=/incoming,readonly",
    "deputy-check", "sh", "-ec",
    "cp -R /incoming/. /work/ && npm run build:hub && node_modules/.bin/tsc && node_modules/.bin/tsc -p apps/web && node_modules/.bin/vitest run --maxWorkers=2",
  ], { timeout: 360_000, stdio: "ignore" });
  return check.status === 0;
}
