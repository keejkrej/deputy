import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { sha256 } from "../agent/lib/crypto";
import { configuredOwnerScope } from "../agent/lib/owner-scope";
import { openPrimaryChat } from "../agent/lib/primary-chat";
import { getStore } from "../agent/lib/store";
import { ownerAuth, ownerCookie } from "../apps/web/lib/owner";

const origin = "https://deputy.example";
const endpoint = origin + "/eve/v1/chat/primary";
const home = mkdtempSync(join(tmpdir(), "deputy-primary-"));
const key = () => "primary-chat/v1/" + configuredOwnerScope();
const cookie = () => ownerCookie(ownerAuth()!).split(";")[0];
const signed = (headers: Record<string, string> = {}, body?: string) =>
  new Request(endpoint, { method: "POST", headers: { origin, cookie: cookie(), ...headers }, body });
let store: ReturnType<typeof getStore>;

beforeEach(() => {
  vi.stubEnv("PUBLIC_BASE_URL", origin);
  vi.stubEnv("DEPUTY_RAILWAY_CLIENT_ID", "test-client");
  vi.stubEnv("DEPUTY_OWNER_RAILWAY_USER_ID", randomUUID());
  vi.stubEnv("DEPUTY_SESSION_SECRET", "test-secret".repeat(4));
  vi.stubEnv("DEPUTY_STORE", "sqlite");
  vi.stubEnv("DEPUTY_STORE_DIR", home);
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("Unexpected network request")));
  store = getStore();
});
afterEach(() => {
  expect(fetch).not.toHaveBeenCalled();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});
afterAll(() => {
  store?.sqlite?.close();
  rmSync(home, { recursive: true, force: true });
});

describe("one signed owner conversation", () => {
  it("uses one server-selected address across devices and stores only an ID digest", async () => {
    const owner = configuredOwnerScope()!;
    const open = vi.fn(async (_address: string) => "wrun_first");
    const results = await Promise.all(Array.from({ length: 5 }, () => openPrimaryChat(signed(), open)));
    for (const result of results) {
      expect(result.status).toBe(200);
      expect(result.headers.get("cache-control")).toContain("no-store");
      expect(await result.json()).toEqual({ sessionId: "wrun_first" });
    }
    expect(open).toHaveBeenCalledWith("primary:" + owner, expect.objectContaining({
      authenticator: "deputy-cookie", principalType: "user", attributes: { deputyScope: owner },
    }));
    for (const [address] of open.mock.calls) expect(address).toBe("primary:" + owner);
    expect((await store.get(key()))?.value).toEqual({ sessionHash: sha256("wrun_first") });
    expect(JSON.stringify(store.sqlite!.prepare("SELECT * FROM records").all())).not.toContain("wrun_first");
    vi.stubEnv("DEPUTY_SESSION_SECRET", "new-session-key".repeat(3));
    expect((await openPrimaryChat(signed({}, ""), open)).status).toBe(200);
    expect(open).toHaveBeenLastCalledWith("primary:" + owner, expect.anything());
  });

  it("never creates a chat for unsigned, cross-site, service or body-bearing requests", async () => {
    const open = vi.fn(async () => "wrong");
    for (const request of [
      signed({ cookie: "" }), signed({ origin: "https://not-deputy.example" }), signed({ "sec-fetch-site": "cross-site" }),
      signed({ origin: "" }), new Request(endpoint, { method: "POST", headers: { cookie: cookie() } }),
    ]) {
      const response = await openPrimaryChat(request, open);
      expect(response.status).toBe(403);
      expect(response.headers.get("cache-control")).toContain("no-store");
      expect(await response.text()).toBe("");
    }
    for (const request of [
      new Request(endpoint), new Request(endpoint + "?id=mine", signed()), signed({}, '{"message":"test"}'),
      signed({}, '{"answers":[{"optionId":"approve"}]}'),
    ]) expect((await openPrimaryChat(request, open)).status).toBe(400);

    vi.stubEnv("DEPUTY_RAILWAY_CLIENT_ID", undefined);
    vi.stubEnv("DEPUTY_RAILWAY_CLIENT_SECRET", undefined);
    vi.stubEnv("DEPUTY_OWNER_RAILWAY_USER_ID", undefined);
    vi.stubEnv("DEPUTY_SESSION_SECRET", undefined);
    const token = "test-token".repeat(4);
    vi.stubEnv("DEPUTY_OWNER_TOKEN", token);
    expect((await openPrimaryChat(signed({ cookie: "", authorization: "Bearer " + token }), open)).status).toBe(403);
    expect(open).not.toHaveBeenCalled();
  });

  it("rejects an owner change before and during resolution, including prior signed cookies", async () => {
    const previous = signed();
    const previousKey = key();
    const response = await openPrimaryChat(signed(), async () => {
      vi.stubEnv("DEPUTY_OWNER_RAILWAY_USER_ID", "other-owner");
      return "wrun_prior";
    });
    expect(response.status).toBe(403);
    expect(await response.text()).toBe("");
    expect(await store.get(previousKey)).toBeNull();
    const open = vi.fn(async () => "wrun_other");
    expect((await openPrimaryChat(previous, open)).status).toBe(403);
    expect(open).not.toHaveBeenCalled();
    expect(await (await openPrimaryChat(signed(), open)).json()).toEqual({ sessionId: "wrun_other" });
    expect(key()).not.toBe(previousKey);
    expect(open).toHaveBeenCalledWith("primary:" + configuredOwnerScope(), expect.anything());
  });

  it("keeps the active digest across failures and will not overwrite a newer rotation", async () => {
    await openPrimaryChat(signed(), async () => "wrun_active");
    for (const opening of [async () => { throw new Error("private stranded details"); }, async () => "../bad"]) {
      const failure = await openPrimaryChat(signed(), opening);
      expect(failure.status).toBe(503);
      expect(await failure.text()).toBe("");
      expect((await store.get(key()))?.value).toEqual({ sessionHash: sha256("wrun_active") });
    }
    for (const [stale, next] of [["wrun_active", "wrun_new"], ["wrun_raced", "wrun_current"]]) {
      const open = vi.fn(async () => next).mockImplementationOnce(async () => {
        await openPrimaryChat(signed(), async () => next);
        return stale;
      });
      const resolved = await openPrimaryChat(signed(), open);
      expect(await resolved.json()).toEqual({ sessionId: next });
      expect(open).toHaveBeenCalledTimes(2);
      expect((await store.get(key()))?.value).toEqual({ sessionHash: sha256(next) });
    }
  });
});
