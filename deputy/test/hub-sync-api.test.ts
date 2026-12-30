import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { connectionKey, workerKey } from "../agent/lib/beeper/status";
import { randomToken, sha256 } from "../agent/lib/crypto";
import { MIRROR_MAX_BYTES, MirrorMessage } from "../agent/lib/hub/mirror-wire";
import * as stores from "../agent/lib/store";
import { hubConnectors, hubMessages, hubReview } from "../apps/web/lib/hub-server";
import { hubSync } from "../apps/web/lib/hub-sync";
import { ownerAuth, ownerCookie } from "../apps/web/lib/owner";
import { proxy } from "../apps/web/proxy";

const host = "deputy.example";
const origin = "https://" + host;
const url = origin + "/api/hub/sync";
const token = randomToken();
const verify = { version: 1, verify: true };
const now = new Date().toISOString();
const mail = {
  id: "lrz-" + "0".repeat(24), source: "lrz", chatKind: "email", conversationKey: "1".repeat(64),
  chatName: "Example subject", sender: "Sender", text: "Private mail", occurredAt: now, receivedAt: now, truncated: false,
};
const chat = {
  ...mail, id: "whatsapp-" + "2".repeat(24), source: "whatsapp", chatKind: "group", conversationKey: "3".repeat(64),
  senderKey: "4".repeat(64), text: "Private chat", channel: "requests", method: "rules", needsReview: true,
};
const batch = { version: 1, snapshotAt: now, messages: [mail, chat] };
let cookie: string;
let dir: string;
let store: ReturnType<typeof stores.sqliteStore>;

