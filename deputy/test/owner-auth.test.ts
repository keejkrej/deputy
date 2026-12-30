import { routeAuth } from "eve/channels/auth";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { publicBaseUrl } from "../agent/lib/config";
import { ownerOnlyAuth, ownerSessionAccess } from "../agent/lib/ownerAuth";
import { INGEST_AUTHENTICATOR, isUnattended } from "../agent/lib/sessionKind";
import { signIn, signOut } from "../apps/web/lib/auth";
import { hasOwnerSession, isLocalWebDev, isOwnerRequest, ownerAuth } from "../apps/web/lib/owner";

const origin = "https://deputy.example";
const token = "test-owner-".repeat(4);
const eve = (headers: Record<string, string>, method = "POST") =>
  new Request(`${origin}/eve/v1/session`, { method, headers });
const login = (value: unknown = token, site = origin) =>
  signIn(new Request(`${origin}/api/auth/sign-in`, {
    method: "POST", headers: { origin: site, "content-type": "application/json" }, body: JSON.stringify({ token: value }),
  }));

beforeEach(() => {
  for (const key of ["DEPUTY_RAILWAY_CLIENT_ID", "DEPUTY_RAILWAY_CLIENT_SECRET", "DEPUTY_OWNER_RAILWAY_USER_ID", "DEPUTY_SESSION_SECRET"]) {
    vi.stubEnv(key, undefined);
  }
  vi.stubEnv("PUBLIC_BASE_URL", origin);
  vi.stubEnv("DEPUTY_OWNER_TOKEN", token);
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("deployment origin", () => {
  it("uses the explicitly configured HTTPS origin or the Railway public domain", () => {
    expect(publicBaseUrl({ RAILWAY_PUBLIC_DOMAIN: "deputy.example" })).toBe(origin);
    expect(publicBaseUrl({ PUBLIC_BASE_URL: origin + "/", RAILWAY_PUBLIC_DOMAIN: "elsewhere.example" })).toBe(origin);
    expect(publicBaseUrl({ PUBLIC_BASE_URL: "http://localhost:3000", NODE_ENV: "development" })).toBe("http://localhost:3000");
    for (const base of ["", "http://localhost:3000", "http://deputy.example", "https://a@b", origin + "/x", origin + "?x", origin + "#x"]) {
      expect(() => publicBaseUrl({ PUBLIC_BASE_URL: base, NODE_ENV: "production" })).toThrow("PUBLIC_BASE_URL");
    }
  });

  it("keeps local Next access on loopback and turns it off on Railway even in development mode", () => {
    vi.stubEnv("NODE_ENV", "development");
    const headers = { host: "localhost:3000", origin: "http://localhost:3000" };
    expect(isLocalWebDev(new Headers(headers))).toBe(true);
    expect(isOwnerRequest(eve(headers))).toBe(true);
    expect(isOwnerRequest(eve({ ...headers, origin: "http://localhost:3001" }))).toBe(false);
    expect(isLocalWebDev(new Headers({ host: "public.example" }))).toBe(false);
    vi.stubEnv("RAILWAY_PROJECT_ID", "test-project");
    expect(isLocalWebDev(new Headers(headers))).toBe(false);
    expect(isOwnerRequest(eve(headers))).toBe(false);
  });
});

describe("single-credential mode", () => {
  it("permits only the owner bearer credential and keeps the ingest service separate", async () => {
    const auth = ownerOnlyAuth();
    const owner = await auth(eve({ authorization: `Bearer ${token}` }));
    expect(owner).toMatchObject({ principalType: "service", principalId: expect.stringMatching(/^deputy-service:[a-f0-9]{64}$/) });
    expect(ownerSessionAccess(owner!)).toBe(true);
    expect(JSON.stringify(owner)).not.toContain(token);
    for (const authorization of ["", "Bearer invalid", "Bearer " + "ingest".repeat(8), "Basic " + token]) {
      const result = await routeAuth(eve({ authorization }), [auth]);
      expect((result as Response).status).toBe(401);
      expect((result as Response).headers.get("www-authenticate")).toContain("Bearer");
    }
  });

  it("fails closed for missing, weak or partial configuration", async () => {
    for (const invalid of ["short", " ".repeat(40), undefined]) {
      vi.stubEnv("DEPUTY_OWNER_TOKEN", invalid);
      expect(ownerAuth()).toBeNull();
      expect((await login()).status).toBe(503);
    }
    vi.stubEnv("DEPUTY_OWNER_TOKEN", token);
    vi.stubEnv("DEPUTY_RAILWAY_CLIENT_ID", "any");
    expect((await login()).status).toBe(503);
    expect(await ownerOnlyAuth()(eve({ authorization: `Bearer ${token}` }))).toBeNull();
  });

  it("rejects cross-origin, oversized and incorrect credentials without reflecting them", async () => {
    expect((await login(token, "https://other.example")).status).toBe(403);
    for (const value of ["wrong", "x".repeat(1200), null, 0, { token }]) {
      const response = await login(value);
      expect(response.status).toBe(401);
      expect(response.headers.has("set-cookie")).toBe(false);
      expect(await response.text()).toBe("");
    }
  });

  it("accepts the signed browser cookie on both services and requires the right origin for writes", async () => {
    const response = await login();
    const setCookie = response.headers.get("set-cookie")!;
    expect(response.status).toBe(204);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(setCookie).toMatch(/^__Host-deputy-session=.+; Max-Age=28800; Path=\/; HttpOnly; Secure; SameSite=Lax$/);
    expect(setCookie).not.toContain(token);
    const cookie = setCookie.split(";")[0];
    const valid = eve({ cookie, origin });
    expect(hasOwnerSession(valid.headers)).toBe(true);
    expect(isOwnerRequest(valid)).toBe(true);
    const auth = ownerOnlyAuth();
    const owner = await auth(valid);
    expect(owner?.principalType).toBe("user");
    expect(ownerSessionAccess(owner!)).toBe(true);
    expect(await auth(eve({ cookie }, "GET"))).toEqual(owner);
    expect(await auth(eve({ cookie, origin, authorization: "Bearer invalid" }))).toBeNull();
    const invalidHeaders: Record<string, string>[] = [{ cookie }, { cookie, origin: "https://elsewhere.example" }, { cookie: cookie + "x", origin }];
    for (const headers of invalidHeaders) {
      const invalid = eve(headers);
      expect(isOwnerRequest(invalid)).toBe(false);
      expect(await auth(invalid)).toBeNull();
    }
    expect(signOut(eve({ cookie })).status).toBe(403);
    expect(signOut(valid).headers.get("set-cookie")).toContain("__Host-deputy-session=; Max-Age=0;");
    vi.stubEnv("DEPUTY_OWNER_TOKEN", "different-token".repeat(4));
    expect(hasOwnerSession(valid.headers)).toBe(false);
    vi.stubEnv("DEPUTY_OWNER_TOKEN", token);
    vi.useFakeTimers();
    vi.advanceTimersByTime(8 * 60 * 60 * 1000);
    expect(hasOwnerSession(valid.headers)).toBe(false);
  });

  it("keeps a schedule or event session unattended after the owner joins it", async () => {
    const current = await ownerOnlyAuth()(eve({ authorization: `Bearer ${token}` }));
    const ingest = { authenticator: INGEST_AUTHENTICATOR, principalId: "ingest:calendar", principalType: "service", attributes: {} } as const;
    const app = { authenticator: "app", principalId: "eve:app", principalType: "runtime", attributes: {} } as const;
    for (const initiator of [app, ingest]) {
      expect(ownerSessionAccess(initiator)).toBe(false);
      expect(isUnattended({ auth: { initiator, current: current! } })).toBe(true);
    }
    expect(isUnattended({ auth: { initiator: current!, current: current! } })).toBe(false);
  });
});
