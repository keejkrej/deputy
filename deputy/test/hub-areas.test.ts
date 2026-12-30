import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";

import {
  classifyPendingMessages, hasLocalImapMail, HubQuery, HubReview, pinLocalConversation, pruneLocalMessages,
  readHub, readLocalImapSummary, recordLocalImapMail, recordLocalMessage, reviewLocalMessage,
} from "../agent/lib/hub";
import { sqliteStore } from "../agent/lib/store";
import { shippedCatalog } from "./helpers";

const now = Date.parse("2026-12-26T14:00:00Z");
const day = 86_400_000;
const at = (age = 0) => new Date(now - age).toISOString();
const mail = {
  id: "private-message-id", threadId: "private-thread-id", occurredAt: at(1_000),
  subject: "Study plans", from: "Lab", text: "Check the slides",
};

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "deputy-areas-"));
  vi.useFakeTimers({ toFake: ["Date"], now });
  let store = sqliteStore(dir);
  const catalog = shippedCatalog();
  onTestFinished(() => {
    store.close();
    vi.useRealTimers();
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });
  return {
    store,
    restart() { store.close(); store = sqliteStore(dir); return store; },
    chat(id: string, text: string, chat = "Work Team", kind = "group", account = "one") {
      return recordLocalMessage(store, catalog, "whatsapp", {
        id, text, actor: "Sender", type: "message.received", occurredAt: at(1_000 - Number(id)),
        data: { chat_id: chat, chat_name: chat, chat_kind: kind, account_id: account, sender_id: "same-speaker" },
      });
    },
  };
}

