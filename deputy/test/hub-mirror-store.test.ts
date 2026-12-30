import { DatabaseSync } from "node:sqlite";
import { describe, expect, it, onTestFinished, vi } from "vitest";

import { sha256 } from "../agent/lib/crypto";
import { channels } from "../agent/lib/hub/classifier";
import { hubAreas } from "../agent/lib/hub/contracts";
import {
  InvalidMirrorBatch, mirrorCounts, mirrorExpires, pruneMirror, readMirror, readMirrorMessage, readMirrorSince, writeMirrorBatch,
} from "../agent/lib/hub/mirror";
import { MirrorBatch, MirrorMessage, mirrorKey, mirrorKeyPattern } from "../agent/lib/hub/mirror-wire";

const now = Date.parse("2026-12-27T12:00:00.000Z");
const day = 86_400_000;
const at = (delta = 0) => new Date(now + delta).toISOString();
const owner = "a".repeat(64), other = "b".repeat(64);
const chat = {
  id: "whatsapp-" + "0".repeat(24), source: "whatsapp", chatKind: "group", conversationKey: "1".repeat(64),
  chatName: "Work", sender: "Example", senderKey: "2".repeat(64), text: "One message",
  occurredAt: at(-day), receivedAt: at(), truncated: false, channel: "updates", method: "rules", needsReview: false,
} satisfies MirrorMessage;
const mail = {
  id: "lrz-" + "3".repeat(24), source: "lrz", chatKind: "email", conversationKey: "4".repeat(64),
  chatName: "Subject", sender: "Test <mail@example.test>", text: "A".repeat(63_990) + "Ünicode",
  occurredAt: at(-2 * day), receivedAt: at(), truncated: true,
} satisfies MirrorMessage;
const batch = (...messages: MirrorMessage[]) => ({ version: 1, snapshotAt: at(), messages } as const);

describe("hosted Hub wire format", () => {
  it("only accepts incoming WhatsApp and IMAP projections, with canonical time-sortable import keys", () => {
    expect(MirrorBatch.parse(batch(mail, chat))).toEqual(batch(mail, chat));
    for (const channel of channels) for (const ownerArea of hubAreas) {
      expect(MirrorMessage.safeParse({ ...chat, channel, ownerArea }).success).toBe(true);
    }
    const key = mirrorKey(chat.occurredAt, chat.id);
    expect(key).toBe("hosted-2026-12-26T120000000Z-import:" + chat.id);
    expect(mirrorKeyPattern.exec(key)?.[1]).toBe(chat.id);
    for (const bad of [
      { ...batch(chat), owner }, { ...batch(chat), version: 2 }, batch(), batch(chat, chat),
      batch(...Array.from({ length: 51 }, (_, n) => ({ ...chat, id: "whatsapp-" + n.toString(16).padStart(24, "0") }))),
      ...["owner", "account", "chatId", "senderId", "credentials", "data", "itemId", "sessionId", "command",
        "status", "delivery", "expires", "ttlSeconds", "insertedAt", "inserted_at", "sequence"]
        .map((key) => batch({ ...chat, [key]: "blocked" })),
      ...[
        { source: "gmail" }, { id: mail.id }, { id: "raw" }, { chatKind: "email" }, { linkedMessageKey: mail.id },
        { senderKey: "raw" }, { sender: "@person:example.test" }, { chatName: "123@g.us" }, { sender: "unsafe\nname" },
        { text: "\x00" }, { text: "\ud800" }, { text: "z".repeat(100_001) }, { occurredAt: "yesterday" },
        { occurredAt: "2026-12-26T13:00:00.000+01:00" }, { channel: "unrouted" }, { ownerArea: "unknown" },
      ].map((change) => ({ ...batch(), messages: [{ ...chat, ...change }] })),
      { ...batch(), messages: [{ ...mail, senderKey: chat.senderKey }] }, batch({ ...mail, text: "x".repeat(64_001) }),
    ]) expect(MirrorBatch.safeParse(bad).success).toBe(false);
  });
});

function fixture() {
  const sqlite = new DatabaseSync(":memory:");
  vi.useFakeTimers({ toFake: ["Date"], now });
  onTestFinished(() => {
    sqlite.close();
    vi.useRealTimers();
  });
  return { sqlite };
}

