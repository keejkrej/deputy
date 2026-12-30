import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { AccountError, type AccountErrorCode } from "../agent/lib/t3/account-contract.ts";
import { ACCOUNT_LOOKUP_MS } from "../agent/lib/t3/account-timeouts.ts";
import { createT3Login } from "./login.ts";

const rejects = (code: AccountErrorCode) => (error: unknown) => error instanceof AccountError && error.code === code;
const targetId = "host-A";
const endpoint = {
  httpBaseUrl: "https://prod-1234567890abcdef.t3coderelay.com",
  wsBaseUrl: "wss://prod-1234567890abcdef.t3coderelay.com/ws",
  providerKind: "t3_relay",
};
const host = { environmentId: targetId, label: "Workstation", linkedAt: "2026-10-10T00:00:00Z", endpoint };

async function fixture(t: TestContext) {
  const dataDir = mkdtempSync(join(tmpdir(), "deputy-sign-in-"));
  const events: { path: string; headers: Headers; body: string; origin: string }[] = [];
  const mock = {
    now: Date.now(), subject: "owner", error: "", userInfoDown: false, allowed: targetId, disallowDuringLookup: false,
    relayDown: false, verification: "https://accounts.t3.codes/activate", revoked: false, revokeStatus: 200,
    devices: [host, { ...host, environmentId: "host-B", label: "Other host" }],
    lookupDelay: 0, directoryTokenRejected: false, userInfoStatus: 200,
  };

  const fetchFn: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const { pathname: path, origin } = new URL(request.url);
    const body = await request.text();
    events.push({ path, headers: request.headers, body, origin });
    assert.equal(request.redirect, "error");
    assert.equal(origin, path === "/v1/environments" ? "https://relay.t3.codes" : "https://clerk.t3.codes");
    if (path === "/v1/environments" && mock.directoryTokenRejected) {
      mock.directoryTokenRejected = false;
      return Response.json({
        _tag: "RelayAuthInvalidError", code: "auth_invalid", reason: "invalid_bearer", traceId: "private-provider-trace",
      }, { status: 401 });
    }
    switch (path) {
      case "/oauth/device_authorization":
        return Response.json({
          device_code: "private-challenge", user_code: "ABCD-EFGH", expires_in: 120, interval: 5,
          verification_uri: mock.verification, verification_uri_complete: "https://elsewhere.invalid/?secret",
        });
      case "/oauth/token": {
        if (mock.error === "transport") throw new Error("never surface the private challenge");
        if (mock.error) return Response.json({ error: mock.error }, { status: 400 });
        const refreshed = body.includes("grant_type=refresh_token");
        return Response.json({
          access_token: refreshed ? "access-rotated" : "access-initial",
          refresh_token: refreshed ? "refresh-rotated" : "refresh-initial", expires_in: 600, token_type: "Bearer",
        });
      }
      case "/oauth/userinfo":
        if (mock.userInfoDown) return Response.json({}, { status: 503 });
        if (mock.userInfoStatus !== 200) return Response.json({}, { status: mock.userInfoStatus });
        return Response.json({ sub: mock.subject });
      case "/oauth/token/revoke":
        mock.revoked = mock.revokeStatus === 200;
        return new Response(null, { status: mock.revokeStatus });
      case "/v1/environments":
        mock.now += mock.lookupDelay;
        if (mock.disallowDuringLookup) mock.allowed = "";
        if (mock.relayDown) return Response.json({}, { status: 503 });
        return Response.json({ environments: mock.devices });
      default:
        throw new Error("Unexpected route");
    }
  };
  const options = {
    dataDir, encryptionKey: randomBytes(32), now: () => mock.now,
    clerkPublishableKey: "pk_test_" + btoa("clerk.t3.codes$"), cliOAuthClientId: "test-client",
    relayUrl: "https://relay.t3.codes", fetchFn, allowEnvironment: (id: string) => id === mock.allowed,
  };
  const login = await createT3Login(options);
  const { handlers } = login;
  t.after(async () => {
    await login.close().catch(() => undefined);
    rmSync(dataDir, { recursive: true, force: true });
  });
  const signIn = async () => {
    const pending = await handlers.start({});
    assert.equal(pending.state, "pending");
    mock.now += 5000;
    const state = await handlers.poll({});
    assert.equal(state.state, "signedIn");
    return { state, target: { accountId: state.accountId, environmentId: targetId } };
  };
  return { login, handlers, options, mock, signIn, events };
}

