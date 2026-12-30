import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { beeperReader, BeeperReadError } from "../agent/lib/beeper/client";
import { pollBeeper, type BeeperDeps } from "../agent/lib/beeper/poll";
import { runBeeper } from "../agent/lib/beeper/runner";
import {
  BeeperSelectionError, connectionKey, pruneBeeperHistory, readBeeperStatus, requestBeeperConnect, requestBeeperDisconnect,
  requestBeeperDiscovery, workerKey,
} from "../agent/lib/beeper/status";
import { eventKey } from "../agent/lib/broker/envelope";
import { sqliteStore } from "../agent/lib/store";

const start = Date.parse("2026-12-25T10:00:00Z");
const iso = (delta: number) => new Date(start + delta).toISOString();
const account = {
  accountID: "local-whatsapp*personal+test", network: "WhatsApp", status: "connected",
  bridge: { type: "whatsapp" }, user: { id: "@me:example.test", fullName: "Personal", email: "private@example.test" },
};
const chat = { id: "!room:example.test", accountID: account.accountID, title: "Cycling group", type: "group" };
const message = {
  accountID: account.accountID, chatID: chat.id, senderName: "Rory", senderID: "@rory:example.test",
  timestamp: iso(1_000), type: "TEXT", text: "Meet at nine?", id: "m1",
};
const result = (items: unknown[]) => ({ items, hasMore: false, chats: { [chat.id]: chat } });

