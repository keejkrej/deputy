import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";

import { randomToken } from "../agent/lib/crypto";
import * as runtime from "../agent/lib/deputy-model";
import { readHostedHub, reviewHostedMessage } from "../agent/lib/hub/hosted";
import { runLiveReviews } from "../agent/lib/hub/live-review";
import { readLiveReviewAlert, readLiveReviews } from "../agent/lib/hub/live-review-status";
import { mirrorCounts, writeMirrorBatch } from "../agent/lib/hub/mirror";
import { mirrorKey, type MirrorMessage } from "../agent/lib/hub/mirror-wire";
import * as settings from "../agent/lib/model-settings";
import { configuredOwnerScope } from "../agent/lib/owner-scope";
import * as stores from "../agent/lib/store";
import liveReview from "../agent/schedules/live-review";

const start = Date.parse("2026-12-27T14:00:00.000Z");
const minute = 60_000;
const at = (delta = 0) => new Date(start + delta).toISOString();
const other = "a".repeat(64);
const model: settings.EnabledModel = { provider: "openai", model: "gpt-6", revision: "one", enabledAt: start };
const success = { ok: true, summary: "Check the report.", intent: "request" } as const;
const chat = (n: number, text: string, delta = 1) => ({
  source: "whatsapp", id: "whatsapp-" + n.toString(16).padStart(24, "0"), conversationKey: "1".repeat(64),
  chatKind: "group", chatName: "Project room", sender: "Pat", senderKey: "2".repeat(64), text, truncated: false,
  occurredAt: at(delta), receivedAt: at(delta), channel: "requests", method: "rules", needsReview: false,
} satisfies MirrorMessage);
const key = (message: MirrorMessage) => mirrorKey(message.occurredAt, message.id);

function fixture() {
  vi.useFakeTimers({ toFake: ["Date"], now: start + 1 });
  vi.stubEnv("NODE_ENV", "production");
  vi.stubEnv("RAILWAY_SERVICE_ID", "service");
  vi.stubEnv("RAILWAY_ENVIRONMENT_NAME", "production");
  vi.stubEnv("DEPUTY_RAILWAY_CLIENT_ID", "test");
  vi.stubEnv("DEPUTY_OWNER_RAILWAY_USER_ID", "owner");
  vi.stubEnv("DEPUTY_SESSION_SECRET", "s".repeat(32));
  const owner = configuredOwnerScope("railway")!;
  vi.stubEnv("DEPUTY_HUB_SYNC_OWNER_SHA256", owner);
  const root = mkdtempSync(join(tmpdir(), "deputy-live-"));
  const store = stores.sqliteStore(root);
  const enabled = vi.spyOn(settings, "getEnabledModel").mockResolvedValue(model);
  const review = vi.fn<ReturnType<typeof runtime.createDeputyReviewer>>().mockResolvedValue(success);
  vi.spyOn(runtime, "createDeputyReviewer").mockReturnValue(review);
  onTestFinished(() => {
    store.close();
    rmSync(root, { recursive: true, force: true });
    vi.restoreAllMocks();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });
  const add = (...messages: MirrorMessage[]) => writeMirrorBatch(store, owner,
    { version: 1, snapshotAt: new Date().toISOString(), messages });
  const run = () => runLiveReviews(store);
  const state = (message: MirrorMessage) => readLiveReviews(store, owner).get(key(message));
  return { store, root, owner, add, enabled, review, state, run };
}