beforeEach(() => {
  vi.stubEnv("NODE_ENV", "production");
  vi.stubEnv("PUBLIC_BASE_URL", origin);
  vi.stubEnv("RAILWAY_SERVICE_ID", "service");
  vi.stubEnv("RAILWAY_ENVIRONMENT_NAME", "production");
  vi.stubEnv("RAILWAY_PUBLIC_DOMAIN", host);
  vi.stubEnv("DEPUTY_RAILWAY_CLIENT_ID", "client");
  vi.stubEnv("DEPUTY_OWNER_RAILWAY_USER_ID", "owner");
  vi.stubEnv("DEPUTY_SESSION_SECRET", randomToken());
  vi.stubEnv("DEPUTY_BEEPER_SERVER_CONFIGURED", "0");
  vi.stubEnv("DEPUTY_HUB_SYNC_SHA256", sha256(token));
  vi.stubEnv("DEPUTY_HUB_SYNC_OWNER_SHA256", sha256(JSON.stringify(["deputy:owner:v1", "railway", "owner"])));
  vi.stubGlobal("fetch", () => { throw new Error("Unexpected network request"); });
  cookie = ownerCookie(ownerAuth()!).split(";")[0];
  dir = mkdtempSync(join(tmpdir(), "deputy-hub-sync-"));
  store = stores.sqliteStore(dir);
  vi.spyOn(stores, "getStore").mockReturnValue(store);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

function send(payload: unknown = batch, extra: Record<string, string> = {}, target = url) {
  const headers = {
    host, "x-forwarded-host": host, "x-forwarded-proto": "https", authorization: "Bearer " + token,
    "content-type": "application/json", "sec-fetch-mode": "cors", ...extra,
  };
  const body = typeof payload === "string" ? payload : JSON.stringify(payload);
  return hubSync(new Request(target, { method: "POST", headers, body }));
}

function ownerPost(path: string, payload: unknown) {
  return new Request(origin + "/api/hub/" + path, {
    method: "POST", headers: { cookie, origin, "content-type": "application/json" }, body: JSON.stringify(payload),
  });
}

function connectors() {
  return hubConnectors(new Request(origin + "/api/hub/connectors", { headers: { cookie } }));
}

describe("private Hub sync", () => {
  it("reports each source's retained count and actual last import without starting Beeper discovery", async () => {
    const empty = { count: 0, lastImportedAt: null };
    const response = await connectors();
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect((await response.json()).mirror).toEqual({ whatsapp: empty, lrz: empty, serverConfigured: false });
    expect(store.sqlite!.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'hub_mirror'").get()).toBeUndefined();

    const day = 86_400_000;
    const at = (delta: number) => new Date(Date.parse(now) + delta).toISOString();
    vi.useFakeTimers({ toFake: ["Date"], now: Date.parse(now) });
    const old = { ...mail, occurredAt: at(-29 * day), receivedAt: at(-28 * day) };
    expect((await send({ ...batch, messages: [old] })).status).toBe(200);
    vi.setSystemTime(at(1_000));
    const two = [chat, { ...chat, id: "whatsapp-" + "7".repeat(24) }];
    expect((await send({ ...batch, messages: two })).status).toBe(200);
    vi.setSystemTime(at(2_000));
    expect((await send({ ...batch, snapshotAt: at(2_000), messages: [old, ...two] })).status).toBe(200);
    const status = (await (await connectors()).json()).mirror;
    const whatsapp = { count: 2, lastImportedAt: at(1_000) };
    expect(status).toEqual({ whatsapp, lrz: { count: 1, lastImportedAt: now }, serverConfigured: false });
    expect(await store.list("")).toEqual([]);

    vi.setSystemTime(at(day));
    cookie = ownerCookie(ownerAuth()!).split(";")[0];
    expect((await (await connectors()).json()).mirror).toEqual({ whatsapp, lrz: empty, serverConfigured: false });
    expect(store.sqlite!.prepare("SELECT count(*) AS n FROM hub_mirror").get()).toEqual({ n: 3 });
    vi.stubEnv("DEPUTY_BEEPER_SERVER_CONFIGURED", "1");
    await store.put(workerKey, "lease");
    const beeper = { revision: "example", state: "disconnected", accounts: [], subscriptions: [] };
    await store.put(connectionKey, beeper);
    const configured = await (await connectors()).json();
    expect(configured.mirror).toEqual({ whatsapp, lrz: empty, serverConfigured: true });
    expect(configured.beeper).toEqual({ state: "disconnected", accounts: [], selectedAccountIds: [] });
    expect((await store.get(connectionKey))?.value).toEqual(beeper);
  });

  it("omits Mac status outside the pinned owner session and after revocation", async () => {
    expect((await send()).status).toBe(200);
    const bearer = new Request(origin + "/api/hub/connectors", { headers: { authorization: "Bearer " + token } });
    expect((await hubConnectors(bearer)).status).toBe(403);
    for (const [name, value] of [
      ["DEPUTY_HUB_SYNC_OWNER_SHA256", sha256("other")], ["DEPUTY_HUB_SYNC_OWNER_SHA256", undefined],
      ["DEPUTY_HUB_SYNC_SHA256", undefined], ["DEPUTY_HUB_SYNC_SHA256", "invalid"],
      ["RAILWAY_ENVIRONMENT_NAME", "staging"],
    ] as const) {
      const prior = process.env[name];
      vi.stubEnv(name, value);
      expect(await (await connectors()).json()).not.toHaveProperty("mirror");
      vi.stubEnv(name, prior);
    }
    vi.stubEnv("DEPUTY_OWNER_RAILWAY_USER_ID", "another-owner");
    expect((await connectors()).status).toBe(403);
    cookie = ownerCookie(ownerAuth()!).split(";")[0];
    expect(await (await connectors()).json()).not.toHaveProperty("mirror");
    vi.stubEnv("DEPUTY_HUB_SYNC_OWNER_SHA256", sha256(JSON.stringify(["deputy:owner:v1", "railway", "another-owner"])));
    const empty = { count: 0, lastImportedAt: null };
    expect((await (await connectors()).json()).mirror).toEqual({ whatsapp: empty, lrz: empty, serverConfigured: false });
  });

  it("checks original transport before the proxy replaces forwarded headers", async () => {
    const edge = (path: string, proto: string) => proxy(new NextRequest(origin + path, {
      method: "POST", headers: { host, ...(proto && { "x-forwarded-proto": proto }), "x-forwarded-host": "other.example" },
    }));
    for (const proto of ["", "http", "http, https", "https, http"]) {
      const blocked = edge("/api/hub/sync", proto);
      expect(blocked.status).toBe(403);
      expect(blocked.headers.get("cache-control")).toContain("no-store");
      expect(blocked.headers.has("location")).toBe(false);
    }
    for (const allowed of [edge("/api/hub/sync", "https"), edge("/api/hub/messages", "http")]) {
      expect(allowed.headers.get("x-middleware-next")).toBe("1");
      expect(allowed.headers.get("x-middleware-request-x-forwarded-host")).toBe(host);
      expect(allowed.headers.get("x-middleware-request-x-forwarded-proto")).toBe("https");
    }
  });

  it("denies browser, owner, foreign host, wrong bearer and non-POST requests before opening storage", async () => {
    const invalid: Record<string, string>[] = [
      { authorization: "" }, { authorization: "Bearer " + randomToken() }, { authorization: "Bearer " + sha256(token) },
      { authorization: "Bearer " + token + ", Bearer " + token }, { authorization: "Basic " + token },
      { cookie }, { cookie: "" }, { origin }, { origin: "null" }, { referer: origin }, { "sec-fetch-site": "same-origin" },
      { "sec-fetch-dest": "document" }, { host: "other.example" }, { host: "" }, { "x-forwarded-proto": "http" },
      { "x-forwarded-host": "other.example" },
    ];
    for (const headers of invalid) {
      const response = await send(batch, headers);
      expect(response.status).toBe(403);
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      expect(response.headers.has("set-cookie")).toBe(false);
      expect(response.headers.has("location")).toBe(false);
      expect(await response.text()).not.toContain(token);
    }
    expect((await hubSync(ownerPost("sync", batch))).status).toBe(403);
    expect((await hubSync(new Request(url))).status).toBe(405);
    expect((await send(batch, {}, url.replace("https:", "http:"))).status).toBe(403);
    expect((await send(batch, {}, url + "?next=private")).status).toBe(400);
    for (const route of [hubMessages, hubReview]) {
      const request = ownerPost("messages", {});
      request.headers.delete("cookie");
      request.headers.set("authorization", "Bearer " + token);
      expect((await route(request)).status).toBe(403);
    }
    expect(stores.getStore).not.toHaveBeenCalled();
  });

  it("requires production Railway, a pinned owner and a dedicated credential", async () => {
    const invalid: [string, string | undefined][] = [
      ["NODE_ENV", "development"], ["NODE_ENV", "test"], ["RAILWAY_SERVICE_ID", undefined],
      ["RAILWAY_ENVIRONMENT_NAME", "staging"], ["DEPUTY_RAILWAY_CLIENT_ID", undefined],
      ["PUBLIC_BASE_URL", "http://" + host], ["DEPUTY_OWNER_RAILWAY_USER_ID", ""],
      ["DEPUTY_SESSION_SECRET", undefined], ["DEPUTY_HUB_SYNC_SHA256", undefined],
      ["DEPUTY_HUB_SYNC_SHA256", token], ["DEPUTY_HUB_SYNC_SHA256", sha256(randomToken())],
      ["DEPUTY_HUB_SYNC_OWNER_SHA256", undefined], ["DEPUTY_HUB_SYNC_OWNER_SHA256", sha256("other")],
      ["DEPUTY_SESSION_SECRET", token], ["DEPUTY_OWNER_TOKEN", token],
      ["DEPUTY_RAILWAY_CLIENT_SECRET", token], ["DEPUTY_INGEST_TOKEN_MANUAL", token],
    ];
    for (const [name, value] of invalid) {
      const prior = process.env[name];
      vi.stubEnv(name, value);
      expect((await send(verify)).status, name).toBe(403);
      vi.stubEnv(name, prior);
    }
    expect(stores.getStore).not.toHaveBeenCalled();
  });

  it("denies writes and verification with the original bearer after a Railway owner change", async () => {
    expect((await send()).status).toBe(200);
    vi.mocked(stores.getStore).mockClear();
    vi.stubEnv("DEPUTY_OWNER_RAILWAY_USER_ID", "another-owner");
    for (const payload of [batch, verify, { ...verify, digest: sha256("") }]) {
      expect((await send(payload)).status).toBe(403);
    }
    expect(stores.getStore).not.toHaveBeenCalled();
  });

  it("bounds JSON by bytes, rejects malformed and out-of-scope commands and redacts storage errors", async () => {
    for (const type of ["", "text/plain", "application/jsonp", "application/json; charset=utf-16"]) {
      expect((await send(batch, { "content-type": type })).status).toBe(415);
    }
    expect((await send(batch, { "content-encoding": "gzip" })).status).toBe(415);
    expect((await send(batch, { "content-length": String(MIRROR_MAX_BYTES + 1) })).status).toBe(413);
    expect((await send("é".repeat(MIRROR_MAX_BYTES / 2 + 1))).status).toBe(413);
    expect(stores.getStore).not.toHaveBeenCalled();
    for (const body of [
      "", "{", null, 2, [], {}, { ...verify, owner: "private" }, { ...verify, verify: "true" }, { ...verify, digest: "bad" },
      { ...batch, messages: [] }, { ...batch, messages: [chat, { ...mail, source: "gmail" }] },
      { ...batch, messages: [{ ...mail, sessionId: "private" }] }, { ...batch, ownerHash: "a".repeat(64) },
    ]) {
      const response = await send(body);
      expect(response.status).toBe(400);
      expect(await response.text()).not.toMatch(/private|ownerHash|gmail|sessionId/i);
    }
    expect(await (await send(verify)).json()).toEqual({ whatsapp: 0, lrz: 0 });
    vi.mocked(stores.getStore).mockImplementation(() => { throw new Error("private provider details"); });
    const response = await send(batch);
    expect(response.status).toBe(503);
    expect(await response.text()).not.toContain("private");
  });

  it("distinguishes conflicting rows from duplicates and exposes only aggregate verification results", async () => {
    expect((await send()).status).toBe(200);
    const conflict = { ...batch, messages: [mail, { ...chat, quiet: true }] };
    expect(await (await send(conflict)).json()).toEqual({ inserted: 0, updated: 0, ignored: 1, stale: 1 });
    for (const current of [batch, conflict]) {
      const digest = sha256(current.messages.map((row) => sha256(JSON.stringify(MirrorMessage.parse(row)))).sort().join(""));
      expect(await (await send({ ...verify, digest })).json()).toEqual({ whatsapp: 1, lrz: 1, matches: current === batch });
    }
  });

  it("reports aggregate counts only, accepts escaped maximum text, and never creates broker records", async () => {
    const messages = [mail, { ...chat, text: "\u0001".repeat(100_000) }];
    const response = await send({ ...batch, messages }, { "content-type": "application/json; charset=utf-8" });
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(await response.json()).toEqual({ inserted: 2, updated: 0, ignored: 0 });
    expect(await (await send({ ...batch, messages })).json()).toEqual({ inserted: 0, updated: 0, ignored: 2 });
    expect(await (await send(verify)).json()).toEqual({ whatsapp: 1, lrz: 1 });
    expect(await store.list("")).toEqual([]);
  });

  it("uses only the authenticated Railway owner for browsing and reviews, independently of rotating keys", async () => {
    expect((await send()).status).toBe(200);
    const read = () => hubMessages(ownerPost("messages", { source: "lrz", view: "discussions" }));
    const page = await (await read()).json();
    expect(page.messages).toMatchObject([{ source: "lrz", text: "", status: "imported" }]);
    const { key, discussionKey } = page.messages[0];
    const detail = await hubMessages(ownerPost("messages", { discussionKey }));
    expect((await detail.json()).messages).toMatchObject([{ key, text: mail.text }]);
    const review = () => hubReview(ownerPost("review", { key, area: "personal", scope: "message" }));
    expect((await review()).status).toBe(200);

    vi.stubEnv("DEPUTY_OWNER_RAILWAY_USER_ID", "another-owner");
    expect((await read()).status).toBe(403);
    cookie = ownerCookie(ownerAuth()!).split(";")[0];
    expect((await (await read()).json()).messages).toEqual([]);
    expect((await review()).status).toBe(404);
    expect((await send(verify)).status).toBe(403);

    vi.stubEnv("DEPUTY_OWNER_RAILWAY_USER_ID", "owner");
    vi.stubEnv("DEPUTY_SESSION_SECRET", randomToken());
    vi.stubEnv("DEPUTY_HUB_SYNC_SHA256", undefined);
    cookie = ownerCookie(ownerAuth()!).split(";")[0];
    expect((await send(verify)).status).toBe(403);
    expect((await (await read()).json()).messages).toMatchObject([{ key, area: "personal" }]);
  });
});
