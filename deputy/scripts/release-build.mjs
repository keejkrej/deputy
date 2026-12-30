import { createHash } from "node:crypto";
import { lstatSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { releaseRecord } from "./release.ts";

// Keep the uploader and Docker's pre-build check on the same closed set of inputs.
export const sourceDirs = ["agent", "apps/web", "prompts", "triggers", "types"];
export const buildFiles = [
  "Dockerfile", "package.json", "package-lock.json", "tsconfig.json",
  "scripts/start.mjs", "scripts/runtime.ts", "scripts/connect.mjs", "scripts/release.ts", "scripts/release-build.mjs",
  "scripts/hub.mjs", "scripts/hub-worker.ts", "scripts/build-hub.mjs", "scripts/ledger-snapshot.ts",
  "scripts/snapshot-memory.mjs", "scripts/bundle-triggers.mjs",
];
export const clientFiles = ["t3-connect/bundle/client.mjs", "t3-connect/bundle/NOTICE.txt"];

export function checkSource(file) {
  if (file.split("/").some(part => part.startsWith(".")) || !/\.(?:tsx?|mjs|md|css|json|ya?ml|svg|woff2?)$/.test(file)) {
    throw new Error("Unexpected application source. Check the Railway file allowlist.");
  }
}

// Run only on the staged package, before Next or Eve writes anything. Never walk the
// checkout, private snapshot, dependencies or generated output to identify a release.
export function sourceDigest(dir) {
  const files = [...buildFiles, ...clientFiles];
  function collect(path) {
    for (const entry of readdirSync(join(dir, path), { withFileTypes: true })) {
      const file = path + "/" + entry.name;
      if (entry.isDirectory()) collect(file);
      else {
        checkSource(file);
        files.push(file);
      }
    }
  }
  for (const path of sourceDirs) collect(path);
  const hash = createHash("sha256");
  for (const file of files.sort()) {
    const path = join(dir, file);
    if (!lstatSync(path).isFile()) throw new Error("Release inputs must be regular files");
    const bytes = readFileSync(path);
    hash.update(file + "\0" + bytes.length + "\0").update(bytes);
  }
  return hash.digest("hex");
}

if (import.meta.main) {
  const record = releaseRecord(readFileSync("scripts/release.json", "utf8"));
  if (!record.sourceDigest || record.sourceDigest !== sourceDigest(".")) {
    throw new Error("Staged Deputy release does not match the application files");
  }
  writeFileSync("scripts/release-built.json", JSON.stringify(record), { flag: "wx" });
}