test("single pending grant, provider cadence, backoff, cancellation, expiration and denial", async t => {
  const { handlers, mock, events, options } = await fixture(t);
  assert.equal(events.length, 0);
  const [a, b] = await Promise.all([handlers.start({}), handlers.start({})]);
  assert.deepEqual(a, b);
  assert.equal(events.length, 1);
  assert.equal(JSON.stringify(a).includes("private-challenge"), false);
  assert.equal(JSON.stringify(a).includes("elsewhere"), false);
  assert.deepEqual(readdirSync(options.dataDir), []);
  await handlers.poll({});
  assert.equal(events.length, 1);
  for (const [error, interval] of [["authorization_pending", 5], ["slow_down", 10], ["transport", 15]] as const) {
    mock.error = error;
    mock.now += 10_000;
    const state = await handlers.poll({});
    assert.equal(state.state, "pending");
    assert.equal(state.pollAfterSeconds, interval);
  }
  assert.deepEqual(await handlers.cancel({}), { state: "signedOut" });
  mock.error = "access_denied";
  await handlers.start({});
  mock.now += 5000;
  await assert.rejects(handlers.poll({}), rejects("denied"));
  assert.deepEqual(await handlers.status({}), { state: "signedOut" });
  await handlers.start({});
  mock.now += 120_000;
  await assert.rejects(handlers.poll({}), rejects("expired"));
  mock.verification = "https://clerk.t3.codes@elsewhere.invalid/activate";
  await assert.rejects(handlers.start({}), rejects("denied"));
});

test("passive account discovery, encrypted restart and logout limited to our grant", { skip: process.platform === "win32" }, async t => {
  const { signIn, login, handlers, options, events, mock } = await fixture(t);
  const { state, target } = await signIn();
  assert.deepEqual(state.hosts.map(h => h.online), [null, null]);
  assert.deepEqual(events.map(e => e.path), [
    "/oauth/device_authorization", "/oauth/token", "/oauth/userinfo", "/v1/environments",
  ]);
  assert.equal(events.at(-1)?.headers.get("authorization"), "Bearer access-initial");
  assert.doesNotMatch(JSON.stringify(state), /owner|access-initial|t3coderelay|refresh-initial/);
  const file = join(options.dataDir, "credentials.v1");
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(statSync(options.dataDir).mode & 0o777, 0o700);
  assert.doesNotMatch(readFileSync(file, "utf8"), /refresh-initial|access-initial|PRIVATE KEY/);
  await handlers.devices({});
  assert.equal(events.at(-1)?.path, "/v1/environments");
  await assert.rejects(handlers.disconnect({ accountId: "wrong" }), rejects("account_changed"));
  await assert.rejects(handlers.resolveMcpTarget({ ...target, environmentId: "host-B" }), rejects("denied"));
  assert.equal(events.length, 5);
  await login.close();
  assert.equal(mock.revoked, false);
  await assert.rejects(createT3Login({ ...options, encryptionKey: randomBytes(32) }), rejects("unavailable"));
  const restored = await createT3Login(options);
  assert.equal(events.length, 5);
  assert.deepEqual(await restored.handlers.status({}), state);
  assert.deepEqual(await restored.handlers.disconnect({ accountId: state.accountId }), { state: "signedOut" });
  assert.equal(events.at(-1)?.path, "/oauth/token/revoke");
  assert.equal(new URLSearchParams(events.at(-1)?.body).get("token"), "refresh-initial");
  assert.deepEqual(readdirSync(options.dataDir), []);
  await restored.close();
});

for (const outage of ["userInfoDown", "relayDown"] as const) {
  test("local shutdown revokes a redeemed grant without another discovery request during " + outage, async t => {
    const { login, handlers, mock, events, options } = await fixture(t);
    await handlers.start({});
    mock.now += 5000;
    mock[outage] = true;
    await assert.rejects(handlers.poll({}), rejects("unavailable"));
    const before = events.length;
    await login.close({ revoke: true });
    assert.deepEqual(events.slice(before).map(e => e.path), ["/oauth/token/revoke"]);
    assert.equal(new URLSearchParams(events.at(-1)?.body).get("token"), "refresh-initial");
    assert.deepEqual(readdirSync(options.dataDir), []);
  });
}

