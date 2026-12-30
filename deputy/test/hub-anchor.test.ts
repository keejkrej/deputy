import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";

import { ingest } from "../agent/lib/broker/broker";
import {
  HostedHubQuery, HubQuery, readHostedHub, readHub, recordLocalImapMail, recordLocalMessage, type HubPage,
} from "../agent/lib/hub";
import * as stores from "../agent/lib/store";
import { hubMessages } from "../apps/web/lib/hub-server";
import { memory, recordingStarter, shippedCatalog } from "./helpers";

const now = Date.parse("2026-12-26T14:00:00Z");
const at = (index: number) => new Date(now - (90 - index) * 1_000).toISOString();
const empty = { messages: [], nextCursor: null, newerCursor: null };
const chat = (index: number, room = "room") => ({
  id: String(index), type: "message.received", occurredAt: at(index),
  text: "Update #" + index + "! https://github.com/example/project/issues/42",
  data: { account: "one", chat_id: room, chat_kind: "group", sender_id: "person" },
});

function fixture(hosted = false) {
  const dir = mkdtempSync(join(tmpdir(), "deputy-anchor-"));
  const store = stores.sqliteStore(dir);
  vi.useFakeTimers({ toFake: ["Date"], now });
  vi.stubEnv("NODE_ENV", hosted ? "production" : "development");
  vi.stubEnv("DEPUTY_BEEPER_LOCAL", "1");
  vi.stubEnv("RAILWAY_SERVICE_ID", undefined);
  onTestFinished(() => {
    vi.restoreAllMocks();
    store.close();
    vi.useRealTimers();
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });
  const catalog = shippedCatalog();
  const broker = (index: number, event: object, source = "whatsapp") => ingest(source, event, {
    store, catalog, startSession: recordingStarter().startSession, memory: () => memory, now: () => new Date(at(index)),
  });
  const add = (index: number, room?: string) => hosted ? broker(index, chat(index, room)) :
    recordLocalMessage(store, catalog, "whatsapp", chat(index, room));
  return { store, add, broker };
}

