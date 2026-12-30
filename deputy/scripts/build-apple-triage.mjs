import { execFile } from "node:child_process";
import { mkdir, rename, rm } from "node:fs/promises";
import { release } from "node:os";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execute = promisify(execFile);

/** Optional local dev dependency. An older Mac or a missing toolchain keeps the rules active. */
export async function buildAppleTriage() {
  if (process.platform !== "darwin" || process.arch !== "arm64" || parseInt(release()) < 25) return false;
  const cwd = fileURLToPath(new URL("..", import.meta.url));
  const options = { cwd, env: { PATH: "/usr/bin:/bin" }, timeout: 45_000 };
  const binary = new URL("../generated/apple-triage", import.meta.url);
  const output = fileURLToPath(binary) + "." + process.pid;
  try {
    // Avoid triggering an interactive developer tools installation on launch.
    await execute("/usr/bin/xcode-select", ["-p"], options);
    await mkdir(new URL(".", binary), { recursive: true, mode: 0o700 });
    await execute("/usr/bin/xcrun", [
      "swiftc", "-parse-as-library", "-target", "arm64-apple-macosx26.0",
      "scripts/apple-triage.swift", "-o", output,
    ], options);
    await rename(output, binary);
    return true;
  } catch {
    await rm(output, { force: true }).catch(() => {});
    return false;
  }
}
