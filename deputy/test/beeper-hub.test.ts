import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";

import { pollBeeper } from "../agent/lib/beeper/poll";
import { readBeeperStatus, requestBeeperConnect, requestBeeperDiscovery, workerKey } from "../agent/lib/beeper/status";
import { flushBatches } from "../agent/lib/broker/broker";
import { readHub } from "../agent/lib/hub";
import { sqliteStore } from "../agent/lib/store";
import { receiver } from "../scripts/hub-worker";
import { memory, recordingStarter, shippedCatalog } from "./helpers";

const start = Date.parse("2026-12-25T10:00:00Z");

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "deputy-beeper-hub-"));
  let store = sqliteStore(dir);
  vi.useFakeTimers({ toFake: ["Date"], now: start });
  onTestFinished(() => {
    vi.useRealTimers();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    store,
    reopen() {
      store.close();
      return store = sqliteStore(dir);
    },
  };
}

it("keeps Beeper messages distinct across accounts, chats and batch destinations after a restart", async () => {
  const { store, reopen } = fixture();
  const accounts = ["Personal", "Work", "Cycling"].map((name, i) => {
    const network = i === 2 ? "Signal" : "WhatsApp";
    const type = network.toLowerCase();
    return {
      accountID: `local-${type}_${i}`, network, status: "connected",
      bridge: { id: `local-${type}`, type, provider: "local" },
      user: { id: `@owner${i}:example.test`, fullName: name },
    };
  });
  // The same provider message ID occurs in separate accounts and rooms.
  function chat(i: number, room: string, type: "single" | "group", title: string) {
    const { accountID, network } = accounts[i];
    return { accountID, network, id: `!${room}:example.test`, type, title };
  }
  const chats = [
    chat(0, "direct", "single", "Rory"), chat(0, "trail", "group", "Trail crew"),
    chat(1, "work", "single", "Alex"), chat(2, "race", "group", "Race team"),
  ];
  const items = chats.map(({ id, accountID }, i) => ({
    id: "shared-id", chatID: id, accountID, timestamp: new Date(start + 1000).toISOString(),
    type: "TEXT", senderID: `@sender${i}:example.test`, senderName: i === 2 ? "Alex" : "Rory",
    text: ["Private note", "Bring water", "Review proposal", "Meet at eight"][i],
  }));
  const read = async (path: string) => {
    const url = new URL(path, "http://127.0.0.1");
    if (url.pathname === "/v1/accounts") return accounts;
    if (url.pathname !== "/v1/messages/search") throw new Error("Unexpected Beeper path");
    const ids = url.searchParams.getAll("accountIDs");
    return {
      chats: Object.fromEntries(chats.map((chat) => [chat.id, chat])),
      items: items.filter((m) => ids.includes(m.accountID)), hasMore: false, oldestCursor: "a", newestCursor: "b",
    };
  };
  const catalog = shippedCatalog();
  const poll = () => pollBeeper({ store, read, onMessage: receiver(store, { rules: catalog }) });
  await store.put(workerKey, "test");
  await requestBeeperDiscovery(store);
  await poll();
  await requestBeeperConnect(store, accounts.map((a) => a.accountID), { roster: (await readBeeperStatus(store)).roster });
  vi.setSystemTime(start + 60_000);
  await poll();
  const resumed = reopen();

  const { messages } = await readHub(resumed, { status: "queued" });
  expect(messages).toHaveLength(4);
  expect(messages).toEqual(expect.arrayContaining([
    expect.objectContaining({ account: "Personal", chatKind: "dm", text: "Private note", channel: "review" }),
    expect.objectContaining({ account: "Work", chatKind: "dm", text: "Review proposal", channel: "requests" }),
    expect.objectContaining({ network: "WhatsApp", sender: "Rory", chatName: "Trail crew", channel: "requests" }),
    expect.objectContaining({ network: "Signal", sender: "Rory", chatName: "Race team", channel: "plans" }),
  ]));
  const { calls, startSession } = recordingStarter();
  vi.setSystemTime(start + 16 * 60_000);
  expect((await flushBatches({ store: resumed, catalog, startSession, memory: () => memory })).failed).toEqual([]);
  expect(calls).toHaveLength(3);
  const delivered = await readHub(resumed, { status: "delivered" });
  expect(delivered.messages).toHaveLength(4);
  for (const row of delivered.messages) {
    const prompt = calls.find((call) => call.address === `item:${row.itemId}`)?.message;
    for (const other of messages) {
      if (other.channel === row.channel) expect(prompt).toContain(other.text);
      else expect(prompt).not.toContain(other.text);
    }
  }
});

