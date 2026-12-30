import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";
import { build } from "esbuild";

import { revision, source } from "./source.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
process.chdir(root);
// Only public application settings published in the pinned source build are used.
// Never read the local T3 configuration, account or the deployment environment.
const publicEnv = parseEnv(readFileSync(join(source, ".env.example"), "utf8"));
const config = {
  clerkPublishableKey: publicEnv.T3CODE_CLERK_PUBLISHABLE_KEY,
  cliOAuthClientId: publicEnv.T3CODE_CLERK_CLI_OAUTH_CLIENT_ID,
  relayUrl: publicEnv.T3CODE_RELAY_URL,
};
if (!config.clerkPublishableKey || !config.cliOAuthClientId || new URL(config.relayUrl).protocol !== "https:") {
  throw new Error("Missing public T3 client configuration");
}

const options = {
  platform: "node", target: "node26", format: "esm", bundle: true,
  define: { DEPUTY_CONNECT_PUBLIC: JSON.stringify(config) },
  legalComments: "inline", logLevel: "warning",
};
if (process.argv[2] === "--test") {
  const dir = mkdtempSync(join(tmpdir(), "deputy-connect-test-"));
  try {
    const names = readdirSync("t3-connect").filter((file) => file.endsWith(".test.ts"));
    if (!names.length) throw new Error("No T3 client tests");
    await build({
      ...options, entryPoints: names.map((name) => "t3-connect/" + name),
      outdir: dir, outExtension: { ".js": ".mjs" }, splitting: true, sourcemap: "inline",
    });
    execFileSync(process.execPath, ["--enable-source-maps", "--test",
      ...names.map((name) => join(dir, name.replace(/\.ts$/, ".mjs")))], {
      cwd: dir, env: { HOME: dir, TMPDIR: dir }, stdio: "inherit",
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
} else {
  const bundle = "t3-connect/bundle";
  mkdirSync(bundle, { recursive: true });
  const result = await build({
    ...options, entryPoints: ["t3-connect/index.ts"], minify: true,
    metafile: true, outfile: bundle + "/client.mjs", write: false,
    banner: { js: "/*! Deputy's unofficial T3 client. See NOTICE.txt for licenses. */" },
  });
  const notice = ["Unofficial Deputy client derived from T3 Code at " + revision,
    "https://github.com/pingdotgg/t3code", readFileSync(join(source, "LICENSE"), "utf8")];
  const packages = new Set();
  for (const path of Object.keys(result.metafile.inputs)) {
    const name = path.match(/^node_modules\/((?:@[^/]+\/)?[^/]+)/)?.[1];
    if (name) packages.add(name);
  }
  for (const name of [...packages].sort()) {
    const dir = join("node_modules", name);
    const license = readdirSync(dir).find((file) => /^licen[cs]e(\.md|\.txt)?$/i.test(file));
    if (!license) throw new Error("Missing license for dependency " + name);
    notice.push(name, readFileSync(join(dir, license), "utf8"));
  }
  // Publish only a complete bundle with its notices. A second local process may
  // start this client while development tools rebuild it.
  const stage = mkdtempSync(join(bundle, ".build-"));
  try {
    writeFileSync(join(stage, "NOTICE.txt"), notice.join("\n\n"));
    writeFileSync(join(stage, "client.mjs"), result.outputFiles[0].contents);
    for (const file of ["NOTICE.txt", "client.mjs"]) renameSync(join(stage, file), join(bundle, file));
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
  console.log("Bundled Deputy's T3 client from " + revision.slice(0, 10));
}
