import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { hubLocalConfig } from "../scripts/hub-local";
import { takeHubEnvironment } from "../scripts/runtime";

let project: string;
beforeEach(() => { project = mkdtempSync(join(tmpdir(), "deputy-local-")); });
afterEach(() => { rmSync(project, { recursive: true, force: true }); });

describe("local message hub profile", () => {
  it("uses a private development directory and reuses the same key until explicitly removed", () => {
    const config = hubLocalConfig({}, project);
    const dir = join(project, ".eve", "hub-local");
    expect(config.PUBLIC_BASE_URL).toBe("http://127.0.0.1:3000");
    expect(config.DEPUTY_STORE_DIR).toBe(dir);
    expect(Buffer.from(config.DEPUTY_ENCRYPTION_KEY, "base64")).toHaveLength(32);
    if (process.getuid) {
      expect(statSync(dir).mode & 0o777).toBe(0o700);
      expect(statSync(join(dir, "local.key")).mode & 0o777).toBe(0o600);
    }
    writeFileSync(join(dir, "deputy.db"), "fixture");
    expect(hubLocalConfig({}, project).DEPUTY_ENCRYPTION_KEY === config.DEPUTY_ENCRYPTION_KEY).toBe(true);
    rmSync(join(dir, "local.key"));
    expect(() => hubLocalConfig({}, project)).toThrow("Missing local hub key");
  });

  it("accepts only paired overrides, absolute SQLite locations and loopback HTTP", () => {
    const key = randomBytes(32).toString("base64");
    const override = { DEPUTY_STORE_DIR: project, DEPUTY_ENCRYPTION_KEY: key };
    const config = hubLocalConfig({ ...override, PUBLIC_BASE_URL: "http://localhost:4100" });
    expect(config.PORT).toBe("4100");
    expect(config.DEPUTY_STORE_DIR).toBe(project);
    expect(config.DEPUTY_ENCRYPTION_KEY === key).toBe(true);
    expect(statSync(join(project, "local.key"), { throwIfNoEntry: false })).toBeUndefined();
    for (const env of [
      { DEPUTY_STORE_DIR: project }, { DEPUTY_ENCRYPTION_KEY: key }, { ...override, DEPUTY_STORE_DIR: "./local" },
      { ...override, DEPUTY_STORE: "blob" }, { ...override, DEPUTY_ENCRYPTION_KEY: "bad" },
    ]) expect(() => hubLocalConfig(env, project)).toThrow();
    for (const base of ["http://0.0.0.0", "http://other.example", "http://127.0.0.1:4274", "http://user@localhost"]) {
      expect(() => hubLocalConfig({ PUBLIC_BASE_URL: base }, project)).toThrow("loopback");
    }
  });

  it.skipIf(!process.getuid)("refuses exposed keys and symlinked data", () => {
    const dir = hubLocalConfig({}, project).DEPUTY_STORE_DIR;
    chmodSync(join(dir, "local.key"), 0o644);
    expect(() => hubLocalConfig({}, project)).toThrow("private");
    rmSync(dir, { recursive: true });
    symlinkSync(project, dir);
    expect(() => hubLocalConfig({}, project)).toThrow("private");
  });

  it("isolates direct API credentials from the web, agent and command environments", () => {
    const env = {
      NODE_ENV: "production", DEPUTY_BEEPER_LOCAL: "1", DEPUTY_STORE_DIR: project, DEPUTY_ENCRYPTION_KEY: "private-key",
      DEPUTY_SESSION_SECRET: "private-session", AI_GATEWAY_API_KEY: "private-model",
      DEPUTY_HUB_MATCH_PRIORITY_CHATS: "first,second",
      BEEPER_ACCESS_TOKEN: "private-token", BEEPER_BASE_URL: "http://127.0.0.1:23373",
      BEEPER_CLI_CONFIG_DIR: "/unused", PATH: "/cli", HOME: project,
    };
    const { worker, token } = takeHubEnvironment(env);
    expect(token).toBe("private-token");
    expect(worker).toEqual({
      NODE_ENV: "production", DEPUTY_STORE_DIR: project, DEPUTY_STORE: "sqlite", BEEPER_BASE_URL: "http://127.0.0.1:23373",
      DEPUTY_HUB_MATCH_PRIORITY_CHATS: "first,second",
    });
    expect(JSON.stringify(env)).not.toContain("private-token");
    expect(worker.DEPUTY_BEEPER_LOCAL).toBeUndefined();
    expect(env).not.toHaveProperty("BEEPER_CLI_CONFIG_DIR");
    expect(env.DEPUTY_SESSION_SECRET).toBe("private-session");
  });

  it("uses the private CLI profile only in local mode, respecting explicit settings", () => {
    const profile = join(project, ".local", "share", "deputy", "beeper");
    mkdirSync(join(profile, "bin"), { recursive: true });
    mkdirSync(join(profile, "config"));
    writeFileSync(join(profile, "bin", "beeper"), "fixture");
    const env = { HOME: project, PATH: "/test", DEPUTY_STORE_DIR: project };
    const { worker } = takeHubEnvironment({ ...env }, true);
    expect(worker.HOME).toBe(join(profile, "home"));
    expect(worker.PATH?.split(delimiter)[0]).toBe(join(profile, "bin"));
    expect(worker.BEEPER_CLI_CONFIG_DIR).toBe(join(profile, "config"));
    expect(takeHubEnvironment({ ...env }).worker.BEEPER_CLI_CONFIG_DIR).toBeUndefined();
    const explicit = takeHubEnvironment({ ...env, BEEPER_CLI_CONFIG_DIR: project, DEPUTY_BEEPER_TARGET: "dev" }, true);
    expect(explicit.worker).toMatchObject({ BEEPER_CLI_CONFIG_DIR: project, DEPUTY_BEEPER_TARGET: "dev", PATH: "/test" });
  });
});