test("an unreadable T3 grant stays untouched without attempting account access", async t => {
  const { login, options, events } = await fixture(t);
  await login.close();
  const file = join(options.dataDir, "credentials.v1");
  writeFileSync(file, "unreadable-fixture", { mode: 0o600 });
  await assert.rejects(createT3Login(options), rejects("unavailable"));
  assert.equal(readFileSync(file, "utf8"), "unreadable-fixture");
  assert.deepEqual(events, []);
});

for (const status of [202, 503]) {
  test("issuer HTTP " + status + " leaves revocation and trial cleanup unconfirmed after local sign-out", async t => {
    const { login, handlers, mock, signIn, options, events } = await fixture(t);
    const { state } = await signIn();
    mock.revokeStatus = status;
    const warning = { state: "signedOut", accountRevocationPending: true };
    assert.deepEqual(await handlers.disconnect({ accountId: state.accountId }), warning);
    assert.deepEqual(await handlers.status({}), warning);
    assert.deepEqual(await handlers.disconnect({ accountId: state.accountId }), warning);
    assert.equal(events.filter(e => e.path === "/oauth/token/revoke").length, 1);
    assert.deepEqual(readdirSync(options.dataDir), []);
    mock.revokeStatus = 200;
    await signIn();
    assert.deepEqual(await handlers.disconnect({ accountId: state.accountId }), { state: "signedOut" });
    await assert.rejects(login.close({ revoke: true }), rejects("unavailable"));
  });
}

for (const status of [401, 403]) {
  test("userinfo " + status + " revokes only the initial grant and records unsuccessful cleanup", async t => {
    const { login, handlers, mock, events, options } = await fixture(t);
    mock.userInfoStatus = status;
    mock.revokeStatus = status === 403 ? 503 : 200;
    await handlers.start({});
    mock.now += 5000;
    await assert.rejects(handlers.poll({}), rejects("expired"));
    assert.deepEqual(await handlers.status({}), mock.revokeStatus !== 200
      ? { state: "signedOut", accountRevocationPending: true } : { state: "signedOut" });
    assert.deepEqual(readdirSync(options.dataDir), []);
    if (mock.revokeStatus !== 200) await assert.rejects(login.close({ revoke: true }), rejects("unavailable"));
    else await login.close({ revoke: true });
    const calls = events.filter(e => e.path === "/oauth/token/revoke");
    assert.equal(calls.length, 1);
    assert.equal(new URLSearchParams(calls[0]!.body).get("token"), "refresh-initial");
    assert.ok(!events.some(e => e.path === "/v1/environments"));
  });
}

test("a rejected refresh can revoke the last grant verified for this client", async t => {
  const { handlers, login, mock, events, signIn } = await fixture(t);
  await signIn();
  mock.now += 590_000;
  mock.error = "invalid_grant";
  await assert.rejects(handlers.devices({}), rejects("expired"));
  await login.close({ revoke: true });
  assert.equal(events.at(-1)?.path, "/oauth/token/revoke");
  assert.equal(new URLSearchParams(events.at(-1)?.body).get("token"), "refresh-initial");
});

test("shutdown never revokes a rotated grant whose account cannot be confirmed", async t => {
  const { handlers, login, mock, events, signIn } = await fixture(t);
  await signIn();
  mock.now += 590_000;
  mock.userInfoStatus = 401;
  await assert.rejects(handlers.devices({}), rejects("expired"));
  await assert.rejects(login.close({ revoke: true }), rejects("unavailable"));
  assert.ok(!events.some(e => e.path === "/oauth/token/revoke"));
});

test("rotating grants survive userinfo outage, serialize refresh and reject a changed account", async t => {
  const { handlers, login, mock, events, signIn } = await fixture(t);
  await signIn();
  mock.now += 590_000;
  mock.userInfoDown = true;
  await assert.rejects(handlers.devices({}), rejects("unavailable"));
  mock.userInfoDown = false;
  await Promise.all([handlers.devices({}), handlers.devices({})]);
  assert.equal(events.filter(e => e.body.includes("grant_type=refresh_token")).length, 1);
  assert.equal(events.at(-1)?.headers.get("authorization"), "Bearer access-rotated");
  mock.now += 590_000;
  mock.subject = "another-account";
  await assert.rejects(handlers.devices({}), rejects("account_changed"));
  assert.deepEqual(await handlers.status({}), { state: "signedOut", accountRevocationPending: true });
  await assert.rejects(login.close({ revoke: true }), rejects("unavailable"));
  assert.ok(!events.some(e => e.path === "/oauth/token/revoke"));
  assert.equal(mock.revoked, false);
});

