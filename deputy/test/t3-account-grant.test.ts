import { randomBytes, randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import t3 from "../agent/channels/t3";
import { encryptSecret, sha256 } from "../agent/lib/crypto";
import { savePendingState, stateKey } from "../agent/lib/oauth/common";
import * as stores from "../agent/lib/store";
import { accountRequest, accountSummaries } from "../agent/lib/t3/account";
import { AccountError, type AccountRuntimeMode } from "../agent/lib/t3/account-contract";
import {
  completeHostGrant, forgetAccountGrants, hostAccess, pruneAccountGrants, requireHostGrant, startHostGrant, withHost,
} from "../agent/lib/t3/account-grant";
import { resolveMcpTarget } from "../agent/lib/t3/account-socket";
import { listMachines } from "../agent/lib/t3/machines";
import { prepareT3Authorization } from "../agent/lib/t3/oauth";
import { ownerAuth, ownerCookie, ownerSessionBinding } from "../apps/web/lib/owner";
import { tempStore } from "./helpers";

vi.mock("../agent/lib/t3/account-socket", () => ({ resolveMcpTarget: vi.fn() }));

const origin = "https://prod-0123456789abcdef.t3coderelay.com";
const redirectUri = "http://127.0.0.1:48923/eve/v1/t3/callback";
const device = { accountId: "owner", environmentId: "env-1", linkedAt: "2026-10-15T00:00:00.000Z" };
const target = { ...device, mcpUrl: origin + "/mcp" };
const fullScope = "settings:write orchestration:operate source-control:write orchestration:read";
const full = { runtimeMode: "full-access" as const, grantId: null };
const resolved = vi.mocked(resolveMcpTarget);

function fixture() {
  const store = tempStore();
  const options = { store, redirectUri, ownerSession: "bound-browser" };
  const host = {
    scope: "orchestration:read orchestration:operate",
    capabilities: {
      parentThreadId: null, runtimeMode: "approval-required", interactionMode: "default", providers: [],
    } as Record<string, unknown>,
    environmentId: target.environmentId,
    expiresIn: 2_592_000,
    metadata: {},
    structured: true,
    unauthorized: false,
    revokeStatus: 200,
    onToken: () => {},
    onRead: async () => {},
  };
  const exchanged: URLSearchParams[] = [];
  const revoked: string[] = [];
  const calls: { name: string; arguments: object }[] = [];
  const headers: Headers[] = [];
  const fetchFn: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    if (url.origin !== origin || init?.redirect !== "error") throw new Error("Unpinned transport");
    switch (url.pathname) {
      case "/.well-known/oauth-protected-resource/mcp":
        return Response.json({ resource: target.mcpUrl, authorization_servers: [origin] });
      case "/.well-known/oauth-authorization-server":
        return Response.json({
          issuer: origin, response_types_supported: ["code"], grant_types_supported: ["authorization_code"],
          authorization_endpoint: origin + "/oauth/mcp/authorize", registration_endpoint: origin + "/oauth/mcp/register",
          token_endpoint: origin + "/oauth/mcp/token", code_challenge_methods_supported: ["S256"], ...host.metadata,
        });
      case "/oauth/mcp/register":
        return Response.json({ client_id: "deputy-public", ...JSON.parse(String(init.body)) }, { status: 201 });
      case "/oauth/mcp/token":
        exchanged.push(new URLSearchParams(String(init.body)));
        host.onToken();
        return Response.json({
          token_type: "Bearer", access_token: "mock-credential-" + exchanged.length, expires_in: host.expiresIn, scope: host.scope,
        });
      case "/oauth/mcp/revoke":
        if (init.method !== "POST" || !init.signal) throw new Error("Unbounded revocation");
        revoked.push(new URLSearchParams(String(init.body)).get("token")!);
        return new Response(null, { status: host.revokeStatus });
      case "/mcp": {
        headers.push(new Headers(init.headers));
        if (host.unauthorized) return new Response("", { status: 401 });
        if (init.method === "GET") return new Response(null, { status: 405 });
        const { method, id, params } = JSON.parse(String(init.body));
        if (method === "notifications/initialized") return new Response(null, { status: 202 });
        if (method === "initialize") return Response.json({ jsonrpc: "2.0", id, result: {
          protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "test-t3", version: "1" },
        } });
        if (method !== "tools/call") throw new Error("Unexpected RPC");
        calls.push(params);
        if (params.name === "orchestrator_capabilities") {
          return Response.json({ jsonrpc: "2.0", id, result: { content: [], structuredContent: host.capabilities } });
        }
        if (params.name === "t3_thread_list") {
          const structuredContent = { threads: [], nextCursor: null, total: 0, projectId: null };
          return Response.json({ jsonrpc: "2.0", id, result: { content: [], structuredContent } });
        }
        await host.onRead();
        return Response.json({ jsonrpc: "2.0", id, result: {
          content: [{ type: "text", text: JSON.stringify({ environmentId: device.environmentId }) }],
          ...(host.structured ? { structuredContent: { environmentId: host.environmentId } } : {}),
        } });
      }
      default: return new Response(null, { status: 404 });
    }
  };
  vi.stubGlobal("fetch", fetchFn);

  async function start(selection: { runtimeMode?: AccountRuntimeMode; grantId?: string | null } = {}) {
    const { authorizeUrl } = await startHostGrant(device, { ...options, ...selection });
    const url = new URL(authorizeUrl);
    expect(url.origin + url.pathname).toBe(origin + "/oauth/mcp/authorize");
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("redirect_uri")).toBe(redirectUri);
    expect(url.searchParams.get("resource")).toBe(target.mcpUrl);
    return new URLSearchParams({ state: url.searchParams.get("state")!, iss: origin, code: "authorized" });
  }
  return { store, options, start, host, exchanged, revoked, calls, headers };
}

