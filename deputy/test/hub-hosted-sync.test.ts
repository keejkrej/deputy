import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, onTestFinished, vi } from "vitest";

import { eventKey } from "../agent/lib/broker/envelope";
import {
  HostedHubQuery, HostedHubReview, HubQuery, OwnerHubQuery, OwnerHubReview, readHostedHub, readHub,
  reviewHostedMessage, type HubMessage,
} from "../agent/lib/hub";
import { groupLocalMessages } from "../agent/lib/hub/groups";
import { writeMirrorBatch } from "../agent/lib/hub/mirror";
import { mirrorKey, type MirrorMessage } from "../agent/lib/hub/mirror-wire";
import type { Store, StoredRecord } from "../agent/lib/store";

const now = Date.parse("2026-12-27T14:00:00Z");
const day = 86_400_000;
const at = (age = 0) => new Date(now - age).toISOString();
const conversationKey = "1".repeat(64);
const owner = "a".repeat(64), otherOwner = "b".repeat(64);
const chat = (id: string, text: string, age: number) => ({
  source: "whatsapp", id: eventKey({ source: "whatsapp", id }), conversationKey, chatKind: "group",
  chatName: "Work", sender: "Pat", senderKey: "2".repeat(64), text, truncated: false,
  occurredAt: at(age), receivedAt: at(), channel: "updates", method: "rules", needsReview: false,
} satisfies MirrorMessage);
const mail = (id: string, age: number) => ({
  source: "lrz", id: eventKey({ source: "lrz", id }), conversationKey, chatKind: "email",
  chatName: "Seminar", sender: "Lab", text: "Body " + id, truncated: false, occurredAt: at(age), receivedAt: at(),
} satisfies MirrorMessage);

function fixture() {
  vi.useFakeTimers({ toFake: ["Date"], now });
  vi.stubEnv("NODE_ENV", "production");
  const sqlite = new DatabaseSync(":memory:");
  const records = new Map<string, StoredRecord<unknown>>();
  let version = 0;
  const store: Store = {
    sqlite,
    async get<T>(key: string) { return records.get(key) as StoredRecord<T> | undefined ?? null; },
    async list(prefix) { return [...records.keys()].filter((key) => key.startsWith(prefix)).sort(); },
    async put(key, value) {
      records.set(key, { value, version: String(++version) });
      return String(version);
    },
    async delete() { throw new Error("Unexpected delete"); },
    async sweepExpired() { throw new Error("Unexpected sweep"); },
  };
  onTestFinished(() => {
    vi.restoreAllMocks();
    sqlite.close();
    vi.useRealTimers();
    vi.unstubAllEnvs();
  });
  const add = (...messages: MirrorMessage[]) => writeMirrorBatch(store, owner, { version: 1, snapshotAt: at(), messages });
  const receipt = async (id: string, source: string, age: number, text: string) => {
    const key = eventKey({ id, source });
    const type = source === "gmail" ? "message.labeled" : "message.received";
    const receivedAt = at(age);
    await store.put("inbox/" + receivedAt.replace(/[:.]/g, "") + "-" + key,
      { source, id, type, at: receivedAt, delivery: "batch", trigger: "updates" });
    await store.put("events/" + key, {
      source, id, type, receivedAt, occurredAt: at(20 * day), text,
      data: { account: "one", chat_id: "room", chat_kind: "group", chat_name: "Work" },
    });
  };
  const read = (query: OwnerHubQuery = {}) => readHostedHub(store, query, owner);
  return { store, sqlite, add, receipt, read };
}

