import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";

import { ingest } from "../agent/lib/broker/broker";
import {
  HostedHubQuery, HostedHubReview, HubQuery, HubReview, readHostedHub, readHub,
  recordLocalImapMail, recordLocalMessage, reviewHostedMessage,
} from "../agent/lib/hub";
import { sqliteStore } from "../agent/lib/store";
import { memory, recordingStarter, shippedCatalog } from "./helpers";

const now = Date.parse("2026-12-26T14:00:00Z");
const day = 86_400_000;
const at = (age = 0) => new Date(now - age).toISOString();
const chat = (id: string, text: string, account = "one") => ({
  id, type: "message.received", occurredAt: at(), text,
  data: {
    account_id: account, account: "Primary", chat_kind: "group", chat_id: "room", chat_name: "Work",
    sender_id: "person", network: "WhatsApp", linkedMessageKey: "untrusted", mentionsOwner: true,
  },
});
const mail = (id: string, account = "one", thread = "thread") => ({
  id, type: "message.labeled", subject: "[Projects] Launch", occurredAt: at(40 * day),
  data: { account, thread_id: thread, snippet: "Synthetic " + id, provider_payload: "excluded" },
});

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "deputy-hosted-"));
  vi.useFakeTimers({ toFake: ["Date"], now });
  vi.stubEnv("NODE_ENV", "production");
  const store = sqliteStore(dir);
  const catalog = shippedCatalog();
  const starter = recordingStarter();
  onTestFinished(() => {
    store.close();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });
  const add = (source: string, event: object, age = 0) => ingest(source, event, {
    store, catalog, startSession: starter.startSession, memory: () => memory, now: () => new Date(now - age),
  });
  return { store, catalog, add, calls: starter.calls };
}

