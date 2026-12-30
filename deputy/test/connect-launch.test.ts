import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { expect, it } from "vitest";

// Use an instrumented local child. No real account, desktop state or listening port.
it.skipIf(process.platform === "win32")("isolates local trials and the production client from other agents and application credentials", () => {
  const root = mkdtempSync(join(tmpdir(), "deputy-launch-test-"));
  try {
    mkdirSync(join(root, "scripts"));
    mkdirSync(join(root, "t3-connect/bundle"), { recursive: true });
    copyFileSync("scripts/connect.mjs", join(root, "scripts/connect.mjs"));
    writeFileSync(join(root, "t3-connect/bundle/client.mjs"), `
      import assert from "node:assert/strict";
      import { once } from "node:events";
      import { realpathSync, statSync } from "node:fs";
      import { join } from "node:path";
      const [{ dataDir, key, local }] = await once(process, "message");
      for (const name of ["T3CODE_HOME", "T3CODE_PORT", "AI_GATEWAY_API_KEY", "OPENROUTER_API_KEY", "PORT", "DEPUTY_ENCRYPTION_KEY"]) {
        assert.equal(process.env[name], undefined);
      }
      assert.equal(realpathSync(process.env.TMPDIR), process.cwd());
      assert.equal(realpathSync(process.env.HOME), join(process.cwd(), "home"));
      assert.equal(statSync(".").mode & 0o777, 0o700);
      assert.equal(statSync(dataDir).mode & 0o777, 0o700);
      assert.equal(realpathSync(dataDir) === join(process.cwd(), "t3-connect"), local);
      assert.equal(Buffer.from(key, "base64").length, 32);
      assert.ok(!process.argv.includes(key));
      process.once("SIGTERM", () => {
        if (local) process.send("cleanup-complete", () => process.exit(0));
        else process.exit(0);
      });
      process.once("message", () => process.exit(0));
      process.send("ready");
      setInterval(() => {}, 1_000);
    `);
    execFileSync(process.execPath, ["--input-type=module", "-e", `
      import { launchConnect } from "./scripts/connect.mjs";
      import { once } from "node:events";
      import { existsSync } from "node:fs";
      import { dirname } from "node:path";
      import assert from "node:assert/strict";
      const prod = { data: process.cwd() + "/volume", masterKey: Buffer.alloc(32, 0x11) };
      const warnings = [];
      console.warn = text => warnings.push(text);
      for (const config of [undefined, prod, prod]) {
        const { ready, child } = launchConnect(config);
        const socket = await ready;
        const closed = once(child, "close");
        child.kill("SIGTERM");
        await closed;
        assert.ok(!existsSync(dirname(socket)));
      }
      assert.deepEqual(warnings, []);
      for (const cause of ["missing acknowledgement", "crash"]) {
        const { ready, child } = launchConnect();
        const socket = await ready;
        const closed = once(child, "close");
        if (cause === "crash") child.kill("SIGKILL");
        else child.send("exit-without-ack");
        await closed;
        assert.ok(!existsSync(dirname(socket)));
        assert.equal(warnings.length, 1);
        assert.match(warnings.pop(), /Revoke the temporary Deputy sign-in/);
      }
    `], {
      cwd: root, timeout: 5_000,
      env: {
        HOME: root, T3CODE_HOME: "existing", T3CODE_PORT: "1111", PORT: "1111",
        AI_GATEWAY_API_KEY: "fixture", OPENROUTER_API_KEY: "fixture", DEPUTY_ENCRYPTION_KEY: "fixture",
      },
    });
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

it.skipIf(process.platform === "win32").each(["startup", "after ready"])(
  "keeps web and Eve up when the hub stops and T3 fails at %s", async (failure) => {
    const root = mkdtempSync(join(tmpdir(), "deputy-supervisor-"));
    for (const file of [
      "scripts/connect.mjs", "scripts/hub.mjs", "scripts/start.mjs", "scripts/runtime.ts", "scripts/release.ts",
      "agent/lib/config.ts", "agent/lib/broker/ingest-auth.ts",
    ]) {
      mkdirSync(dirname(join(root, file)), { recursive: true });
      copyFileSync(file, join(root, file));
    }
    const deploymentId = "11111111-2222-3333-4444-555555555555";
    const release = failure === "startup" ? { revisionStatus: "unknown" } : {
      revisionStatus: "verified", revision: "a".repeat(40), sourceDigest: "b".repeat(64),
    };
    if (failure === "after ready") {
      writeFileSync(join(root, "scripts/release-built.json"), JSON.stringify({ ...release, extra: "private-marker" }));
    }
    for (const file of ["node_modules/eve/bin/eve.js", "node_modules/next/dist/bin/next"]) {
      mkdirSync(dirname(join(root, file)), { recursive: true });
      writeFileSync(join(root, file), `
        require("node:assert/strict").deepEqual(JSON.parse(process.env.DEPUTY_RELEASE), ${JSON.stringify(release)});
        require("node:assert/strict").notEqual(process.env.DEPUTY_T3_SOCKET, "/untrusted.sock");
        require("node:assert/strict").equal(process.env.BEEPER_ACCESS_TOKEN, undefined);
        require("node:assert/strict").equal(process.env.DEPUTY_BEEPER_SERVER_CONFIGURED, process.env.PORT === "3000" ? "1" : undefined);
        console.log("started " + process.env.PORT);
        setInterval(() => {}, 1_000);
      `);
    }
    mkdirSync(join(root, "generated"));
    writeFileSync(join(root, "generated/hub-worker.mjs"), `
      import assert from "node:assert/strict";
      import { writeFileSync } from "node:fs";
      let token = "";
      for await (const chunk of process.stdin) token += chunk;
      assert.equal(token, "beeper-fixture");
      assert.ok(!process.argv.includes(token));
      for (const name of ["BEEPER_ACCESS_TOKEN", "DEPUTY_ENCRYPTION_KEY", "DEPUTY_OWNER_TOKEN", "AI_GATEWAY_API_KEY"]) {
        assert.equal(process.env[name], undefined);
      }
      writeFileSync("worker-started", "");
      console.error("Sensitive provider output", token);
      process.exit(1);
    `);
    mkdirSync(join(root, "t3-connect/bundle"), { recursive: true });
    writeFileSync(join(root, "t3-connect/bundle/client.mjs"), failure === "startup"
      ? 'process.once("message", () => process.exit(1));'
      : 'process.once("message", () => process.send("ready", () => process.exit(1)));');
    const child = spawn(process.execPath, ["scripts/start.mjs"], {
      cwd: root, env: {
        HOME: root, PUBLIC_BASE_URL: "https://fixture.invalid", AI_GATEWAY_API_KEY: "fixture", BEEPER_ACCESS_TOKEN: "beeper-fixture",
        DEPUTY_OWNER_TOKEN: "a".repeat(43), DEPUTY_INGEST_TOKEN_MANUAL: "b".repeat(43),
        DEPUTY_ENCRYPTION_KEY: Buffer.alloc(32, 0x11).toString("base64"), DEPUTY_T3_SOCKET: "/untrusted.sock",
        RAILWAY_DEPLOYMENT_ID: deploymentId,
        DEPUTY_RELEASE: JSON.stringify({ revisionStatus: "verified", revision: "f".repeat(40), sourceDigest: "e".repeat(64) }),
      },
    });
    const closed = once(child, "close");
    let messages = "";
    child.stdout.on("data", bytes => { messages += bytes; });
    child.stderr.on("data", bytes => { messages += bytes; });
    try {
      await expect.poll(() => messages).toContain(failure === "startup" ? "T3 Connect unavailable" : "T3 Connect stopped");
      await expect.poll(() => messages).toContain("started 4274");
      await expect.poll(() => messages).toContain("started 3000");
      await expect.poll(() => messages).toContain("Message listener unavailable");
      expect(existsSync(join(root, "worker-started"))).toBe(true);
      expect(messages).not.toContain("beeper-fixture");
      expect(messages).not.toContain("private-marker");
      const markers = messages.split("\n").filter(line => line.includes("deputy.diagnostic.v1"));
      expect(markers.map(line => JSON.parse(line))).toEqual([
        { message: "deputy.diagnostic.v1", event: "startup", ...release, deploymentId },
      ]);
      expect(child.exitCode).toBeNull();
    } finally {
      child.kill("SIGTERM");
      await closed;
      rmSync(root, { force: true, recursive: true });
    }
  },
);