describe("private IMAP mail", () => {
  it("keeps a bounded, searchable body and opaque, replay-safe thread identities outside every queue", async () => {
    const { store, restart } = fixture();
    const row = { ...mail, text: "x".repeat(62_000) + "Find this" + "x".repeat(3_000) + "discard me" };
    expect(hasLocalImapMail(store, row.id)).toBe(false);
    expect(await recordLocalImapMail(store, row)).toEqual({ status: "accepted" });
    expect(hasLocalImapMail(store, row.id)).toBe(true);
    await recordLocalImapMail(store, { ...mail, id: "reply", occurredAt: at(500) });
    await recordLocalImapMail(store, { ...mail, id: "other", threadId: null });
    const [item] = (await readHub(store, { q: "FIND THIS", area: "research", chatKind: "email" })).messages;
    expect(item).toMatchObject({
      source: "lrz", network: "IMAP", account: null, chatName: "Study plans", sender: "Lab",
      area: "research", defaultArea: "research", areaMethod: "source", chatKind: "email", status: "local", delivery: "local",
      needsReview: false, itemId: null, sessionId: null, truncated: true, chatId: null,
    });
    expect(item.text).toHaveLength(64_000);
    const conversationKey = item.conversationKey!;
    expect(conversationKey).toMatch(/^[a-f0-9]{64}$/);
    await pinLocalConversation(store, { conversationKey, pinned: true });
    const reopened = restart();
    expect(await recordLocalImapMail(reopened, { ...mail, occurredAt: at(100) })).toEqual({ status: "duplicate" });
    // The pinned thread has two messages. Selecting the Email type leaves the pin and shows all three.
    expect(await readHub(reopened, { conversationKey })).toMatchObject({
      total: 2, emailCount: 3, pinned: [{ conversationKey, chatKind: "email", count: 2, defaultArea: "research" }],
    });
    expect(readLocalImapSummary(reopened)).toEqual({ count: 3, newestAt: at(500), lastImportedAt: at() });
    expect(JSON.stringify(reopened.sqlite!.prepare("SELECT * FROM hub_messages").all()))
      .not.toMatch(/private-message-id|private-thread-id|discard me/);
    const classify = vi.fn();
    expect(await classifyPendingMessages(reopened, classify)).toEqual({ attempted: 0, updated: 0 });
    expect(classify).not.toHaveBeenCalled();
    expect(await reviewLocalMessage(reopened, { key: item.key, channel: "requests" })).toBeNull();
    expect(reopened.sqlite!.prepare("SELECT * FROM records").all()).toEqual([]);
  });

  it("retains sparse messages and expires mail, search terms and pins 30 days from arrival upstream", async () => {
    const { store } = fixture();
    expect(await recordLocalImapMail(store, { ...mail, occurredAt: at(30 * day) })).toEqual({ status: "expired" });
    await recordLocalImapMail(store, { id: mail.id, occurredAt: at(30 * day - 1), from: null, subject: "", text: "" });
    const [item] = (await readHub(store)).messages;
    expect(item.chatName).toBeTruthy();
    expect(item.sender).toBeTruthy();
    expect(item.text).toBeTruthy();
    await pinLocalConversation(store, { conversationKey: item.conversationKey!, pinned: true });
    vi.setSystemTime(now + 1);
    expect(hasLocalImapMail(store, mail.id)).toBe(false);
    expect(readLocalImapSummary(store)).toEqual({ count: 0, newestAt: null, lastImportedAt: null });
    expect(pruneLocalMessages(store)).toBe(1);
    expect(await readHub(store)).toMatchObject({ messages: [], pinned: [], emailCount: 0 });
    expect(store.sqlite!.prepare("SELECT * FROM hub_messages").all()).toEqual([]);
  });

  it("rejects malformed or hosted imports without echoing their contents", async () => {
    const { store } = fixture();
    for (const invalid of [{ id: "" }, { occurredAt: "not-a-date" }, { occurredAt: at(-day) }]) {
      await expect(recordLocalImapMail(store, { ...mail, ...invalid })).rejects.toThrow(/^Invalid local IMAP message\.$/);
    }
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("DEPUTY_BEEPER_LOCAL", "1");
    await expect(recordLocalImapMail(store, mail)).rejects.toThrow("isolated");
    expect(() => readLocalImapSummary(store)).toThrow("isolated");
    expect(() => hasLocalImapMail(store, mail.id)).toThrow("isolated");
    await expect(readHub(store, { view: "discussions" })).rejects.toThrow("local");
  });

  it("keeps Unicode boundaries, upstream truncation and owner-selected thread areas through replay", async () => {
    const { store } = fixture();
    await recordLocalImapMail(store, { ...mail, text: "x".repeat(63_999) + "📨" });
    const [item] = (await readHub(store)).messages;
    expect(item.text).toHaveLength(63_999);
    expect(item.truncated).toBe(true);
    const choice = { key: item.key, area: "personal", scope: "conversation" } as const;
    expect(await reviewLocalMessage(store, choice)).toMatchObject({ area: "personal", areaMethod: "conversation" });
    await recordLocalImapMail(store, { ...mail, id: "reply", truncated: true });
    await recordLocalImapMail(store, { ...mail, id: "other", threadId: "unrelated" });
    expect((await readHub(store, { area: "personal" })).messages).toMatchObject([
      { truncated: true, defaultArea: "personal" }, { truncated: true, defaultArea: "personal" },
    ]);
    expect((await readHub(store, { area: "research" })).total).toBe(1);
  });
});