describe("authenticated receipt presentation", () => {
  it("isolates local data, identifiers and choices even for the same provider event in one SQLite file", async () => {
    const { store, catalog, add, calls } = fixture();
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("DEPUTY_BEEPER_LOCAL", "1");
    await recordLocalImapMail(store, { id: "local", occurredAt: at(), text: "private mail" });
    await recordLocalMessage(store, catalog, "whatsapp", chat("shared", "private chat"));
    const local = (await readHub(store, { view: "discussions", visibility: "all" })).messages;
    expect(local).toHaveLength(2);
    vi.stubEnv("NODE_ENV", "production");
    await add("whatsapp", chat("shared", "Public broker receipt"));
    await store.put("lrz/status/example", { secret: "private status" });
    const sql = vi.spyOn(store.sqlite!, "prepare");
    const page = await readHostedHub(store, { view: "discussions" });
    expect(page).toMatchObject({
      total: 1, windowDays: 7, messages: [{
        text: "Public broker receipt", area: "work", status: "queued", key: expect.stringMatching(/^hosted-/),
      }],
    });
    expect(JSON.stringify(page)).not.toMatch(/private|untrusted|mentionsOwner|linkedMessageKey/);
    const item = page.messages[0];
    for (const localRow of local) {
      expect(HostedHubQuery.safeParse({ discussionKey: localRow.key }).success).toBe(false);
      expect(HostedHubReview.safeParse({ key: localRow.key, area: "personal", scope: "message" }).success).toBe(false);
    }
    expect(HubQuery.safeParse({ discussionKey: item.key }).success).toBe(false);
    expect(HubReview.safeParse({ key: item.key, area: "personal", scope: "message" }).success).toBe(false);
    expect((await readHostedHub(store, { view: "discussions", q: "private", visibility: "all" })).total).toBe(0);
    expect((await readHostedHub(store, { discussionKey: item.discussionKey })).messages)
      .toMatchObject([{ text: "Public broker receipt" }]);
    expect(sql.mock.calls.some(([query]) => /hub_messages|hub_choices|hub_pins/.test(query))).toBe(false);
    expect(calls).toEqual([]);
  });

  it("uses only scoped thread and chat identities, retaining unsupported events as single receipts", async () => {
    const { store, add } = fixture();
    await add("gmail", mail("first"), 6_000);
    await add("gmail", mail("second"), 5_000);
    await add("gmail", mail("different-account", "two"), 4_000);
    await add("gmail", mail("different-thread", "one", "other"), 3_000);
    await add("gmail", mail("missing-account", ""), 2_000);
    await add("gmail", mail("missing-thread", "one", ""), 1_000);
    await add("gmail", mail("missing-thread-2", "one", ""));
    const page = await readHostedHub(store, { view: "discussions", chatKind: "email" });
    expect(page).toMatchObject({ total: 6, emailCount: 6, areaCounts: { projects: 6 } });
    expect(JSON.stringify(page)).not.toMatch(/Synthetic|excluded/);
    const joined = page.messages.find((item) => item.discussionCount === 2)!;
    expect(joined.discussionStartedAt).toBe(at(6_000));
    const detail = await readHostedHub(store, { discussionKey: joined.discussionKey });
    expect(detail.messages.map((row) => row.text)).toEqual(["Synthetic second", "Synthetic first"]);
    expect((await readHostedHub(store, { source: "gmail" })).total).toBe(7);
    const url = "https://github.com/example/project/issues/1";
    await add("whatsapp", chat("a", url), 2_000);
    await add("whatsapp", chat("b", url), 1_000);
    await add("whatsapp", chat("c", url, "two"));
    await add("beeper", chat("d", url));
    await add("calendar", { ...chat("e", url), type: "event.ignored" });
    await add("calendar", { ...chat("f", url), type: "event.ignored" });
    const chatPage = await readHostedHub(store, { view: "discussions", q: "github.com" });
    expect(chatPage.total).toBe(5);
    expect(chatPage.messages.filter((row) => row.discussionCount === 2)).toMatchObject([{ source: "whatsapp" }]);
    expect(chatPage.messages.filter((row) => row.source === "calendar"))
      .toMatchObject([{ conversationKey: null }, { conversationKey: null }]);
  });

  it("groups before paging across more than 500 receipts, even with tied timestamps and a sparse search", async () => {
    const { store, add } = fixture();
    await add("gmail", mail("needle"), 3_000);
    for (let i = 0; i < 510; i++) await add("gmail", mail("other-" + i, "one", "other-" + i), 2_000);
    await add("gmail", mail("latest"), 1_000);
    const list = vi.spyOn(store, "list");
    const page = vi.spyOn(store, "listPage");
    const sparse = await readHostedHub(store, { view: "discussions", q: "needle" });
    expect(sparse).toMatchObject({ total: 1, nextCursor: null, messages: [{ discussionCount: 2, text: "" }] });
    expect(page.mock.calls.length).toBeGreaterThan(2);
    expect(page.mock.calls.every(([prefix, , limit]) => prefix === "inbox/" && limit <= 128)).toBe(true);
    expect(list).not.toHaveBeenCalled();
    const first = await readHostedHub(store, { view: "discussions", limit: 50 });
    expect(first).toMatchObject({ total: 511 });
    expect(first.messages[0].discussionKey).toBe(sparse.messages[0].discussionKey);
    await add("gmail", mail("newest", "one", "newest"));
    const keys = new Set(first.messages.map((row) => row.discussionKey));
    let cursor = first.nextCursor;
    while (cursor) {
      const next = await readHostedHub(store, { view: "discussions", limit: 50, cursor });
      for (const row of next.messages) {
        expect(keys.has(row.discussionKey)).toBe(false);
        keys.add(row.discussionKey);
      }
      cursor = next.nextCursor;
    }
    expect(keys.size).toBe(511);
  });

  it("stores reversible display preferences separately, rejects stale snapshots and leaves all broker data untouched", async () => {
    const { store, add, calls } = fixture();
    // Keep this thread on one topic while changing its suggested area.
    const ordinary = (id: string) => ({ ...mail(id), subject: "Seminar" });
    await add("gmail", ordinary("first"), 3_000);
    await add("gmail", ordinary("second"), 2_000);
    const snapshot = () => store.sqlite!.prepare("SELECT * FROM records WHERE key NOT LIKE 'hub/presentation/%' ORDER BY key").all();
    const before = snapshot();
    const [item] = (await readHostedHub(store, { view: "discussions" })).messages;
    const quiet = { key: item.key, discussionKey: item.discussionKey!, quiet: true };
    const area = { key: item.key, area: "research", scope: "message" } as const;
    expect(await reviewHostedMessage(store, area)).toMatchObject({ area: "research", areaMethod: "owner" });
    expect(await reviewHostedMessage(store, quiet)).toMatchObject({ quiet: true, quietMethod: "owner" });
    expect(await readHostedHub(store, { view: "discussions" })).toMatchObject({ total: 0, quietCount: 1 });
    const muted = await readHostedHub(store, { view: "discussions", visibility: "quiet" });
    expect(muted.messages).toMatchObject([{ area: "research", quiet: true, channel: "gmail-labeled" }]);
    expect((await readHostedHub(store)).messages).toHaveLength(2);
    expect(await reviewHostedMessage(store, { ...quiet, quiet: false })).toMatchObject({ quiet: false });
    expect((await readHostedHub(store, { view: "discussions" })).total).toBe(1);
    await reviewHostedMessage(store, quiet);
    expect(snapshot()).toEqual(before);
    await add("gmail", ordinary("followup"));
    expect((await readHostedHub(store, { view: "discussions" })).messages).toMatchObject([{ discussionCount: 3 }]);
    expect(await reviewHostedMessage(store, quiet)).toBeNull();
    expect(await reviewHostedMessage(store, { ...quiet, discussionKey: item.key })).toBeNull();
    expect(calls).toEqual([]);
  });

  it("rejects a stale Quiet action after an owner edit splits conflicting topics", async () => {
    const { store, add } = fixture();
    await add("gmail", mail("first"), 2_000);
    await add("gmail", mail("second"), 1_000);
    const [item] = (await readHostedHub(store, { view: "discussions" })).messages;
    const quiet = { key: item.key, discussionKey: item.discussionKey!, quiet: true };
    expect(await reviewHostedMessage(store, quiet)).toMatchObject({ quiet: true });
    expect(await readHostedHub(store, { view: "discussions" })).toMatchObject({ total: 0, quietCount: 1 });
    await reviewHostedMessage(store, { key: item.key, area: "research", scope: "message" });
    expect(await reviewHostedMessage(store, quiet)).toBeNull();
    const page = await readHostedHub(store, { view: "discussions" });
    expect(page).toMatchObject({ total: 2, quietCount: 0, messages: [{ quiet: false }, { quiet: false }] });
    expect(JSON.stringify(page)).not.toContain("quietDiscussionKey");
  });

  it("keeps receipts with opaque or malformed optional links, without following untrusted paths", async () => {
    const { store, add } = fixture();
    await add("whatsapp", chat("receipt", "Keep this receipt"));
    const [path] = await store.list("inbox/");
    const entry = (await store.get<object>(path))!.value;
    const get = vi.spyOn(store, "get");
    for (const sessionId of ["work/a?b", "..", "../unsafe", "bad\u0000id", "\ud800", 42, { raw: "hidden" }]) {
      await store.put(path, { ...entry, sessionId, itemId: "../google/connection" });
      const { messages } = await readHostedHub(store);
      expect(messages).toMatchObject([{
        text: "Keep this receipt", sessionId: sessionId === "work/a?b" ? sessionId : null, itemId: null,
      }]);
    }
    expect(get.mock.calls.some(([target]) => target.includes("..") || target.includes("google/connection"))).toBe(false);
  });

  it("keeps Slack tasks single and retains a Slack source when counting DMs", async () => {
    const { store, add } = fixture();
    for (const id of ["a", "b"]) {
      await add("slack", {
        id, type: "message.im", text: "Read this", occurredAt: at(),
        data: { account: "team", chat_kind: "dm", chat_id: "room", sender_id: "person" },
      });
    }
    await add("whatsapp", { ...chat("another", "Read this"), data: { ...chat("another", "").data, chat_kind: "dm" } });
    for (const view of [undefined, "discussions"] as const) {
      expect(await readHostedHub(store, { view, source: "slack", chatKind: "dm" })).toMatchObject({
        total: 2, dmCount: 2, messages: [{ conversationKey: null }, { conversationKey: null }],
      });
    }
  });

  it("bounds edits to receipt age even with a longer-lived archive and rejects foreign namespaces before store access", async () => {
    const { store, add } = fixture();
    await add("gmail", mail("expires"), 7 * day - 1_500);
    await add("gmail", mail("too-old"), 7 * day + 1);
    const page = await readHostedHub(store);
    expect(page.messages).toHaveLength(1);
    const { key } = page.messages[0];
    const area = { key, area: "research", scope: "message" } as const;
    await reviewHostedMessage(store, area);
    expect(store.sqlite!.prepare("SELECT expires FROM records WHERE key LIKE 'hub/presentation/%'").all())
      .toMatchObject([{ expires: now + 1_500 }]);
    vi.setSystemTime(now + 1_500);
    expect((await readHostedHub(store, { view: "discussions" })).messages).toEqual([]);
    expect(await reviewHostedMessage(store, area)).toBeNull();
    expect(await store.list("hub/presentation/")).toEqual([]);
    const get = vi.spyOn(store, "get");
    const local = key.slice(7);
    for (const query of [
      { discussionKey: local }, { cursor: local }, { discussionKey: "../google/connection" },
      { source: "lrz" }, { status: "local" }, { conversationKey: "a".repeat(64) },
      { discussionKey: key.replace("-gmail-", "-lrz-") },
    ]) expect(HostedHubQuery.safeParse(query).success).toBe(false);
    for (const edit of [
      { key, channel: "requests" }, { ...area, scope: "conversation" }, { ...area, key: local },
      { key, discussionKey: local, quiet: true }, { ...area, account: "x" }, { ...area, key: "hosted-../items/x" },
    ]) expect(HostedHubReview.safeParse(edit).success).toBe(false);
    vi.stubEnv("NODE_ENV", "development");
    await expect(readHostedHub(store)).rejects.toThrow("production");
    await expect(reviewHostedMessage(store, area)).rejects.toThrow("production");
    expect(get).not.toHaveBeenCalled();
  });
});