function directory() {
  const dir = mkdtempSync(join(tmpdir(), "deputy-beeper-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function fixture() {
  vi.useFakeTimers({ toFake: ["Date"], now: start });
  const store = sqliteStore(directory());
  onTestFinished(() => store.close());
  const read = vi.fn<BeeperDeps["read"]>();
  const onMessage = vi.fn<BeeperDeps["onMessage"]>().mockResolvedValue(undefined);
  const rooms = new Map();
  const poll = (allowRecent = false) => pollBeeper({ store, read, onMessage, allowRecent, rooms });
  async function connect(recent = false) {
    await store.put(workerKey, "test");
    await requestBeeperDiscovery(store);
    read.mockResolvedValueOnce([account]);
    await poll();
    await requestBeeperConnect(store, [account.accountID], {
      roster: (await readBeeperStatus(store)).roster, historyAccountIds: recent ? [account.accountID] : undefined,
    });
    vi.setSystemTime(start + 10_000);
    read.mockClear();
  }
  return { store, read, onMessage, poll, connect };
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
});

describe("Beeper consent and sync", () => {
  it("does no work before discovery and requires explicit, available, known accounts", async () => {
    const { store, read, poll } = fixture();
    expect((await requestBeeperDiscovery(store)).state).toBe("offline");
    await store.put(workerKey, "test");
    await poll();
    expect(read).not.toHaveBeenCalled();
    await requestBeeperDiscovery(store);
    read.mockResolvedValueOnce([account, { ...account, accountID: "offline", user: { id: "offline" }, status: "disconnected" }]);
    await poll();
    await poll();
    expect(read).toHaveBeenCalledExactlyOnceWith("/v1/accounts");
    const status = await readBeeperStatus(store);
    expect(status).toMatchObject({ state: "ready", selectedAccountIds: [] });
    expect(status.accounts[0]).toEqual({ id: account.accountID, name: "Personal", network: "WhatsApp", status: "connected" });
    for (const ids of [[], ["unknown"], ["offline"], [account.accountID, account.accountID]]) {
      await expect(requestBeeperConnect(store, ids, { roster: status.roster })).rejects.toBeInstanceOf(BeeperSelectionError);
    }
    await requestBeeperDisconnect(store);
    await poll();
    expect(await readBeeperStatus(store)).toEqual({ state: "disconnected", accounts: [], selectedAccountIds: [] });
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("admits only selected incoming messages and projects names and media without raw data", async () => {
    const { store, read, onMessage, poll, connect } = fixture();
    await connect();
    const rows = [
      { isHidden: true }, { isDeleted: true }, { isSender: true }, { senderID: account.user.id }, { type: "REACTION" },
      { type: "NOTICE" }, { accountID: "other-account" }, { timestamp: iso(-500) }, { timestamp: iso(20_000) },
    ].map((fields, i) => ({ ...message, id: "skip" + i, ...fields }));
    const photo = {
      ...message, id: "photo", timestamp: iso(2_000), text: "", type: "IMAGE",
      attachments: [{ type: "img", srcURL: "file:///private", id: "media-secret" }],
    };
    const reply = { ...message, linkedMessageID: "private-message", mentions: [account.user.id, "@private:example.test"] };
    read.mockResolvedValueOnce([account]).mockResolvedValueOnce({ items: [photo, ...rows, reply], hasMore: false })
      .mockResolvedValueOnce(chat);
    await poll();
    expect(read).toHaveBeenLastCalledWith("/v1/chats/" + encodeURIComponent(chat.id));
    const query = new URL(read.mock.calls[1][0], "http://127.0.0.1").searchParams;
    expect(Object.fromEntries(query)).toMatchObject({
      accountIDs: account.accountID, sender: "others", dateAfter: iso(0), dateBefore: iso(10_000),
      includeMuted: "true", excludeLowPriority: "false",
    });
    expect(onMessage).toHaveBeenCalledTimes(2);
    expect(onMessage.mock.calls[0]).toEqual(["whatsapp", expect.objectContaining({
      text: message.text, actor: "Rory", subject: chat.title,
      data: {
        account: "Personal", account_id: expect.stringMatching(/^[0-9a-f]{64}$/), network: "WhatsApp",
        chat_kind: "group", chat_id: chat.id, chat_name: chat.title, sender_id: message.senderID,
      },
    }), { historical: false }]);
    expect(onMessage.mock.calls[1][1].text).toBe("[Image]");
    expect(JSON.stringify(onMessage.mock.calls)).not.toMatch(/media-secret|private/);
    read.mockResolvedValueOnce([account]).mockResolvedValueOnce(result([message, photo]));
    await poll();
    expect(onMessage).toHaveBeenCalledTimes(2);
    expect((await readBeeperStatus(store)).state).toBe("connected");
  });

  it("scopes local reply keys to the chat and keeps hints separate from events and receipts", async () => {
    const { store, read, onMessage, poll, connect } = fixture();
    await connect();
    const other = { ...chat, id: "!other:example.test" };
    const parent = { ...message, id: "private-parent-id" };
    const reply = { ...message, linkedMessageID: parent.id, mentions: [account.user.id] };
    const page = {
      ...result([{ ...reply, chatID: other.id, mentions: ["@room"] }, reply, parent]),
      chats: { [chat.id]: chat, [other.id]: other },
    };
    read.mockResolvedValueOnce([account]).mockResolvedValueOnce(page);
    await poll(true);
    expect(onMessage).toHaveBeenCalledTimes(3);
    const [[source, original], [, event, context], [, , otherContext]] = onMessage.mock.calls;
    const linkedMessageKey = eventKey({ source, id: original.id! });
    expect(context).toEqual({ historical: false, localHints: { linkedMessageKey, mentionsOwner: true } });
    expect(otherContext.localHints).toEqual({ linkedMessageKey: expect.stringMatching(/^whatsapp-[a-f0-9]{24}$/) });
    expect(otherContext.localHints?.linkedMessageKey).not.toBe(linkedMessageKey);
    expect(JSON.stringify(event)).not.toMatch(/linkedMessage|mentions|private-parent-id|@me/);
    expect((await store.get("beeper/seen/" + event.id))?.value).toBe(true);
  });

  it("ignores unusable reply and mention hints without losing messages or guessing from text", async () => {
    const { read, onMessage, poll, connect } = fixture();
    await connect();
    const rows = [
      { linkedMessageID: "row0", mentions: ["@room"] },
      { linkedMessageID: " ", mentions: null },
      { linkedMessageID: { id: "private" }, mentions: account.user.id },
      { linkedMessageID: "x".repeat(1_001), mentions: ["@other:example.test"] },
      { mentions: [] },
      {},
    ].map((fields, i) => ({ ...message, id: "row" + i, text: "Hey " + account.user.id, ...fields }));
    read.mockResolvedValueOnce([account]).mockResolvedValueOnce(result(rows));
    await poll(true);
    expect(onMessage).toHaveBeenCalledTimes(rows.length);
    for (const [, event, context] of onMessage.mock.calls) {
      expect(context).toEqual({ historical: false });
      expect(JSON.stringify(event)).not.toMatch(/linkedMessage|mentions|private|@other|@room/);
    }
  });

  it("checkpoints accepted pages and retries the failed page in the same window", async () => {
    const { store, read, onMessage, poll, connect } = fixture();
    await connect();
    const cursor = "opaque+/=cursor";
    read.mockResolvedValueOnce([account]).mockResolvedValueOnce({ ...result([message]), hasMore: true, oldestCursor: cursor })
      .mockRejectedValueOnce(new Error("provider leaked secret"));
    await poll();
    expect(onMessage).toHaveBeenCalledTimes(1);
    const failed = await readBeeperStatus(store);
    expect(failed.state).toBe("reconnecting");
    expect(failed.lastSyncAt).toBeUndefined();
    expect(JSON.stringify(failed)).not.toMatch(/opaque|secret/);
    vi.setSystemTime(start + 60_000);
    read.mockResolvedValueOnce([account]).mockResolvedValueOnce(result([{ ...message, id: "other" }]));
    await poll();
    const retry = new URL(read.mock.calls.at(-1)![0], "http://127.0.0.1").searchParams;
    expect(Object.fromEntries(retry)).toMatchObject({ cursor, direction: "before", dateBefore: iso(10_000) });
    expect((await readBeeperStatus(store)).lastSyncAt).toBe(iso(10_000));
    expect(onMessage).toHaveBeenCalledTimes(2);
  });

  it("drops changed account consent, retries unavailable accounts, and never advances on delivery failure", async () => {
    const { store, read, onMessage, poll, connect } = fixture();
    await connect();
    read.mockResolvedValueOnce([{ ...account, status: "reconnect_required" }]);
    await poll();
    expect(read).toHaveBeenCalledTimes(1);
    expect((await readBeeperStatus(store)).state).toBe("reconnecting");
    read.mockResolvedValueOnce([account]).mockResolvedValueOnce(result([message]));
    onMessage.mockRejectedValueOnce(new Error("broker unavailable"));
    await poll();
    expect((await readBeeperStatus(store)).lastSyncAt).toBeUndefined();
    read.mockResolvedValueOnce([account]).mockResolvedValueOnce(result([message]));
    await poll();
    expect(onMessage.mock.calls[1]).toEqual(onMessage.mock.calls[0]);
    read.mockResolvedValueOnce([{ ...account, user: { id: "another-user" } }]);
    await poll();
    expect(await readBeeperStatus(store)).toMatchObject({ state: "ready", selectedAccountIds: [] });
    expect(onMessage).toHaveBeenCalledTimes(2);
  });

  it("does not deliver or restore consent after a disconnect racing a provider request", async () => {
    const { store, read, onMessage, poll, connect } = fixture();
    await connect();
    read.mockResolvedValueOnce([account]).mockImplementationOnce(async () => {
      await requestBeeperDisconnect(store);
      return result([message]);
    });
    await poll();
    expect(onMessage).not.toHaveBeenCalled();
    expect((await readBeeperStatus(store)).state).toBe("disconnected");
  });

  it("hydrates each room, groups first, with frozen 30-day bounds and independent live intake", async () => {
    const { store, read, onMessage, poll, connect } = fixture();
    await connect(true);
    const dm = { ...chat, id: "dm", type: "single", title: "Rory" };
    const lower = -30 * 86_400_000;
    const history = (delta: number, fields = {}) => ({ ...message, id: "old" + delta, timestamp: iso(delta), ...fields });
    read.mockResolvedValueOnce([account]).mockResolvedValueOnce(result([message]))
      .mockResolvedValueOnce({ items: [
        dm, { ...chat, accountID: "other" }, { ...chat, id: "inactive", lastActivity: iso(lower - 1) },
      ], hasMore: true, oldestCursor: "rooms" })
      .mockResolvedValueOnce({ items: [chat, dm], hasMore: false })
      .mockResolvedValueOnce({
        items: [history(1), history(0), history(-1, { isSender: true }), history(-2, { chatID: "wrong" }),
          history(-3, { accountID: "other" }), history(-4, { senderID: account.user.id }), history(-5)],
        hasMore: true, oldestCursor: "older+group",
      });
    await poll(true);
    expect(read).toHaveBeenCalledTimes(5);
    expect(read.mock.calls[2][0]).toContain("/v1/chats/search?");
    expect(read.mock.calls[2][0]).not.toContain("lastActivity");
    expect(read.mock.calls[3][0]).toContain("cursor=rooms&direction=before");
    expect(read.mock.calls[4][0]).toEqual("/v1/chats/" + encodeURIComponent(chat.id) + "/messages");
    expect(onMessage.mock.calls.map(([, event, context]) => [event.occurredAt, context.historical]))
      .toEqual([[iso(1000), false], [iso(-5), true], [iso(0), true]]);
    expect((await readBeeperStatus(store)).history).toEqual({
      state: "importing", from: iso(lower), until: iso(0), imported: 2, checkedRooms: 0, totalRooms: 2,
    });
    vi.setSystemTime(start + 20_000);
    read.mockResolvedValueOnce([account]).mockResolvedValueOnce(result([message]))
      .mockResolvedValueOnce({ items: [history(-5), history(lower), history(lower - 1)], hasMore: true, oldestCursor: "unused" })
      .mockResolvedValueOnce({ items: [history(-5, { chatID: dm.id })], hasMore: false });
    await poll(true);
    expect(read.mock.calls[7][0]).toContain("cursor=older%2Bgroup&direction=before");
    expect(read.mock.calls[8][0]).toBe("/v1/chats/dm/messages");
    expect((await readBeeperStatus(store)).history).toEqual({
      state: "complete", from: iso(lower), until: iso(0), imported: 4, checkedRooms: 2, totalRooms: 2,
    });
    expect((await readBeeperStatus(store)).lastSyncAt).toBe(iso(20_000));
    expect(onMessage).toHaveBeenCalledTimes(5);
    expect(onMessage.mock.calls[4][1].data).toMatchObject({ chat_kind: "dm", chat_id: dm.id });
    await requestBeeperConnect(store, [account.accountID], {
      roster: (await readBeeperStatus(store)).roster, historyAccountIds: [account.accountID],
    });
    read.mockResolvedValueOnce([account]);
    await poll(true);
    expect(read).toHaveBeenCalledTimes(10);
  });

  it("retries a partially accepted room page and counts each receipt exactly once", async () => {
    const { store, read, onMessage, poll, connect } = fixture();
    await connect(true);
    const rows = [
      { ...message, id: "newer", timestamp: iso(-1) },
      { ...message, id: "older", timestamp: iso(-2) },
    ];
    read.mockResolvedValueOnce([account]).mockResolvedValueOnce(result([]))
      .mockResolvedValueOnce({ items: [chat], hasMore: false }).mockResolvedValueOnce(result(rows));
    onMessage.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error("storage full"));
    await poll(true);
    expect(await readBeeperStatus(store)).toMatchObject({ state: "reconnecting", history: { state: "importing" } });
    read.mockResolvedValueOnce([account]).mockResolvedValueOnce(result(rows));
    await poll(true);
    expect(onMessage.mock.calls.map(([, event]) => event.occurredAt)).toEqual([iso(-2), iso(-1), iso(-1)]);
    expect((await readBeeperStatus(store)).history).toMatchObject({ imported: 2, state: "complete" });
  });

  it("keeps checking healthy rooms and retries unavailable history on refresh in the original window", async () => {
    const { store, read, onMessage, poll, connect } = fixture();
    await connect(true);
    const empty = { ...chat, id: "empty" };
    const healthy = { ...chat, id: "healthy" };
    const old = { ...message, id: "older", timestamp: iso(-10_000) };
    let restored = false;
    read.mockImplementation(async (path) => {
      if (path === "/v1/accounts") return [account];
      if (path.startsWith("/v1/messages/search?")) return result([]);
      if (path.startsWith("/v1/chats/search?")) return { items: [empty, healthy], hasMore: false };
      if (path === "/v1/chats/healthy/messages") return result([{ ...old, chatID: "healthy" }]);
      if (restored) return result([{ ...old, chatID: "empty" }]);
      return { items: [], oldestCursor: null, hasMore: true };
    });
    await poll(true);
    expect(onMessage).toHaveBeenCalledTimes(1);
    await poll(true);
    const before = (await readBeeperStatus(store)).history;
    expect(before).toMatchObject({
      state: "partial", imported: 1, totalRooms: 2, checkedRooms: 2, emptyRooms: 1, incompleteRooms: 0,
    });
    vi.setSystemTime(start + 60_000);
    restored = true;
    await requestBeeperDiscovery(store);
    await poll(true);
    expect((await readBeeperStatus(store)).history).toMatchObject({
      state: "complete", from: before!.from, until: iso(0), imported: 2, checkedRooms: 2,
    });
    expect(read.mock.calls.filter(([path]) => path === "/v1/chats/healthy/messages")).toHaveLength(1);
    expect(onMessage).toHaveBeenCalledTimes(2);
  });

  it("uses a scoped search to reconcile a non-empty timeline with no next cursor", async () => {
    const { store, read, onMessage, poll, connect } = fixture();
    await connect(true);
    const first = { ...message, timestamp: iso(-100) };
    const second = { ...message, id: "second", timestamp: iso(-200) };
    read.mockImplementation(async (path) => {
      if (path === "/v1/accounts") return [account];
      if (path.startsWith("/v1/chats/search?")) return { items: [chat], hasMore: false };
      if (path.startsWith("/v1/messages/search?")) {
        return result(path.includes("chatIDs=") ? [first, second, { ...message, timestamp: iso(100_000) }] : []);
      }
      return { items: [first], oldestCursor: null, hasMore: true };
    });
    await poll(true);
    await poll(true);
    const params = new URL(read.mock.calls.at(-1)![0], "http://127.0.0.1").searchParams;
    expect(Object.fromEntries(params)).toMatchObject({
      accountIDs: account.accountID, chatIDs: chat.id, sender: "others", limit: "20", dateBefore: iso(1),
    });
    expect((await readBeeperStatus(store)).history).toMatchObject({ state: "partial", incompleteRooms: 1, imported: 2 });
    expect(onMessage).toHaveBeenCalledTimes(2);
  });

  it("finishes direct rooms even if the global live search is unavailable", async () => {
    const { store, read, onMessage, poll, connect } = fixture();
    await connect(true);
    read.mockResolvedValueOnce([account]).mockRejectedValueOnce(new BeeperReadError("Search unavailable."))
      .mockResolvedValueOnce({ items: [chat], hasMore: false }).mockResolvedValueOnce(result([{ ...message, id: "history", timestamp: iso(-1) }]));
    await poll(true);
    expect(await readBeeperStatus(store)).toMatchObject({
      state: "reconnecting", history: { state: "complete", imported: 1 },
    });
    expect(onMessage.mock.calls[0][2]).toEqual({ historical: true });
    read.mockResolvedValueOnce([account]).mockResolvedValueOnce(result([message]));
    await poll(true);
    expect(onMessage.mock.calls[1][2]).toEqual({ historical: false });
    expect((await readBeeperStatus(store)).state).toBe("connected");
  });

  it("keeps a failed direct room partial after empty index results and prunes its metadata on expiry", async () => {
    const { store, read, onMessage, poll, connect } = fixture();
    await connect(true);
    read.mockImplementation(async (path) => {
      if (path === "/v1/accounts") return [account];
      if (path.startsWith("/v1/messages/search?")) return result([]);
      if (path.startsWith("/v1/chats/search?")) return { items: [chat], hasMore: false };
      throw new BeeperReadError("Timeout.");
    });
    await poll(true);
    await poll(true);
    expect((await readBeeperStatus(store)).history).toMatchObject({ state: "partial", incompleteRooms: 1 });
    const pending = (await store.get(connectionKey))!.value;
    expect(JSON.stringify(pending)).not.toContain(chat.title);
    await requestBeeperDiscovery(store);
    read.mockResolvedValueOnce([account]).mockResolvedValueOnce(result([{ ...message, timestamp: iso(-1) }]));
    await poll(true);
    expect((await readBeeperStatus(store)).history).toMatchObject({ state: "complete", imported: 1 });
    expect(onMessage).toHaveBeenCalledTimes(1);
    await store.put(connectionKey, pending);
    await pruneBeeperHistory(store, start + 30 * 86_400_000);
    expect((await readBeeperStatus(store)).history).toBeUndefined();
    expect(JSON.stringify(await store.get(connectionKey))).not.toContain(chat.id);
  });

  it("opts an existing account into history later without replacing its live cursor or trusting a stale roster", async () => {
    const { store, read, poll, connect } = fixture();
    await connect();
    read.mockResolvedValueOnce([account]).mockResolvedValueOnce(result([]));
    await poll(true);
    vi.setSystemTime(start + 40_000);
    const roster = (await readBeeperStatus(store)).roster;
    const options = { roster, historyAccountIds: [account.accountID] };
    const selected = await requestBeeperConnect(store, [account.accountID], options);
    expect(selected.accounts[0].historyRequested).toBe(true);
    expect(selected.history?.until).toBe(iso(40_000));
    await expect(requestBeeperConnect(store, [account.accountID], options)).rejects.toBeInstanceOf(BeeperSelectionError);
    read.mockResolvedValueOnce([account]).mockResolvedValueOnce(result([]))
      .mockResolvedValueOnce({ items: [], hasMore: false });
    await poll(true);
    expect(new URL(read.mock.calls[3][0], "http://127.0.0.1").searchParams.get("dateAfter")).toBe(iso(0));
    expect((await readBeeperStatus(store)).history?.state).toBe("complete");
    const current = (await readBeeperStatus(store)).roster;
    await expect(requestBeeperConnect(store, [account.accountID], { roster: current, historyAccountIds: ["other"] }))
      .rejects.toBeInstanceOf(BeeperSelectionError);
  });

  it("recovers messages indexed late both during initial backfill and a normal connected period", async () => {
    const { store, read, onMessage, poll, connect } = fixture();
    await connect();
    const minute = 60_000;
    vi.setSystemTime(start + 10 * minute);
    read.mockResolvedValueOnce([{ ...account, status: "backfilling" }]).mockResolvedValueOnce(result([]));
    await poll();
    expect((await readBeeperStatus(store)).lastSyncAt).toBeUndefined();
    vi.setSystemTime(start + 20 * minute);
    read.mockResolvedValueOnce([account]).mockResolvedValueOnce(result([message]));
    await poll();
    expect(new URL(read.mock.calls[3][0], "http://127.0.0.1").searchParams.get("dateAfter")).toBe(iso(0));
    vi.setSystemTime(start + 31 * minute);
    read.mockResolvedValueOnce([account]).mockResolvedValueOnce(result([message, { ...message, id: "late" }]));
    await poll();
    expect(new URL(read.mock.calls[5][0], "http://127.0.0.1").searchParams.get("dateAfter")).toBe(iso(0));
    expect(onMessage).toHaveBeenCalledTimes(2);
  });

  it("distinguishes identical display names with stable masked suffixes, including in emitted messages", async () => {
    const { store, read, onMessage, poll } = fixture();
    const other = { ...account, accountID: "second-account", user: { ...account.user, id: "other-user" } };
    await store.put(workerKey, "test");
    await requestBeeperDiscovery(store);
    read.mockResolvedValueOnce([account, other]);
    await poll();
    const { accounts, roster } = await readBeeperStatus(store);
    expect(accounts[0].name).toMatch(/^Personal \([a-f0-9]{6}\)$/);
    expect(accounts[1].name).not.toBe(accounts[0].name);
    await requestBeeperConnect(store, [account.accountID], { roster });
    vi.setSystemTime(start + 10_000);
    read.mockResolvedValueOnce([other, account]).mockResolvedValueOnce(result([message]));
    await poll();
    expect(onMessage.mock.calls[0][1].data).toMatchObject({ account: accounts[0].name });
  });

  it("detects looping cursors and replays the frozen window without duplicate intake", async () => {
    const { store, read, onMessage, poll, connect } = fixture();
    await connect();
    read.mockResolvedValueOnce([account]);
    for (const cursor of ["one", "two", "one"]) {
      read.mockResolvedValueOnce({ ...result([message]), hasMore: true, oldestCursor: cursor });
    }
    await poll();
    expect((await readBeeperStatus(store)).state).toBe("reconnecting");
    read.mockResolvedValueOnce([account]).mockResolvedValueOnce(result([message]));
    await poll();
    expect(read.mock.calls.at(-1)![0]).not.toContain("cursor=");
    expect((await readBeeperStatus(store)).state).toBe("connected");
    expect(onMessage).toHaveBeenCalledTimes(1);
  });

  it("ignores persisted history requests outside local mode", async () => {
    const { read, onMessage, poll, connect } = fixture();
    await connect(true);
    read.mockResolvedValueOnce([account]).mockResolvedValueOnce(result([{ ...message, timestamp: iso(-10_000) }]));
    await poll(false);
    expect(read).toHaveBeenCalledTimes(2);
    expect(onMessage).not.toHaveBeenCalled();
    expect(new URL(read.mock.calls[1][0], "http://127.0.0.1").searchParams.get("dateAfter")).toBe(iso(0));
  });
});

describe("Beeper local transports", () => {
  it.skipIf(process.platform === "win32")("resets an opaque CLI cursor after two rejected requests", async () => {
    const { store, onMessage, connect } = fixture();
    await connect();
    const path = directory();
    const output = (data: unknown) => JSON.stringify({ success: true, data });
    const first = { ...result([message]), hasMore: true, oldestCursor: "invalid" };
    const next = result([message, { ...message, id: "second" }]);
    writeFileSync(join(path, "beeper"), `#!/bin/sh
if [ "$1" = auth ]; then
  echo '{"success":true,"data":{"authenticated":true,"target":"server","baseURL":"http://127.0.0.1"}}'
elif [ "$3" = /v1/accounts ]; then
  echo '${output([account])}'
else
  case "$3" in
    *cursor=invalid*) echo 'credential and cursor details' >&2; exit 1 ;;
    *) if [ -e "$HOME/attempted" ]; then echo '${output(next)}'
       else : > "$HOME/attempted"; echo '${output(first)}'; fi ;;
  esac
fi`, { mode: 0o700 });
    const read = beeperReader(new AbortController().signal, { PATH: path, HOME: path, BEEPER_CLI_CONFIG_DIR: path });
    for (let count = 0; count < 2; count++) {
      await pollBeeper({ store, onMessage, read });
      const state = await readBeeperStatus(store);
      expect(state.state).toBe("reconnecting");
      expect(state.error).not.toContain("credential");
    }
    await pollBeeper({ store, onMessage, read });
    expect((await readBeeperStatus(store)).state).toBe("connected");
    expect(onMessage).toHaveBeenCalledTimes(2);
  });

  it("only sends tokens to fixed loopback GETs and never follows a redirect", async () => {
    const requests: string[] = [];
    const server = createServer((request, response) => {
      requests.push(`${request.method} ${request.url}`);
      if (request.headers.authorization !== "Bearer fixture") return response.writeHead(401).end();
      if (request.url === "/v1/accounts") return response.end("[]");
      response.writeHead(302, { location: "/target" }).end("provider response");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    onTestFinished(() => { server.closeAllConnections(); server.close(); });
    const port = (server.address() as { port: number }).port;
    const reader = (url: string) => beeperReader(new AbortController().signal, { BEEPER_ACCESS_TOKEN: "fixture", BEEPER_BASE_URL: url });
    const read = reader(`http://127.0.0.1:${port}`);
    expect(await read("/v1/accounts")).toEqual([]);
    await expect(read("/v1/chats/test")).rejects.toBeInstanceOf(BeeperReadError);
    for (const path of ["/v1/app/setup", "//example.test/v1/accounts", "/v1/chats/..", "/v1/chats/%2e%2e"]) {
      await expect(read(path)).rejects.toThrow("Unsupported");
    }
    for (const url of ["https://example.test", "http://user@localhost", "http://127.0.0.1/other"]) {
      await expect(reader(url)("/v1/accounts")).rejects.toThrow("local Beeper API");
    }
    expect(requests).toEqual(["GET /v1/accounts", "GET /v1/chats/test"]);
  });

  it.skipIf(process.platform === "win32")("confines the CLI to read-only commands in a signed-in local profile", async () => {
    const path = directory();
    const script = `#!/bin/sh
if [ "$BEEPER_READONLY" != 1 ] || [ -n "$UNRELATED" ] || [ -n "$BEEPER_TARGET" ]; then exit 1; fi
case "$*" in
  "auth status --target server --read-only --json")
    echo '{"success":true,"data":{"authenticated":true,"target":"server","baseURL":"BASE"}}' ;;
  "api get /v1/accounts --target server --read-only --json")
    echo '{"success":true,"data":[]}' ;;
  *) echo 'private output' >&2; exit 1 ;;
esac`;
    const install = (base: string) => writeFileSync(join(path, "beeper"), script.replace("BASE", base), { mode: 0o700 });
    const read = beeperReader(new AbortController().signal, {
      PATH: path, HOME: path, BEEPER_CLI_CONFIG_DIR: path, UNRELATED: "private", BEEPER_TARGET: "inherited",
    });
    install("http://127.0.0.1:23373");
    expect(await read("/v1/accounts")).toEqual([]);
    await expect(read("/v1/chats/test")).rejects.toThrow("Cannot reach Beeper");
    install("https://remote.example.test");
    await expect(read("/v1/accounts")).rejects.toThrow("local Beeper API");
  });

  it("advertises a worker only while running, even if discovery fails", async () => {
    const store = sqliteStore(directory());
    onTestFinished(() => store.close());
    vi.stubEnv("BEEPER_ACCESS_TOKEN", "test-token");
    vi.stubEnv("BEEPER_BASE_URL", "https://invalid.example.test");
    const controller = new AbortController();
    const onMessage = vi.fn();
    const running = runBeeper({ store, signal: controller.signal, onMessage, pollMs: 10 });
    try {
      await vi.waitFor(async () => expect((await readBeeperStatus(store)).state).toBe("disconnected"));
      await requestBeeperDiscovery(store);
      await vi.waitFor(async () => expect((await readBeeperStatus(store)).state).toBe("error"));
      expect(onMessage).not.toHaveBeenCalled();
    } finally {
      controller.abort();
      await running;
    }
    expect((await readBeeperStatus(store)).state).toBe("offline");
  });

  it("reacquires an expired lease on waking and stops the previous active task before resuming", async () => {
    const { store, onMessage } = fixture();
    const controller = new AbortController();
    const lifetimes: AbortSignal[] = [];
    const running = runBeeper({
      store, signal: controller.signal, onMessage, pollMs: 10,
      onActive: async (signal) => { lifetimes.push(signal); },
    });
    try {
      await vi.waitFor(() => expect(lifetimes).toHaveLength(1));
      const original = (await store.get(workerKey))!.value;
      vi.setSystemTime(start + 60_000);
      await vi.waitFor(() => expect(lifetimes).toHaveLength(2));
      expect(lifetimes[0].aborted).toBe(true);
      expect(lifetimes[1].aborted).toBe(false);
      expect((await store.get(workerKey))!.value).not.toBe(original);
      await store.put(workerKey, "replacement");
      await vi.waitFor(() => expect(lifetimes[1].aborted).toBe(true));
    } finally {
      controller.abort();
      await running;
    }
    expect((await store.get(workerKey))!.value).toBe("replacement");
    expect(lifetimes).toHaveLength(2);
  });
});
