import { createHash } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import google from "../agent/channels/google";
import {
  completeGoogleConnect, disconnectGoogle, getGoogleGrant, googleReader, startGoogleConnect,
} from "../agent/lib/google/oauth";
import { getGoogleStatus } from "../agent/lib/google/status";
import { listItems } from "../agent/lib/items";
import { getStore } from "../agent/lib/store";
import { ownerAuth, ownerCookie, ownerSessionBinding } from "../apps/web/lib/owner";
import { baseUrl, begin, calendarScope, connect, current, googleDeps, googleEnv, token } from "./google-fixture";

const events = new URL("https://www.googleapis.com/calendar/v3/calendars/primary/events");
beforeEach(googleEnv);
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("Google authorization", () => {
  it("uses only the selected Google service with PKCE, offline access and an exact callback", async () => {
    const deps = googleDeps();
    const { url, params } = await begin(deps, ["calendar"]);
    expect(url.origin).toBe("https://accounts.google.com");
    expect(url.searchParams.get("scope")).toBe(`openid ${calendarScope}`);
    expect(url.searchParams.get("access_type")).toBe("offline");
    expect(url.searchParams.get("redirect_uri")).toBe(`${baseUrl}/eve/v1/google/callback`);
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.href).not.toContain("fixture-secret");
    deps.fetchFn.mockResolvedValueOnce(Response.json({ ...token, refresh_token_expires_in: 7200 }))
      .mockResolvedValueOnce(Response.json({ sub: "fixture-account" }));
    await completeGoogleConnect(params, deps);
    const [endpoint, request] = deps.fetchFn.mock.calls[0];
    expect(endpoint).toBe("https://oauth2.googleapis.com/token");
    expect(request?.redirect).toBe("error");
    const body = request!.body as URLSearchParams;
    expect(body.get("redirect_uri")).toBe(url.searchParams.get("redirect_uri"));
    expect(createHash("sha256").update(body.get("code_verifier")!).digest("base64url"))
      .toBe(url.searchParams.get("code_challenge"));
    expect(await getGoogleStatus(deps.store)).toMatchObject({
      status: "active", services: ["calendar"], refreshExpiresAt: "2026-12-19T17:00:00.000Z",
    });
    const data = JSON.stringify(await getGoogleGrant(deps.store));
    for (const raw of ["fixture-access", "fixture-refresh", "fixture-account", "fixture-secret"]) expect(data).not.toContain(raw);
    expect(JSON.stringify(await getGoogleStatus(deps.store))).not.toContain("Enc");
    await expect(completeGoogleConnect(params, deps)).rejects.toThrow("already used");
    expect(deps.fetchFn).toHaveBeenCalledTimes(2);
  });

  it("refuses an expired or forged state, changed origin and missing configuration before exchange", async () => {
    const deps = googleDeps();
    const params = (await begin(deps)).params;
    await expect(completeGoogleConnect(new URLSearchParams("state=bad&code=x"), deps)).rejects.toThrow("unknown");
    await expect(completeGoogleConnect(params, { ...deps, now: () => new Date(+current + 600_000) })).rejects.toThrow("expired");
    const next = await begin(deps);
    vi.stubEnv("PUBLIC_BASE_URL", "https://other.example");
    await expect(completeGoogleConnect(next.params, deps)).rejects.toThrow("changed");
    vi.stubEnv("GOOGLE_CLIENT_SECRET", "");
    await expect(startGoogleConnect({ services: ["calendar"] }, deps)).rejects.toThrow("GOOGLE_CLIENT_SECRET");
    expect(deps.fetchFn).not.toHaveBeenCalled();
  });

  it("preserves prior scope selection and prevents account changes, partial grants and stale approvals", async () => {
    const deps = googleDeps();
    await connect(deps, ["calendar"]);
    const add = await begin(deps, ["gmail"]);
    expect(add.url.searchParams.get("scope")).toBe(token.scope);
    deps.fetchFn.mockResolvedValueOnce(Response.json(token)).mockResolvedValueOnce(Response.json({ sub: "another" }));
    await expect(completeGoogleConnect(add.params, deps)).rejects.toThrow("Different Google account");
    for (const partial of [{ ...token, scope: calendarScope }, { ...token, refresh_token: undefined }]) {
      deps.fetchFn.mockResolvedValueOnce(Response.json(partial));
      await expect(completeGoogleConnect((await begin(deps)).params, deps)).rejects.toThrow(/declined|offline/);
    }
    expect((await getGoogleStatus(deps.store)).services).toEqual(["calendar"]);
    const outstanding = await begin(deps);
    deps.fetchFn.mockResolvedValueOnce(new Response(null));
    expect(await disconnectGoogle(deps)).toEqual({ disconnected: true, revoked: true });
    const [path, req] = deps.fetchFn.mock.calls.at(-1)!;
    expect(path).toBe("https://oauth2.googleapis.com/revoke");
    expect((req!.body as URLSearchParams).get("token")).toBe("fixture-refresh");
    await expect(completeGoogleConnect(outstanding.params, deps)).rejects.toThrow("connection changed");
    expect(await getGoogleGrant(deps.store)).toBeNull();
  });

  it("refreshes on rejection, pins reads to enabled Google APIs, and persists the next access token", async () => {
    const deps = googleDeps();
    await connect(deps, ["calendar"]);
    const read = googleReader(deps, (await getGoogleGrant(deps.store))!);
    for (const url of ["https://example.net", "https://gmail.googleapis.com/gmail/v1/users/me/labels"]) {
      await expect(read(new URL(url))).rejects.toThrow("not enabled");
    }
    expect(deps.fetchFn).not.toHaveBeenCalled();
    deps.fetchFn.mockResolvedValueOnce(new Response(null, { status: 401 }))
      .mockResolvedValueOnce(Response.json({ access_token: "new-access", expires_in: 3600 }))
      .mockResolvedValueOnce(Response.json({ items: [] }))
      .mockResolvedValueOnce(Response.json({ items: [] }));
    await read(events);
    await read(events);
    expect(deps.fetchFn).toHaveBeenCalledTimes(4);
    expect((deps.fetchFn.mock.calls[1][1]?.body as URLSearchParams).get("refresh_token")).toBe("fixture-refresh");
    for (const [, init] of deps.fetchFn.mock.calls.slice(2)) {
      expect(init?.headers).toEqual({ authorization: "Bearer new-access" });
      expect(init?.redirect).toBe("error");
    }
  });

  it("creates a single actionable warning for a revoked grant and clears it on reconnect", async () => {
    const deps = googleDeps();
    await connect(deps);
    const expired = { ...deps, now: () => new Date(+current + 3600_000) };
    const read = googleReader(expired, (await getGoogleGrant(deps.store))!);
    deps.fetchFn.mockResolvedValueOnce(Response.json({ error: "invalid_grant" }, { status: 400 }));
    await expect(read(events)).rejects.toThrow("Reconnect");
    await expect(read(events)).rejects.toThrow("changed");
    expect(deps.fetchFn).toHaveBeenCalledTimes(1);
    expect((await getGoogleStatus(deps.store)).status).toBe("needs_reauth");
    expect(await listItems(deps.store)).toMatchObject([{ status: "waiting_owner", notify: "interrupt" }]);
    await connect(deps);
    expect(await listItems(deps.store)).toMatchObject([{ status: "done" }]);
  });

  it("stops requests when a timed grant expires, even before the access token's normal expiry", async () => {
    const deps = googleDeps();
    const { params } = await begin(deps);
    deps.fetchFn.mockResolvedValueOnce(Response.json({ ...token, refresh_token_expires_in: 300 }))
      .mockResolvedValueOnce(Response.json({ sub: "fixture-account" }));
    await completeGoogleConnect(params, deps);
    deps.fetchFn.mockClear();
    const read = googleReader({ ...deps, now: () => new Date(+current + 300_000) }, (await getGoogleGrant(deps.store))!);
    await expect(read(events)).rejects.toThrow("Reconnect");
    expect(deps.fetchFn).not.toHaveBeenCalled();
    expect((await getGoogleStatus(deps.store)).status).toBe("needs_reauth");
  });

  it("a late refresh cannot restore a disconnected account, even if remote revocation fails", async () => {
    const deps = googleDeps();
    await connect(deps);
    const read = googleReader({ ...deps, now: () => new Date(+current + 3600_000) }, (await getGoogleGrant(deps.store))!);
    deps.fetchFn.mockImplementationOnce(async () => {
      expect(await disconnectGoogle(deps)).toEqual({ disconnected: true, revoked: false });
      return Response.json(token);
    }).mockRejectedValueOnce(new Error("network unavailable"));
    await expect(read(events)).rejects.toThrow("changed");
    expect((await getGoogleStatus(deps.store)).status).toBe("not_connected");
  });

  it("requires a signed-in browser for the callback and redirects back without authorization parameters", async () => {
    for (const key of ["DEPUTY_RAILWAY_CLIENT_ID", "DEPUTY_RAILWAY_CLIENT_SECRET", "DEPUTY_OWNER_RAILWAY_USER_ID", "DEPUTY_SESSION_SECRET"]) {
      vi.stubEnv(key, undefined);
    }
    vi.stubEnv("DEPUTY_OWNER_TOKEN", "test".repeat(12));
    vi.stubEnv("DEPUTY_STORE", "file");
    vi.stubEnv("DEPUTY_STORE_DIR", mkdtempSync(join(tmpdir(), "deputy-google-")));
    const cookie = ownerCookie(ownerAuth()!).split(";")[0];
    const { params } = await begin({ store: getStore(), ownerSession: ownerSessionBinding(new Headers({ cookie })) });
    const route = (google as unknown as { routes: { handler: (request: Request) => Promise<Response> }[] }).routes[0];
    const url = `${baseUrl}/eve/v1/google/callback?${params}`;
    expect((await route.handler(new Request(url))).status).toBe(401);
    const fetchFn = vi.fn<typeof fetch>().mockResolvedValueOnce(Response.json(token)).mockResolvedValueOnce(Response.json({ sub: "fixture" }));
    vi.stubGlobal("fetch", fetchFn);
    const other = ownerCookie(ownerAuth()!).split(";")[0];
    expect((await route.handler(new Request(url, { headers: { cookie: other } }))).status).toBe(400);
    const legacy = await begin({ store: getStore() });
    const unbound = `${baseUrl}/eve/v1/google/callback?${legacy.params}`;
    expect((await route.handler(new Request(unbound, { headers: { cookie } }))).status).toBe(400);
    expect(fetchFn).not.toHaveBeenCalled();
    const response = await route.handler(new Request(url, { headers: { cookie } }));
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/dashboard#google");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    expect((await route.handler(new Request(url, { headers: { cookie } }))).status).toBe(400);
  });
});
