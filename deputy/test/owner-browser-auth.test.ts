import { createHash } from "node:crypto";
import { exportJWK, generateKeyPair, SignJWT, type JWTPayload } from "jose";
import { unstable_getResponseFromNextConfig } from "next/experimental/testing/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ownerOnlyAuth, ownerSessionAccess } from "../agent/lib/ownerAuth";
import { androidConfirmation } from "../apps/web/lib/android-login";
import { signIn } from "../apps/web/lib/auth";
import { browserDestination } from "../apps/web/lib/login-destination";
import { hasOwnerSession, isOwnerRequest } from "../apps/web/lib/owner";
import { authorizeAndroid } from "../apps/web/lib/phone-server";
import { finishRailwayLogin } from "../apps/web/lib/railway-auth";

const origin = "https://deputy.example";
const issuer = "https://backboard.railway.com";
const callback = `${origin}/api/auth/callback/railway`;
const owner = "owner-user-id";
const client = "deputy-client";
const key = "test-key".repeat(5);
const signing = await generateKeyPair("ES256");
const jwk = { ...await exportJWK(signing.publicKey), alg: "ES256", use: "sig", kid: "test-key" };
const cookies = (response: Response) => response.headers.getSetCookie().map((entry) => entry.split(";")[0]).join("; ");

beforeEach(() => {
  vi.stubEnv("PUBLIC_BASE_URL", origin);
  vi.stubEnv("DEPUTY_RAILWAY_CLIENT_ID", client);
  vi.stubEnv("DEPUTY_RAILWAY_CLIENT_SECRET", "test-secret");
  vi.stubEnv("DEPUTY_OWNER_RAILWAY_USER_ID", owner);
  vi.stubEnv("DEPUTY_SESSION_SECRET", key);
  vi.stubEnv("DEPUTY_OWNER_TOKEN", "fallback".repeat(5));
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

async function begin(next = "/dashboard") {
  const started = await signIn(new Request(`${origin}/api/auth/sign-in`, {
    method: "POST", headers: { origin }, body: new URLSearchParams({ next }),
  }));
  expect(started.status).toBe(303);
  expect(started.headers.get("referrer-policy")).toBe("no-referrer");
  expect(started.headers.get("set-cookie")).toMatch(/Max-Age=600; Path=\/; HttpOnly; Secure; SameSite=Lax/);
  const authorization = new URL(started.headers.get("location")!);
  const flow = authorization.searchParams;
  const cookie = cookies(started);
  const params = new URLSearchParams({ code: "authorization-code", state: flow.get("state")!, iss: issuer });
  const finish = (browserCookie = cookie) => finishRailwayLogin(new Request(`${callback}?${params}`, { headers: { cookie: browserCookie } }));
  return { authorization, flow, cookie, params, finish };
}

/** Exercise jose signature checks with a real ephemeral signing key and mock only Railway's endpoints. */
function fakeProvider(flow: URLSearchParams, claims: JWTPayload = {}, invalidSignature = false) {
  const exchanges: RequestInit[] = [];
  const network = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : input.toString();
    if (url === `${issuer}/oauth/jwks`) return Response.json({ keys: [jwk] });
    if (url !== `${issuer}/oauth/token`) throw new Error("Unexpected request");
    exchanges.push(init!);
    const now = Math.floor(Date.now() / 1000);
    const id = await new SignJWT({
      sub: owner, iss: issuer, aud: client, exp: now + 3600, iat: now, nonce: flow.get("nonce"), ...claims,
    }).setProtectedHeader({ alg: "ES256", kid: jwk.kid }).sign(invalidSignature ? (await generateKeyPair("ES256")).privateKey : signing.privateKey);
    return Response.json({ access_token: "unused-test-token", id_token: id, token_type: "Bearer" });
  });
  vi.stubGlobal("fetch", network);
  return { exchanges, network };
}

