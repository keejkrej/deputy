import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";

import { ingest } from "../agent/lib/broker/broker";
import { HostedHubQuery, HubQuery, readHostedHub, readHub, recordLocalImapMail } from "../agent/lib/hub";
import * as stores from "../agent/lib/store";
import { hubMessages } from "../apps/web/lib/hub-server";
import { memory, recordingStarter, shippedCatalog } from "./helpers";

const now = Date.parse("2026-12-26T14:00:00Z");
const at = (seconds: number) => new Date(now - seconds * 1_000).toISOString();

async function fixture(mode: "local" | "hosted" | "fallback") {
  const dir = mkdtempSync(join(tmpdir(), "deputy-hub-sources-"));
  const store = stores.sqliteStore(dir);
  vi.useFakeTimers({ toFake: ["Date"], now });
  vi.stubEnv("NODE_ENV", mode === "hosted" ? "production" : "development");
  vi.stubEnv("DEPUTY_BEEPER_LOCAL", mode === "local" ? "1" : "0");
  vi.stubEnv("RAILWAY_SERVICE_ID", undefined);
  onTestFinished(() => {
    vi.restoreAllMocks();
    store.close();
    vi.useRealTimers();
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });
  const deps = { store, catalog: shippedCatalog(), memory: () => memory, startSession: recordingStarter().startSession };
  for (let i = 0; i <= 6; i++) {
    const id = String(i), occurredAt = at(i);
    const clock = { ...deps, now: () => new Date(occurredAt) };
    if (i % 2 === 0) {
      await ingest("gmail", {
        id, occurredAt, type: "message.labeled", subject: "[Projects] Hidden",
        data: { account: "one", thread_id: id, snippet: "shared mailbox" },
      }, clock);
    } else {
      await ingest("whatsapp", {
        id, occurredAt, type: "message.received", text: "shared chat " + id,
        data: { account: "one", chat_id: id, chat_kind: "group", chat_name: "Work" },
      }, clock);
    }
  }
  if (mode === "local") await recordLocalImapMail(store, { id: "mail", occurredAt: at(2), text: "shared IMAP email" });
  const read = (query: HostedHubQuery) => mode === "hosted" ? readHostedHub(store, query) : readHub(store, query);
  return { store, read };
}

describe("Gmail visibility in the chat hub", () => {
  it.each(["local", "hosted"] as const)("filters %s results before counts, paging, search and expansion", async (mode) => {
    const { read } = await fixture(mode);
    const local = mode === "local";
    const visible = local ? [1, 2, 3, 5] : [1, 3, 5];
    for (const view of [{}, { view: "discussions", visibility: "all" }] as const) {
      const query = { ...view, excludeGmail: true, limit: 2, q: "shared" };
      const first = await read(query);
      expect(first).toMatchObject({
        total: visible.length, oldestAt: at(5), newestAt: at(1), groupCount: 3, emailCount: Number(local),
        areaCounts: { work: 3, research: Number(local), projects: 0 },
      });
      expect(first.sourceCounts).toEqual({ whatsapp: 3, ...(local && { lrz: 1 }) });
      expect(first.channelCounts).not.toHaveProperty("gmail-labeled");
      expect(first.messages).toHaveLength(2);
      expect((await read({ ...query, limit: visible.length })).nextCursor).toBeNull();
      const second = await read({ ...query, cursor: first.nextCursor! });
      expect(second.nextCursor).toBeNull();
      expect([...first.messages, ...second.messages].map((row) => row.occurredAt)).toEqual(visible.map(at));
      expect((await read({ ...query, q: "mailbox" })).total).toBe(0);
    }

    const allMail = await read({ view: "discussions", source: "gmail" });
    expect(allMail.total).toBe(4);
    const detail = { discussionKey: allMail.messages[0].discussionKey!, excludeGmail: true };
    expect((await read(detail)).messages).toEqual([]);
    expect((local ? HubQuery : HostedHubQuery).safeParse({ ...detail, q: "mailbox" }).success).toBe(false);
    if (local) {
      const mail = await read({ view: "discussions", visibility: "main", chatKind: "email", excludeGmail: true });
      expect(mail).toMatchObject({ total: 1, quietCount: 0, messages: [{ source: "lrz" }] });
      expect((await read({ discussionKey: mail.messages[0].discussionKey, excludeGmail: true })).messages)
        .toMatchObject([{ text: "shared IMAP email" }]);
    }
    expect((await read({ source: "gmail" })).total).toBe(4);
  });

  it("accepts explicit GET and POST booleans and keeps discussion details private and narrowly scoped", async () => {
    const { store } = await fixture("local");
    const getStore = vi.spyOn(stores, "getStore").mockReturnValue(store);
    const host = "127.0.0.1:3100", origin = "http://" + host, url = origin + "/api/hub/messages";
    const get = (params: string) => hubMessages(new Request(url + "?" + params, { headers: { host } }));
    const post = (body: object) => hubMessages(new Request(url, {
      method: "POST", headers: { host, origin, "content-type": "application/json" }, body: JSON.stringify(body),
    }));
    for (const value of ["", "1", "yes", "false&excludeGmail=true"]) {
      expect((await get("excludeGmail=" + value)).status).toBe(400);
    }
    expect(getStore).not.toHaveBeenCalled();
    expect(await (await get("view=discussions&excludeGmail=true")).json()).toMatchObject({ total: 4, emailCount: 1 });
    const all = await (await get("view=discussions&excludeGmail=false")).json();
    expect(all).toMatchObject({ total: 8, emailCount: 5 });
    const discussionKey = all.messages[0].discussionKey;
    expect((await get("excludeGmail=true&discussionKey=" + discussionKey)).status).toBe(400);
    expect((await post({ discussionKey, excludeGmail: 1 })).status).toBe(400);
    expect((await post({ discussionKey, excludeGmail: true, source: "gmail" })).status).toBe(400);
    expect(await (await post({ discussionKey, excludeGmail: true })).json()).toMatchObject({ messages: [] });
    expect(await (await post({ discussionKey, excludeGmail: false })).json()).toMatchObject({ messages: [{ source: "gmail" }] });
  });

  it("uses the same exclusion on the bounded receipt fallback", async () => {
    const { read } = await fixture("fallback");
    const query = { excludeGmail: true, limit: 2 };
    const first = await read(query);
    expect(first.messages.map((row) => row.occurredAt)).toEqual([at(1), at(3)]);
    const second = await read({ ...query, cursor: first.nextCursor! });
    expect(second.messages.map((row) => row.occurredAt)).toEqual([at(5)]);
    expect(second.nextCursor).toBeNull();
    expect((await read({ ...query, q: "mailbox" })).messages).toEqual([]);
    expect((await read({ source: "gmail" })).messages).toHaveLength(4);
  });
});
