import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { copyFileSync, cpSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";

// Eve's HostSandbox requires a POSIX host.
test.skipIf(process.platform === "win32")("Eve enforces owner approvals before resolving stubbed T3 writes", () => {
  // Give Eve its own project root, auth, store and output directory. Never load
  // the deployed agent, provider credentials or the checkout's .env files.
  const root = mkdtempSync(join(tmpdir(), "deputy-eve-"));
  const cwd = join(root, "test/eve-approvals");
  try {
    for (const dir of ["agent", "evals"]) {
      cpSync(join(import.meta.dirname, "eve-approvals", dir), join(cwd, dir), { recursive: true });
    }
    copyFileSync("package.json", join(cwd, "package.json"));
    for (const dir of ["agent", "apps", "scripts", "node_modules"]) {
      symlinkSync(join(process.cwd(), dir), join(root, dir), "dir");
    }
    const report = join(root, "report.xml");
    const result = spawnSync(process.execPath, [
      join(root, "node_modules/eve/bin/eve.js"),
      "eval", "--strict", "--skip-report", "--junit", report, "--timeout", "15000",
    ], {
      cwd, encoding: "utf8", timeout: 45_000,
      env: {
        PATH: process.env.PATH, HOME: root, CI: "true", DO_NOT_TRACK: "1", npm_config_offline: "true",
        PUBLIC_BASE_URL: "https://fixture.invalid", DEPUTY_OWNER_TOKEN: randomUUID(),
        DEPUTY_STORE: "sqlite", DEPUTY_STORE_DIR: join(root, "store"),
      },
    });
    if (result.error) throw result.error;
    expect(result.status, result.stdout + result.stderr).toBe(0);
    const xml = readFileSync(report, "utf8");
    expect(xml).toContain('tests="2"');
    expect(xml).toContain('skipped="0"');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}, 50_000);
