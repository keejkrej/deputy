import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NextRequest } from "next/server";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { sha256 } from "../agent/lib/crypto";
import { consumeOwnerApproval, isOwnerChat, ownerApprovalResponse, requestOwnerApproval } from "../agent/lib/owner-approval";
import { configuredOwnerScope } from "../agent/lib/owner-scope";
import { ownerSessionSharing, rememberWorkSession } from "../agent/lib/owner-sessions";
import { ownerOnlyAuth, ownerSessionAccess } from "../agent/lib/ownerAuth";
import { hasAndroidSession } from "../agent/lib/phone";
import { openPrimaryChat } from "../agent/lib/primary-chat";
import { getStore } from "../agent/lib/store";
import { androidConfirmation } from "../apps/web/lib/android-login";
import { loginDestination } from "../apps/web/lib/login-destination";
import { ownerAuth, ownerCookie } from "../apps/web/lib/owner";
import { authorizeAndroid, exchangePhone, revokeAndroid, signOutPhone } from "../apps/web/lib/phone-server";
import { proxy } from "../apps/web/proxy";
import { approveCall, pilotCall, pilotOwner } from "./pilot-helpers";

const home = mkdtempSync(join(tmpdir(), "deputy-phone-"));
const host = "deputy.example";
const origin = "https://" + host;
const id = "wrun_primary";
const primary = "/eve/v1/chat/primary";
const session = "/eve/v1/session/" + id;
const https = { host, "x-forwarded-host": host, "x-forwarded-proto": "https" };
const bearer = (token: string) => ({ authorization: "Bearer " + token });
const cookie = () => ownerCookie(ownerAuth()!).split(";")[0];
let store: ReturnType<typeof getStore> | undefined;
const post = (path: string, headers: Record<string, string | undefined>, body?: unknown) => new Request(origin + path, {
  method: "POST", headers: { ...https, "content-type": "application/json", ...headers } as Record<string, string>, body: JSON.stringify(body),
});
const revoke = () => revokeAndroid(post("/api/phone/revoke", { cookie: cookie(), origin }));
// Public RFC 7636 Appendix B test vector. This is not a live client credential.
const verifier = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
const challenge = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";
const state = "0123456789abcdef".repeat(2);
const authorization = {
  client_id: "deputy-android", response_type: "code", redirect_uri: "dev.deputy.chat://oauth/callback",
  code_challenge: challenge, code_challenge_method: "S256", state,
};
const start = (params = new URLSearchParams(authorization), browserCookie = cookie()) => authorizeAndroid(
  new Request(origin + "/api/phone/authorize?" + params, { headers: { ...https, cookie: browserCookie } }),
);
const exchange = (code: string, codeVerifier = verifier) => exchangePhone(post("/api/phone/exchange", {}, { code, codeVerifier }));
const submit = (csrf: string, headers: HeadersInit) => authorizeAndroid(new Request(origin + "/api/phone/authorize", {
  method: "POST", headers: { ...https, ...headers }, body: new URLSearchParams({ csrf }),
}));
async function consent() {
  const ownerCookie = cookie();
  const response = await start(undefined, ownerCookie);
  expect(response.status).toBe(303);
  expect(response.headers.get("location")).toBe("/auth/android");
  const transaction = response.headers.get("set-cookie")!.split(";")[0];
  const browser = { cookie: ownerCookie + "; " + transaction, origin };
  const confirmation = await androidConfirmation(new Headers(browser));
  return { browser, csrf: confirmation!.csrf, transaction };
}

async function authorize() {
  const { browser, csrf } = await consent();
  const response = await submit(csrf, browser);
  expect(response.status).toBe(303);
  const callback = new URL(response.headers.get("location")!);
  expect(callback.protocol + "//" + callback.host + callback.pathname).toBe(authorization.redirect_uri);
  expect(callback.searchParams.get("state")).toBe(state);
  expect(callback.searchParams.size).toBe(2);
  return callback.searchParams.get("code")!;
}