describe("fixed private hub areas", () => {
  it("maps private keywords and old local choices without changing stored slugs", async () => {
    const { chat, store } = fixture();
    vi.stubEnv("DEPUTY_HUB_AREA_ALIASES", "studio,lab,team");
    await chat("1", "For la.b", "Studio");
    const [row] = (await readHub(store, {})).messages;
    expect(row).toMatchObject({ area: "research", defaultArea: "work" });
    store.sqlite!.prepare("INSERT INTO hub_choices (target, area) VALUES (?, ?)").run(row.key, "team");
    const page = await readHub(store, HubQuery.parse({ area: "team" }));
    expect(page).toMatchObject({ total: 1, areaCounts: { projects: 1 },
      messages: [{ area: "projects", areaMethod: "owner", defaultArea: "work" }] });
    expect(store.sqlite!.prepare("SELECT area FROM hub_choices WHERE target = ?").get(row.key)?.area).toBe("team");
  });

  it("counts raw sidebar destinations using the filters each switch keeps", async () => {
    const { chat, store } = fixture();
    await chat("1", "Can you send this?");
    await chat("2", "Thanks!");
    await chat("3", "Can you send this?", "Friend", "dm");
    await chat("4", "Dinner tonight?", "Friend", "dm");
    await recordLocalImapMail(store, mail);
    const query = { source: "whatsapp", channel: "requests", needsReview: true };
    const first = await readHub(store, query);
    expect(first).toMatchObject({
      total: 1, groupCount: 1, dmCount: 0, emailCount: 1, reviewCount: 1,
      areaCounts: { work: 1, projects: 0, research: 0, personal: 0 },
      messages: [{ area: "work", chatKind: "group" }],
    });
    const dm = await readHub(store, { ...query, chatKind: "dm" });
    expect(dm).toMatchObject({ total: first.dmCount, messages: [], groupCount: 1, reviewCount: 0 });
    const clearReview = await readHub(store, { ...query, needsReview: false });
    expect(clearReview).toMatchObject({
      total: 1, groupCount: 0, dmCount: 1, emailCount: 1, reviewCount: 1,
      areaCounts: { work: 0, personal: 1 }, channelCounts: { social: 1, requests: 1, plans: 1 },
    });
    const scoped = await readHub(store, { ...query, area: "personal" });
    expect(scoped).toMatchObject({ areaCounts: first.areaCounts, total: 0, emailCount: 0, messages: [] });
    const mailPage = await readHub(store, { source: "lrz", chatKind: "email" });
    expect(mailPage).toMatchObject({
      total: first.emailCount, emailCount: 1, groupCount: 2, dmCount: 2, areaCounts: { research: 1, work: 0 },
    });
    expect(await readHub(store, { ...query, q: "send" })).toMatchObject({ total: 1, emailCount: 0 });
  });

  it.each([
    ["[Projects] Launch", "projects"],
    ["Re: [Work] Launch", "work"],
    ["AW: [Personal] Tickets", "personal"],
  ] as const)("keeps tagged subject %s visible in raw and grouped pins without leaking mail into metadata", async (subject, area) => {
    const { store } = fixture();
    await recordLocalImapMail(store, { ...mail, subject });
    const [item] = (await readHub(store, { area })).messages;
    const conversationKey = item.conversationKey!;
    await pinLocalConversation(store, { conversationKey, pinned: true });
    for (const view of [undefined, "discussions"] as const) {
      const page = await readHub(store, { view, conversationKey, area });
      expect(page).toMatchObject({
        areaCounts: { [area]: 1, research: 0 },
        messages: [{ area, defaultArea: "research", areaMethod: "topic", text: view ? "" : mail.text }],
        pinned: [{ conversationKey, chatName: subject, defaultArea: "research" }],
        scope: { conversationKey, chatName: subject, defaultArea: "research" },
      });
      expect(JSON.stringify([page.pinned, page.scope])).not.toContain(mail.text);
    }
    const changed = await reviewLocalMessage(store, { key: item.key, scope: "conversation", area: "research" });
    expect(changed).toMatchObject({ area: "research", areaMethod: "conversation", text: "" });
    for (const view of [undefined, "discussions"] as const) {
      expect(await readHub(store, { view, conversationKey, area: "research" }))
        .toMatchObject({ areaCounts: { [area]: 0, research: 1 }, messages: [{ area: "research", areaMethod: "conversation" }] });
    }
  });

  it("uses explicit subjects and DM topics in both the raw timeline and discussion feed, behind owner choices", async () => {
    const { chat, store } = fixture();
    await chat("1", "Can you check the update for Projects?", "Friend", "dm");
    await chat("2", "Dinner tonight?", "Friend", "dm");
    await recordLocalImapMail(store, { ...mail, subject: "[Projects] Launch" });
    await recordLocalImapMail(store, {
      ...mail, id: "ordinary", threadId: "another", subject: "Seminar in Work", text: "[Projects] Meeting",
    });
    await recordLocalImapMail(store, {
      ...mail, id: "reply", threadId: "related", subject: "Re: [Work] Launch",
    });
    const [tagged] = (await readHub(store, { source: "lrz", area: "projects" })).messages;
    expect(tagged).toMatchObject({ area: "projects", defaultArea: "research", areaMethod: "topic" });
    for (const view of [undefined, "discussions"] as const) {
      const page = await readHub(store, { view });
      expect(page.areaCounts).toEqual({ work: 1, research: 1, projects: 2, personal: 1 });
      const work = await readHub(store, { view, area: "projects" });
      expect(work).toMatchObject({
        total: 2, dmCount: 1, emailCount: 1, areaCounts: page.areaCounts,
        messages: [{ chatKind: "dm", areaMethod: "topic" }, { key: tagged.key, areaMethod: "topic" }],
      });
      expect((await readHub(store, { view, area: "personal" })).messages)
        .toMatchObject([{ text: "Dinner tonight?", areaMethod: "fallback" }]);
      expect((await readHub(store, { view, area: "research" })).messages)
        .toMatchObject([{ chatName: "Seminar in Work", areaMethod: "source" }]);
    }
    await reviewLocalMessage(store, { key: tagged.key, area: "personal", scope: "conversation" });
    expect((await readHub(store, { view: "discussions", area: "personal", source: "lrz" })).messages)
      .toMatchObject([{ key: tagged.key, areaMethod: "conversation" }]);
    await reviewLocalMessage(store, { key: tagged.key, area: "work", scope: "message" });
    for (const view of [undefined, "discussions"] as const) {
      const page = await readHub(store, { view, area: "work" });
      expect(page.areaCounts).toEqual({ work: 2, research: 1, projects: 1, personal: 1 });
      expect(page.messages.find((row) => row.key === tagged.key))
        .toMatchObject({ area: "work", defaultArea: "personal", areaMethod: "owner" });
    }
  });

  it("distinguishes known sources, explicit personal posts, contextual DMs and unknown topics", async () => {
    const { chat, store } = fixture();
    await chat("1", "FYI");
    await chat("2", "https://x.com/anyone/status/123");
    await chat("3", "Work launch https://x.com/org/status/222");
    await chat("4", "Draft for my Research", "Friend", "dm");
    await chat("5", "See you soon", "Friend", "dm");
    await chat("6", "Hello", "Projects");
    const page = await readHub(store);
    expect(page).toMatchObject({
      areas: ["work", "research", "projects", "personal"],
      areaCounts: { work: 2, research: 1, projects: 1, personal: 2 },
    });
    expect(page.messages.map((row) => [row.area, row.areaMethod])).toEqual([
      ["projects", "source"], ["personal", "fallback"], ["research", "topic"], ["work", "topic"],
      ["personal", "topic"], ["work", "source"],
    ]);
    const filtered = await readHub(store, { area: "personal", limit: 1 });
    expect(filtered).toMatchObject({ total: 2, areaCounts: page.areaCounts, dmCount: 1, groupCount: 1 });
    const next = await readHub(store, { area: "personal", limit: 1, cursor: filtered.nextCursor! });
    expect(next.messages[0].key).not.toBe(filtered.messages[0].key);
    expect(next.nextCursor).toBeNull();
  });

  it("keeps conversation defaults account-scoped and per-message edits independent of Apple and replay", async () => {
    const { chat, store, restart } = fixture();
    await chat("1", "I figured you should know", "Team");
    await chat("2", "Thanks", "Team");
    await chat("3", "Hi", "Team", "group", "two");
    const [, second, first] = (await readHub(store)).messages;
    await reviewLocalMessage(store, { key: second.key, area: "research", scope: "conversation" });
    const pass = await classifyPendingMessages(store, async () => {
      await reviewLocalMessage(store, { key: first.key, area: "projects", scope: "message" });
      return "social";
    });
    expect(pass).toEqual({ attempted: 1, updated: 1 });
    await chat("4", "Hello", "Team");
    const reopened = restart();
    expect((await chat("1", "I figured you should know", "Team")).status).toBe("duplicate");
    expect((await readHub(reopened)).messages).toMatchObject([
      { area: "research", areaMethod: "conversation" }, { area: "personal", areaMethod: "fallback" },
      { area: "research", areaMethod: "conversation" },
      { area: "projects", areaMethod: "owner", defaultArea: "research", channel: "social", method: "apple" },
    ]);
    expect(await reopened.list("queue/")).toEqual([]);
    expect(HubReview.safeParse({ key: first.key, area: "other", scope: "message" }).success).toBe(false);
    expect(HubQuery.safeParse({ area: "other" }).success).toBe(false);
    expect(HubQuery.safeParse({ visibility: "quiet" }).success).toBe(false);
    expect(HubQuery.safeParse({ view: "discussions", visibility: "delete" }).success).toBe(false);
    expect(HubQuery.safeParse({ discussionKey: "../secret" }).success).toBe(false);
    expect(HubReview.safeParse({ key: first.key, quiet: true }).success).toBe(false);
    expect(HubReview.safeParse({ key: first.key, discussionKey: first.key, quiet: "false" }).success).toBe(false);
    expect(HubReview.safeParse({ key: first.key, area: "personal", scope: "conversation", channel: "review" }).success)
      .toBe(false);
  });
});

