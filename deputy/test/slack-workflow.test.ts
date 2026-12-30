import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const workflow = vi.hoisted(() => ({
  start: vi.fn(), sleep: vi.fn(), rateLimit: vi.fn(), getConflict: vi.fn(), dispose: vi.fn(),
}));
vi.mock("eve/workflow", () => ({
  sleep: workflow.sleep, createHook: () => ({ getConflict: workflow.getConflict, dispose: workflow.dispose }),
}));
vi.mock("eve/workflow/api", () => ({ start: workflow.start }));
vi.mock("eve/experimental/workflow", () => ({ rateLimit: workflow.rateLimit }));

import { recordDigest } from "../agent/lib/digest";
import { createItem, getItem, updateItem } from "../agent/lib/items";
import * as inbox from "../agent/lib/slack/inbox";
import { nextSlackNotice } from "../agent/lib/slack/outbox";
import { deliverSlackNotice } from "../agent/lib/slack/workflow";
import * as stores from "../agent/lib/store";
import slackSchedule, { wakeSlackOutbox } from "../agent/schedules/slack";

const item = {
  id: "itm_1", title: "sensitive title", trigger: "manual", eventIds: [], notify: "interrupt" as const,
};
const team = "T01234567";
let now: number;
let root: string;
let store: ReturnType<typeof stores.sqliteStore>;
let messages: string[];
let outcome: "success" | "reject" | "lost";
function restart() {
  store.close();
  store = stores.sqliteStore(root);
}
beforeEach(() => {
  vi.clearAllMocks();
  vi.stubEnv("SLACK_TEAM_ID", team);
  vi.stubEnv("SLACK_OWNER_USER_ID", "U01234567");
  vi.stubEnv("SLACK_SIGNING_SECRET", undefined);
  vi.stubEnv("SLACK_BOT_TOKEN", "xoxb-fake-for-tests");
  vi.stubEnv("WORKFLOW_SPEC_VERSION", undefined);
  vi.stubEnv("PUBLIC_BASE_URL", "https://deputy.example");
  root = mkdtempSync(join(tmpdir(), "deputy-slack-workflow-"));
  store = stores.sqliteStore(root);
  vi.spyOn(stores, "getStore").mockImplementation(() => store);
  now = Date.parse("2026-12-19T10:00:00Z");
  vi.spyOn(Date, "now").mockImplementation(() => now);
  workflow.sleep.mockImplementation(async (until: Date) => { now = until.getTime(); });
  workflow.getConflict.mockResolvedValue(null);
  messages = [];
  outcome = "success";
  vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
    const url = new URL(input);
    if (url.origin !== "https://slack.com" || init?.redirect !== "error") throw Error("unexpected network");
    if (url.pathname === "/api/auth.test") return Response.json({ ok: true, team_id: team, bot_id: "B123" });
    if (url.pathname !== "/api/chat.postMessage") throw Error("unexpected Slack method");
    messages.push(new URLSearchParams(String(init.body)).get("client_msg_id")!);
    if (outcome === "lost") throw Error("provider accepted before connection dropped");
    return Response.json(outcome === "reject" ? { ok: false, error: "ratelimited" } : { ok: true });
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  store.close();
  rmSync(root, { recursive: true, force: true });
});

async function pending() {
  await createItem(store, { ...item, now: new Date(now) });
  return { key: "items/itm_1", id: (await getItem(store, item.id))!.slack!.id };
}