describe("private live review state", () => {
  it("does not require a scheduled run or a configured model to read the owner dashboard", () => {
    const { store, owner } = fixture();
    expect(readLiveReviewAlert({}, owner, "revision")).toBeNull();
    expect(readLiveReviewAlert(store, undefined, "revision")).toBeNull();
    expect(readLiveReviewAlert(store, owner, "revision")).toBeNull();
    expect(readLiveReviews(store, owner).size).toBe(0);
    expect(store.sqlite!.prepare("SELECT name FROM sqlite_schema WHERE name LIKE 'hub_review%'").all()).toEqual([]);
  });

  it("uses the owner-selected API and exposes a confirmed provider spending limit in model settings", async () => {
    const { store, add, state, run } = fixture();
    vi.restoreAllMocks();
    vi.stubEnv("DEPUTY_ENCRYPTION_KEY", Buffer.alloc(32, 1).toString("base64"));
    const request = vi.fn<typeof fetch>().mockRejectedValue(new Error("Unexpected request"));
    vi.stubGlobal("fetch", request);
    add(chat(1, "Previous history"));
    await run();
    expect(request).not.toHaveBeenCalled();
    const provider = "openai", model = "gpt-5.5";
    const { version } = await settings.getModelSettings(store);
    const saved = await settings.applyModelSettings(store, { action: "save", provider, apiKey: "sk-proj-" + randomToken(), version });
    request.mockResolvedValueOnce(Response.json({ data: [{ id: model }] }));
    await settings.applyModelSettings(store, { action: "select", provider, model, enabled: true, version: saved.status.version });
    vi.setSystemTime(start + 2);
    const incoming = chat(2, "Please check this report.", 2);
    add(incoming);
    request.mockResolvedValueOnce(Response.json({ error: { code: "insufficient_quota" } }, { status: 429 }));
    vi.setSystemTime(start + 16 * minute);
    await run();
    expect(state(incoming)).toEqual({ state: "quota" });
    expect((await settings.getModelSettings(store)).alert).toBe("quota");
    vi.setSystemTime(start + 96 * minute);
    await run();
    expect(request).toHaveBeenCalledTimes(2);
    const [url, options] = request.mock.calls[1];
    expect(url).toBe("https://api.openai.com/v1/responses");
    expect(String(options?.body)).toContain(incoming.text);
    expect(String(options?.body)).not.toMatch(/Previous history|Project room|Pat|sk-proj-/);
  });
});