describe("hosted Hub projection storage", () => {
  it("isolates owners and derives a display-only row without creating broker or local tables", () => {
    const store = fixture();
    const message = {
      ...chat, linkedMessageKey: "whatsapp-" + "5".repeat(24), mentionsOwner: true,
      conversationArea: "research", ownerArea: "personal", quiet: false,
    } satisfies MirrorMessage;
    expect(writeMirrorBatch(store, owner, batch(message, mail))).toEqual({ inserted: 2, updated: 0, ignored: 0 });
    expect(mirrorCounts(store, owner)).toEqual({ whatsapp: 1, lrz: 1 });
    expect(mirrorCounts(store, other)).toEqual({ whatsapp: 0, lrz: 0 });
    const key = mirrorKey(chat.occurredAt, chat.id);
    expect(readMirrorMessage(store, other, key)).toBeNull();
    expect(readMirror(store, other).rows).toEqual([]);
    expect(readMirrorMessage(store, owner, key)).toMatchObject({
      key, status: "imported", delivery: "imported", itemId: null, sessionId: null, account: null,
      type: "message.received", chatId: chat.conversationKey, senderId: chat.senderKey, text: chat.text,
      linkedMessageKey: "import:" + message.linkedMessageKey, mentionsOwner: true,
      area: "personal", areaMethod: "owner", defaultArea: "research", quiet: false, quietMethod: "owner",
    });
    writeMirrorBatch(store, other, batch({ ...chat, text: "Other owner" }));
    expect(readMirrorMessage(store, other, key)?.text).toBe("Other owner");
    expect(readMirrorMessage(store, owner, key)?.text).toBe(chat.text);
    expect(store.sqlite.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all())
      .toEqual([{ name: "hub_mirror" }]);
  });

  it("keeps all summary rows, searches full Unicode mail text and hydrates on demand with hosted choices intact", () => {
    const store = fixture();
    writeMirrorBatch(store, owner, batch(chat, mail));
    const { rows, hydrate } = readMirror(store, owner, { q: "üNICODE" });
    expect(rows).toMatchObject([
      { source: "whatsapp", searchMatch: false, text: chat.text },
      { source: "lrz", searchMatch: true, text: "", truncated: true, area: "research", senderId: null, chatId: null },
    ]);
    expect(hydrate(rows[0])).toBe(rows[0]);
    expect(hydrate({ ...rows[1], area: "projects" })).toMatchObject({ area: "projects", text: mail.text });
    expect(readMirror(store, other).hydrate(rows[1])).toBeUndefined();
    expect(readMirrorMessage(store, owner, rows[1].key, false)?.text).toBe("");
    expect(readMirrorMessage(store, owner, rows[1].key)?.text).toBe(mail.text);
  });

  it("only replaces a message from a newer snapshot, never shifts expiry or deletes missing rows", () => {
    const store = fixture();
    const write = (delta: number, message: MirrorMessage) =>
      writeMirrorBatch(store, owner, { ...batch(message), snapshotAt: at(delta) });
    const ignored = { inserted: 0, updated: 0, ignored: 1 };
    const stale = { inserted: 0, updated: 0, ignored: 0, stale: 1 };
    const updated = { ...chat, quiet: true };
    writeMirrorBatch(store, owner, batch(chat, mail));
    expect(write(0, chat)).toEqual(ignored);
    expect(write(100, updated)).toEqual({ inserted: 0, updated: 1, ignored: 0 });
    expect(write(200, updated)).toEqual(ignored);
    expect(write(100, updated)).toEqual(ignored);
    expect(write(150, chat)).toEqual(stale);
    expect(write(200, chat)).toEqual(stale);
    expect(write(300, { ...chat, occurredAt: at() })).toEqual(stale);
    expect(readMirror(store, owner).rows).toMatchObject([{ quiet: true, occurredAt: chat.occurredAt }, { source: "lrz" }]);
    expect(write(301, chat)).toEqual({ inserted: 0, updated: 1, ignored: 0 });
  });

  it("verifies exactly the owner's retained projections including changes that preserve both counts", () => {
    const store = fixture();
    const digest = (...rows: MirrorMessage[]) =>
      sha256(rows.map((row) => sha256(JSON.stringify(MirrorMessage.parse(row)))).sort().join(""));
    writeMirrorBatch(store, owner, batch(chat, mail));
    writeMirrorBatch(store, other, batch({ ...chat, sender: "Different sender" }, mail));
    const original = digest(mail, chat);
    expect(mirrorCounts(store, owner, original)).toEqual({ whatsapp: 1, lrz: 1, matches: true });
    expect(mirrorCounts(store, other, original)).toEqual({ whatsapp: 1, lrz: 1, matches: false });
    const corrected = { ...chat, quiet: true };
    writeMirrorBatch(store, owner, { ...batch(corrected), snapshotAt: at(1) });
    expect(mirrorCounts(store, owner, original)).toEqual({ whatsapp: 1, lrz: 1, matches: false });
    expect(mirrorCounts(store, owner, digest(corrected, mail))).toEqual({ whatsapp: 1, lrz: 1, matches: true });
    vi.setSystemTime(now + 28 * day);
    expect(mirrorCounts(store, owner, digest(corrected))).toEqual({ whatsapp: 1, lrz: 0, matches: true });
  });

  it("only polls messages first inserted after activation, in insertion order even across same-ms batches", () => {
    const store = fixture();
    const before = { ...chat, occurredAt: at(1_000), id: "whatsapp-" + "7".repeat(24) };
    const liveChat = { ...chat, occurredAt: at(10) }, liveMail = { ...mail, occurredAt: at() };
    writeMirrorBatch(store, owner, batch(before));
    vi.setSystemTime(now + 100);
    writeMirrorBatch(store, owner, batch(liveChat, { ...mail, id: "lrz-" + "9".repeat(24), occurredAt: at(-1) }));
    writeMirrorBatch(store, other, batch(liveChat));
    const first = readMirrorSince(store, owner, now, undefined, 1);
    expect(first.rows.map((row) => row.text)).toEqual([chat.text]);
    expect(first.next?.insertedAt).toBe(now + 100);
    writeMirrorBatch(store, owner, batch(liveMail));
    const second = readMirrorSince(store, owner, now, first.next);
    expect(second.rows.map((row) => row.text)).toEqual([mail.text]);
    expect(second.next?.sequence).toBeGreaterThan(first.next!.sequence);
    vi.setSystemTime(now + 200);
    writeMirrorBatch(store, owner, { ...batch({ ...before, quiet: true }, { ...liveChat, quiet: false }), snapshotAt: at(200) });
    expect(readMirrorSince(store, owner, now, second.next)).toEqual({ rows: [], next: null });
    expect(readMirrorSince(store, owner, now).rows.map((row) => row.source)).toEqual(["whatsapp", "lrz"]);
    expect(readMirrorSince(store, owner, now + 150).rows).toEqual([]);
    expect(() => readMirrorSince(store, owner, 0)).toThrow();
    expect(() => readMirrorSince(store, owner, now, undefined, -1)).toThrow();
    vi.setSystemTime(now + 31 * day);
    expect(readMirrorSince(store, owner, now).rows).toEqual([]);
  });

  it("expires by occurrence, including stale retries, lazy reads, writes and idle sweeps", () => {
    const store = fixture();
    expect(writeMirrorBatch(store, owner, batch(chat, { ...mail, occurredAt: at(-30 * day) })))
      .toEqual({ inserted: 1, updated: 0, ignored: 1 });
    writeMirrorBatch(store, owner, batch(mail));
    const { rows, hydrate } = readMirror(store, owner);
    expect(mirrorExpires(rows[1])).toBe(now + 28 * day);
    vi.setSystemTime(now + 28 * day);
    expect(hydrate(rows[1])).toBeUndefined();
    expect(readMirrorMessage(store, owner, rows[1].key)).toBeNull();
    expect(pruneMirror(store)).toBe(0);
    vi.setSystemTime(now + 29 * day);
    expect(writeMirrorBatch(store, owner, batch(chat)).ignored).toBe(1);
    expect(pruneMirror(store)).toBe(0);
    expect(mirrorCounts(store, owner)).toEqual({ whatsapp: 0, lrz: 0 });
    writeMirrorBatch(store, owner, batch({ ...mail, occurredAt: at() }));
    vi.setSystemTime(now + 30 * day);
    expect(pruneMirror(store)).toBe(1);
  });

  it("rejects unscoped writes, unexpected fields, oversized batches and future timestamps before saving anything", () => {
    const store = fixture();
    expect(() => writeMirrorBatch(store, "", batch(chat))).toThrow();
    expect(() => readMirror(store, "not-a-hash")).toThrow();
    expect(() => mirrorCounts({}, owner)).toThrow();
    const future = at(300_001);
    for (const invalid of [
      { ...batch(chat), snapshotAt: future }, batch(chat, { ...mail, occurredAt: future }),
      batch(chat, { ...mail, receivedAt: future }), { ...batch(chat), account: "fake-secret" },
      batch(...Array.from({ length: 4 }, (_, n) =>
        ({ ...chat, id: "whatsapp-" + String(n).repeat(24), text: "界".repeat(100_000) }))),
    ]) expect(() => writeMirrorBatch(store, owner, invalid)).toThrow(InvalidMirrorBatch);
    expect(readMirror(store, owner).rows).toHaveLength(0);
  });

  it("rolls the whole batch back if a write fails", () => {
    const store = fixture();
    readMirror(store, owner);
    store.sqlite.exec("CREATE TRIGGER fail BEFORE INSERT ON hub_mirror WHEN NEW.source='lrz' BEGIN SELECT RAISE(ABORT,'test'); END");
    expect(() => writeMirrorBatch(store, owner, batch(chat, mail))).toThrow("test");
    expect(readMirror(store, owner).rows).toHaveLength(0);
    expect(writeMirrorBatch(store, owner, batch(chat)).inserted).toBe(1);
  });
});
