import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { connectionKey, workerKey, type Connection } from "../agent/lib/beeper/status";
import { ingest } from "../agent/lib/broker/broker";
import { recordLocalImapMail, recordLocalMessage } from "../agent/lib/hub";
import * as stores from "../agent/lib/store";
import { hubBeeper, hubConnectors, hubMessages, hubPin, hubReview } from "../apps/web/lib/hub-server";
import { browserDestination, loginDestination } from "../apps/web/lib/login-destination";
import { ownerAuth, ownerCookie } from "../apps/web/lib/owner";
import { memory, recordingStarter, shippedCatalog } from "./helpers";

const origin = "https://deputy.example";
let cookie: string;
let dir: string;
let store: ReturnType<typeof stores.sqliteStore>;

beforeEach(() => {
  vi.stubEnv("NODE_ENV", "production");
  vi.stubEnv("PUBLIC_BASE_URL", origin);
  vi.stubEnv("DEPUTY_RAILWAY_CLIENT_ID", "client");
  vi.stubEnv("DEPUTY_OWNER_RAILWAY_USER_ID", "owner");
  vi.stubEnv("DEPUTY_SESSION_SECRET", randomBytes(32).toString("base64url"));
  vi.stubGlobal("fetch", () => { throw new Error("Unexpected network request"); });
  cookie = ownerCookie(ownerAuth()!).split(";")[0];
  dir = mkdtempSync(join(tmpdir(), "deputy-hub-api-"));
  store = stores.sqliteStore(dir);
  vi.spyOn(stores, "getStore").mockReturnValue(store);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  store.close();
  rmSync(dir, { recursive: true, force: true });
});

function get(path: string, headers: Record<string, string> = {}) {
  return new Request(origin + "/api/hub/" + path, { headers: { cookie, ...headers } });
}

function post(path: string, payload: unknown, headers: Record<string, string> = {}) {
  return new Request(origin + "/api/hub/" + path, {
    method: "POST", headers: { cookie, origin, "content-type": "application/json", ...headers },
    body: typeof payload === "string" ? payload : JSON.stringify(payload),
  });
}

function localPost(path: string, payload: unknown, host = "127.0.0.1:3100") {
  const origin = "http://" + host;
  return new Request(origin + "/api/hub/" + path, {
    method: "POST", headers: { host, origin, "content-type": "application/json" }, body: JSON.stringify(payload),
  });
}