describe("anchored hub details", () => {
  it("only accepts a private target in exactly one scope, with no filters or regular cursor", async () => {
    const { store } = fixture();
    const getStore = vi.spyOn(stores, "getStore").mockReturnValue(store);
    const key = "2026-12-26T135900000Z-whatsapp-" + "0".repeat(24);
    const local = { discussionKey: key, anchorKey: key, excludeGmail: true };
    const conversation = { conversationKey: "a".repeat(64), anchorKey: key, excludeGmail: true };
    const hosted = { ...local, discussionKey: "hosted-" + key, anchorKey: "hosted-" + key };
    expect(HubQuery.safeParse(conversation).success).toBe(true);
    expect(HostedHubQuery.safeParse(hosted).success).toBe(true);
    expect(HostedHubQuery.safeParse({ ...hosted, anchorKey: key }).success).toBe(false);
    expect(HostedHubQuery.safeParse({ ...conversation, anchorKey: hosted.anchorKey }).success).toBe(false);
    for (const query of [
      { anchorKey: key, excludeGmail: true }, { ...conversation, discussionKey: key },
      { ...local, excludeGmail: false }, { discussionKey: key, anchorKey: key },
      { ...local, cursor: key }, { ...local, anchorKey: hosted.anchorKey }, { ...local, anchorKey: "../" },
      { ...conversation, status: "local" }, { ...conversation, view: "discussions" }, { ...local, q: "test" },
      { direction: "older" }, { ...local, direction: "sideways" }, { ...local, limit: 51 },
    ]) expect(HubQuery.safeParse(query).success).toBe(false);
    const host = "127.0.0.1:3100", origin = "http://" + host, url = origin + "/api/hub/messages";
    const post = () => hubMessages(new Request(url, {
      method: "POST", headers: { host, origin, "content-type": "application/json" }, body: JSON.stringify(conversation),
    }));
    expect((await hubMessages(new Request(url + "?anchorKey=" + key, { headers: { host } }))).status).toBe(400);
    vi.stubEnv("DEPUTY_BEEPER_LOCAL", "0");
    expect((await post()).status).toBe(403);
    expect(getStore).not.toHaveBeenCalled();
    await expect(readHub(store, conversation)).rejects.toThrow("local hub");
    vi.stubEnv("DEPUTY_BEEPER_LOCAL", "1");
    expect(await (await post()).json()).toMatchObject(empty);
  });

  it.each(["local", "hosted"])("centres %s discussions on older search matches with exclusive paging", async (mode) => {
    const hosted = mode === "hosted";
    const { store, add, broker } = fixture(hosted);
    const read = (query: HostedHubQuery) => hosted ? readHostedHub(store, query) : readHub(store, query);
    for (let i = 0; i < 75; i++) await add(i);
    await add(75, "other");
    const [match] = (await read({ view: "discussions", q: "#21!" })).messages;
    expect(match.discussionCount).toBe(75);
    const query = { discussionKey: match.discussionKey!, anchorKey: match.key, excludeGmail: true };
    const page = await read(query);
    expect(page.messages).toHaveLength(30);
    expect([14, 15]).toContain(page.messages.findIndex((row) => row.key === match.key));
    expect(page.nextCursor).toBe(page.messages.at(-1)!.key);
    expect(page.newerCursor).toBe(page.messages[0].key);
    const older = await read({ ...query, anchorKey: page.nextCursor!, direction: "older", limit: 3 });
    const newer = await read({ ...query, anchorKey: page.newerCursor!, direction: "newer", limit: 3 });
    const indexes = [...newer.messages, ...page.messages, ...older.messages].map((row) => Number(/#(\d+)!/.exec(row.text)![1]));
    expect(indexes).toEqual(Array.from({ length: 36 }, (_, i) => indexes[0] - i));
    expect((await read({ ...query, limit: 1 })).messages.map((row) => row.key)).toEqual([match.key]);
    const other = (await read({ q: "#75!" })).messages[0];
    expect(await read({ ...query, anchorKey: other.key })).toMatchObject(empty);
    expect(await read({ ...query, anchorKey: other.key, direction: "newer" })).toMatchObject(empty);
    await broker(76, { id: "mail", type: "message.labeled", subject: "Private", data: {
      account: "one", thread_id: "thread", snippet: "Mail body",
    } }, "gmail");
    const [mail] = (await read({ source: "gmail", view: "discussions" })).messages;
    expect((await read({ discussionKey: mail.discussionKey })).messages[0].text).toBe("Mail body");
    expect(await read({ ...query, discussionKey: mail.discussionKey, anchorKey: mail.key })).toMatchObject(empty);
  });

  it("keeps local conversations separate from broker copies and rejects stale or foreign anchors", async () => {
    const { store, add, broker } = fixture();
    for (let i = 0; i < 70; i++) await add(i);
    await add(70, "other");
    await broker(71, chat(71));
    const [match] = (await readHub(store, { q: "#10!" })).messages;
    const query = { conversationKey: match.conversationKey!, anchorKey: match.key, excludeGmail: true };
    const page = await readHub(store, query);
    expect(page.messages).toHaveLength(30);
    expect(page.messages.at(-1)?.text).toBe(chat(0).text);
    expect(page.nextCursor).toBeNull();
    const end = await readHub(store, { ...query, direction: "newer", anchorKey: page.newerCursor!, limit: 50 });
    expect(end.messages).toHaveLength(40);
    expect(end.messages[0].text).toBe(chat(69).text);
    expect(end.newerCursor).toBeNull();
    for (const foreign of (await readHub(store, { limit: 2 })).messages) {
      expect(await readHub(store, { ...query, anchorKey: foreign.key })).toMatchObject(empty);
    }
    vi.setSystemTime(Date.parse(match.occurredAt) + 30 * 86_400_000);
    expect(await readHub(store, query)).toMatchObject(empty);
    expect(await readHub(store, { ...query, direction: "newer" })).toMatchObject(empty);
  });

  it("keeps the selected IMAP body whole and visits both sides without skipping uneven page boundaries", async () => {
    const { store } = fixture();
    const bodies = Array.from({ length: 23 }, (_, i) => "Mail #" + i + "! " + "📨".repeat(i % 3 ? 31_990 : 17_500));
    for (const [i, text] of bodies.entries()) {
      await recordLocalImapMail(store, { id: String(i), threadId: "thread", occurredAt: at(i), text });
    }
    const [mail] = (await readHub(store, { view: "discussions", q: "#11!" })).messages;
    expect(mail.text).toBe("");
    for (const scope of [{ discussionKey: mail.discussionKey! }, { conversationKey: mail.conversationKey! }]) {
      const query = { ...scope, anchorKey: mail.key, excludeGmail: true };
      const center = await readHub(store, query);
      expect(center.messages.some((row) => row.key === mail.key && row.text === bodies[11])).toBe(true);
      const texts = (page: HubPage) => {
        expect(page.messages.reduce((n, row) => n + row.text.length, 0)).toBeLessThanOrEqual(256_000);
        return page.messages.map((row) => row.text);
      };
      const all = texts(center);
      for (const direction of ["older", "newer"] as const) {
        const cursor = direction === "older" ? "nextCursor" : "newerCursor";
        let page = center;
        while (page[cursor]) {
          page = await readHub(store, { ...query, direction, anchorKey: page[cursor]! });
          expect(page.messages.length).toBeGreaterThan(0);
          if (direction === "older") all.push(...texts(page));
          else all.unshift(...texts(page));
          expect(all.length).toBeLessThanOrEqual(bodies.length);
        }
      }
      expect(all).toEqual([...bodies].reverse());
    }
  });
});
