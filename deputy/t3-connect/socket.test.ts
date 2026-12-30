import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { request } from "node:http";
import { join } from "node:path";
import { test } from "node:test";

import { AccountError, type AccountHandlers } from "../agent/lib/t3/account-contract.ts";
import { listen } from "./socket.ts";

function post(socketPath: string, operation: string, body: unknown) {
  return new Promise<{ status: number; data: unknown }>((resolve, reject) => {
    const payload = JSON.stringify(body);
    const req = request({
      socketPath, path: "/" + operation, agent: false, method: "POST",
      headers: { "content-type": "application/json", "content-length": Buffer.byteLength(payload) },
    }, (response) => {
      let raw = "";
      response.setEncoding("utf8");
      response.on("data", (chunk: string) => { raw += chunk; });
      response.on("end", () => resolve({ status: response.statusCode!, data: JSON.parse(raw) }));
      response.on("error", reject);
    });
    req.on("error", reject);
    req.end(payload);
  });
}

test("private socket validates operations and strips provider secrets and messages", { skip: process.platform === "win32" }, async () => {
  const temp = mkdtempSync("/tmp/deputy-socket-test-");
  const path = join(temp, "client.sock");
  const calls: string[] = [];
  const endpoint = { mcpUrl: "https://prod-1234567890abcdef.t3coderelay.com/mcp", linkedAt: "2026-10-10T00:00:00Z" };
  const handlers = {
    status: async () => { calls.push("status"); return { state: "signedOut", provider: "private" }; },
    start: async () => { throw new Error("private provider error"); },
    poll: async () => { throw new AccountError("rate_limited", 30); },
    devices: async () => ({ state: "pending", unexpected: "private" }),
    disconnect: async () => ({ state: "signedOut", accountRevocationPending: true, revocationPending: true, token: "private" }),
    resolveMcpTarget: async () => { calls.push("target"); return { ...endpoint, credential: "private" }; },
  } as unknown as AccountHandlers;
  const server = await listen(path, handlers);
  const target = { accountId: "user_test", environmentId: "host_test" };
  try {
    assert.equal(statSync(path).mode & 0o777, 0o600);
    assert.deepEqual(await post(path, "status", {}), { status: 200, data: { state: "signedOut" } });
    assert.deepEqual(await post(path, "disconnect", { accountId: target.accountId }), {
      status: 200, data: { state: "signedOut", accountRevocationPending: true },
    });
    assert.deepEqual(await post(path, "resolveMcpTarget", target), { status: 200, data: endpoint });
    for (const op of ["unknown", "constructor", "__proto__", "refresh", "connect", "projects", "launch", "send", "list", "read"]) {
      assert.deepEqual(await post(path, op, {}), { status: 400, data: { code: "invalid_request" } });
    }
    for (const payload of [{ ...target, runtimeMode: "full-access" }, { ...target, environmentId: "https://example.test" },
      { ...target, message: "a".repeat(105_000) }]) {
      assert.deepEqual(await post(path, "resolveMcpTarget", payload), { status: 400, data: { code: "invalid_request" } });
    }
    for (const op of ["start", "devices"]) {
      assert.deepEqual(await post(path, op, {}), { status: 503, data: { code: "unavailable" } });
    }
    assert.deepEqual(await post(path, "poll", {}), { status: 429, data: { code: "rate_limited", retryAfterSeconds: 30 } });
    assert.deepEqual(calls, ["status", "target"]);
  } finally {
    server.close();
    await once(server, "close");
    rmSync(temp, { recursive: true, force: true });
  }
});