beforeEach(() => {
  vi.stubEnv("DEPUTY_ENCRYPTION_KEY", randomBytes(32).toString("base64"));
  resolved.mockReset().mockResolvedValue(target);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("T3 account device OAuth", () => {
  it.each(["approval-required", "full-access"] as const)("binds the %s callback to its owner session", async (runtimeMode) => {
    const { store, exchanged, host } = fixture();
    if (runtimeMode === "full-access") {
      host.scope = fullScope;
      host.capabilities.runtimeMode = runtimeMode;
    }
    const base = "https://deputy.example";
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("PUBLIC_BASE_URL", base);
    vi.stubEnv("DEPUTY_RAILWAY_CLIENT_ID", "client");
    vi.stubEnv("DEPUTY_OWNER_RAILWAY_USER_ID", "owner");
    vi.stubEnv("DEPUTY_SESSION_SECRET", randomBytes(32).toString("base64url"));
    vi.spyOn(stores, "getStore").mockReturnValue(store);
    const cookie = ownerCookie(ownerAuth()!).split(";")[0];
    const ownerSession = ownerSessionBinding(new Headers({ cookie }));
    const { authorizeUrl } = await startHostGrant(device, { store, ownerSession, runtimeMode, grantId: null });
    const authorize = new URL(authorizeUrl);
    expect(authorize.searchParams.size).toBe(7);
    const params = new URLSearchParams({ state: authorize.searchParams.get("state")!, iss: origin, code: "authorization-code" });
    const url = base + "/eve/v1/t3/callback?" + params;
    const route = (t3 as unknown as { routes: { handler: (request: Request) => Promise<Response> }[] }).routes[0];
    const unauthed = await route.handler(new Request(url));
    expect(unauthed.headers.get("location")).toBe("/dashboard?notice=t3-auth-expired#t3");
    expect(exchanged).toHaveLength(0);
    const response = await route.handler(new Request(url, { headers: { cookie } }));
    expect(response.status).toBe(303);
    const notice = runtimeMode === "full-access" ? "t3-authorized-full" : "t3-authorized";
    expect(response.headers.get("location")).toBe("/dashboard?notice=" + notice + "#t3");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    expect(exchanged).toHaveLength(1);
    expect((await hostAccess(store, device)).access).toBe("approved");
  });

  it("uses single-use PKCE and a sealed grant on the exact host with a supervised transport", async () => {
    const { start, store, options, exchanged, calls, headers } = fixture();
    const params = await start();
    expect(await hostAccess(store, device)).toEqual({ access: "pending" });
    const results = await Promise.allSettled([completeHostGrant(params, options), completeHostGrant(params, options)]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(exchanged).toHaveLength(1);
    expect(exchanged[0].get("code_verifier")).toMatch(/^[a-zA-Z0-9._~-]{43,128}$/);
    const grant = await requireHostGrant(store, target);
    expect(grant.tokenEnc).not.toContain("mock-credential");
    expect(await hostAccess(store, device)).toEqual({
      access: "approved", grantExpiresAt: grant.expiresAt, runtimeMode: "approval-required", grantId: grant.grantId,
    });
    expect(await listMachines(store)).toEqual([]);
    const run = vi.fn(async (_client, id) => id);
    expect(await withHost(store, target, run)).toBe(grant.grantId);
    expect(calls).toEqual([
      { name: "t3_environment_read", arguments: {} }, { name: "orchestrator_capabilities", arguments: {} },
      { name: "t3_environment_read", arguments: {} },
    ]);
    expect(headers.every((h) => h.get("authorization") === "Bearer mock-credential-1" &&
      h.get("t3-mode-limit") === "approval-required/default")).toBe(true);
    expect(await forgetAccountGrants(store, device.accountId)).toEqual({ revoked: true, revokedCount: 1, revocationPending: false });
    expect(await forgetAccountGrants(store, device.accountId)).toEqual({ revoked: false, revokedCount: 0, revocationPending: false });
    expect(await hostAccess(store, device)).toEqual({ access: "unknown" });
  });

  it("binds Full to one device, browser and grant, and narrows requests without an explicit mode", async () => {
    const { start, store, host, options, headers } = fixture();
    host.scope = fullScope;
    host.capabilities.runtimeMode = "full-access";
    const approved = await completeHostGrant(await start(full), options);
    expect(approved.runtimeMode).toBe("full-access");
    const active = await hostAccess(store, device);
    const grantId = active.grantId!;
    expect(active).toEqual({ access: "approved", grantId, grantExpiresAt: approved.expiresAt, runtimeMode: "full-access" });
    expect(await hostAccess(store, { ...device, environmentId: "env-2" })).toEqual({ access: "unknown" });
    expect(await hostAccess(store, { ...device, linkedAt: "2026-10-25T00:00:00.000Z" })).toEqual({ access: "unknown" });
    const summaries = accountSummaries({
      state: "signedIn", accountId: device.accountId,
      hosts: [{ ...active, id: device.environmentId, linkedAt: device.linkedAt, online: null, name: "Desktop" }],
    });
    expect(summaries[0].accessLevel).toBe("full-access");
    expect(JSON.stringify(summaries)).not.toContain(grantId);
    const run = vi.fn(async (_client, _grantId, mode) => mode);
    await expect(withHost(store, target, run, undefined, { runtimeMode: "full-access" }))
      .rejects.toMatchObject({ code: "approval_required" });
    await expect(withHost(store, target, run, undefined, { ...full, grantId: randomUUID() }))
      .rejects.toMatchObject({ code: "conflict" });
    expect(run).not.toHaveBeenCalled();
    expect(await withHost(store, target, run, undefined, { ...full, grantId })).toBe("full-access");
    expect(headers.every((h) => h.get("t3-mode-limit") === "full-access/default")).toBe(true);
    headers.length = 0;
    expect(await withHost(store, target, run)).toBe("approval-required");
    expect(headers.every((h) => h.get("t3-mode-limit") === "approval-required/default")).toBe(true);
  });

  it("refuses an anonymous or stale Full authorization before starting PKCE", async () => {
    const { start, options, store, exchanged } = fixture();
    await expect(startHostGrant(device, { ...options, ...full, ownerSession: undefined })).rejects.toMatchObject({ code: "denied" });
    await expect(start({ runtimeMode: "full-access" })).rejects.toMatchObject({ code: "denied" });
    await expect(start({ ...full, grantId: randomUUID() })).rejects.toMatchObject({ code: "conflict" });
    expect(await store.list("t3-account-states/")).toEqual([]);
    await expect(completeHostGrant(await start(full), { ...options, ownerSession: "different-browser" }))
      .rejects.toMatchObject({ code: "denied" });
    expect(exchanged).toEqual([]);
  });

  it.each([
    { scope: "orchestration:read orchestration:operate" },
    { scope: "orchestration:read orchestration:operate settings:write" },
    { scope: fullScope + " settings:write" },
    { scope: fullScope + " extra" },
    { capabilities: { parentThreadId: null, runtimeMode: "approval-required", interactionMode: "default" } },
    { capabilities: { parentThreadId: "thread", runtimeMode: "full-access", interactionMode: "default" } },
    { capabilities: { parentThreadId: null, runtimeMode: "full-access", interactionMode: "plan" } },
    { capabilities: { parentThreadId: null, interactionMode: "default" } },
  ])("rejects mismatched Full consent or policy, revoking only the replacement %j", async (change) => {
    const { start, options, store, host, revoked } = fixture();
    await completeHostGrant(await start(), options);
    const prior = await hostAccess(store, device);
    await expect(start(full)).rejects.toMatchObject({ code: "conflict" });
    const renewal = await start({ ...full, grantId: prior.grantId });
    host.scope = fullScope;
    host.capabilities.runtimeMode = "full-access";
    Object.assign(host, change);
    await expect(completeHostGrant(renewal, options)).rejects.toMatchObject({ code: "mode_unavailable" });
    expect(await hostAccess(store, device)).toEqual(prior);
    expect(revoked).toEqual(["mock-credential-2"]);
  });

  it("keeps a legacy grant supervised, rejects a stale request after upgrade and never trusts a modified mode", async () => {
    const { start, store, options, host, revoked } = fixture();
    await completeHostGrant(await start(), options);
    const [key] = await store.list("t3-account-grants/");
    const record = (await store.get<{ grant: { runtimeMode?: AccountRuntimeMode; grantId: string } }>(key))!.value;
    delete record.grant.runtimeMode;
    await store.put(key, record);
    const old = await hostAccess(store, device);
    expect(old.runtimeMode).toBe("approval-required");
    expect(await withHost(store, target, async (_client, _id, mode) => mode)).toBe("approval-required");
    const request = { ...full, grantId: old.grantId };
    const run = vi.fn(async () => true);
    await expect(withHost(store, target, run, undefined, request)).rejects.toMatchObject({ code: "mode_unavailable" });
    host.scope = fullScope;
    host.capabilities.runtimeMode = "full-access";
    await completeHostGrant(await start(request), options);
    expect(revoked).toEqual(["mock-credential-1"]);
    await expect(withHost(store, target, run, undefined, request)).rejects.toMatchObject({ code: "conflict" });
    record.grant.runtimeMode = "full-access";
    await store.put(key, record);
    await expect(withHost(store, target, run, undefined, request)).rejects.toMatchObject({ code: "approval_required" });
    expect(run).not.toHaveBeenCalled();
  });

  it("cannot elevate a pending supervised flow through callback parameters or a broader OAuth grant", async () => {
    const { start, store, options, host, headers, revoked } = fixture();
    const pending = await start();
    pending.set("runtimeMode", "full-access");
    host.scope = fullScope;
    host.capabilities.runtimeMode = "full-access";
    await expect(completeHostGrant(pending, options)).rejects.toMatchObject({ code: "supervision_required" });
    expect(headers.every((h) => h.get("t3-mode-limit") === "approval-required/default")).toBe(true);
    expect(revoked).toEqual(["mock-credential-1"]);
    expect((await hostAccess(store, device)).access).toBe("denied");
  });

  it("completes a pre-upgrade pending callback only as supervised", async () => {
    const { store, options, headers } = fixture();
    const state = "host." + randomBytes(32).toString("base64url");
    const key = stateKey("t3-account-states", state);
    const expiresAt = new Date(Date.now() + 600_000).toISOString();
    const { authorization } = await prepareT3Authorization(new URL(target.mcpUrl), state, options);
    const binding = JSON.stringify([device.accountId, device.environmentId, device.linkedAt, target.mcpUrl]);
    const authorizationEnc = encryptSecret(JSON.stringify(authorization), key + binding);
    await savePendingState(store, "t3-account-states", state, { target, expiresAt, ownerSession: options.ownerSession, authorizationEnc }, 600);
    const grantKey = "t3-account-grants/" + sha256(JSON.stringify([device.accountId, device.environmentId]));
    await store.put(grantKey, { target, pending: { key, expiresAt } });
    const params = new URLSearchParams({ state, iss: origin, code: "authorization-code", runtimeMode: "full-access" });
    expect((await completeHostGrant(params, options)).runtimeMode).toBe("approval-required");
    expect(headers.every((h) => h.get("t3-mode-limit") === "approval-required/default")).toBe(true);
  });

  it("rechecks the Full ceiling and binding on a real SDK request before handing work to the host", async () => {
    const { start, store, host, options, calls } = fixture();
    host.scope = fullScope;
    host.capabilities.runtimeMode = "full-access";
    await completeHostGrant(await start(full), options);
    const grantId = (await hostAccess(store, device)).grantId;
    const request = { ...device, ...full, grantId, limit: 5 };
    const list = () => accountRequest("list", request, { store });
    expect((await list()).threads).toEqual([]);
    host.capabilities.runtimeMode = "approval-required";
    await expect(list()).rejects.toMatchObject({ code: "mode_unavailable" });
    request.grantId = randomUUID();
    await expect(list()).rejects.toMatchObject({ code: "conflict" });
    expect(calls.filter(({ name }) => name === "t3_thread_list")).toHaveLength(1);
  });

  it.each([
    { accountId: "another" }, { environmentId: "env-2" }, { linkedAt: "2026-10-16T00:00:00.000Z" },
    { mcpUrl: "https://prod-fedcba9876543210.t3coderelay.com/mcp" },
  ])("rejects a changed directory entry before code exchange %j", async (change) => {
    const { start, options, exchanged } = fixture();
    const params = await start();
    resolved.mockResolvedValue({ ...target, ...change });
    await expect(completeHostGrant(params, options)).rejects.toMatchObject({ code: "account_changed" });
    expect(exchanged).toHaveLength(0);
  });

  it("never sends tokens to another origin, an untrusted callback or a different browser", async () => {
    const { start, host, options, exchanged } = fixture();
    host.metadata = { authorization_endpoint: origin + "/unexpected" };
    await expect(start()).rejects.toThrow();
    host.metadata = {};
    await expect(completeHostGrant(await start(), { ...options, ownerSession: "other" })).rejects.toMatchObject({ code: "denied" });
    const params = await start();
    params.set("iss", "https://other.invalid");
    await expect(completeHostGrant(params, options)).rejects.toMatchObject({ code: "invalid_request" });
    await expect(completeHostGrant(await start(), { ...options, redirectUri: "https://other.invalid" })).rejects.toThrow();
    expect(exchanged).toHaveLength(0);
  });

  it.each([{ structured: false }, { environmentId: "another" }, { expiresIn: 0 }])(
    "never sends a second credential-bearing request to an unverified endpoint %j", async (change) => {
      const { start, store, host, options, revoked } = fixture();
      const onRevocation = vi.fn();
      Object.assign(host, change);
      await expect(completeHostGrant(await start(), { ...options, onRevocation })).rejects.toThrow();
      await expect(requireHostGrant(store, target)).rejects.toMatchObject({ code: "approval_required" });
      expect(onRevocation).toHaveBeenCalledExactlyOnceWith(false);
      expect(await forgetAccountGrants(store, device.accountId)).toEqual({ revoked: false, revokedCount: 0, revocationPending: true });
      expect(revoked).toEqual([]);
    },
  );

  it.each(["orchestration:read", "orchestration:read orchestration:operate settings:write"])(
    "revokes a verified host's unusable token with scope %s", async (scope) => {
    const { start, store, host, options, revoked } = fixture();
    const onRevocation = vi.fn();
    host.scope = scope;
    await expect(completeHostGrant(await start(), { ...options, onRevocation })).rejects.toMatchObject({ code: "supervision_required" });
    await expect(requireHostGrant(store, target)).rejects.toMatchObject({ code: "approval_required" });
    expect(onRevocation).toHaveBeenCalledExactlyOnceWith(true);
    expect(revoked).toEqual(["mock-credential-1"]);
  });

  it("expires pending callbacks and active tokens independently", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { store, start, options, host } = fixture();
    const stale = await start();
    vi.setSystemTime(Date.now() + 11 * 60_000);
    await expect(completeHostGrant(stale, options)).rejects.toMatchObject({ code: "expired" });
    host.expiresIn = 60;
    await completeHostGrant(await start(), options);
    vi.setSystemTime(Date.now() + 61_000);
    expect(await hostAccess(store, device)).toEqual({ access: "unknown" });
    await expect(requireHostGrant(store, target)).rejects.toMatchObject({ code: "approval_required" });
  });

  it("preserves the prior grant and revokes a verified replacement that crosses the approval deadline", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const { start, store, options, host, revoked } = fixture();
    await completeHostGrant(await start(), options);
    const prior = await hostAccess(store, device);
    const pending = await start({ ...full, grantId: prior.grantId });
    host.scope = fullScope;
    host.capabilities.runtimeMode = "full-access";
    host.onRead = async () => { vi.setSystemTime(Date.now() + 11 * 60_000); };
    const onRevocation = vi.fn();
    await expect(completeHostGrant(pending, { ...options, onRevocation })).rejects.toMatchObject({ code: "expired" });
    expect(await hostAccess(store, device)).toEqual(prior);
    expect(onRevocation).toHaveBeenCalledExactlyOnceWith(true);
    expect(revoked).toEqual(["mock-credential-2"]);
    expect((await forgetAccountGrants(store, device.accountId)).revocationPending).toBe(false);
  });

  it("keeps a valid Full grant when its unverified replacement has no remaining lifetime", async () => {
    const { start, store, options, host, revoked } = fixture();
    host.scope = fullScope;
    host.capabilities.runtimeMode = "full-access";
    await completeHostGrant(await start(full), options);
    const prior = await hostAccess(store, device);
    const pending = await start({ ...full, grantId: prior.grantId });
    host.expiresIn = 0;
    await expect(completeHostGrant(pending, options)).rejects.toMatchObject({ code: "expired" });
    expect(await hostAccess(store, device)).toEqual(prior);
    expect(revoked).toEqual([]);
  });

  it("drops the old credential when the directory session itself expires during renewal", async () => {
    const { start, store, options, host, revoked } = fixture();
    await completeHostGrant(await start(), options);
    const pending = await start();
    host.onRead = async () => { resolved.mockRejectedValue(new AccountError("expired")); };
    await expect(completeHostGrant(pending, options)).rejects.toMatchObject({ code: "expired" });
    await expect(requireHostGrant(store, target)).rejects.toMatchObject({ code: "approval_required" });
    expect(revoked).toEqual([]);
  });

  it("drops revoked grants and prevents an expired lease from initiating a write", async () => {
    const { start, store, host, options } = fixture();
    await completeHostGrant(await start(), options);
    const run = vi.fn(async () => true);
    await expect(withHost(store, target, run, AbortSignal.abort())).rejects.toMatchObject({ code: "timeout" });
    host.unauthorized = true;
    await expect(withHost(store, target, run)).rejects.toMatchObject({ code: "approval_required" });
    expect(run).not.toHaveBeenCalled();
    expect((await hostAccess(store, device)).access).toBe("denied");
  });

  it("revokes the superseded session and cannot restore a grant after an account switch", async () => {
    const { start, store, options, revoked } = fixture();
    await completeHostGrant(await start(), options);
    const old = await requireHostGrant(store, target);
    await completeHostGrant(await start(), options);
    expect((await requireHostGrant(store, target)).grantId).not.toBe(old.grantId);
    expect(revoked).toEqual(["mock-credential-1"]);
    const pending = await start();
    await pruneAccountGrants(store, { accountId: "other", hosts: [{ id: device.environmentId, linkedAt: device.linkedAt }] });
    expect(await forgetAccountGrants(store, device.accountId)).toEqual({ revoked: false, revokedCount: 0, revocationPending: true });
    expect(revoked).toEqual(["mock-credential-1"]);
    await expect(completeHostGrant(pending, options)).rejects.toMatchObject({ code: "expired" });
    await expect(requireHostGrant(store, target)).rejects.toMatchObject({ code: "approval_required" });
  });

  it("cannot resurrect a credential if the owner disconnects during identity verification", async () => {
    const { start, store, options, host, revoked } = fixture();
    host.onRead = async () => { await forgetAccountGrants(store, device.accountId); };
    await expect(completeHostGrant(await start(), options)).rejects.toMatchObject({ code: "account_changed" });
    expect(revoked).toEqual(["mock-credential-1"]);
    expect(await hostAccess(store, device)).toEqual({ access: "unknown" });
  });

  it("drops the old credential if membership changes during renewal", async () => {
    const { start, store, options, host, revoked } = fixture();
    await completeHostGrant(await start(), options);
    const renewal = await start();
    host.onRead = async () => { resolved.mockResolvedValue({ ...target, linkedAt: "2026-10-25T00:00:00.000Z" }); };
    await expect(completeHostGrant(renewal, options)).rejects.toMatchObject({ code: "account_changed" });
    await expect(requireHostGrant(store, target)).rejects.toMatchObject({ code: "approval_required" });
    expect(revoked).toEqual([]);
    expect((await forgetAccountGrants(store, device.accountId)).revocationPending).toBe(true);
  });

  it("stops after token exchange if the endpoint changed in flight", async () => {
    const { start, store, options, host, revoked, calls } = fixture();
    host.onToken = () => { resolved.mockResolvedValue({ ...target, mcpUrl: "https://prod-fedcba9876543210.t3coderelay.com/mcp" }); };
    await expect(completeHostGrant(await start(), options)).rejects.toMatchObject({ code: "account_changed" });
    expect(calls).toEqual([]);
    expect(revoked).toEqual([]);
    expect((await forgetAccountGrants(store, device.accountId)).revocationPending).toBe(true);
  });

  it("checks enrollment before sign-out and reports an unconfirmed revocation after re-enrollment", async () => {
    const { start, store, options, revoked } = fixture();
    await completeHostGrant(await start(), options);
    resolved.mockResolvedValue({ ...target, linkedAt: "2026-10-25T00:00:00.000Z" });
    expect(await forgetAccountGrants(store, device.accountId)).toEqual({ revoked: false, revokedCount: 0, revocationPending: true });
    expect(revoked).toEqual([]);
    expect((await hostAccess(store, device)).access).toBe("unknown");
  });

  it("never confirms revocation on an unacknowledged request", async () => {
    const { start, store, options, host, revoked } = fixture();
    await completeHostGrant(await start(), options);
    host.revokeStatus = 202;
    expect(await forgetAccountGrants(store, device.accountId)).toEqual({ revoked: false, revokedCount: 0, revocationPending: true });
    expect(revoked).toEqual(["mock-credential-1"]);
  });

  it("does not claim to have revoked a host when the owner cancels before approval", async () => {
    const { start, store, options, revoked } = fixture();
    const pending = await start();
    expect(await forgetAccountGrants(store, device.accountId)).toEqual({ revoked: false, revokedCount: 0, revocationPending: false });
    await expect(completeHostGrant(pending, options)).rejects.toMatchObject({ code: "expired" });
    expect(revoked).toEqual([]);
  });

  it("ignores another account's disconnect and reports offline revocation while clearing local access", async () => {
    const { start, store, options } = fixture();
    await completeHostGrant(await start(), options);
    await forgetAccountGrants(store, "another-account");
    expect((await hostAccess(store, device)).access).toBe("approved");
    vi.stubGlobal("fetch", async () => { throw new Error("offline"); });
    expect(await forgetAccountGrants(store, device.accountId)).toEqual({ revoked: false, revokedCount: 0, revocationPending: true });
    expect((await hostAccess(store, device)).access).toBe("unknown");
    await expect(start()).rejects.toMatchObject({ code: "offline" });
  });
});