describe("Login with Railway", () => {
  it("keeps the web login redirect private through Next's routing headers", async () => {
    // Keep the global Next.js ProcessEnv declarations out of the agent test project.
    const { default: nextConfig } = await vi.importActual<{ default: object }>("../apps/web/next.config");
    const policy = async (path: string) => (await unstable_getResponseFromNextConfig({
      url: origin + path, nextConfig,
    })).headers.get("referrer-policy");
    expect(await policy("/api/auth/sign-in")).toBe("no-referrer");
    expect(await policy("/api/auth/callback/railway")).toBe("no-referrer");
    expect(await policy("/dashboard")).toBe("strict-origin");
  });

  it("binds the Railway round trip to the app's original browser transaction and ignores caller-supplied return URLs", async () => {
    const app = new URLSearchParams({
      client_id: "deputy-android", response_type: "code", redirect_uri: "dev.deputy.chat://oauth/callback",
      code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM", code_challenge_method: "S256", state: "a".repeat(32),
    });
    const host = new URL(origin).host;
    const start = () => authorizeAndroid(new Request(origin + "/api/phone/authorize?" + app, {
      headers: { host, "x-forwarded-host": host, "x-forwarded-proto": "https" },
    }));
    const auth = await start();
    const other = await start();
    const login = new URL(auth.headers.get("location")!);
    expect(login.origin).toBe(issuer);
    expect(login.searchParams.get("redirect_uri")).toBe(callback);
    expect(login.searchParams.get("state")).not.toBe(app.get("state"));
    expect(login.searchParams.get("code_challenge")).not.toBe(app.get("code_challenge"));
    expect(login.href).not.toContain("deputy-android");
    const { exchanges } = fakeProvider(login.searchParams);
    const params = new URLSearchParams({
      code: "authorization-code", state: login.searchParams.get("state")!, iss: issuer, next: "https://wrong.invalid",
    });
    const finish = (cookie: string) => finishRailwayLogin(new Request(callback + "?" + params, { headers: { cookie } }));
    const issuerCookie = cookies(auth).split("; ").find((value) => value.startsWith("__Host-deputy-railway="))!;
    const swapped = cookies(other).split("; ").find((value) => value.startsWith("__Host-deputy-android="))!;
    for (const stale of [issuerCookie, issuerCookie + "; " + swapped]) {
      expect((await finish(stale)).headers.get("location")).toBe("/?login=failed");
    }
    expect(exchanges).toHaveLength(0);
    const result = await finish(cookies(auth));
    expect(result.headers.get("location")).toBe("/auth/android");
    const next = new Headers({ cookie: cookies(auth) + "; " + cookies(result) });
    expect(await androidConfirmation(next)).toMatchObject({ state: app.get("state"), challenge: app.get("code_challenge") });
    expect(exchanges).toHaveLength(1);
  });

  it("requests only openid, verifies the signed owner ID and issues a common web and Eve session", async () => {
    const { authorization, flow, cookie, finish } = await begin();
    expect(authorization.origin + authorization.pathname).toBe(`${issuer}/oauth/auth`);
    expect(Object.fromEntries(flow)).toMatchObject({
      scope: "openid", client_id: client, response_type: "code", redirect_uri: callback, code_challenge_method: "S256",
    });
    expect(flow.get("nonce")).toHaveLength(43);
    expect(flow.get("state")).toHaveLength(43);
    expect(flow.get("nonce")).not.toBe(flow.get("state"));
    expect(flow.has("client_secret")).toBe(false);
    expect(cookie).not.toContain(flow.get("state"));
    expect(hasOwnerSession(new Headers({ cookie }))).toBe(false);
    const { exchanges } = fakeProvider(flow);
    const result = await finish();
    expect(result.status).toBe(303);
    expect(result.headers.get("location")).toBe("/dashboard");
    expect(result.headers.getSetCookie()).toHaveLength(2);
    expect(result.headers.getSetCookie()[0]).toContain("Max-Age=0;");
    expect(exchanges).toHaveLength(1);
    expect(exchanges[0]).toMatchObject({ method: "POST", redirect: "error", cache: "no-store" });
    expect(new Headers(exchanges[0].headers).get("authorization")).toBe(`Basic ${Buffer.from(client + ":test-secret").toString("base64")}`);
    const body = exchanges[0].body as URLSearchParams;
    expect(Object.fromEntries(body)).toMatchObject({ grant_type: "authorization_code", code: "authorization-code", redirect_uri: callback });
    expect(createHash("sha256").update(body.get("code_verifier")!).digest("base64url")).toBe(flow.get("code_challenge"));

    const headers = new Headers({ cookie: cookies(result), origin });
    expect(headers.get("cookie")).not.toContain("unused-test-token");
    expect(hasOwnerSession(headers)).toBe(true);
    const request = new Request(`${origin}/eve/v1/session`, { method: "POST", headers });
    expect(isOwnerRequest(request)).toBe(true);
    const caller = await ownerOnlyAuth()(request);
    expect(caller?.principalType).toBe("user");
    expect(ownerSessionAccess(caller!)).toBe(true);
    vi.stubEnv("DEPUTY_OWNER_RAILWAY_USER_ID", "different-owner");
    expect(hasOwnerSession(headers)).toBe(false);
  });

  it("supports a registered public PKCE client, preserves deep links and refuses external return URLs", async () => {
    vi.stubEnv("DEPUTY_RAILWAY_CLIENT_SECRET", undefined);
    for (const [next, expected] of [["/s/session-123", "/s/session-123"], ["//elsewhere.example", "/"], ["https://elsewhere.example", "/"]]) {
      const flow = await begin(next);
      const { exchanges } = fakeProvider(flow.flow);
      const response = await flow.finish();
      expect(response.headers.get("location")).toBe(expected);
      expect(new Headers(exchanges[0].headers).has("authorization")).toBe(false);
      expect((exchanges[0].body as URLSearchParams).get("client_id")).toBe(client);
    }
  });

  it("keeps connector and Slack destinations through sign-in without sending them to Railway", async () => {
    for (const hash of [
      "t3", "google", "slack", "connections", "models", "items", "digest", "inbox",
      "itm_0123456789abcdef", "itm_google_abcdef0123456789", "itm_machine_mac_1-mini_abcdef0123",
    ]) {
      const path = `/dashboard#${hash}`;
      const next = browserDestination(new URL(`${origin}/dashboard?notice=private#${hash}`));
      expect(next).toBe(path);
      const flow = await begin(next);
      expect(flow.authorization.searchParams.has("next")).toBe(false);
      expect(flow.authorization.hash).toBe("");
      expect(flow.authorization.href).not.toContain("private");
      fakeProvider(flow.flow);
      expect((await flow.finish()).headers.get("location")).toBe(path);
    }
    expect(browserDestination(new URL(`${origin}/s/digest-123?code=private#fragment`))).toBe("/s/digest-123");
  });

  it("drops unknown fragments, encoded separators, malformed item IDs and arbitrary queries", async () => {
    for (const hash of [
      "unknown", "access_token=secret", "google?token=secret", "google#slack", "google%0d%0aLocation:evil",
      "itm_123", "itm_0123456789abcdefx", "itm_machine_../invalid_012345abcd", "itm_google_0123456789ABCDEf",
    ]) {
      const next = `/dashboard#${hash}`;
      expect(browserDestination(new URL(next, origin))).toBe("/dashboard");
      const flow = await begin(next);
      fakeProvider(flow.flow);
      expect((await flow.finish()).headers.get("location")).toBe("/dashboard");
    }
    for (const next of ["/dashboard?x=token#google", "/%2fother.example", "/s/id#token=secret", "/dashboard/../other#google"]) {
      const flow = await begin(next);
      fakeProvider(flow.flow);
      expect((await flow.finish()).headers.get("location")).toBe("/");
    }
  });

  it("rejects malformed, denied, expired or unbound transactions before code exchange", async () => {
    const { params, cookie, finish } = await begin();
    const other = await begin();
    const network = vi.fn();
    vi.stubGlobal("fetch", network);
    const failed = async (browserCookie = cookie) => {
      const result = await finish(browserCookie);
      expect(result.headers.get("location")).toBe("/?login=failed");
      expect(result.headers.getSetCookie()).toHaveLength(1);
      expect(result.headers.getSetCookie()[0]).toContain("Max-Age=0;");
    };
    await failed("");
    await failed(cookie + "x");
    await failed(other.cookie);
    params.set("error", "access_denied");
    await failed();
    params.delete("error");
    params.set("iss", "https://another.example");
    await failed();
    params.set("iss", issuer);
    params.append("code", "duplicate");
    await failed();
    params.set("code", "authorization-code");
    vi.useFakeTimers();
    vi.advanceTimersByTime(600_000);
    await failed();
    expect(network).not.toHaveBeenCalled();
  });

  it("rejects a different user, invalid JWT claims and signatures without giving anyone a session", async () => {
    const badClaims = [
      { sub: "other-account" }, { nonce: "different" }, { iss: "https://other.example" }, { aud: "other-client" },
      { exp: 1 }, { iat: 1 }, { azp: "another-app" }, { aud: [client, "another-app"] }, { nonce: undefined },
    ];
    for (const claims of [...badClaims, null]) {
      const { flow, finish } = await begin();
      fakeProvider(flow, claims ?? {}, claims === null);
      const result = await finish();
      expect(result.headers.get("location")).toBe("/?login=failed");
      expect(cookies(result)).not.toContain("__Host-deputy-session");
    }
  });

  it("requires the exact sign-in origin and disables bearer and password fallback in Railway mode", async () => {
    const token = "fallback".repeat(5);
    const request = (site: string) => new Request(`${origin}/api/auth/sign-in`, {
      method: "POST", headers: { origin: site, "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ token }),
    });
    expect((await signIn(request("https://other.example"))).status).toBe(403);
    expect((await signIn(request(origin))).status).toBe(415);
    expect(await ownerOnlyAuth()(request(origin))).toBeNull();
    vi.stubEnv("DEPUTY_OWNER_RAILWAY_USER_ID", undefined);
    expect((await signIn(request(origin))).status).toBe(503);
    expect(await ownerOnlyAuth()(request(origin))).toBeNull();
  });
});