describe("Slack workflow", () => {
  it("finds pre-existing pending rows after restart, with no item scan or message in the workflow input", async () => {
    const ref = await pending();
    restart();
    const list = vi.spyOn(store, "list");
    const { run } = slackSchedule as unknown as { run(args: unknown): Promise<void> };
    await run({});
    expect(list).not.toHaveBeenCalledWith("items/");
    expect(workflow.start).toHaveBeenCalledExactlyOnceWith(deliverSlackNotice, [ref]);
    expect(messages).toEqual([]);
    expect(await store.get("slack/health")).toBeNull();
    await deliverSlackNotice(ref);
    await deliverSlackNotice(ref);
    expect(messages).toEqual([ref.id]);
    expect((await store.get("slack/health"))?.value).toMatchObject({ issue: null });
    expect(await nextSlackNotice(store)).toBeUndefined();
  });

  it("keeps the active error and its timestamp when the opposite direction succeeds", async () => {
    const ref = await pending();
    const drain = vi.spyOn(inbox, "drainSlackInbox").mockResolvedValueOnce({ sent: 0, failed: 1 });
    const { run } = slackSchedule as unknown as { run(args: unknown): Promise<void> };
    const inboundAt = new Date(now).toISOString();
    await run({});
    expect(workflow.start).toHaveBeenCalledExactlyOnceWith(deliverSlackNotice, [ref]);
    now += 60_000;
    await deliverSlackNotice(ref);
    expect((await store.get("slack/health"))?.value).toMatchObject({ issue: "inbound", at: inboundAt });
    drain.mockResolvedValueOnce({ sent: 1, failed: 0 });
    await run({});
    expect((await store.get("slack/health"))?.value).toMatchObject({ issue: null });

    // A legacy health record has only one issue and timestamp. Preserve it even
    // while a newer inbox failure is displayed and later cleared.
    const outboundAt = new Date(now).toISOString();
    await store.put("slack/health", { at: outboundAt, issue: "outbound" });
    now += 60_000;
    drain.mockResolvedValueOnce({ sent: 0, failed: 1 });
    await run({});
    expect((await store.get("slack/health"))?.value).toMatchObject({ issue: "inbound", at: new Date(now).toISOString() });
    now += 60_000;
    drain.mockResolvedValueOnce({ sent: 1, failed: 0 });
    await run({});
    expect((await store.get("slack/health"))?.value).toMatchObject({ issue: "outbound", at: outboundAt });
  });

  it("uses the partial index for the oldest eligible target and excludes unrelated Slack inbox rows", async () => {
    const ref = await pending();
    const job = (await getItem(store, item.id))!.slack!;
    await store.put("slack/inbox/unrelated", { slack: { ...job, dueAt: now - 60_000 } });
    await createItem(store, { ...item, id: "itm_2", now: new Date(now + 60_000) });
    const sql = vi.spyOn(store.sqlite!, "prepare");
    expect(await nextSlackNotice(store)).toEqual(ref);
    const query = sql.mock.calls.find(([statement]) => statement.includes("$.slack.id"))![0];
    const plan = store.sqlite!.prepare("EXPLAIN QUERY PLAN " + query).all(job.target, now, now);
    expect(plan.map(row => row.detail).join(" ")).toMatch(/SEARCH records USING INDEX slack_outbox/);
  });

  it("honors the attempt cap even if the last send died before local settlement", async () => {
    const ref = await pending();
    const current = (await getItem(store, item.id))!;
    await store.put(ref.key, { ...current, slack: { ...current.slack, attempts: 8 } });
    await deliverSlackNotice(ref);
    expect(messages).toEqual([]);
    expect((await getItem(store, item.id))?.slack).toMatchObject({ state: "failed", attempts: 8 });
    expect(await nextSlackNotice(store)).toBeUndefined();
  });

  it("retains the indexed intent if workflow start fails, and discovers a replacement", async () => {
    const first = await pending();
    workflow.start.mockRejectedValueOnce(Error("offline"));
    await expect(wakeSlackOutbox(store)).rejects.toThrow("offline");
    expect(await nextSlackNotice(store)).toEqual(first);
    await updateItem(store, item.id, { status: "waiting_owner" }, new Date(now));
    const next = await nextSlackNotice(store);
    expect(next?.id).not.toBe(first.id);
    await deliverSlackNotice(first);
    expect(messages).toEqual([]);
    await wakeSlackOutbox(store);
    expect(workflow.start).toHaveBeenLastCalledWith(deliverSlackNotice, [next]);
  });

  it("sleeps durably through a lost Slack reply and retries with the original client message ID", async () => {
    const ref = await pending();
    outcome = "lost";
    const due = now + 60_000;
    workflow.sleep.mockImplementationOnce(async (until: Date) => {
      expect(until.getTime()).toBe(due);
      expect((await store.get("slack/health"))?.value).toMatchObject({ issue: "outbound" });
      expect(await nextSlackNotice(store)).toBeUndefined();
      restart();
      now = due;
      outcome = "success";
    });
    await deliverSlackNotice(ref);
    expect(workflow.rateLimit).toHaveBeenCalledTimes(2);
    expect(workflow.sleep).toHaveBeenCalledTimes(1);
    expect(messages).toEqual([ref.id, ref.id]);
    expect((await getItem(store, item.id))?.slack).toMatchObject({ attempts: 2, state: "sent" });
  });

  it("waits for the existing lease after a crash between Slack acceptance and local receipt", async () => {
    const ref = await pending();
    const put = store.put.bind(store);
    vi.spyOn(store, "put").mockImplementation(async (key, value, options) => {
      if (key === ref.key && (value as { slack: { state: string } }).slack.state === "sent") throw Error("crash");
      return put(key, value, options);
    });
    await expect(deliverSlackNotice(ref)).rejects.toThrow("crash");
    const due = new Date(now + 120_000);
    restart();
    await deliverSlackNotice(ref);
    expect(workflow.sleep).toHaveBeenCalledExactlyOnceWith(due);
    expect(messages).toEqual([ref.id, ref.id]);
    expect((await getItem(store, item.id))?.slack).toMatchObject({ attempts: 2, state: "sent" });
  });

  it("stops a retry on supersession and lets the new intent wake independently", async () => {
    const first = await pending();
    outcome = "reject";
    workflow.sleep.mockImplementationOnce(async (until: Date) => {
      now = until.getTime();
      await updateItem(store, item.id, { status: "waiting_owner" }, new Date(now));
      outcome = "success";
    });
    await deliverSlackNotice(first);
    const next = await nextSlackNotice(store);
    expect(next?.id).not.toBe(first.id);
    expect(messages).toEqual([first.id]);
    await wakeSlackOutbox(store);
    expect(workflow.start).toHaveBeenCalledExactlyOnceWith(deliverSlackNotice, [next]);
    await deliverSlackNotice(next!);
    expect(messages).toEqual([first.id, next!.id]);
  });

  it("ignores duplicate workflow starts, disabled notifications, owner changes, and expired intents", async () => {
    const ref = await pending();
    workflow.getConflict.mockResolvedValueOnce({ runId: "already-running" });
    await deliverSlackNotice(ref);
    expect(workflow.rateLimit).not.toHaveBeenCalled();
    vi.stubEnv("SLACK_OWNER_USER_ID", "U99999999");
    expect(await nextSlackNotice(store)).toBeUndefined();
    await deliverSlackNotice(ref);
    vi.stubEnv("SLACK_OWNER_USER_ID", "U01234567");
    vi.stubEnv("SLACK_BOT_TOKEN", undefined);
    await deliverSlackNotice(ref);
    expect(messages).toEqual([]);
    vi.stubEnv("SLACK_BOT_TOKEN", "xoxb-fake-for-tests");
    await store.put(ref.key, (await store.get(ref.key))!.value, { ttlSeconds: 1 });
    now += 1_001;
    expect(await nextSlackNotice(store)).toBeUndefined();
  });

  it("keeps the previous one-tick behavior for old Workflow specs", async () => {
    const ref = await pending();
    vi.stubEnv("WORKFLOW_SPEC_VERSION", "8");
    expect(await wakeSlackOutbox(store)).toBe("sent");
    expect(workflow.start).not.toHaveBeenCalled();
    expect(messages).toEqual([ref.id]);
  });

  it("backs off a digest and stops after eight provider failures", async () => {
    await recordDigest(store, { date: "2026-12-19", sessionId: "ses_1", events: 3, openItems: 2 }, now);
    const ref = (await nextSlackNotice(store))!;
    expect(ref.key).toBe("digest/latest");
    outcome = "reject";
    await deliverSlackNotice(ref);
    expect(messages).toEqual(Array(8).fill(ref.id));
    expect(workflow.sleep).toHaveBeenCalledTimes(7);
    expect(await nextSlackNotice(store)).toBeUndefined();
    expect((await store.get("digest/latest"))?.value).toMatchObject({ slack: { state: "failed" } });
  });
});