describe("bounded discussion views", () => {
  it("uses the full email body for search without sending it in the feed and pages all original messages", async () => {
    const { store } = fixture();
    for (let i = 0; i < 7; i++) {
      const text = "x".repeat(63_995) + (i ? "other" : "match");
      await recordLocalImapMail(store, { ...mail, id: "mail-" + i, text, occurredAt: at(1_000 - i) });
    }
    const feed = await readHub(store, { view: "discussions", q: "match", area: "research" });
    expect(feed).toMatchObject({
      total: 1, emailCount: 1, quietCount: 0, messages: [{ discussionCount: 7, text: "", area: "research" }],
    });
    expect(feed.messages[0]).not.toHaveProperty("searchMatch");
    const { discussionKey } = feed.messages[0];
    expect(discussionKey).toBeTruthy();
    for (const filters of [{ discussionKey }, { source: "lrz" }]) {
      const first = await readHub(store, filters);
      expect(first.messages).toHaveLength(4);
      expect(first.messages[0].text).toHaveLength(64_000);
      expect(first.nextCursor).toBe(first.messages[3].key);
      const next = await readHub(store, { ...filters, cursor: first.nextCursor! });
      expect(next.nextCursor).toBeNull();
      expect(next.messages.at(-1)?.text.endsWith("match")).toBe(true);
      expect(new Set([...first.messages, ...next.messages].map((row) => row.key)).size).toBe(7);
    }
    expect(HubQuery.safeParse({ discussionKey, area: "research" }).success).toBe(false);
  });

  it("keeps owner Quiet choices local to a discussion snapshot and allows later mail to resurface", async () => {
    const { store, restart } = fixture();
    await recordLocalImapMail(store, mail);
    const [item] = (await readHub(store, { view: "discussions" })).messages;
    const change = { key: item.key, discussionKey: item.discussionKey!, quiet: true };
    expect(await reviewLocalMessage(store, change)).toMatchObject({ quiet: true, quietMethod: "owner" });
    const reopened = restart();
    expect(await readHub(reopened, { view: "discussions" })).toMatchObject({ messages: [], quietCount: 1 });
    expect((await readHub(reopened)).messages).toHaveLength(1);
    expect(await readHub(reopened, { view: "discussions", visibility: "quiet" }))
      .toMatchObject({ messages: [{ key: item.key, quiet: true, quietMethod: "owner" }] });
    await reviewLocalMessage(reopened, { ...change, quiet: false });
    expect((await readHub(reopened, { view: "discussions" })).messages).toHaveLength(1);
    await reviewLocalMessage(reopened, change);
    await recordLocalImapMail(reopened, { ...mail, id: "later", occurredAt: at() });
    expect(await readHub(reopened, { view: "discussions" }))
      .toMatchObject({ messages: [{ discussionCount: 2 }], quietCount: 0 });
    expect(await reviewLocalMessage(reopened, change)).toBeNull();
    expect(reopened.sqlite!.prepare("SELECT * FROM records").all()).toEqual([]);
    vi.setSystemTime(now + 31 * day);
    expect(pruneLocalMessages(reopened)).toBe(2);
    expect(reopened.sqlite!.prepare("SELECT * FROM hub_choices").all()).toEqual([]);
  });
});