async function signInAndroid(): Promise<string> {
  const result = await exchange(await authorize());
  expect(result.status).toBe(200);
  return (await result.json()).token;
}
const auth = ownerOnlyAuth();

// Start the body only when the handler asks for it, after the initial auth check.
function delayedPost(path: string, headers: Record<string, string>, data: unknown) {
  let reading!: () => void;
  let finish!: () => void;
  const started = new Promise<void>((resolve) => { reading = resolve; });
  const completed = new Promise<void>((resolve) => { finish = resolve; });
  const body = new ReadableStream({
    async pull(controller) {
      reading();
      await completed;
      controller.enqueue(new TextEncoder().encode(typeof data === "string" ? data : JSON.stringify(data)));
      controller.close();
    },
  }, { highWaterMark: 0 });
  const init = { method: "POST", headers: { ...https, "content-type": "application/json", ...headers }, body, duplex: "half" };
  return { request: new Request(origin + path, init), started, finish };
}

beforeEach(async () => {
  vi.stubEnv("PUBLIC_BASE_URL", origin);
  vi.stubEnv("DEPUTY_STORE", "sqlite");
  vi.stubEnv("DEPUTY_STORE_DIR", home);
  vi.stubEnv("DEPUTY_RAILWAY_CLIENT_ID", "client");
  vi.stubEnv("DEPUTY_OWNER_RAILWAY_USER_ID", "owner");
  vi.stubEnv("DEPUTY_SESSION_SECRET", "synthetic-session-key".repeat(2));
  store = getStore();
  store.sqlite!.exec("DELETE FROM records");
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });
afterAll(() => { store?.sqlite?.close(); rmSync(home, { recursive: true, force: true }); });

describe("owner-only session access", () => {
  it.each(["cookie expires", "owner changes"])("rejects a delayed browser approval when the %s", async (change) => {
    const body = { answers: [{ interactionId: "action", optionId: "approve" }] };
    const delayed = delayedPost(session, { cookie: cookie(), origin }, body);
    const caller = auth(delayed.request);
    await delayed.started;
    if (change === "cookie expires") {
      vi.useFakeTimers({ toFake: ["Date"] }).setSystemTime(Date.now() + 8 * 3_600_000);
    } else {
      vi.stubEnv("DEPUTY_OWNER_RAILWAY_USER_ID", "different-owner");
    }
    delayed.finish();
    expect(await caller).toBeNull();
    expect(await delayed.request.json()).toEqual(body);
  });

  it("isolates named and shared sessions on account rotation while preserving access across fresh cookies", async () => {
    const workId = "wrun_imported";
    const web = () => auth(post(primary, { cookie: cookie(), origin }));
    const context = (sessionId: string) => ({ sessionId, request: new Request(origin + "/eve/v1/session/" + sessionId + "/stream") });
    const original = (await web())!;
    await openPrimaryChat(post(primary, { cookie: cookie(), origin }), async () => id);
    await rememberWorkSession(workId);
    expect(await ownerSessionSharing(original, context(id))).toBe(true);
    expect(await ownerSessionSharing(original, context(workId))).toBe(true);
    expect(await ownerSessionSharing(original, context("wrun_unscoped"))).toBe(false);
    const phone = (await auth(post(primary, bearer(await signInAndroid()))))!;
    expect(phone.principalId).toBe(original.principalId);
    expect(await ownerSessionSharing(phone, context(workId))).toBe(false);
    vi.stubEnv("DEPUTY_SESSION_SECRET", "renewed-key".repeat(4));
    const refreshed = (await web())!;
    expect(refreshed.principalId).toBe(original.principalId);
    expect(await ownerSessionSharing(refreshed, context(workId))).toBe(true);

    vi.stubEnv("DEPUTY_OWNER_RAILWAY_USER_ID", "other-owner");
    const changed = (await web())!;
    expect(changed.principalId).not.toBe(original.principalId);
    expect(ownerSessionAccess(original)).toBe(false);
    expect(ownerSessionAccess({ ...changed, principalId: original.principalId })).toBe(false);
    expect(await ownerSessionSharing(changed, context(id))).toBe(false);
    await rememberWorkSession(workId);
    expect(await ownerSessionSharing(changed, context(workId))).toBe(false);
    expect(JSON.stringify(store!.sqlite!.prepare("SELECT * FROM records").all())).not.toContain(workId);

    vi.stubEnv("DEPUTY_OWNER_RAILWAY_USER_ID", "owner");
    expect(await ownerSessionSharing(original, context(workId))).toBe(true);
    vi.useFakeTimers();
    vi.advanceTimersByTime(91 * 86_400_000);
    expect(await ownerSessionSharing(original, context(workId))).toBe(false);
  });
});