describe("private message hub", () => {
  it("restores only the hub page across login", () => {
    expect(browserDestination(new URL(origin + "/hub?q=private#token"))).toBe("/hub");
    for (const next of ["/hub?code=secret", "/hub#token", "/hub/../admin", "//hub"]) {
      expect(loginDestination(next)).toBe("/");
    }
  });

  it("rejects foreign sites, missing sessions and invalid POST origins before opening the store", async () => {
    const invalidReads: Record<string, string>[] = [
      { cookie: "" }, { cookie: cookie + "x" }, { origin: "https://other.example" },
      { "sec-fetch-site": "cross-site" }, { "sec-fetch-site": "same-site" },
    ];
    for (const route of [hubConnectors, hubBeeper, hubMessages, hubReview, hubPin]) {
      for (const headers of invalidReads) {
        const response = await route(get("test", headers));
        expect(response.status).toBe(403);
        expect(response.headers.get("cache-control")).toContain("no-store");
      }
    }
    const invalidPosts: Record<string, string>[] = [{ cookie: "" }, { origin: "" }, { origin: "https://other.example" }];
    for (const headers of invalidPosts) {
      expect((await hubBeeper(post("beeper", { action: "connect" }, headers))).status).toBe(403);
      expect((await hubMessages(post("messages", {}, headers))).status).toBe(403);
    }
    expect(stores.getStore).not.toHaveBeenCalled();
  });

  it("allows same-origin loopback development only on a real loopback Host", async () => {
    vi.stubEnv("NODE_ENV", "development");
    for (const host of ["127.0.0.1:3000", "localhost:3000", "[::1]:3000"]) {
      const url = "http://" + host + "/api/hub/messages";
      expect((await hubMessages(new Request(url, { headers: { host } }))).status).toBe(200);
      const send = (origin: string) => hubMessages(new Request(url, {
        method: "POST", body: "{}", headers: { host, origin, "content-type": "application/json" },
      }));
      expect((await send("http://" + host)).status).toBe(200);
      expect((await send("http://" + host + "/path")).status).toBe(403);
      expect((await send("http://127.0.0.1:3001")).status).toBe(403);
      expect((await send("https://" + host)).status).toBe(403);
    }
    for (const host of ["attacker.example", "127.0.0.1.attacker.example", "user@localhost:3000"]) {
      expect((await hubMessages(get("messages", { cookie: "", host }))).status).toBe(403);
    }
    vi.stubEnv("RAILWAY_SERVICE_ID", "deployed");
    expect((await hubMessages(get("messages", { cookie: "", host: "localhost:3000" }))).status).toBe(403);
  });

  it("returns only the requested page or search result and never echoes provider fields", async () => {
    const starter = recordingStarter();
    const deps = { store, catalog: shippedCatalog(), memory: () => memory, startSession: starter.startSession };
    for (const kind of ["dm", "group"]) {
      await ingest("whatsapp", {
        type: "message.received", id: kind, text: kind + " example",
        data: { chat_kind: kind, chat_name: kind, arbitrary: "private provider data" },
      }, deps);
    }
    expect(starter.calls).toEqual([]);
    const page = await hubMessages(get("messages?limit=1"));
    expect(page.headers.get("cache-control")).toContain("no-store");
    const { messages, nextCursor } = await page.json();
    expect(messages).toHaveLength(1);
    expect(nextCursor).toBeTruthy();
    const next = await (await hubMessages(get("messages?cursor=" + nextCursor))).json();
    expect(next.messages).toHaveLength(1);
    expect(next.messages[0].key).not.toEqual(messages[0].key);
    const result = await (await hubMessages(post("messages", { q: "group example", status: "queued" }))).json();
    expect(result.messages).toMatchObject([{ channel: "review", chatKind: "group" }]);
    expect(JSON.stringify(result)).not.toContain("private provider data");
  });

  it("discovers without selecting, discloses only public fields and connects only an available account", async () => {
    vi.stubEnv("GOOGLE_CLIENT_ID", "test");
    vi.stubEnv("GOOGLE_CLIENT_SECRET", "test");
    vi.stubEnv("DEPUTY_GMAIL_LABEL", "Selected");
    await store.put("google/connection", { status: "active", services: ["gmail"], account: "test", accessEnc: "private" });
    await store.put(workerKey, "worker");
    const beeper = (body: unknown) => hubBeeper(post("beeper", body));
    expect((await hubBeeper(get("beeper"))).status).toBe(405);
    expect(await (await beeper({ action: "discover" })).json()).toEqual({
      state: "discovering", accounts: [], selectedAccountIds: [],
    });
    const accounts = [
      { id: "whatsapp:one", network: "WhatsApp", name: "Primary", status: "connected" },
      { id: "chat:two", network: "Other", name: "Secondary", status: "disconnected" },
    ];
    await store.put(connectionKey, {
      revision: "opaque", state: "ready", subscriptions: [],
      accounts: accounts.map((a) => ({ ...a, source: "whatsapp", identity: "hidden" })),
    });
    const list = await hubConnectors(get("connectors"));
    expect(list.headers.get("cross-origin-resource-policy")).toBe("same-origin");
    const body = await list.json();
    const { roster } = body.beeper;
    expect(roster).toMatch(/^[a-f0-9]{64}$/);
    expect(body).toEqual({
      beeper: { state: "ready", accounts, selectedAccountIds: [], roster }, allowRecent: false, gmail: { connected: true, label: "Selected" },
    });
    for (const id of ["chat:two", "unknown"]) {
      expect((await beeper({ action: "connect", accountIds: [id], roster })).status).toBe(400);
    }
    const selected = await beeper({ action: "connect", accountIds: ["whatsapp:one"], roster });
    expect(await selected.json()).toMatchObject({ state: "connecting", accounts, selectedAccountIds: ["whatsapp:one"] });
    expect((await store.get<Connection>(connectionKey))?.value.subscriptions[0]).not.toHaveProperty("history");
    const stopped = await beeper({ action: "disconnect" });
    expect(await stopped.json()).toEqual({ state: "disconnected", accounts: [], selectedAccountIds: [] });
  });

  it("allows explicit recent imports only through the dedicated loopback development launcher", async () => {
    const body = { action: "connect", accountIds: ["one"], roster: "0".repeat(64), historyAccountIds: ["one"] };
    const url = "http://127.0.0.1:3100";
    const headers = { host: "127.0.0.1:3100", origin: url, "content-type": "application/json" };
    const request = () => hubBeeper(localPost("beeper", body));
    vi.stubEnv("DEPUTY_BEEPER_LOCAL", "1");
    expect((await hubBeeper(post("beeper", body))).status).toBe(403);
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("DEPUTY_BEEPER_LOCAL", undefined);
    expect((await request()).status).toBe(403);
    expect(stores.getStore).not.toHaveBeenCalled();
    vi.stubEnv("DEPUTY_BEEPER_LOCAL", "1");
    await store.put(workerKey, "test");
    await store.put(connectionKey, {
      revision: "opaque", state: "ready", subscriptions: [],
      accounts: [{ id: "one", network: "WhatsApp", name: "Me", status: "connected", source: "whatsapp", identity: "hidden" }],
    });
    const status = await hubConnectors(new Request(url + "/api/hub/connectors", { headers }));
    const connectors = await status.json();
    expect(connectors.allowRecent).toBe(true);
    expect((await request()).status).toBe(400); // stale roster
    body.roster = connectors.beeper.roster;
    expect((await hubBeeper(localPost("beeper", { ...body, historyAccountIds: ["other"] }))).status).toBe(400);
    const futureOnly = await hubBeeper(localPost("beeper", { action: "connect", accountIds: ["one"], roster: body.roster }));
    expect(futureOnly.status).toBe(200);
    body.roster = (await futureOnly.json()).roster;
    const original = (await store.get<Connection>(connectionKey))!.value.subscriptions[0];
    expect(original.history).toBeUndefined();
    const optedIn = await request();
    expect(optedIn.status).toBe(200);
    expect((await optedIn.json()).accounts[0].historyRequested).toBe(true);
    const history = (await store.get<Connection>(connectionKey))!.value.subscriptions[0].history!;
    expect(history.until - history.from).toBe(30 * 86_400_000);
    expect(history.imported).toBe(0);
    expect((await store.get<Connection>(connectionKey))!.value.subscriptions[0]).toEqual({ ...original, history });
  });

  it("isolates signed-in seven-day receipt views and preferences from private imports sharing the same store", async () => {
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("DEPUTY_BEEPER_LOCAL", "1");
    const now = new Date().toISOString();
    const catalog = shippedCatalog();
    await recordLocalImapMail(store, {
      id: "local-mail", threadId: "local-thread", from: "Private sender", subject: "Private subject",
      text: "Private body", occurredAt: now,
    });
    await recordLocalMessage(store, catalog, "whatsapp", {
      id: "local-chat", type: "message.received", occurredAt: now, text: "Private chat",
      data: { chat_id: "private-chat", chat_kind: "group", chat_name: "Private name" },
    });
    await store.put(workerKey, "lease");
    await store.put("lrz/status/lease", { state: "connected", checkedAt: now, skipped: 0 });
    const local = await (await hubMessages(localPost("messages", { view: "discussions", visibility: "all" }))).json();
    expect(local.messages).toHaveLength(2);
    const { key: localKey, discussionKey: localDiscussion, conversationKey } = local.messages[0];
    expect((await hubPin(localPost("pin", { conversationKey, pinned: true }))).status).toBe(200);

    vi.stubEnv("NODE_ENV", "production");
    const starter = recordingStarter();
    await ingest("whatsapp", {
      id: "broker-chat", type: "message.received", text: "Can you check this?", occurredAt: now,
      actor: "Sender", data: { chat_id: "group", chat_kind: "group", chat_name: "Work Team" },
    }, { store, catalog, memory: () => memory, startSession: starter.startSession });
    const queued = await store.list("queue/");
    expect(queued).toHaveLength(1);
    const search = async (filters: object) => {
      const response = await hubMessages(post("messages", filters));
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toContain("no-store");
      const page = await response.json();
      const text = JSON.stringify(page);
      for (const secret of ["Private", "lrz", localKey, localDiscussion, conversationKey]) expect(text).not.toContain(secret);
      return page;
    };
    const view = { view: "discussions", visibility: "all" };
    const grouped = await search({ ...view, area: "work", chatKind: "group" });
    expect(grouped).toMatchObject({
      windowDays: 7, total: 1, emailCount: 0, groupCount: 1,
      messages: [{ source: "whatsapp", status: "queued", channel: "requests", discussionCount: 1 }],
    });
    const { key, discussionKey } = grouped.messages[0];
    expect(key).toMatch(/^hosted-/);
    expect(discussionKey).toMatch(/^hosted-/);
    expect((await search({})).messages).toHaveLength(1);
    expect((await search({ discussionKey })).messages).toMatchObject([{ key, text: "Can you check this?" }]);
    expect((await search({ ...view, q: "Private" })).messages).toEqual([]);
    expect((await search({ chatKind: "email" })).messages).toEqual([]);
    const connectors = await (await hubConnectors(get("connectors"))).json();
    expect(connectors.allowRecent).toBe(false);
    expect(connectors).not.toHaveProperty("lrz");
    expect((await hubMessages(get("messages?view=discussions&area=work"))).status).toBe(200);
    expect((await hubMessages(get("messages?discussionKey=" + discussionKey))).status).toBe(400);

    const quiet = { key, discussionKey, quiet: true };
    const invalid: Record<string, string>[] = [{ cookie: "" }, { origin: "https://other.example" }, { "sec-fetch-site": "cross-site" }];
    for (const headers of invalid) {
      expect((await hubMessages(post("messages", view, headers))).status).toBe(403);
      expect((await hubReview(post("review", quiet, headers))).status).toBe(403);
    }
    for (const filters of [{ source: "lrz" }, { status: "local" }, { cursor: localKey }, { discussionKey: localDiscussion }, { conversationKey }]) {
      expect((await hubMessages(post("messages", filters))).status).toBe(400);
    }
    for (const command of [
      { key, channel: "plans" }, { key, area: "personal", scope: "conversation" },
      { key: localKey, area: "personal", scope: "message" }, { key: localKey, discussionKey: localDiscussion, quiet: true },
    ]) expect((await hubReview(post("review", command))).status).toBe(400);
    const unsupported = await hubPin(post("pin", { conversationKey, pinned: false }));
    expect(unsupported.status).toBe(403);
    expect(await unsupported.json()).toMatchObject({ code: "unsupported" });
    expect((await hubReview(post("review", quiet))).status).toBe(200);
    expect((await search({ ...view, visibility: "main" })).messages).toEqual([]);
    expect((await search({ ...view, visibility: "quiet" })).messages).toMatchObject([{ key, quiet: true }]);
    expect((await hubReview(post("review", { ...quiet, quiet: false }))).status).toBe(200);
    expect((await hubReview(post("review", { key, area: "projects", scope: "message" }))).status).toBe(200);
    expect((await search({ ...view, area: "projects", visibility: "main" })).messages).toMatchObject([
      { key, status: "queued", channel: "requests", area: "projects" },
    ]);
    expect(await store.list("queue/")).toEqual(queued);
    expect(starter.calls).toEqual([]);

    vi.stubEnv("NODE_ENV", "development");
    const privatePage = await (await hubMessages(localPost("messages", { status: "local" }))).json();
    expect(privatePage.messages).toHaveLength(2);
    expect(privatePage.pinned).toMatchObject([{ conversationKey }]);
    expect(JSON.stringify(privatePage.messages)).not.toContain("projects");
    expect((await hubMessages(localPost("messages", { discussionKey }))).status).toBe(400);
    expect((await hubReview(localPost("review", quiet))).status).toBe(400);
  });

  it("keeps local mail status and private discussion bodies behind the local launcher", async () => {
    const exampleKey = "2026-01-01T120000000Z-lrz-" + "0".repeat(24);
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("DEPUTY_BEEPER_LOCAL", undefined);
    for (const filters of [{ area: "research" }, { view: "discussions" }, { discussionKey: exampleKey }]) {
      expect((await hubMessages(post("messages", filters))).status).toBe(403);
    }
    expect(stores.getStore).not.toHaveBeenCalled();
    vi.stubEnv("DEPUTY_BEEPER_LOCAL", "1");
    const host = "127.0.0.1:3100";
    const localGet = (path: string) => new Request("http://" + host + "/api/hub/" + path, { headers: { host } });
    expect((await hubMessages(localGet("messages?discussionKey=" + exampleKey))).status).toBe(400);

    const checkedAt = new Date().toISOString();
    await recordLocalImapMail(store, {
      id: "private-message-id", threadId: "private-thread-id", from: "Lab", subject: "Seminar",
      text: "Room change", occurredAt: checkedAt,
    });
    const remote = { host: "deputy.example" };
    for (const path of ["messages", "messages?source=lrz"]) {
      expect((await hubMessages(get(path, remote))).status).toBe(403);
    }
    expect((await hubConnectors(get("connectors", remote))).status).toBe(403);
    expect((await hubMessages(post("messages", {}, remote))).status).toBe(403);
    expect(stores.getStore).not.toHaveBeenCalled();
    expect((await hubMessages(localGet("messages?source=lrz"))).status).toBe(200);
    await store.put(workerKey, "active");
    await store.put("lrz/status/active", { state: "connected", checkedAt, skipped: 0, privateError: "provider detail" });
    const status = await (await hubConnectors(localGet("connectors"))).json();
    expect(status.lrz).toMatchObject({ count: 1, status: { state: "connected", checkedAt, skipped: 0 } });
    expect(JSON.stringify(status)).not.toContain("provider detail");
    await store.put(workerKey, "replacement");
    expect((await (await hubConnectors(localGet("connectors"))).json()).lrz.status).toBeUndefined();

    const query = async (filters: object) => (await hubMessages(localPost("messages", filters))).json();
    const filters = { area: "research", chatKind: "email", q: "Room change", view: "discussions", visibility: "all" };
    const page = await query(filters);
    expect(page.messages).toMatchObject([{ source: "lrz", chatName: "Seminar", discussionCount: 1 }]);
    for (const value of ["Room change", "private-message-id", "private-thread-id"]) expect(JSON.stringify(page)).not.toContain(value);
    const { discussionKey, key } = page.messages[0];
    expect((await query({ discussionKey })).messages).toMatchObject([{ text: "Room change" }]);
    expect((await hubReview(localPost("review", { key, discussionKey, quiet: true }))).status).toBe(200);
    expect((await query({ ...filters, visibility: "quiet" })).messages).toHaveLength(1);
    expect((await hubReview(localPost("review", { key, discussionKey, quiet: false }))).status).toBe(200);
    expect((await query({ ...filters, visibility: "main" })).messages).toHaveLength(1);
    expect((await hubReview(localPost("review", { key, area: "personal", scope: "message" }))).status).toBe(200);
    expect((await query({ area: "personal" })).messages).toMatchObject([{ key, areaMethod: "owner" }]);
    expect(await store.list("queue/")).toEqual([]);
    expect(await store.list("events/")).toEqual([]);
  });

  it("only lets the local owner edit intents and pin existing conversations, without dispatch", async () => {
    vi.stubEnv("DEPUTY_BEEPER_LOCAL", "1");
    expect((await hubReview(post("review", {}))).status).toBe(400);
    expect((await hubPin(post("pin", {}))).status).toBe(403);
    vi.stubEnv("NODE_ENV", "development");
    for (const route of [hubReview, hubPin]) {
      const request = localPost("test", {});
      request.headers.set("origin", "https://other.example");
      expect((await route(request)).status).toBe(403);
      expect((await route(localPost("test", { unknown: true }))).status).toBe(400);
    }
    expect(stores.getStore).not.toHaveBeenCalled();
    const rules = shippedCatalog();
    for (const account of ["a", "b"]) {
      await recordLocalMessage(store, rules, "whatsapp", {
        id: "event-" + account, type: "message.received", occurredAt: new Date().toISOString(),
        actor: "Sender", text: "Can you help?", data: {
          chat_id: "group-id", chat_name: "Shared name", chat_kind: "group", network: "WhatsApp",
          account_id: account.repeat(64), account,
        },
      });
    }
    const search = async (filters: object) => (await hubMessages(localPost("messages", filters, "localhost:3100"))).json();
    const page = await search({ chatKind: "group", needsReview: true });
    expect(page.messages).toHaveLength(2);
    const { key, conversationKey } = page.messages[0];
    expect(conversationKey).not.toBe(page.messages[1].conversationKey);
    const pin = (pinned: boolean) => hubPin(localPost("pin", { conversationKey, pinned }));
    expect(await (await pin(true)).json()).toEqual({ pinned: true });
    const pinned = await search({ conversationKey });
    expect(pinned.messages).toHaveLength(1);
    expect(pinned.pinned).toHaveLength(1);
    const edit = (channel: string) => hubReview(localPost("review", { key, channel }));
    expect((await edit("manual-task")).status).toBe(400);
    const invalidKey = "2026-01-01T120000000Z-whatsapp-" + "0".repeat(24);
    expect((await hubReview(localPost("review", { key: invalidKey, channel: "social" }))).status).toBe(404);
    expect(await (await edit("requests")).json()).toMatchObject({ key, confirmed: true, needsReview: false });
    expect(await (await edit("plans")).json()).toMatchObject({ key, channel: "plans", status: "local" });
    expect((await search({ needsReview: true })).messages).toHaveLength(1);
    expect(await (await pin(false)).json()).toEqual({ pinned: false });
    expect((await search({})).pinned ?? []).toHaveLength(0);
    expect((await hubPin(localPost("pin", { conversationKey: "0".repeat(64), pinned: true }))).status).toBe(404);
    expect(await store.list("queue/")).toEqual([]);
    expect(await store.list("events/")).toEqual([]);
  });

  it("bounds and validates input and redacts exceptions", async () => {
    for (const query of ["?cursor=../other", "?limit=0", "?limit=2&limit=1", "?q=private", "?conversationKey=" + "a".repeat(64), "?unknown=1"]) {
      expect((await hubMessages(get("messages" + query))).status).toBe(400);
    }
    for (const payload of [{ extra: true }, { limit: true }, { status: "all" }, { q: "x".repeat(201) }, "{"]) {
      expect((await hubMessages(post("messages", payload))).status).toBe(400);
    }
    const connect = { action: "connect", accountIds: ["whatsapp:one"], roster: "a".repeat(64) };
    for (const payload of [
      { ...connect, token: "secret" }, { ...connect, includeRecent: true }, { action: "discover", url: "http://other.example" },
      { ...connect, roster: undefined }, { ...connect, roster: "invalid" }, { ...connect, historyAccountIds: [] },
      { ...connect, accountIds: [] }, { ...connect, accountIds: ["one", "one"] }, { ...connect, accountIds: [" "] },
    ]) expect((await hubBeeper(post("beeper", payload))).status).toBe(400);
    expect((await hubBeeper(post("beeper?action=disconnect", connect))).status).toBe(400);
    expect((await hubBeeper(post("beeper", connect, { "content-type": "text/plain" }))).status).toBe(415);
    expect((await hubBeeper(post("beeper", "x".repeat(100 * 1024 + 1)))).status).toBe(413);
    expect(stores.getStore).not.toHaveBeenCalled();
    vi.mocked(stores.getStore).mockImplementation(() => { throw new Error("sensitive provider detail"); });
    const failed = await hubConnectors(get("connectors"));
    expect(failed.status).toBe(503);
    expect(await failed.text()).not.toContain("sensitive");
  });
});
