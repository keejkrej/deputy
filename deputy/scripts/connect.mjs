import { spawn } from "node:child_process";
import { hkdfSync, randomBytes } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const entry = fileURLToPath(new URL("../t3-connect/bundle/client.mjs", import.meta.url));

// The child starts in a fresh directory, without inherited environment variables
// or listening sockets. Only its application-specific storage survives a release.
export function launchConnect(production) {
  if (production) mkdirSync(join(production.data, "t3-connect"), { mode: 0o700, recursive: true });
  const work = mkdtempSync("/tmp/deputy-connect-");
  const home = join(work, "home");
  const dataDir = join(production?.data ?? work, "t3-connect");
  mkdirSync(home, { mode: 0o700 });
  if (!production) mkdirSync(dataDir, { mode: 0o700 });
  const key = production ? Buffer.from(hkdfSync("sha256", production.masterKey, "", "deputy/t3-connect/v1", 32)) : randomBytes(32);
  const child = spawn(process.execPath, [entry], {
    cwd: work,
    env: { HOME: home, TMPDIR: work, NODE_ENV: "production" },
    stdio: ["ignore", "ignore", "ignore", "ipc"],
  });
  let started = false;
  let cleanedUp = false;
  const ready = new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      child.kill("SIGTERM");
      reject(new Error("T3 client did not start in time"));
    }, 15_000);
    const failed = () => {
      clearTimeout(timeout);
      reject(new Error("T3 client failed to start"));
    };
    child.on("error", failed);
    child.once("exit", failed);
    child.on("message", (message) => {
      if (message === "ready") {
        started = true;
        clearTimeout(timeout);
        resolve(join(work, "client.sock"));
      }
      if (message === "cleanup-complete" && started) cleanedUp = true;
    });
  });
  child.once("close", () => {
    if (!production && started && !cleanedUp) {
      console.warn("Temporary T3 sign-out was not confirmed. Revoke the temporary Deputy sign-in from T3.");
    }
    try { rmSync(work, { force: true, recursive: true }); }
    catch { console.warn("Unable to remove the private T3 client working directory."); }
  });
  child.send({ key: key.toString("base64"), dataDir, local: !production });
  key.fill(0);
  return { child, ready };
}

if (import.meta.main && process.argv[2] === "--local") {
  process.umask(0o077);
  const { child, ready } = launchConnect();
  for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => child.kill("SIGTERM"));
  child.once("exit", (code) => { process.exitCode = code ?? 1; });
  console.log("DEPUTY_T3_SOCKET=" + await ready);
}