describe("private live review", () => {
  it("uses only the eligible owner's new incoming chat, groups replies and waits for substantive quiet", async () => {
    const { store, owner, add, review, state, run } = fixture();
    const question = chat(1, "Could you check the report?");
    const reply = { ...chat(2, "Include the appendix.", 10 * minute), linkedMessageKey: question.id, senderKey: "3".repeat(64) };
    const thanks = { ...chat(3, "Thanks!", 14 * minute), linkedMessageKey: reply.id };
    const unrelated = { ...chat(4, "Review this other file.", 13 * minute), linkedMessageKey: question.id,
      conversationKey: "4".repeat(64) };
    const mail: MirrorMessage = {
      source: "lrz", id: "lrz-" + "7".repeat(24), conversationKey: "8".repeat(64), chatKind: "email",
      chatName: "Meeting", sender: "Lab", text: "Private mail", occurredAt: at(1), receivedAt: at(1), truncated: false,
    };
    vi.setSystemTime(start - 1);
    add(chat(5, "Already inserted with future clock."));
    vi.setSystemTime(start + 1);
    add(question, { ...chat(6, "Backfill", -1), linkedMessageKey: question.id }, mail);
    writeMirrorBatch(store, other, { version: 1, snapshotAt: at(1), messages: [chat(7, "Wrong owner")] });
    await run();
    expect(state(question)).toEqual({ state: "pending" });
    vi.setSystemTime(start + 10 * minute);
    add(reply);
    vi.setSystemTime(start + 14 * minute);
    add(thanks, unrelated);
    vi.setSystemTime(start + 25 * minute - 1);
    await run();
    expect(review).not.toHaveBeenCalled();
    vi.setSystemTime(start + 25 * minute);
    await run();
    expect(review).toHaveBeenCalledTimes(1);
    expect(review.mock.calls[0][0]).toEqual({
      source: "whatsapp", chatKind: "group", area: "personal",
      messages: [
        { sender: "Speaker 1", text: question.text }, { sender: "Speaker 2", text: reply.text },
      ],
    });
    const result = { state: "reviewed", summary: success.summary, intent: success.intent };
    expect(state(question)).toEqual(result);
    expect(state(reply)).toEqual(result);
    expect(state(thanks)).toBeUndefined();
    expect(state(unrelated)).toEqual({ state: "pending" });
    expect(readLiveReviews(store, other).size).toBe(0);
    const page = await readHostedHub(store, { view: "discussions" }, owner);
    expect(page.messages.find((row) => row.key === key(thanks))).toMatchObject({
      status: "imported", delivery: "imported", sessionId: null, itemId: null, liveReview: result,
    });
    expect(await store.list("")).toEqual([]);
    vi.setSystemTime(start + 29 * minute);
    await run();
    expect(review.mock.calls[1][0].messages).toEqual([{ sender: "Speaker 1", text: unrelated.text }]);
  });

  it("skips automatic Archive, manual Archive, acknowledgements and textless placeholders", async () => {
    const { store, owner, add, review, state, run } = fixture();
    const archived = chat(1, "Please check this invoice.");
    const latest = { ...chat(2, "Include the attachment.", 2), linkedMessageKey: archived.id };
    add(archived, latest, chat(3, "👍"), chat(4, "Got it!"), chat(5, "[attachment]"), chat(6, "Hello!"),
      { ...chat(7, "Please review this draft."), quiet: true }, chat(8, "https://x.com/example/status/1"));
    await run();
    expect(state(chat(4, "Got it!"))).toBeUndefined();
    await reviewHostedMessage(store, { key: key(latest), discussionKey: key(archived), quiet: true }, owner);
    vi.setSystemTime(start + 16 * minute);
    await run();
    expect(review).not.toHaveBeenCalled();
    expect(state(archived)).toBeUndefined();
    expect(readLiveReviews(store, owner).size).toBe(0);
    expect(mirrorCounts(store, owner).whatsapp).toBe(8);
  });

  it("does not mistake the end of a queue page for a quiet exchange", async () => {
    const { add, review, run } = fixture();
    const first = chat(1, "Please check this file.");
    const background = Array.from({ length: 99 }, (_, i) =>
      ({ ...chat(i + 2, "Thanks."), conversationKey: "9".repeat(64) }));
    add(first, ...background.slice(0, 49));
    add(...background.slice(49));
    vi.setSystemTime(start + 14 * minute);
    add({ ...chat(200, "Please check the appendix too.", 14 * minute), linkedMessageKey: first.id });
    vi.setSystemTime(start + 16 * minute);
    await run();
    await run();
    await run();
    expect(review).not.toHaveBeenCalled();
    vi.setSystemTime(start + 29 * minute);
    await run();
    expect(review.mock.calls[0][0].messages).toHaveLength(2);
  });

  it("reviews an independent mature request in a busy group despite reactions and a later active reply beyond row 100", async () => {
    const { add, review, state, run } = fixture();
    const active = chat(1, "Please check the appendix.");
    const mature = chat(2, "Can you approve the invoice?", 2);
    add(active, mature);
    vi.setSystemTime(start + 119 * minute);
    const reactions = Array.from({ length: 99 }, (_, i) =>
      ({ ...chat(i + 3, "👍", 119 * minute), linkedMessageKey: mature.id }));
    const reply = { ...chat(102, "Check the index as well.", 119 * minute), linkedMessageKey: active.id };
    add(...reactions.slice(0, 50));
    add(...reactions.slice(50), reply);
    vi.setSystemTime(start + 120 * minute);
    for (let i = 0; i < 3; i++) await run();
    expect(review).toHaveBeenCalledTimes(1);
    expect(review.mock.calls[0][0].messages.map((row) => row.text)).toEqual([mature.text]);
    expect(state(active)?.state).toBe("pending");
    vi.setSystemTime(start + 134 * minute);
    await run();
    expect(review.mock.calls[1][0].messages.map((row) => row.text)).toEqual([active.text, reply.text]);
    vi.setSystemTime(start + 150 * minute);
    await run();
    expect(review).toHaveBeenCalledTimes(2);
  });

  it("advances past an active discussion with over 100 replies to ready requests in other chats", async () => {
    const { add, review, run } = fixture();
    const active = chat(1, "Please check the appendix.");
    const replies = Array.from({ length: 100 }, (_, i) =>
      ({ ...chat(i + 2, "Check version " + i, i + 2), linkedMessageKey: active.id }));
    add(active);
    add(...replies.slice(0, 50));
    add(...replies.slice(50));
    vi.setSystemTime(start + minute);
    add({ ...chat(102, "Check the invoice.", minute), conversationKey: "2".repeat(64) });
    vi.setSystemTime(start + 2 * minute);
    add({ ...chat(103, "Review the calendar.", 2 * minute), conversationKey: "3".repeat(64) });
    vi.setSystemTime(start + 119 * minute);
    add({ ...chat(104, "Include the latest version.", 119 * minute), linkedMessageKey: active.id });
    vi.setSystemTime(start + 120 * minute);
    for (let i = 0; i < 4; i++) await run();
    expect(review).toHaveBeenCalledTimes(1);
    vi.setSystemTime(start + 121 * minute);
    await run();
    expect(review.mock.calls.map(([input]) => input.messages.map((row) => row.text))).toEqual([
      ["Check the invoice."], ["Review the calendar."],
    ]);
  });

  it("makes progress when a whole set of older conversations remains active", async () => {
    const { add, review, run } = fixture();
    const busy = Array.from({ length: 12 }, (_, i) =>
      ({ ...chat(i + 1, "Check the appendix."), conversationKey: String(i).padStart(64, "0") }));
    add(...busy);
    vi.setSystemTime(start + minute);
    add({ ...chat(100, "Please check the invoice.", minute), conversationKey: "e".repeat(64) });
    vi.setSystemTime(start + 29 * minute);
    add(...busy.map((row, i) => ({ ...chat(i + 20, "Include the index.", 29 * minute),
      conversationKey: row.conversationKey, linkedMessageKey: row.id })));
    vi.setSystemTime(start + 30 * minute);
    await run();
    vi.setSystemTime(start + 31 * minute);
    await run();
    expect(review).toHaveBeenCalledTimes(1);
    expect(review.mock.calls[0][0].messages.map((row) => row.text)).toEqual(["Please check the invoice."]);
  });

  it("only sends the new portion when a linked reply resurfaces an archived discussion", async () => {
    const { store, owner, add, review, run } = fixture();
    const first = chat(1, "Please check this invoice.");
    const archived = { ...chat(2, "Include the attachment.", 2), linkedMessageKey: first.id };
    add(first, archived);
    await run();
    await reviewHostedMessage(store, { key: key(archived), discussionKey: key(first), quiet: true }, owner);
    vi.setSystemTime(start + minute);
    add({ ...chat(3, "Please check the new version.", minute), linkedMessageKey: archived.id },
      chat(4, "Your verification code is 123456."), chat(5, "API key: fixture-only"), chat(6, "Bearer fixture-only"));
    vi.setSystemTime(start + 16 * minute);
    await run();
    vi.setSystemTime(start + 17 * minute);
    await run();
    expect(review).toHaveBeenCalledTimes(1);
    expect(review.mock.calls[0][0].messages).toEqual([{ sender: "Speaker 1", text: "Please check the new version." }]);
  });

  it.each(["pre-activation", "reviewed"] as const)(
    "honors the whole archive when the common parent was %s and only submits later live replies", async (kind) => {
      const { store, owner, add, review, state, run } = fixture();
      const parent = chat(1, "Parent content is never submitted with the replies.", kind === "reviewed" ? 1 : -1);
      add(parent);
      vi.setSystemTime(start + 16 * minute);
      await run();
      expect(review).toHaveBeenCalledTimes(kind === "reviewed" ? 1 : 0);
      review.mockClear();
      const reply = (n: number) => ({ ...chat(n, "Check draft " + n, 16 * minute + n), linkedMessageKey: parent.id });
      add(reply(2), reply(3));
      await reviewHostedMessage(store, { key: key(reply(3)), discussionKey: key(parent), quiet: true }, owner);
      vi.setSystemTime(start + 32 * minute);
      await run();
      expect(review).not.toHaveBeenCalled();
      expect(state(reply(2))).toBeUndefined();
      const newer = { ...reply(4), occurredAt: at(32 * minute) };
      const another = { ...reply(5), occurredAt: at(32 * minute + 1) };
      add(newer, another);
      vi.setSystemTime(start + 48 * minute);
      await run();
      expect(review).toHaveBeenCalledTimes(1);
      expect(review.mock.calls[0][0].messages.map((row) => row.text)).toEqual([newer.text, another.text]);
    });

  it("finds the archive marker outside a 100-row pending page when a later reply reopens the discussion", async () => {
    const { store, owner, add, review, state, run } = fixture();
    const parent = chat(1, "Earlier question.", -1);
    const replies = Array.from({ length: 101 }, (_, i) =>
      ({ ...chat(i + 2, "Check version " + i, i + 1), linkedMessageKey: parent.id }));
    add(parent);
    for (let i = 0; i < replies.length; i += 50) add(...replies.slice(i, i + 50));
    await reviewHostedMessage(store, { key: key(replies.at(-1)!), discussionKey: key(parent), quiet: true }, owner);
    const newer = { ...chat(200, "Check only the latest version.", minute), linkedMessageKey: parent.id };
    vi.setSystemTime(start + minute);
    add(newer);
    vi.setSystemTime(start + 16 * minute);
    for (let i = 0; i < 4; i++) await run();
    expect(review).toHaveBeenCalledTimes(1);
    expect(review.mock.calls[0][0].messages.map((row) => row.text)).toEqual([newer.text]);
    expect(state(replies[0])).toBeUndefined();
    expect(state(replies.at(-1)!)).toBeUndefined();
  });

  it("skips masked-only content and social messages explicitly classified by either owner interface", async () => {
    const { store, owner, add, review, run } = fixture();
    const hosted = chat(1, "Please check this file.");
    add(hosted, { ...chat(2, "Check this project."), method: "owner", channel: "social" },
      chat(3, "https://example.test/"), chat(4, "+1 (202) 555-0101"), chat(5, "test@example.test"),
      chat(6, "https://example.test/a, https://example.test/b"), chat(7, "Thanks! https://example.test"));
    await reviewHostedMessage(store, { key: key(hosted), channel: "social" }, owner);
    vi.setSystemTime(start + 16 * minute);
    await run();
    expect(review).not.toHaveBeenCalled();
    expect(readLiveReviews(store, owner).size).toBe(0);
  });

  it("never dispatches in staging, a local production build or after a change to the pinned owner", async () => {
    const { add, enabled, review, run } = fixture();
    add(chat(1, "Please check this."));
    vi.setSystemTime(start + 16 * minute);
    for (const [name, value] of [
      ["RAILWAY_SERVICE_ID", undefined], ["RAILWAY_ENVIRONMENT_NAME", "staging"],
      ["DEPUTY_HUB_SYNC_OWNER_SHA256", undefined], ["DEPUTY_HUB_SYNC_OWNER_SHA256", other],
      ["DEPUTY_OWNER_RAILWAY_USER_ID", "changed"],
    ] as const) {
      const was = process.env[name];
      vi.stubEnv(name, value);
      await run();
      vi.stubEnv(name, was);
    }
    expect(enabled).not.toHaveBeenCalled();
    enabled.mockResolvedValueOnce(model).mockImplementationOnce(async () => {
      vi.stubEnv("DEPUTY_HUB_SYNC_OWNER_SHA256", other);
      return model;
    });
    await run();
    expect(review).not.toHaveBeenCalled();
  });

  it("defers when an owner archives the message on another connection during the final enablement check", async () => {
    const { root, owner, add, enabled, review, state, run } = fixture();
    const second = stores.sqliteStore(root);
    onTestFinished(() => second.close());
    const message = chat(1, "Check this file.");
    add(message);
    vi.setSystemTime(start + 16 * minute);
    enabled.mockResolvedValueOnce(model).mockImplementationOnce(async () => {
      await reviewHostedMessage(second, { key: key(message), discussionKey: key(message), quiet: true }, owner);
      return model;
    });
    await run();
    await run();
    expect(review).not.toHaveBeenCalled();
    expect(state(message)).toBeUndefined();
  });

  it("requires production SQLite, a configured Railway owner and uninterrupted enablement through dispatch", async () => {
    const { store, owner, add, enabled, review, state, run } = fixture();
    const first = chat(1, "Please check.");
    add(first);
    vi.setSystemTime(start + 16 * minute);
    vi.stubEnv("NODE_ENV", "development");
    await run();
    vi.stubEnv("NODE_ENV", "production");
    await runLiveReviews({ ...store, sqlite: undefined });
    vi.stubEnv("DEPUTY_RAILWAY_CLIENT_ID", undefined);
    vi.stubEnv("DEPUTY_OWNER_RAILWAY_USER_ID", undefined);
    vi.stubEnv("DEPUTY_SESSION_SECRET", undefined);
    vi.stubEnv("DEPUTY_OWNER_TOKEN", "t".repeat(32));
    await run();
    expect(enabled).not.toHaveBeenCalled();
    vi.stubEnv("DEPUTY_RAILWAY_CLIENT_ID", "test");
    vi.stubEnv("DEPUTY_OWNER_RAILWAY_USER_ID", "owner");
    vi.stubEnv("DEPUTY_SESSION_SECRET", "s".repeat(32));
    enabled.mockResolvedValueOnce(null);
    await run();
    expect(readLiveReviews(store, owner).size).toBe(0);
    enabled.mockResolvedValueOnce(model).mockResolvedValueOnce(null);
    await run();
    expect(state(first)?.state).toBe("pending");
    enabled.mockResolvedValueOnce(model).mockImplementationOnce(async () => {
      vi.stubEnv("DEPUTY_OWNER_RAILWAY_USER_ID", "changed");
      return model;
    });
    await run();
    vi.stubEnv("DEPUTY_OWNER_RAILWAY_USER_ID", "owner");
    enabled.mockResolvedValueOnce(model).mockResolvedValueOnce({ ...model, revision: "changed" });
    await run();
    expect(review).not.toHaveBeenCalled();
    enabled.mockResolvedValue(null);
    await run();
    expect(state(first)).toBeUndefined();
    const activation = start + 30 * minute;
    vi.setSystemTime(activation + 1);
    enabled.mockResolvedValue({ ...model, revision: "two", enabledAt: activation });
    add(chat(2, "While disabled", 20 * minute), chat(3, "Boundary", 30 * minute), chat(4, "After", 30 * minute + 1));
    vi.setSystemTime(activation + 16 * minute);
    await run();
    expect(review).toHaveBeenCalledTimes(1);
    expect(review.mock.calls[0][0].messages.map((row) => row.text)).toEqual(["After"]);
  });

  it.each(["quota", "auth", "model"] as const)("pauses on %s until explicit re-selection", async (reason) => {
    const { store, owner, add, enabled, review, state, run } = fixture();
    const message = chat(1, "Please review this.");
    add(message, chat(2, "Is our meeting still on?"));
    review.mockResolvedValueOnce({ ok: false, reason });
    vi.setSystemTime(start + 16 * minute);
    await run();
    expect(readLiveReviewAlert(store, owner, model.revision)).toBe(reason);
    expect(readLiveReviewAlert(store, owner, "new")).toBeNull();
    expect(readLiveReviewAlert(store, other, model.revision)).toBeNull();
    expect(state(message)).toEqual({ state: reason });
    vi.setSystemTime(start + 100 * minute);
    await run();
    expect(review).toHaveBeenCalledTimes(1);
    enabled.mockResolvedValue({ ...model, revision: "new" });
    await run();
    expect(review).toHaveBeenCalledTimes(2);
    expect(state(message)?.state).toBe("reviewed");
    expect(readLiveReviewAlert(store, owner, "new")).toBeNull();
    await run();
    expect(review).toHaveBeenCalledTimes(2);
  });

  it("honors provider resets and caps confirmed 429 attempts, with a fresh budget for another exchange", async () => {
    const { add, review, state, run } = fixture();
    const first = chat(1, "Please review this.");
    const second = chat(2, "Is our meeting still on?");
    add(first, second);
    const limit = { ok: false, reason: "rate_limit" } as const;
    review.mockResolvedValueOnce({ ...limit, retryAfterMs: 5 * minute }).mockResolvedValueOnce(limit)
      .mockResolvedValueOnce(limit).mockResolvedValueOnce(limit);
    vi.setSystemTime(start + 16 * minute);
    await run();
    expect(state(first)).toEqual({ state: "rate_limit", retryAt: start + 21 * minute });
    vi.setSystemTime(start + 21 * minute - 1);
    await run();
    expect(review).toHaveBeenCalledTimes(1);
    vi.setSystemTime(start + 21 * minute);
    await run();
    expect(state(first)).toEqual({ state: "rate_limit", retryAt: start + 23 * minute });
    vi.setSystemTime(start + 23 * minute);
    await run();
    expect(state(first)).toEqual({ state: "failed" });
    vi.setSystemTime(start + 27 * minute);
    await run();
    expect(state(second)).toEqual({ state: "rate_limit", retryAt: start + 28 * minute });
    vi.setSystemTime(start + 28 * minute);
    await run();
    expect(state(second)?.state).toBe("reviewed");
    expect(review).toHaveBeenCalledTimes(5);
  });

  it.each(["timeout", "unavailable", "invalid_response", "unconfigured"] as const)(
    "never automatically resubmits after %s, an export retry or a settings change", async (reason) => {
      const { add, enabled, review, state, run } = fixture();
      const message = chat(1, "Please review this.");
      add(message);
      review.mockResolvedValueOnce({ ok: false, reason });
      vi.setSystemTime(start + 16 * minute);
      await run();
      expect(state(message)?.state).toBe(["timeout", "unavailable"].includes(reason) ? "uncertain" : "failed");
      add({ ...message, text: "Updated" });
      enabled.mockResolvedValue({ ...model, revision: "changed" });
      vi.setSystemTime(start + 100 * minute);
      await run();
      expect(review).toHaveBeenCalledTimes(1);
    });

  it("commits once before dispatch so a simultaneous worker and restart never recycle a claim", async () => {
    const { root, add, review, state, run } = fixture();
    const second = stores.sqliteStore(root);
    onTestFinished(() => second.close());
    const message = chat(1, "Check this file.");
    add(message);
    vi.setSystemTime(start + 16 * minute);
    const seen: (string | undefined)[] = [];
    review.mockImplementationOnce(async () => {
      seen.push(state(message)?.state);
      await runLiveReviews(second);
      vi.setSystemTime(start + 20 * minute);
      await runLiveReviews(second);
      seen.push(state(message)?.state);
      throw new Error("Untrusted transport exception");
    });
    await run();
    expect(seen).toEqual(["reviewing", "uncertain"]);
    expect(state(message)?.state).toBe("uncertain");
    vi.setSystemTime(start + 120 * minute);
    await run();
    expect(review).toHaveBeenCalledTimes(1);
  });

  it("bounds paged arrivals and each paid call, preserving the original per-message expiry on disable", async () => {
    const { store, owner, add, enabled, review, state, run } = fixture();
    const first = chat(1, "Review the report " + "x".repeat(4_000));
    const replies = Array.from({ length: 12 }, (_, i) =>
      ({ ...chat(i + 2, "Check this change " + i, i + 2), linkedMessageKey: first.id }));
    add(first, ...replies, ...Array.from({ length: 37 }, (_, i) => chat(i + 100, "Thanks.")));
    add(chat(201, "Thanks!"));
    vi.setSystemTime(start + 16 * minute);
    await run();
    expect(review).not.toHaveBeenCalled();
    await run();
    expect(review.mock.calls[0][0].messages).toHaveLength(12);
    expect(review.mock.calls[0][0].messages[0].text).toHaveLength(2_000);
    expect(state(replies.at(-1)!)?.state).toBe("pending");
    expect(JSON.stringify(store.sqlite!.prepare("SELECT * FROM hub_reviews").all())).not.toMatch(/Review the report|Project room|Pat/);
    enabled.mockResolvedValue(null);
    await run();
    expect(state(first)?.state).toBe("reviewed");
    expect(state(replies.at(-1)!)).toBeUndefined();
    vi.setSystemTime(start + 30 * 86_400_000 + 1);
    expect(readLiveReviews(store, owner).size).toBe(0);
    vi.spyOn(stores, "getStore").mockReturnValue(store);
    const schedule = liveReview as unknown as { cron: string; run(): Promise<void> };
    expect(schedule.cron).toBe("* * * * *");
    await schedule.run();
    expect(store.sqlite!.prepare("SELECT count(*) n FROM hub_reviews").get()?.n).toBe(0);
    expect(store.sqlite!.prepare("SELECT count(*) n FROM hub_mirror").get()?.n).toBe(12);
    expect(review).toHaveBeenCalledTimes(1);
  });
});