it("resumes a local 30-day room import alongside live traffic without duplicates or agent work", async () => {
  const fixtureStore = fixture();
  let store = fixtureStore.store;
  const accountID = "local-whatsapp_0";
  const account = {
    accountID, network: "WhatsApp", status: "connected", bridge: { type: "whatsapp" },
    user: { id: "@owner:example.test", fullName: "Personal" },
  };
  const room = { id: "!trail:example.test", accountID, title: "Trail crew", type: "group" };
  const message = (id: number, when: number) => ({
    id: String(id), accountID, chatID: room.id, type: "TEXT", timestamp: new Date(when).toISOString(),
    senderID: "@member" + id % 3 + ":example.test", text: "Trail update " + id,
  });
  const day = 86_400_000;
  const history = Array.from({ length: 225 }, (_, i) => message(i, start - (i + 1) * day / 8));
  history.push(message(225, start - 31 * day));
  history[0].id = "private-parent-id";
  const live = {
    ...message(226, start + 1_000), linkedMessageID: history[0].id,
    mentions: ["@room", account.user.id, "@private:example.test"],
  };
  const offsets: number[] = [];
  const metadata = "/v1/chats/" + encodeURIComponent(room.id);
  const read = async (path: string) => {
    const url = new URL(path, "http://127.0.0.1");
    if (url.pathname === "/v1/accounts") return [account];
    if (url.pathname === "/v1/messages/search") return { items: [live], hasMore: false, chats: { [room.id]: room } };
    if (url.pathname === "/v1/chats/search") return { items: [room], hasMore: false };
    if (url.pathname === metadata) return room;
    if (url.pathname !== metadata + "/messages") throw new Error("Unexpected Beeper path");
    const offset = Number(url.searchParams.get("cursor")?.slice(5) ?? 0);
    offsets.push(offset);
    // Consecutive provider pages overlap by one message.
    const items = history.slice(offset, offset + 20);
    return { items, oldestCursor: "next:" + (offset + 19), hasMore: offset + 20 < history.length };
  };
  const rules = shippedCatalog();
  const poll = () => pollBeeper({ store, read, allowRecent: true, onMessage: receiver(store, { rules, localReview: true }) });
  await store.put(workerKey, "test");
  await requestBeeperDiscovery(store);
  await poll();
  await requestBeeperConnect(store, [accountID], {
    roster: (await readBeeperStatus(store)).roster, historyAccountIds: [accountID],
  });
  vi.setSystemTime(start + 60_000);
  await poll();
  const progress = (await readBeeperStatus(store)).history!;
  expect(progress).toMatchObject({ state: "importing", from: new Date(start - 30 * day).toISOString() });
  expect(progress.imported).toBeGreaterThan(0);
  expect((await readHub(store)).total).toBe(progress.imported + 1);
  store = fixtureStore.reopen();
  for (let i = 1; i <= 6; i++) {
    vi.setSystemTime(start + (i + 1) * 60_000);
    await poll();
  }
  expect((await readBeeperStatus(store)).history).toMatchObject({
    state: "complete", from: progress.from, until: progress.until, imported: 225, checkedRooms: 1,
  });
  expect(offsets).toEqual(Array.from({ length: 12 }, (_, i) => i * 19));
  // The live reply arrived before the parent. Only the local projection has the
  // opaque parent key and a positive owner mention, even after a restart.
  const stored = store.sqlite!.prepare("SELECT payload, terms, local_id FROM hub_messages ORDER BY key DESC LIMIT 2").all();
  expect(JSON.parse(String(stored[0].payload))).toMatchObject({
    text: live.text, linkedMessageKey: stored[1].local_id, mentionsOwner: true,
  });
  expect(JSON.stringify(stored)).not.toMatch(/private-parent-id|@room|@owner|@private/);
  const texts = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await readHub(store, { limit: 50, cursor });
    expect(page).toMatchObject({ total: 226, windowDays: 30, groupCount: 226 });
    for (const row of page.messages) {
      expect(row).toMatchObject({ chatName: "Trail crew", status: "local", delivery: "local", itemId: null, sessionId: null });
      texts.add(row.text);
    }
    cursor = page.nextCursor ?? undefined;
  } while (cursor);
  expect(texts).toEqual(new Set([...history.slice(0, -1), live].map((row) => row.text)));
  for (const prefix of ["events/", "inbox/", "queue/", "items/"]) expect(await store.list(prefix)).toEqual([]);
});