describe("owner-only hosted imports", () => {
  it("accepts private and canonical area slugs, retaining the original sync digest and hosted choices", async () => {
    const { add, read, sqlite, store } = fixture();
    vi.stubEnv("DEPUTY_HUB_AREA_ALIASES", "studio,lab,team");
    const first = { ...chat("legacy", "Draft", day), ownerArea: "lab", conversationArea: "studio" };
    const next = { ...chat("canonical", "Another topic", 1_000), ownerArea: "projects" };
    expect(add(first, next)).toMatchObject({ inserted: 2 });
    expect(add(first, next)).toMatchObject({ ignored: 2 });
    const key = mirrorKey(first.occurredAt, first.id);
    expect((await read({ area: "research" })).messages[0]).toMatchObject({ key, defaultArea: "work" });
    sqlite.prepare("UPDATE hub_mirror SET summary = json_set(summary, '$.area', 'studio', '$.defaultArea', 'lab') WHERE key = ?").run(key);
    expect((await read({ area: "work" })).messages[0]).toMatchObject({ key, defaultArea: "research" });
    await store.put("hub/presentation/imports/" + owner + "/" + key, { area: "team" });
    expect((await read({ area: "projects" })).total).toBe(2);
    expect(() => add({ ...first, ownerArea: "unconfigured" })).toThrow();
  });

  it("keeps local, broker and imported keys distinct, even for the same provider event", () => {
    const key = mirrorKey(at(), "whatsapp-" + "0".repeat(24));
    const receipt = key.replace("import:", "");
    const local = receipt.slice("hosted-".length);
    const detail = { conversationKey, anchorKey: key, excludeGmail: true };
    expect(OwnerHubQuery.safeParse(detail).success).toBe(true);
    expect(OwnerHubQuery.safeParse({ cursor: key, status: "imported", source: "lrz" }).success).toBe(true);
    expect(OwnerHubReview.safeParse({ key, channel: "requests" }).success).toBe(true);
    expect(HostedHubQuery.safeParse({ cursor: key }).success).toBe(false);
    expect(HostedHubReview.safeParse({ key, area: "research", scope: "message" }).success).toBe(false);
    expect(HubQuery.safeParse({ status: "imported" }).success).toBe(false);
    for (const bad of [
      { ...detail, anchorKey: receipt }, { ...detail, anchorKey: local }, { ...detail, excludeGmail: false },
      { conversationKey }, { cursor: local }, { cursor: key.replace("whatsapp", "gmail") },
      { status: "local" }, { ownerHash: "a".repeat(64) }, { discussionKey: key, anchorKey: receipt, excludeGmail: true },
    ]) expect(OwnerHubQuery.safeParse(bad).success).toBe(false);
    for (const bad of [
      { key: local, channel: "plans" }, { key: receipt, channel: "plans" }, { key, discussionKey: receipt, quiet: true },
      { key: key.replace("whatsapp", "lrz"), channel: "requests" }, { key, area: "research", scope: "conversation" },
      { key, area: "research", scope: "message", ownerHash: "a".repeat(64) },
    ]) expect(OwnerHubReview.safeParse(bad).success).toBe(false);
  });

  it("orders a tied reply after its parent without grouping a broker copy or another conversation", () => {
    const id = "whatsapp-" + "f".repeat(24);
    const parent: HubMessage = {
      key: mirrorKey(at(1_000), id), source: "whatsapp", type: "message.received", occurredAt: at(1_000),
      receivedAt: at(), text: "Question", status: "imported", delivery: "imported", itemId: null, sessionId: null,
      conversationKey, chatKind: "dm", network: "WhatsApp", account: null, chatId: null, chatName: "Chat",
      sender: "Pat", senderId: "2".repeat(64), area: "personal", channel: "requests", method: "rules",
      needsReview: false, confirmed: false, reason: null, predictedChannel: null,
    };
    const reply = { ...parent, key: mirrorKey(parent.occurredAt, "whatsapp-" + "0".repeat(24)),
      linkedMessageKey: "import:" + id, text: "Answer" };
    const other = { ...reply, conversationKey: "9".repeat(64), key: mirrorKey(at(), "whatsapp-" + "1".repeat(24)) };
    const receipt = { ...parent, key: parent.key.replace("import:", ""), receivedAt: parent.occurredAt,
      status: "queued", delivery: "batch", text: "Thanks!" } as const;
    const page = groupLocalMessages([reply, other, receipt, parent], { view: "discussions" });
    expect(page).toMatchObject({ total: 3, quietCount: 0 });
    expect(page.messages.find((row) => row.discussionCount === 2)).toMatchObject({
      discussionKey: reply.key, discussionLatestKey: parent.key, discussionEndedAt: parent.occurredAt,
      discussionPreview: [{ key: parent.key }, { key: reply.key }],
    });
  });

  it("combines only the authorized 30-day imports and 7-day receipts, with stable mixed cursors", async () => {
    const { add, read, receipt, store, sqlite } = fixture();
    add(chat("shared", "Chat", day), mail("old", 22 * day), chat("new", "Latest", 1_000));
    await receipt("shared", "whatsapp", day, "Receipt");
    await receipt("expired", "whatsapp", 7 * day, "Too old");
    await receipt("hidden", "gmail", 500, "Hidden");
    const sql = vi.spyOn(sqlite, "prepare");
    const query = { view: "discussions", limit: 2 } as const;
    const first = await read(query);
    expect(first).toMatchObject({
      total: 4, oldestAt: at(22 * day), newestAt: at(1_000), windowDays: 30, receiptWindowDays: 7,
      sourceCounts: { whatsapp: 3, lrz: 1 }, groupCount: 3, emailCount: 1, areaCounts: { research: 1, work: 3 },
    });
    const second = await read({ ...query, cursor: first.nextCursor! });
    const rows = [...first.messages, ...second.messages];
    expect(rows.map((row) => row.text)).toEqual(["Latest", "Receipt", "Chat", ""]);
    expect(new Set(rows.map((row) => row.key)).size).toBe(4);
    expect(second.nextCursor).toBeNull();
    expect(rows[1]).toMatchObject({ status: "unknown", discussionEndedAt: at(day) });
    expect(rows[2]).toMatchObject({ status: "imported", delivery: "imported", itemId: null, sessionId: null });
    expect((await read({ status: "imported" })).total).toBe(3);
    expect((await read({ q: "hidden", excludeGmail: false })).total).toBe(0);
    expect((await read({ area: "research", chatKind: "email", q: "Body" })).messages).toMatchObject([{ text: "" }]);
    expect(await readHostedHub(store, { excludeGmail: true })).toMatchObject({ total: 1, windowDays: 7 });
    expect(await readHostedHub(store, {}, otherOwner)).toMatchObject({ total: 1, windowDays: 7 });
    expect((await readHub(store, { q: "Latest" })).messages).toEqual([]);
    expect(sql.mock.calls.some(([statement]) => /hub_messages|hub_choices|hub_pins/.test(statement))).toBe(false);
    await expect(readHostedHub(store, {}, "../wrong")).rejects.toThrow();
    vi.stubEnv("NODE_ENV", "development");
    await expect(read()).rejects.toThrow("production");
  });

  it("hydrates IMAP bodies only in explicit details and anchors exact messages within their own scope", async () => {
    const { add, read } = fixture();
    add(chat("cross", "Different source", 1_999), ...Array.from({ length: 7 }, (_, i) =>
      ({ ...mail(String(i), (7 - i) * 1_000), text: "Message " + i + " " + "x".repeat(63_980) })));
    const page = await read({ view: "discussions", source: "lrz", q: "Message 2" });
    expect(page).toMatchObject({
      total: 1, messages: [{ discussionCount: 7, text: "", chatName: "Seminar", area: "research" }],
    });
    expect(JSON.stringify(page)).not.toMatch(/Message 2|searchMatch/);
    const { key: anchorKey, discussionKey } = page.messages[0];
    const query = { discussionKey, anchorKey, excludeGmail: true, limit: 1 };
    const detail = await read(query);
    expect(detail.messages[0].text).toMatch(/^Message 2 /);
    expect(detail.messages[0].key).toBe(anchorKey);
    const older = await read({ ...query, direction: "older", anchorKey: detail.nextCursor!, limit: 5 });
    expect(older.messages.map((row) => row.text[8])).toEqual(["1", "0"]);
    const newer = await read({ conversationKey, anchorKey: detail.newerCursor!, direction: "newer", excludeGmail: true });
    expect(newer.messages.map((row) => row.text[8])).toEqual(["6", "5", "4", "3"]);
    const unanchored = await read({ discussionKey });
    expect(unanchored.messages.map((row) => row.text[8])).toEqual(["6", "5", "4", "3"]);
    expect(unanchored.nextCursor).toBe(unanchored.messages.at(-1)?.key);
    expect((await read({ ...query, discussionKey: anchorKey })).messages).toEqual([]);
    expect((await read({ anchorKey, excludeGmail: true, conversationKey: "9".repeat(64) })).messages).toEqual([]);
  });

  it("does not return a stale body or a dangling cursor when the last mail expires during a detail read", async () => {
    const { add, read } = fixture();
    add(mail("expired", 30 * day - 1));
    const { messages } = await read();
    const discussionKey = messages[0].key;
    expect(groupLocalMessages(messages, { discussionKey }, () => undefined))
      .toMatchObject({ messages: [], nextCursor: null });
  });

  it("preserves captions, linked replies, automatic Archive and local choices alongside manual receipt review", async () => {
    const { add, read, receipt, store } = fixture();
    const post = chat("url", "https://x.com/example/status/123", 8 * day + 1_000);
    const label = chat("caption", "Research", 8 * day);
    const reply = { ...chat("linked", "Thanks!", 8 * day - 1_000), linkedMessageKey: label.id };
    const manuallyHidden = { ...chat("manual", "Quarterly report", 60_000),
      ownerArea: "projects", conversationArea: "research", quiet: true, method: "owner", channel: "requests" } as const;
    add(post, label, reply, manuallyHidden, chat("ack", "Thanks!", 2_000));
    await receipt("ack", "whatsapp", 2_000, "Thanks!");
    const view = { view: "discussions" } as const;
    expect(await read(view)).toMatchObject({
      total: 2, quietCount: 2, messages: [
        { status: "unknown", quiet: false },
        { status: "imported", area: "research", discussionCount: 3, discussionStartedAt: post.occurredAt,
          discussionEndedAt: reply.occurredAt, discussionPreview: [{ text: post.text }, { text: label.text }, { text: reply.text }] },
      ],
    });
    const hidden = await read({ ...view, visibility: "quiet" });
    expect(hidden.messages).toMatchObject([
      { quietMethod: "rules", status: "imported" },
      { area: "projects", defaultArea: "research", quietMethod: "owner", channel: "requests", confirmed: true },
    ]);
    const [match] = (await read({ ...view, area: "research", q: "x.com" })).messages;
    expect(match.key).toBe(mirrorKey(post.occurredAt, post.id));
    const archive = { key: match.discussionLatestKey!, discussionKey: match.discussionKey!, quiet: true };
    expect(await reviewHostedMessage(store, archive, owner)).toMatchObject({ quiet: true, quietMethod: "owner" });
    expect((await read(view)).total).toBe(1);
    add({ ...chat("next", "More context", 1_000), linkedMessageKey: reply.id });
    expect((await read(view)).total).toBe(2);
    expect(await reviewHostedMessage(store, archive, owner)).toBeNull();
  });

  it("scopes hosted overrides to the owner, leaves source rows intact and expires decisions with the import", async () => {
    const { add, read, store } = fixture();
    const original = { ...chat("edit", "Can you check this?", 30 * day - 1_500),
      conversationArea: "research", channel: "review", needsReview: true } as const;
    const email = mail("edit", 30 * day - 1_500);
    add(original, email);
    writeMirrorBatch(store, otherOwner, { version: 1, snapshotAt: at(), messages: [original] });
    const key = mirrorKey(original.occurredAt, original.id);
    const edit = { key, area: "personal", scope: "message" } as const;
    const save = vi.spyOn(store, "put");
    await expect(reviewHostedMessage(store, edit)).rejects.toThrow();
    expect(await reviewHostedMessage(store, edit, owner)).toMatchObject({ defaultArea: "research", area: "personal" });
    expect(await reviewHostedMessage(store, { key, channel: "plans" }, owner)).toMatchObject({
      area: "personal", channel: "plans", method: "owner", confirmed: true, needsReview: false, status: "imported",
    });
    const mailEdit = { ...edit, key: mirrorKey(email.occurredAt, email.id) };
    expect(await reviewHostedMessage(store, mailEdit, otherOwner)).toBeNull();
    expect(await reviewHostedMessage(store, mailEdit, owner)).toMatchObject({ text: "", area: "personal" });
    expect(await read({ q: "plans", channel: "plans", area: "personal" })).toMatchObject({ total: 1, reviewCount: 0 });
    expect((await read({ q: "review" })).total).toBe(0);
    expect((await readHostedHub(store, {}, otherOwner)).messages).toMatchObject([
      { area: "research", needsReview: true, channel: "review" },
    ]);
    writeMirrorBatch(store, owner, { version: 1, snapshotAt: at(-100), messages: [{ ...original, ownerArea: "projects" }] });
    expect((await read({ source: "whatsapp" })).messages).toMatchObject([{ area: "personal", channel: "plans" }]);
    expect(save).toHaveBeenCalledTimes(3);
    for (const [path, value, options] of save.mock.calls) {
      expect(path).toMatch(/^hub\/presentation\//);
      expect(JSON.stringify(value)).not.toMatch(/Body|Can you check|Pat|Seminar/);
      expect(options?.ttlSeconds).toBe(1.5);
    }
    vi.setSystemTime(now + 1_500);
    expect(await read()).toMatchObject({ messages: [], windowDays: 7 });
    expect(await reviewHostedMessage(store, edit, owner)).toBeNull();
  });
});