describe("Android sign-in", () => {
  it.each(["revoke", "sign-out", "replace", "expire", "change primary"])(
    "rejects a message when permission changes during upload (%s)", async (change) => {
      const token = await signInAndroid();
      await openPrimaryChat(post(primary, bearer(token)), async () => id);
      const delayed = delayedPost(session, bearer(token), { message: "Hello" });
      const caller = auth(delayed.request);
      await delayed.started;
      if (change === "revoke") await revoke();
      if (change === "sign-out") await signOutPhone(post("/api/phone/sign-out", bearer(token)));
      if (change === "replace") await signInAndroid();
      if (change === "expire") vi.useFakeTimers({ toFake: ["Date"] }).setSystemTime(Date.now() + 31 * 86_400_000);
      if (change === "change primary") await openPrimaryChat(post(primary, bearer(token)), async () => "wrun_next");
      delayed.finish();
      expect(await caller).toBeNull();
    },
  );

  it("expires the signed owner session and Android authorization during a delayed confirmation upload", async () => {
    const { browser, csrf } = await consent();
    const delayed = delayedPost("/api/phone/authorize", { ...browser, "content-type": "application/x-www-form-urlencoded" }, "csrf=" + csrf);
    const result = authorizeAndroid(delayed.request);
    await delayed.started;
    vi.useFakeTimers({ toFake: ["Date"] }).setSystemTime(Date.now() + 9 * 3_600_000);
    delayed.finish();
    expect((await result).status).toBe(403);
    expect(await hasAndroidSession()).toBe(false);
  });

  it("only accepts the registered client, exact callback, single state and an S256 challenge", async () => {
    expect(loginDestination("/auth/android")).toBe("/");
    const invalid: Record<string, string>[] = [
      { redirect_uri: "https://evil.invalid" }, { redirect_uri: authorization.redirect_uri + "/extra" },
      { code_challenge_method: "plain" }, { code_challenge: "bad" }, { state: "bad" },
      { response_type: "token" }, { client_id: "other" }, { redirect: "any" },
    ];
    for (const change of invalid) {
      const bad = await start(new URLSearchParams({ ...authorization, ...change }));
      expect(bad.status).toBe(400);
      expect(bad.headers.has("location")).toBe(false);
      expect(bad.headers.has("set-cookie")).toBe(false);
    }
    const duplicate = new URLSearchParams(authorization);
    duplicate.append("state", state);
    expect((await start(duplicate)).status).toBe(400);
    expect(await getStore().list("phone/")).toEqual([]);
  });

  it("requires the same signed browser and explicit form confirmation, without silently replacing a session", async () => {
    const token = await signInAndroid();
    const { browser, csrf, transaction } = await consent();
    const invalid: Record<string, string>[] = [
      { origin }, { cookie: browser.cookie }, { ...browser, origin: "null" }, { ...browser, origin: "https://other.invalid" },
      { ...browser, authorization: "Bearer test" }, { ...browser, "sec-fetch-site": "cross-site" },
      { cookie: cookie() + "; " + transaction, origin }, { cookie: cookie(), origin },
    ];
    for (const bad of invalid) {
      const results = [await submit(csrf, bad)];
      if (bad.cookie === browser.cookie || !bad.cookie) results.push(await revokeAndroid(post("/api/phone/revoke", bad)));
      for (const result of results) {
        expect(result.status).toBe(403);
        expect(result.headers.get("cache-control")).toContain("no-store");
        expect(result.headers.has("location")).toBe(false);
      }
    }
    expect((await submit("incorrect", browser)).status).toBe(403);
    expect((await submit((await consent()).csrf, browser)).status).toBe(403);
    const result = await submit(csrf, browser);
    expect(result.status).toBe(303);
    expect(result.headers.get("set-cookie")).toContain("Max-Age=0");
    expect(result.headers.get("location")).not.toContain(token);
    expect((await submit(csrf, browser)).status).toBe(409);
    expect(await auth(post(primary, bearer(token)))).toBeTruthy();
    vi.stubEnv("DEPUTY_RAILWAY_CLIENT_ID", undefined);
    vi.stubEnv("DEPUTY_OWNER_RAILWAY_USER_ID", undefined);
    vi.stubEnv("DEPUTY_SESSION_SECRET", undefined);
    vi.stubEnv("DEPUTY_OWNER_TOKEN", "token-only".repeat(4));
    expect((await start()).status).toBe(403);
  });

  it("never issues an Android session on a missing, malformed or wrong verifier", async () => {
    const code = await authorize();
    expect((await exchangePhone(post("/api/phone/exchange", {}, { code }))).status).toBe(400);
    expect((await exchange(code, "a".repeat(42))).status).toBe(400);
    expect((await exchange(code, "a".repeat(129))).status).toBe(400);
    expect((await exchange(code, "a".repeat(43))).status).toBe(401);
    expect(await hasAndroidSession()).toBe(false);
    expect((await exchange(code)).status).toBe(200);
    expect((await exchange(code)).status).toBe(401);
  });

  it("protects the original TLS transport and native-only claim before trusting proxy headers", async () => {
    for (const path of ["/api/phone/authorize", "/api/phone/revoke", "/api/phone/exchange", "/api/phone/sign-out", primary, session + "/stream"]) {
      for (const proto of ["", "http", "http, https"]) {
        const response = proxy(new NextRequest(origin + path, {
          headers: { host, "x-forwarded-proto": proto, authorization: "Bearer dpm1_" + "A".repeat(43) },
        }));
        expect(response.status).toBe(403);
      }
    }
    for (const path of ["/api/hub/messages", "/api/phone", "/api/model-settings", "/eve/v1/t3/callback", session + "/cancel"]) {
      expect(proxy(new NextRequest(origin + path, { headers: {
        ...https, ...bearer("dpm1_" + "A".repeat(43)), cookie: cookie(),
      } })).status).toBe(403);
    }
    const code = await authorize();
    for (const headers of [{ cookie: cookie() }, { origin }, { origin: "null" }, { referer: origin },
      { "sec-fetch-site": "none" }, { authorization: "Bearer test" }, { host: "other.example" }]) {
      expect((await exchangePhone(post("/api/phone/exchange", headers, { code, codeVerifier: verifier }))).status).toBe(403);
    }
    expect((await exchangePhone(post("/api/phone/exchange?code=bad", {}, { code }))).status).toBe(400);
    expect((await exchangePhone(post("/api/phone/exchange", {}, { code, codeVerifier: verifier, extra: true }))).status).toBe(400);
    expect((await exchange("x".repeat(4096))).status).toBe(413);
    expect((await exchange(code)).status).toBe(200);
  });

  it("claims a code once across concurrent requests, retains only hashed credentials and replaces on redemption", async () => {
    const code = await authorize();
    expect(code).toMatch(/^[\w-]{43}$/);
    const results = await Promise.all(Array.from({ length: 5 }, () => exchange(code)));
    expect(results.map((r) => r.status).sort()).toEqual([200, 401, 401, 401, 401]);
    const success = results.find((r) => r.ok)!;
    expect(success.headers.get("cache-control")).toContain("no-store");
    const { token } = await success.json();
    expect(token).toMatch(/^dpm1_[\w-]{43}$/);
    const before = await authorize();
    const next = await authorize();
    expect((await exchange(before)).status).toBe(401);
    expect(await auth(post(primary, bearer(token)))).toBeTruthy();
    const stored = JSON.stringify(store!.sqlite!.prepare("SELECT * FROM records").all());
    for (const secret of [token, code, next, verifier, challenge]) expect(stored).not.toContain(secret);
    const replacement = (await (await exchange(next)).json()).token;
    expect(await auth(post(primary, bearer(token)))).toBeNull();
    expect((await signOutPhone(post("/api/phone/sign-out", bearer(token)))).status).toBe(401);
    expect((await signOutPhone(post("/api/phone/sign-out", bearer(replacement)))).status).toBe(204);
    expect(await auth(post(primary, bearer(replacement)))).toBeNull();
  });

  it("limits unsuccessful guesses, expires authorizations and revokes across identity changes", async () => {
    const pending = await authorize();
    const attempts = [];
    for (let i = 0; i < 15; i++) attempts.push(await exchange("x".repeat(43)));
    expect(attempts.at(-1)?.status).toBe(429);
    expect(attempts.at(-1)?.headers.get("retry-after")).toBeTruthy();
    vi.useFakeTimers();
    vi.advanceTimersByTime(301_000);
    expect((await exchange(pending)).status).toBe(401);
    const token = await signInAndroid();
    vi.stubEnv("DEPUTY_SESSION_SECRET", "different".repeat(5));
    expect(await auth(post(primary, bearer(token)))).toBeNull();
    vi.stubEnv("DEPUTY_SESSION_SECRET", "synthetic-session-key".repeat(2));
    vi.stubEnv("DEPUTY_OWNER_RAILWAY_USER_ID", "changed");
    expect(await auth(post(primary, bearer(token)))).toBeNull();
    const current = await signInAndroid();
    vi.advanceTimersByTime(31 * 86_400_000);
    expect(await auth(post(primary, bearer(current)))).toBeNull();
  });

  it("confines the phone to text, structured decisions and bounded history of the exact current primary", async () => {
    const token = await signInAndroid();
    const headers = bearer(token);
    const permitted = post(session, { ...headers, accept: "application/json" }, { message: "Hello" });
    expect(await auth(permitted.clone())).toBeNull();
    const result = await openPrimaryChat(post(primary, headers), async (address) => {
      expect(address).toBe("primary:" + configuredOwnerScope());
      return id;
    });
    expect(result.status).toBe(200);
    const user = await auth(permitted);
    expect(user?.principalType).toBe("user");
    expect(ownerSessionAccess(user!)).toBe(true);
    expect(await permitted.json()).toEqual({ message: "Hello" });
    expect(JSON.stringify(user)).not.toContain(token);
    const stream = (path: string) => auth(new Request(origin + path, { headers: { ...https, ...headers } }));
    expect(await stream(session + "/stream")).toBeNull();
    expect(await stream(session + "/stream?follow=false")).toBeTruthy();
    expect(await auth(post(session, { ...headers, accept: "application/x-ndjson" }, { message: "Hello" }))).toBeNull();
    expect(await auth(post(session + "?startIndex=0", headers, { message: "Hello" }))).toBeNull();
    expect(await stream(session + "/stream?startIndex=19&includeTailIndex=1&follow=false")).toBeTruthy();
    for (const path of ["/eve/v1/session", "/eve/v1/session/another", session + "/clear", session + "?token=bad",
      session + "/stream", primary + "?other=1", "/api/phone", "/api/model-settings", "/api/hub/messages", "/dashboard"]) {
      expect(await auth(post(path, headers, { message: "Hello" }))).toBeNull();
    }
    for (const path of [session + "/descendants/stream", session + "/stream?startIndex=0&startIndex=1",
      session + "/stream?follow=true", session + "/stream?token=bad", "/eve/v1/session/other/stream", session + "/stubs"]) {
      expect(await stream(path)).toBeNull();
    }
    for (const bad of [{ forwardedPrincipal: {} }, { callback: {} }, { clientContext: {} }, { turnPolicy: "steer" }]) {
      expect(await auth(post(session, headers, { message: "Hello", ...bad }))).toBeNull();
    }
    for (const bad of [{ cookie: cookie() }, { origin }, { referer: origin }, { "sec-fetch-mode": "cors" }]) {
      expect(await auth(post(primary, { ...headers, ...bad }))).toBeNull();
    }
    await getStore().put("primary-chat/v1/" + configuredOwnerScope(), { sessionHash: sha256("other") });
    expect(await auth(post(session, headers, { message: "Hello" }))).toBeNull();
  });

  it("allows explicit phone decisions on web proposals and rechecks them at execution after revocation", async () => {
    const token = await signInAndroid();
    await openPrimaryChat(post(primary, bearer(token)), async () => id);
    const tool = "personal_memory__change";
    const input = { action: "save", text: "Prefer short answers" };
    const ctx = pilotCall(tool, input, "call", id);
    expect(await requestOwnerApproval(ctx, tool, input)).toBe("user-approval");
    const responder = await auth(post(session, bearer(token), { answers: [{ interactionId: "i", optionId: "approve" }] }));
    const response = {
      session: { id, initiator: pilotOwner() },
      request: { callId: ctx.callId, interactionId: "i", toolName: tool, toolInput: input, principal: pilotOwner() },
      response: { principal: responder!, decision: "approve" as const },
    };
    expect((await ownerApprovalResponse(response)).status).toBe("allowed");
    const phone = { ...ctx, session: { ...ctx.session, auth: { current: responder!, initiator: pilotOwner() } } };
    expect(isOwnerChat(phone.session)).toBe(true);
    const pending = await authorize();
    expect((await revoke()).status).toBe(204);
    expect((await exchange(pending)).status).toBe(401);
    expect((await ownerApprovalResponse(response)).status).toBe("rejected");
    expect(await requestOwnerApproval({ ...phone, callId: "stale" }, tool, input)).toMatchObject({ type: "denied" });
    await expect(consumeOwnerApproval({ ...ctx, approval: { responder: responder! } }, tool, input)).rejects.toThrow();
  });

  it("allows a browser to approve phone proposals while signed in and keeps later browser turns usable", async () => {
    const token = await signInAndroid();
    await openPrimaryChat(post(primary, bearer(token)), async () => id);
    const owner = await auth(post(session, bearer(token), { message: "New preference" }));
    const tool = "personal_memory__change";
    const input = { action: "save", text: "Prefer short answers" };
    const ctx = pilotCall(tool, input, "call", id);
    const phone = { ...ctx, session: { ...ctx.session, auth: { current: owner!, initiator: owner! } } };
    expect(await requestOwnerApproval(phone, tool, input)).toBe("user-approval");
    const approved = await approveCall(phone, tool, input);
    const another = { ...phone, callId: "another" };
    expect(await requestOwnerApproval(another, tool, input)).toBe("user-approval");
    await signInAndroid();
    await expect(consumeOwnerApproval(approved, tool, input)).rejects.toThrow();
    await expect(approveCall(another, tool, input)).rejects.toThrow();
    const browser = { ...ctx, callId: "browser", session: { ...ctx.session, auth: { current: pilotOwner(), initiator: owner! } } };
    expect(await requestOwnerApproval(browser, tool, input)).toBe("user-approval");
    await expect(consumeOwnerApproval(await approveCall(browser, tool, input), tool, input)).resolves.toBeUndefined();
  });
});
