import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  createWriteStream, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync,
  readlinkSync, renameSync, rmSync, symlinkSync, unlinkSync,
} from "node:fs";
import { join, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";

// The upstream client is an MIT-licensed workspace package, not an npm release.
// Install only its selected TypeScript sources. Never run upstream setup scripts.
export const revision = "f15c6d2654f8bcc8def977ddcbdc0d434e7245b9";
const sha256 = "1e8fa059e662308e4e0003e8ec1e56b31937f612e5aad094bbc172d60e7f8fb4";
const treeSha256 = "de7197270a592add6c4478f35e5faa699f5a6ce3515273deed49231e91fbd68c";
const packages = [
  "client-runtime", "contracts", "shared", "provider-core", "provider-acp-registry",
  "provider-cursor", "provider-fx", "provider-kiro", "provider-muse", "provider-opencode", "provider-pi",
  "source-control-azure-devops", "source-control-bitbucket", "source-control-core",
  "source-control-cursor-origin", "source-control-definitions", "source-control-forgejo",
  "source-control-gitcafe", "source-control-github", "source-control-gitlab", "source-control-tanstack-source",
];
const modules = fileURLToPath(new URL("./node_modules/", import.meta.url));
export const source = join(modules, revision);

async function prepare() {
  mkdirSync(modules, { recursive: true });
  const dir = mkdtempSync(join(modules, "t3-"));
  try {
    console.log("Fetching pinned T3 client sources " + revision.slice(0, 10));
    const archive = join(dir, "source.tar.gz");
    const response = await fetch("https://codeload.github.com/pingdotgg/t3code/tar.gz/" + revision, {
      signal: AbortSignal.timeout(180_000), redirect: "error",
    });
    if (!response.ok || !response.body) throw new Error("Cannot download the pinned T3 client source");
    const hash = createHash("sha256");
    await pipeline(response.body, async function* (chunks) {
      for await (const chunk of chunks) {
        hash.update(chunk);
        yield chunk;
      }
    }, createWriteStream(archive));
    if (hash.digest("hex") !== sha256) throw new Error("T3 client archive did not match its SHA-256 pin");
    const root = "t3code-" + revision;
    const paths = ["LICENSE", "TRADEMARK.md", ".env.example", ...packages.flatMap((p) => [
      "packages/" + p + "/package.json", "packages/" + p + "/src",
    ])];
    execFileSync("tar", ["-xzf", archive, "-C", dir, ...paths.map((path) => root + "/" + path)]);
    if (!existsSync(source)) renameSync(join(dir, root), source);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (!existsSync(source)) await prepare();
// npm's lock covers the external dependencies. Check the cached upstream
// TypeScript and public configuration on every build as well.
const tree = createHash("sha256");
const paths = readdirSync(source, { recursive: true }).map(name => name.split(sep).join("/")).sort();
for (const name of paths) {
  const file = join(source, name);
  const stat = lstatSync(file);
  if (stat.isDirectory()) continue;
  if (!stat.isFile()) throw new Error("Unexpected entry in the T3 source cache");
  tree.update(name + "\0" + stat.size + "\0").update(readFileSync(file));
}
if (tree.digest("hex") !== treeSha256) {
  throw new Error("Pinned T3 sources changed. Clear the t3-connect/node_modules cache and retry.");
}
const scope = join(modules, "@t3tools");
if (lstatSync(scope, { throwIfNoEntry: false }) && readlinkSync(scope) !== join(source, "packages")) unlinkSync(scope);
if (!existsSync(scope)) symlinkSync(join(source, "packages"), scope, "junction");