test("a typed directory rejection refreshes the account grant without probing a host", async t => {
  const { signIn, handlers, events, mock } = await fixture(t);
  const { state } = await signIn();
  mock.directoryTokenRejected = true;
  assert.deepEqual(await handlers.devices({}), state);
  assert.equal(events.filter(e => e.body.includes("grant_type=refresh_token")).length, 1);
  assert.equal(events.at(-1)?.headers.get("authorization"), "Bearer access-rotated");
});

test("only a fresh directory can resolve a selected MCP endpoint, without contacting it", async t => {
  const { signIn, handlers, events, mock } = await fixture(t);
  const { state, target } = await signIn();
  assert.equal(state.hosts[0]?.linkedAt, host.linkedAt);
  assert.equal(state.hosts[0]?.access, "unknown");
  const count = events.length;
  await assert.rejects(handlers.resolveMcpTarget({ ...target, accountId: "different" }), rejects("account_changed"));
  await assert.rejects(handlers.resolveMcpTarget({ ...target, environmentId: "host-B" }), rejects("denied"));
  assert.equal(events.length, count);
  assert.deepEqual(await handlers.resolveMcpTarget(target), {
    mcpUrl: endpoint.httpBaseUrl + "/mcp", linkedAt: host.linkedAt,
  });
  const linkedAt = "2026-10-11T00:00:00Z";
  const address = "prod-fedcba0987654321.t3coderelay.com";
  mock.devices = [{ ...host, linkedAt, endpoint: {
    httpBaseUrl: "https://" + address + "/", wsBaseUrl: "wss://" + address + "/ws", providerKind: "cloudflare_tunnel",
  } }];
  assert.deepEqual(await handlers.resolveMcpTarget(target), { mcpUrl: "https://" + address + "/mcp", linkedAt });
  mock.relayDown = true;
  await assert.rejects(handlers.resolveMcpTarget(target), rejects("unavailable"));
  mock.relayDown = false;
  mock.devices = [];
  await assert.rejects(handlers.resolveMcpTarget(target), rejects("not_found"));
  assert.deepEqual(events.slice(count).map(e => e.path), Array(4).fill("/v1/environments"));
  assert.deepEqual(await handlers.status({}), { ...state, hosts: [] });
});

test("expired lookups and a changing local allowlist never disclose a target", async t => {
  const { signIn, handlers, events, mock } = await fixture(t);
  const { target } = await signIn();
  mock.lookupDelay = ACCOUNT_LOOKUP_MS;
  const before = events.length;
  await Promise.all([
    assert.rejects(handlers.resolveMcpTarget(target), rejects("timeout")),
    assert.rejects(handlers.resolveMcpTarget(target), rejects("timeout")),
  ]);
  assert.equal(events.length, before + 1);
  mock.lookupDelay = 0;
  mock.disallowDuringLookup = true;
  await assert.rejects(handlers.resolveMcpTarget(target), rejects("denied"));
  assert.equal(events.length, before + 2);
});

test("reject duplicate device IDs and unsafe or mismatched managed addresses", async t => {
  const { signIn, handlers, mock, events, options } = await fixture(t);
  const { target } = await signIn();
  await assert.rejects(createT3Login({ ...options, relayUrl: "https://elsewhere.invalid" }), rejects("unavailable"));
  for (const invalid of [
    { providerKind: "manual" },
    { httpBaseUrl: "https://elsewhere.invalid" },
    { wsBaseUrl: "wss://prod-9999999999999999.t3coderelay.com/ws" },
    { httpBaseUrl: endpoint.httpBaseUrl + "/other" },
    { httpBaseUrl: endpoint.httpBaseUrl + ":1234" },
    { httpBaseUrl: endpoint.httpBaseUrl + "?account=wrong" },
    { httpBaseUrl: endpoint.httpBaseUrl.replace("https://", "https://owner@") },
    { httpBaseUrl: endpoint.httpBaseUrl.replace("https://", "http://") },
    { wsBaseUrl: endpoint.wsBaseUrl + "#fragment" },
  ]) {
    mock.devices = [{ ...host, endpoint: { ...endpoint, ...invalid } }];
    await assert.rejects(handlers.resolveMcpTarget(target), rejects("not_found"));
  }
  mock.devices = [host, host];
  await assert.rejects(handlers.resolveMcpTarget(target), rejects("denied"));
  assert.ok(events.every(e => e.origin === "https://clerk.t3.codes" ||
    e.origin === "https://relay.t3.codes" && e.path === "/v1/environments"));
});
