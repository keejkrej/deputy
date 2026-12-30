import { randomBytes, randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import t3 from "../agent/channels/t3";
import { getItem } from "../agent/lib/items";
import * as stores from "../agent/lib/store";
import { AccountError, accountErrors, SCRATCH_PROJECT_ID } from "../agent/lib/t3/account-contract";
import { ACCOUNT_LOOKUP_MS, DEVICE_OPERATION_MS, LAUNCH_LEASE_MS } from "../agent/lib/t3/account-timeouts";
import { connectorNotice } from "../apps/web/lib/connector-forms";
import { ownerAuth, ownerCookie, ownerSessionBinding } from "../apps/web/lib/owner";
import { isT3VerificationUrl, T3_AUTHORIZE_ENDPOINT, T3_CONNECT_ENDPOINT, T3_PROMPT_LIMIT, t3RequestTimeoutMs } from "../apps/web/lib/t3-connect-api";
import { authorizeT3Host, t3Connect } from "../apps/web/lib/t3-connect-server";
import { tempStore } from "./helpers";

const { accountRequest, dispatchAccountPrompt, readAccountPromptResult, startHostGrant, completeHostGrant } = vi.hoisted(() => ({
  accountRequest: vi.fn(),
  dispatchAccountPrompt: vi.fn(),
  readAccountPromptResult: vi.fn(),
  startHostGrant: vi.fn(),
  completeHostGrant: vi.fn(),
}));
vi.mock("../agent/lib/t3/account", async (original) => ({ ...await original<typeof import("../agent/lib/t3/account")>(), accountRequest }));
vi.mock("../agent/lib/t3/account-dispatch", () => ({ dispatchAccountPrompt, readAccountPromptResult }));
vi.mock("../agent/lib/t3/account-grant", async (original) => ({
  ...await original<typeof import("../agent/lib/t3/account-grant")>(), startHostGrant, completeHostGrant,
}));

const origin = "https://deputy.example";
const relay = "https://prod-0123456789abcdef.t3coderelay.com";
const authorizeUrl = relay + "/oauth/mcp/authorize?" + new URLSearchParams({
  response_type: "code", redirect_uri: origin + "/eve/v1/t3/callback", state: "host.opaque", code_challenge_method: "S256",
  code_challenge: "challenge", client_id: "client", resource: relay + "/mcp",
});
const accountId = "account-1";
const hostId = "environment-2";
const linkedAt = "2029-01-02T03:04:05.000Z";
const target = { accountId, hostId, linkedAt };
const full = { ...target, runtimeMode: "full-access" };
const grantId = randomUUID();
const internal = { accountId, environmentId: hostId, linkedAt };
const host = { id: hostId, name: "Laptop", linkedAt, access: "approved", online: true };
const signedIn = { state: "signedIn", accountId, hosts: [host] };
const signedOut = { state: "signedOut" };
const dispatch = { action: "dispatch", ...target, projectId: "project:one", prompt: "Review this change", requestId: randomUUID() };
const thread = { itemId: "itm_0123456789abcdef", threadId: "mcp:launch:" + "a".repeat(64), status: "running" };
const resultRequest = { action: "result", ...target, itemId: thread.itemId };
let now = Date.parse("2030-01-01T10:00:00Z");
let cookie: string;
let store: stores.Store;

beforeEach(() => {
  // Isolate rate windows and exercise the real production session and origin guards.
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(now += 120_000);
  vi.stubEnv("NODE_ENV", "production");
  vi.stubEnv("PUBLIC_BASE_URL", origin);
  vi.stubEnv("DEPUTY_RAILWAY_CLIENT_ID", "client");
  vi.stubEnv("DEPUTY_OWNER_RAILWAY_USER_ID", "owner");
  vi.stubEnv("DEPUTY_SESSION_SECRET", randomBytes(32).toString("base64url"));
  vi.stubGlobal("fetch", () => { throw new Error("Unexpected network request"); });
  cookie = ownerCookie(ownerAuth()!).split(";")[0];
  store = tempStore();
  vi.spyOn(stores, "getStore").mockReturnValue(store);
  accountRequest.mockReset().mockResolvedValue(signedIn);
  dispatchAccountPrompt.mockReset().mockResolvedValue(thread);
  readAccountPromptResult.mockReset();
  completeHostGrant.mockReset();
  startHostGrant.mockReset().mockResolvedValue({ authorizeUrl, expiresAt: new Date(now + 600_000).toISOString() });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

function post(payload: unknown, headers: Record<string, string> = {}, query = "") {
  return t3Connect(new Request(origin + T3_CONNECT_ENDPOINT + query, {
    method: "POST",
    headers: { cookie, origin, "content-type": "application/json", ...headers },
    body: typeof payload === "string" ? payload : JSON.stringify(payload),
  }));
}

function authorize(body = new URLSearchParams(full), headers: Record<string, string> = {}, query = "") {
  return authorizeT3Host(new Request(origin + T3_AUTHORIZE_ENDPOINT + query, {
    method: "POST", headers: { cookie, origin, ...headers }, body,
  }));
}

describe("T3 Connect device authorization", () => {
  it("only starts PKCE from the signed-in owner's explicit same-origin native form", async () => {
    expect((await authorizeT3Host(new Request(origin + T3_AUTHORIZE_ENDPOINT))).status).toBe(405);
    const invalid: Record<string, string>[] = [{ cookie: "" }, { cookie: cookie + "x" }, { origin: "" }, { origin: "https://other.example" }];
    for (const headers of invalid) {
      expect((await authorize(undefined, headers)).status).toBe(403);
    }
    expect((await authorize(undefined, { "content-type": "application/json" })).status).toBe(415);
    expect((await authorize(undefined, {}, "?next=https://other.example")).status).toBe(400);
    for (const body of [
      new URLSearchParams({ accountId, hostId }), new URLSearchParams({ ...target, linkedAt: "yesterday" }),
      new URLSearchParams({ ...target, hostId: relay }), new URLSearchParams({ ...target, mcpUrl: relay + "/mcp" }),
      new URLSearchParams({ ...target, next: "https://other.example" }), new URLSearchParams({ ...target, extra: "x".repeat(1025) }),
      new URLSearchParams(new URLSearchParams(target) + "&hostId=other"),
      new URLSearchParams(new URLSearchParams(full) + "&runtimeMode=approval-required"),
      new URLSearchParams({ ...full, runtimeMode: "auto" }), new URLSearchParams({ ...full, grantId: "invalid" }),
    ]) expect((await authorize(body)).status).toBe(400);
    expect(accountRequest).not.toHaveBeenCalled();
    expect(startHostGrant).not.toHaveBeenCalled();
  });

  it("requires a fresh Full access choice and the exact grant being replaced, including a supervised one", async () => {
    for (const fields of [target, { ...target, runtimeMode: "approval-required" }]) {
      expect((await authorize(new URLSearchParams(fields))).headers.get("location")).toBe("/dashboard?notice=t3-auth-reload#t3");
    }
    expect(connectorNotice("t3-auth-reload")).toContain("Reload");
    expect(accountRequest).not.toHaveBeenCalled();
    for (const runtimeMode of ["approval-required", "full-access"]) {
      accountRequest.mockResolvedValue({ ...signedIn, hosts: [{ ...host, runtimeMode, grantId }] });
      for (const fields of [full, { ...full, grantId: randomUUID() }]) {
        expect((await authorize(new URLSearchParams(fields))).headers.get("location")).toBe("/dashboard?notice=t3-auth-changed#t3");
      }
      expect((await authorize(new URLSearchParams({ ...full, grantId }))).headers.get("location")).toBe(authorizeUrl);
      expect(startHostGrant).toHaveBeenLastCalledWith(internal, {
        ownerSession: ownerSessionBinding(new Headers({ cookie })), store, runtimeMode: "full-access", grantId,
      });
    }
    expect(startHostGrant).toHaveBeenCalledTimes(2);
  });

  it("blocks Full access in anonymous local development even for a saved grant", async () => {
    vi.stubEnv("NODE_ENV", "development");
    const local = { cookie: "", host: "127.0.0.1:3000", origin: "http://127.0.0.1:3000" };
    accountRequest.mockResolvedValue({ ...signedIn, hosts: [{ ...host, runtimeMode: "full-access", grantId }] });
    expect((await authorize(undefined, local)).headers.get("location")).toBe("/dashboard?notice=t3-auth-expired#t3");
    const status = await (await post({ action: "status" }, local)).json();
    expect(status).toEqual({ ok: true, status: {
      ...signedIn, fullAccessAvailable: false, hosts: [{ ...host, runtimeMode: "full-access" }],
    } });
    for (const body of [dispatch, { ...dispatch, ...full, grantId }, { action: "projects", ...full, grantId }, resultRequest]) {
      expect((await post(body, local)).status).toBe(403);
    }
    expect(dispatchAccountPrompt).not.toHaveBeenCalled();
    expect(readAccountPromptResult).not.toHaveBeenCalled();
    expect(startHostGrant).not.toHaveBeenCalled();
  });

  it("binds authorization and renewal to one owner browser and the exact device enrollment", async () => {
    const binding = ownerSessionBinding(new Headers({ cookie }));
    expect(binding).toMatch(/^[a-f0-9]{64}$/);
    expect(ownerSessionBinding(new Headers({ cookie: cookie + "x" }))).toBeUndefined();
    expect(ownerSessionBinding(new Headers({ cookie: ownerCookie(ownerAuth()!) }))).not.toBe(binding);
    for (const access of ["unknown", "approved", "denied", "pending"]) {
      accountRequest.mockResolvedValueOnce({ ...signedIn, hosts: [{ ...host, online: null, access }] });
      const response = await authorize();
      expect(response.status).toBe(303);
      expect(response.headers.get("location")).toBe(authorizeUrl);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(response.headers.get("referrer-policy")).toBe("no-referrer");
      expect(await response.text()).toBe("");
      expect(startHostGrant).toHaveBeenLastCalledWith(internal, { ownerSession: binding, store, runtimeMode: "full-access", grantId: null });
    }
    expect(startHostGrant).toHaveBeenCalledTimes(4);
    expect(connectorNotice("t3-authorized")).toBeTruthy();
    expect(connectorNotice("t3-authorized-full")).toContain("Full access");
  });

  it("accepts the installed MCP SDK's authorization request without sending the verifier to the browser", async () => {
    const { startAuthorization } = await import("@modelcontextprotocol/sdk/client/auth.js");
    const { authorizationUrl, codeVerifier } = await startAuthorization(relay, {
      metadata: {
        issuer: relay, response_types_supported: ["code"], authorization_endpoint: relay + "/oauth/mcp/authorize",
        token_endpoint: relay + "/oauth/mcp/token", code_challenge_methods_supported: ["S256"],
      },
      clientInformation: { client_id: "deputy-public" }, redirectUrl: origin + "/eve/v1/t3/callback",
      resource: new URL(relay + "/mcp"), state: "host.opaque",
    });
    startHostGrant.mockResolvedValueOnce({ authorizeUrl: authorizationUrl.toString() });
    const response = await authorize();
    const location = response.headers.get("location")!;
    expect(location === authorizationUrl.href).toBe(true);
    expect(location.includes(codeVerifier)).toBe(false);
  });

  it("does not start a grant for a signed-out, missing, changed or re-enrolled target", async () => {
    accountRequest.mockResolvedValueOnce(signedOut).mockResolvedValueOnce({ ...signedIn, accountId: "other" })
      .mockResolvedValueOnce({ ...signedIn, hosts: [] })
      .mockResolvedValueOnce({ ...signedIn, hosts: [{ ...host, linkedAt: new Date(now).toISOString() }] });
    for (let i = 0; i < 4; i++) expect((await authorize()).headers.get("location")).toBe("/dashboard?notice=t3-auth-changed#t3");
    expect(startHostGrant).not.toHaveBeenCalled();
  });

  it("pins the relay, callback and PKCE parameters and never echoes provider errors", async () => {
    for (const unsafe of [
      authorizeUrl.replace(relay, "https://other.example"), authorizeUrl.replace("https:", "http:"),
      authorizeUrl.replace("https://", "https://user:pass@"), authorizeUrl.replace("/oauth/mcp/authorize", "/other"),
      authorizeUrl.replace("deputy.example", "other.example"), authorizeUrl.replace("S256", "plain"),
      authorizeUrl + "#fragment", authorizeUrl + "&redirect_uri=https://other.example", authorizeUrl + "&code=unexpected",
    ]) {
      startHostGrant.mockResolvedValueOnce({ authorizeUrl: unsafe });
      expect((await authorize()).headers.get("location")).toBe("/dashboard?notice=t3-auth-error#t3");
    }
    startHostGrant.mockRejectedValueOnce(new Error("provider token and hidden URL"));
    expect((await authorize()).headers.get("location")).toBe("/dashboard?notice=t3-auth-error#t3");
  });

  it("explains offline, denial, expiry and rate limits with fixed dashboard notices", async () => {
    for (const [code, notice] of [
      ["offline", "offline"], ["timeout", "offline"], ["denied", "denied"], ["expired", "expired"],
      ["rate_limited", "rate"], ["supervision_required", "limited"],
      ["mode_unavailable", "mode"], ["conflict", "changed"],
    ] as const) {
      startHostGrant.mockRejectedValueOnce(new AccountError(code));
      expect((await authorize()).headers.get("location")).toBe(`/dashboard?notice=t3-auth-${notice}#t3`);
      expect(connectorNotice("t3-auth-" + notice)).toBeTruthy();
    }
    for (let i = 0; i < 2; i++) await authorize();
    expect((await authorize()).headers.get("location")).toBe("/dashboard?notice=t3-auth-rate#t3");
    expect(startHostGrant).toHaveBeenCalledTimes(10);
  });

  it("returns fixed callback notices for an unavailable mode or concurrent grant change", async () => {
    const route = (t3 as unknown as { routes: { handler: (request: Request) => Promise<Response> }[] }).routes[0];
    for (const [code, notice] of [["mode_unavailable", "mode"], ["conflict", "changed"]] as const) {
      completeHostGrant.mockRejectedValueOnce(new AccountError(code));
      const request = new Request(origin + "/eve/v1/t3/callback?state=host.test&code=private", { headers: { cookie } });
      const response = await route.handler(request);
      expect(response.status).toBe(303);
      expect(response.headers.get("location")).toBe(`/dashboard?notice=t3-auth-${notice}#t3`);
      expect(response.headers.get("referrer-policy")).toBe("no-referrer");
      expect(await response.text()).toBe("");
    }
    expect(connectorNotice("t3-auth-mode")).toContain("choose Full access");
  });
});

describe("T3 Connect owner JSON endpoint", () => {
  it("allows for each remote step and forwards the remaining launch lease to the owner", async () => {
    expect(t3RequestTimeoutMs("projects")).toBeGreaterThan(ACCOUNT_LOOKUP_MS + DEVICE_OPERATION_MS);
    expect(t3RequestTimeoutMs("dispatch")).toBeGreaterThan(2 * ACCOUNT_LOOKUP_MS + LAUNCH_LEASE_MS);
    expect(LAUNCH_LEASE_MS).toBeGreaterThan(2 * DEVICE_OPERATION_MS);
    dispatchAccountPrompt.mockRejectedValueOnce(new AccountError("uncertain", 37));
    const response = await post(dispatch);
    expect(response.headers.get("retry-after")).toBe("37");
    expect(await response.json()).toMatchObject({ ok: false, code: "uncertain", retryAfterSeconds: 37 });
  });

  it("authenticates before parsing or contacting the account, even for read-only status", async () => {
    const status = { action: "status" };
    expect((await t3Connect(new Request(origin + T3_CONNECT_ENDPOINT))).status).toBe(405);
    const invalid: Record<string, string>[] = [{ cookie: "" }, { cookie: cookie + "x" }, { origin: "" }, { origin: "https://other.example" }];
    for (const headers of invalid) {
      const response = await post(status, headers);
      expect(response.status).toBe(403);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(await response.json()).toMatchObject({ ok: false, code: "forbidden" });
    }
    expect((await post(dispatch, { cookie: "", authorization: "Bearer fake" })).status).toBe(403);
    expect((await post(status, { "content-type": "text/plain" })).status).toBe(415);
    expect((await post(status, {}, "?code=fake")).status).toBe(400);
    expect((await post("not-json")).status).toBe(400);
    expect((await post("0".repeat(103_000), { "content-length": "1" })).status).toBe(413);
    expect(stores.getStore).not.toHaveBeenCalled();
    expect(accountRequest).not.toHaveBeenCalled();
    expect(dispatchAccountPrompt).not.toHaveBeenCalled();
  });

  it("rejects arbitrary RPCs, noncanonical selectors, policy changes and invalid launch requests", async () => {
    for (const body of [
      null, [], {}, { action: "launch" }, { action: "send" }, { action: "approve" },
      { action: "start", url: "https://other.example" }, { action: "poll", deviceCode: "unexpected" },
      { action: "signOut" }, { action: "requestAccess", ...target }, { action: "authorize", ...target },
      { action: "projects", accountId, hostId }, { action: "projects", ...target, hostId: "https://other.example" },
      { ...dispatch, linkedAt: undefined }, { ...dispatch, linkedAt: "invalid" },
      { ...resultRequest, itemId: "itm_other" }, { ...resultRequest, threadId: thread.threadId },
      { ...resultRequest, runId: "run-id" }, { ...resultRequest, linkedAt: undefined },
      { ...resultRequest, grantId }, { ...resultRequest, runtimeMode: "full-access" },
      { ...dispatch, runtimeMode: "invalid", grantId }, { ...dispatch, grantId: "invalid" },
      { action: "projects", ...full },
      { ...dispatch, projectId: "" }, { ...dispatch, projectId: "../other" }, { ...dispatch, projectId: ".." },
      { ...dispatch, requestId: "repeat" }, { ...dispatch, prompt: "  " }, { ...dispatch, prompt: "a\0b" },
      { ...dispatch, prompt: "x".repeat(T3_PROMPT_LIMIT + 1) }, { ...dispatch, runtimeMode: "full-access" },
      { ...dispatch, modelSelection: { provider: "anything" } }, { ...dispatch, environmentId: "override" },
    ]) {
      const response = await post(body);
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ ok: false, code: "invalid_request" });
    }
    expect(stores.getStore).not.toHaveBeenCalled();
    expect(accountRequest).not.toHaveBeenCalled();
    expect(dispatchAccountPrompt).not.toHaveBeenCalled();
    expect(readAccountPromptResult).not.toHaveBeenCalled();
  });

  it("exposes only the owner's short-lived device challenge, supports cancellation and throttles polling", async () => {
    const pending = {
      state: "pending", userCode: "BCDF-GHJK", verificationUrl: "https://accounts.t3.codes/activate",
      expiresAt: new Date(now + 600_000).toISOString(), pollAfterSeconds: 5,
    };
    accountRequest.mockResolvedValueOnce(signedOut)
      .mockResolvedValueOnce({ ...pending, pollAfterSeconds: 1, deviceCode: "private", refreshToken: "private" })
      .mockResolvedValueOnce({ ...pending, pollAfterSeconds: 10 })
      .mockResolvedValueOnce(signedOut);
    expect(await (await post({ action: "status" })).json()).toEqual({ ok: true, status: signedOut });
    const start = await post({ action: "start" });
    expect(start.headers.get("referrer-policy")).toBe("no-referrer");
    expect(start.headers.get("cache-control")).toBe("no-store");
    expect(await start.json()).toEqual({ ok: true, status: pending });
    expect(await (await post({ action: "poll" })).json()).toEqual({ ok: true, status: { ...pending, pollAfterSeconds: 10 } });
    expect(await (await post({ action: "cancel" })).json()).toEqual({ ok: true, status: signedOut });
    expect(accountRequest.mock.calls).toEqual([["status", {}], ["start", {}], ["poll", {}], ["cancel", {}]]);
    accountRequest.mockResolvedValueOnce({ ...pending, expiresAt: new Date(now).toISOString() });
    expect(await (await post({ action: "poll" })).json()).toMatchObject({ ok: false, code: "expired" });
  });

  it("refuses off-origin, credential-bearing and untrusted verification links", async () => {
    for (const url of ["https://accounts.t3.codes/activate", "https://clerk.t3.codes/device", "https://app.t3.codes/verify"]) {
      expect(isT3VerificationUrl(url)).toBe(true);
    }
    for (const url of [
      "https://app.t3.codes.evil.example", "https://user:pass@app.t3.codes/", "https://accounts.t3.codes:444/activate",
      "http://app.t3.codes", "https://app.t3.codes/?secret", "https://app.t3.codes/#secret", "https:app.t3.codes", "data:text/html,test",
    ]) {
      expect(isT3VerificationUrl(url)).toBe(false);
      accountRequest.mockResolvedValueOnce({
        state: "pending", userCode: "BCDF-GHJK", verificationUrl: url,
        expiresAt: new Date(now + 600_000).toISOString(), pollAfterSeconds: 5,
      });
      const response = await post({ action: "status" });
      expect(await response.json()).toEqual({ ok: false, code: "unavailable", error: accountErrors.unavailable });
    }
  });

  it("keeps discovery passive, strips private fields, and scopes sign-out to the active account", async () => {
    const unknown = { ...host, online: null, access: "unknown" };
    const approved = { ...host, online: null, grantExpiresAt: new Date(now + 600_000).toISOString() };
    accountRequest.mockResolvedValueOnce({ ...signedIn, hosts: [{ ...unknown, mcpUrl: relay + "/mcp", token: "private" }] })
      .mockResolvedValueOnce({ ...signedIn, hosts: [{ ...approved, authorizationCode: "private" }], token: "private" })
      .mockResolvedValueOnce(signedOut);
    expect(await (await post({ action: "refresh" })).json()).toEqual({ ok: true, status: { ...signedIn, hosts: [unknown] } });
    expect(await (await post({ action: "status" })).json()).toEqual({ ok: true, status: { ...signedIn, hosts: [approved] } });
    expect(await (await post({ action: "signOut", accountId })).json()).toEqual({ ok: true, status: signedOut });
    expect(accountRequest.mock.calls).toEqual([["refresh", {}], ["status", {}], ["disconnect", { accountId }]]);
    expect(startHostGrant).not.toHaveBeenCalled();
  });

  it.each([
    { revocationPending: true },
    { accountRevocationPending: true },
    { accountRevocationPending: true, revocationPending: true },
  ])("reports unconfirmed revocation without disclosing credentials: %o", async flags => {
    accountRequest.mockResolvedValueOnce({ ...signedOut, ...flags, grants: ["private"], token: "private" });
    expect(await (await post({ action: "signOut", accountId })).json()).toEqual({
      ok: true, status: { ...signedOut, ...flags },
    });
    expect(accountRequest.mock.calls).toEqual([["disconnect", { accountId }]]);
  });

  it("does not confirm sign-out when the client never responded", async () => {
    accountRequest.mockRejectedValueOnce(new AccountError("unavailable"));
    const response = await post({ action: "signOut", accountId });
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({ ok: false, code: "unavailable", error: accountErrors.unavailable });
  });

  it("rejects stale accounts and re-enrolled or unapproved hosts before requesting work", async () => {
    accountRequest.mockResolvedValueOnce(signedOut);
    expect(await (await post(dispatch)).json()).toMatchObject({ ok: false, code: "signed_out" });
    expect(await (await post({ ...dispatch, accountId: "old-account" })).json()).toMatchObject({ ok: false, code: "account_changed" });
    expect(await (await post({ action: "projects", ...target, hostId: "gone" })).json()).toMatchObject({ ok: false, code: "not_found" });
    for (const body of [dispatch, { action: "projects", ...target }]) {
      expect(await (await post({ ...body, linkedAt: new Date(now).toISOString() })).json()).toMatchObject({ ok: false, code: "account_changed" });
    }
    for (const access of ["unknown", "pending", "denied"]) {
      accountRequest.mockResolvedValueOnce({ ...signedIn, hosts: [{ ...host, access }] });
      expect(await (await post({ action: "projects", ...target })).json()).toMatchObject({ ok: false, code: "approval_required" });
    }
    expect(accountRequest.mock.calls.every(([op]) => op === "status")).toBe(true);
    expect(dispatchAccountPrompt).not.toHaveBeenCalled();
    expect(startHostGrant).not.toHaveBeenCalled();
  });

  it("only exposes project labels, IDs and readiness and preserves the dispatch's durable identity on retry", async () => {
    const projects = [
      { id: "project:one", name: "Main", ready: true },
      { id: SCRATCH_PROJECT_ID, name: "Scratch", ready: false, reason: "workspace_unsupported" },
      { id: "project:two", name: "Second", ready: false, reason: "provider_unavailable" },
    ];
    accountRequest.mockResolvedValueOnce({ ...signedIn, hosts: [{ ...host, online: false }] })
      .mockResolvedValueOnce({ projects: projects.map((project) => ({ ...project, path: "private" })), scratch: true });
    const listed = await post({ action: "projects", ...target });
    expect(await listed.json()).toEqual({
      ok: true, status: signedIn,
      projects: [projects[0], { ...projects[1], name: "Scratch (no project)" }, projects[2]], scratch: true,
    });
    expect(accountRequest).toHaveBeenLastCalledWith("projects", { ...internal, runtimeMode: "approval-required" });
    dispatchAccountPrompt.mockRejectedValueOnce(new AccountError("uncertain"))
      .mockResolvedValueOnce({ ...thread, link: "https://untrusted.example", private: "data" });
    expect(await (await post(dispatch)).json()).toMatchObject({ ok: false, code: "uncertain" });
    const accepted = await post(dispatch);
    expect(await accepted.json()).toEqual({
      ok: true, status: signedIn, thread: { ...thread, link: `t3-thread://v2/${hostId}/${thread.threadId}` },
    });
    const { projectId, prompt, requestId } = dispatch;
    const call = [store, { ...internal, projectId, prompt, requestId, runtimeMode: "approval-required" }];
    expect(dispatchAccountPrompt.mock.calls).toEqual([call, call]);
    expect(accountRequest.mock.calls.every(([op]) => op === "status" || op === "projects")).toBe(true);
  });

  it.each(["approval-required", "full-access"])("binds project lists and launches to a verified %s grant", async runtimeMode => {
    const binding = { runtimeMode, grantId };
    const current = { ...signedIn, hosts: [{ ...host, ...binding }] };
    accountRequest.mockResolvedValue(current).mockResolvedValueOnce(current).mockResolvedValueOnce({ projects: [], scratch: false });
    expect((await post({ action: "projects", ...target, ...binding })).status).toBe(200);
    expect(accountRequest).toHaveBeenLastCalledWith("projects", { ...internal, ...binding });
    dispatchAccountPrompt.mockResolvedValueOnce({ ...thread, ...binding, private: "data" });
    expect(await (await post({ ...dispatch, ...binding })).json()).toEqual({
      ok: true, status: current, thread: { ...thread, runtimeMode, link: `t3-thread://v2/${hostId}/${thread.threadId}` },
    });
    const { projectId, prompt, requestId } = dispatch;
    expect(dispatchAccountPrompt).toHaveBeenCalledWith(store, { ...internal, ...binding, projectId, prompt, requestId });
    expect(startHostGrant).not.toHaveBeenCalled();
  });

  it("never promotes stale supervised requests or reuses a replaced authorization", async () => {
    const other = randomUUID();
    accountRequest.mockResolvedValue({ ...signedIn, hosts: [{ ...host, runtimeMode: "full-access", grantId }] });
    for (const body of [dispatch, { action: "projects", ...target }]) {
      for (const change of [{}, { grantId: other, runtimeMode: "full-access" }]) {
        expect(await (await post({ ...body, ...change })).json()).toMatchObject({ ok: false, code: "conflict" });
      }
      for (const runtimeMode of [undefined, "approval-required"]) {
        const response = await post({ ...body, grantId, runtimeMode });
        expect(response.status).toBe(403);
        expect(await response.json()).toMatchObject({ ok: false, code: "mode_unavailable" });
      }
    }
    accountRequest.mockResolvedValue({ ...signedIn, hosts: [{ ...host, runtimeMode: "approval-required", grantId }] });
    expect((await post({ ...dispatch, ...full, grantId })).status).toBe(403);
    expect(accountRequest.mock.calls.every(([op]) => op === "status")).toBe(true);
    expect(dispatchAccountPrompt).not.toHaveBeenCalled();
    expect(startHostGrant).not.toHaveBeenCalled();
  });

  it("requires a current owner session and unexpired grant before checking a reply", async () => {
    expect((await post(resultRequest, { cookie: "" })).status).toBe(403);
    expect((await post(resultRequest, { origin: "https://another.example" })).status).toBe(403);
    for (const change of [{ accountId: "other" }, { linkedAt: new Date(now).toISOString() }, { hostId: "gone" }]) {
      expect((await post({ ...resultRequest, ...change })).ok).toBe(false);
    }
    for (const change of [{ access: "unknown" }, { access: "denied" }, { grantExpiresAt: new Date(now).toISOString() }]) {
      accountRequest.mockResolvedValueOnce({ ...signedIn, hosts: [{ ...host, ...change }] });
      expect(await (await post(resultRequest)).json()).toMatchObject({ ok: false, code: "approval_required" });
    }
    expect(readAccountPromptResult).not.toHaveBeenCalled();
    expect(dispatchAccountPrompt).not.toHaveBeenCalled();
  });

  it("reports approval or bounded plain text without copying private read metadata or initiating another run", async () => {
    const waiting = { status: "waiting", waitingForInput: true, settled: false, truncated: false };
    const done = { status: "completed", waitingForInput: false, settled: true, truncated: true };
    const text = "a".repeat(8_000);
    readAccountPromptResult.mockResolvedValueOnce({ ...waiting, text: null, request: "private" })
      .mockResolvedValueOnce({ ...done, text, runId: "private", threadId: thread.threadId, credentials: "private" })
      .mockResolvedValueOnce({ ...done, text: text + "x" });
    const pending = await post(resultRequest);
    expect(pending.headers.get("cache-control")).toBe("no-store");
    expect(await pending.json()).toEqual({ ok: true, status: signedIn, result: waiting });
    expect(await (await post(resultRequest)).json()).toEqual({ ok: true, status: signedIn, result: { ...done, answer: text } });
    expect(await (await post(resultRequest)).json()).toEqual({ ok: false, code: "unavailable", error: accountErrors.unavailable });
    expect(readAccountPromptResult).toHaveBeenLastCalledWith(store, { ...internal, itemId: thread.itemId });
    expect(dispatchAccountPrompt).not.toHaveBeenCalled();
    expect(accountRequest.mock.calls.every(([op]) => op === "status")).toBe(true);
  });

  it("recovers a lost response and reads only the tracked launch's own supervised assistant reply", async () => {
    const actual = await vi.importActual<typeof import("../agent/lib/t3/account-dispatch")>("../agent/lib/t3/account-dispatch");
    dispatchAccountPrompt.mockImplementation(actual.dispatchAccountPrompt);
    readAccountPromptResult.mockImplementation(actual.readAccountPromptResult);
    const runId = "original-run";
    let latestRunId = runId;
    const other = { ...host, id: "another-host" };
    accountRequest.mockImplementation(async (op) => {
      if (op === "status") return { ...signedIn, hosts: [host, other] };
      if (op === "projects") return { projects: [{ id: dispatch.projectId, name: "Main", ready: true }], scratch: false };
      if (op === "launch") return { threadId: thread.threadId, status: "running", runId };
      if (op === "read") return {
        thread: {
          threadId: thread.threadId, status: "completed", latestRunId, title: "Owner task", projectId: dispatch.projectId,
          runtimeMode: "approval-required", updatedAt: new Date(now).toISOString(), settled: true, waitingForInput: false,
        },
        items: [
          { type: "user", runId, position: 0, text: "private prompt" },
          { type: "assistant", runId: "another-run", position: 1, text: "unrelated" },
          { type: "assistant", runId, position: 2, text: "Requested answer" },
        ],
        hasMore: false, nextPosition: 2,
      };
      throw new Error("Unanticipated operation");
    });
    const first = await post(dispatch);
    expect(first.status).toBe(200);
    const body = await first.json() as { thread: { itemId: string } };
    expect(await (await post(dispatch)).json()).toEqual(body);
    expect(await (await post({ ...dispatch, prompt: "Different intent" })).json()).toMatchObject({ ok: false, code: "conflict" });
    const launches = accountRequest.mock.calls.filter(([op]) => op === "launch");
    expect(launches).toHaveLength(1);
    expect(launches[0][1]).toMatchObject({ ...internal, projectId: dispatch.projectId, message: dispatch.prompt });
    expect(await getItem(store, body.thread.itemId)).toMatchObject({
      status: "dispatched",
      threads: [{ threadId: thread.threadId, environmentId: hostId, runtimeMode: "approval-required", supervised: true }],
    });
    const result = { ...resultRequest, itemId: body.thread.itemId };
    const mismatch = await post({ ...result, hostId: other.id });
    expect(mismatch.status).toBe(409);
    expect(await mismatch.json()).toMatchObject({ ok: false, code: "result_unavailable" });
    expect(accountRequest.mock.calls.some(([op]) => op === "read")).toBe(false);
    expect(await (await post(result)).json()).toMatchObject({
      ok: true, result: { status: "completed", answer: "Requested answer", settled: true, waitingForInput: false },
    });
    expect(accountRequest.mock.calls.find(([op]) => op === "read")?.[1]).toMatchObject({ ...internal, threadId: thread.threadId });
    latestRunId = "changed-run";
    expect(await (await post(result)).json()).toEqual({ ok: false, code: "result_unavailable", error: accountErrors.result_unavailable });
    expect(accountRequest.mock.calls.filter(([op]) => op === "launch")).toHaveLength(1);
  });

  it("uses safe error text and bounds repeated operations with a retry delay", async () => {
    accountRequest.mockRejectedValueOnce(new Error("provider token and hidden URL"))
      .mockRejectedValueOnce(new AccountError("rate_limited", 12));
    expect(await (await post({ action: "status" })).json()).toEqual({ ok: false, code: "unavailable", error: accountErrors.unavailable });
    const limited = await post({ action: "poll" });
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBe("12");
    expect(await limited.json()).toMatchObject({ ok: false, code: "rate_limited", retryAfterSeconds: 12 });
    for (let i = 0; i < 5; i++) expect((await post({ action: "start" })).status).toBe(200);
    const blocked = await post({ action: "start" });
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get("retry-after")).toBe("60");
    expect(accountRequest).toHaveBeenCalledTimes(7);
    expect((await post({ action: "cancel" })).status).toBe(200);
    vi.setSystemTime(now + 60_000);
    expect((await post({ action: "start" })).status).toBe(200);
  });
});
