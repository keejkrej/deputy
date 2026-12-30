import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";

import { sha256 } from "../agent/lib/crypto";
import * as runtime from "../agent/lib/deputy-model";
import { reviewHostedMessage } from "../agent/lib/hub/hosted";
import { excerptOptions, loadHubExcerpt } from "../agent/lib/hub-excerpt-source";
import { checkHubExcerpt } from "../agent/lib/hub-excerpt";
import { hubExcerptInput, type HubExcerptInput } from "../agent/lib/hub-excerpt-input";
import { runLiveReviews } from "../agent/lib/hub/live-review";
import { readLiveReviews } from "../agent/lib/hub/live-review-status";
import { writeMirrorBatch } from "../agent/lib/hub/mirror";
import { mirrorKey, type MirrorMessage } from "../agent/lib/hub/mirror-wire";
import { activeImports } from "../agent/lib/hub/recent";
import * as settings from "../agent/lib/model-settings";
import { configuredOwnerScope } from "../agent/lib/owner-scope";
import { PHONE_AUTH, phoneOwner, revokeAndroidSession } from "../agent/lib/phone";
import * as stores from "../agent/lib/store";
import recent from "../agent/tools/hub_recent";
import { diagnosticRows } from "./diagnostic-rows";
import { pilotCall, pilotResponder } from "./pilot-helpers";

const start = Date.parse("2026-01-02T10:00:00Z");
const minute = 60_000;
const at = (delta: number) => new Date(start + delta).toISOString();
const model = { provider: "openai", model: "gpt-6-test", enabledAt: start, revision: "fixture" } as const;
const unavailable = { unavailable: true };
const nextTurn = { id: "turn_2", sequence: 2 };
const chat = (n: number, offset = n) => ({
  source: "whatsapp", id: "whatsapp-" + n.toString(16).padStart(24, "0"), conversationKey: sha256("chat" + n),
  chatKind: "group", chatName: "Project room", sender: "Sender canary", senderKey: sha256("sender"),
  text: "Could you check the private text " + n + "?", truncated: false, occurredAt: at(offset), receivedAt: at(offset),
  channel: "requests", method: "rules", needsReview: false,
} satisfies MirrorMessage);
const key = (message: MirrorMessage) => mirrorKey(message.occurredAt, message.id);
const mail: MirrorMessage = {
  source: "lrz", id: "lrz-" + "7".repeat(24), conversationKey: sha256("mail"), chatKind: "email",
  chatName: "Subject canary", sender: "Mail canary", text: "Body canary", occurredAt: at(1), receivedAt: at(1), truncated: false,
};
const execute = recent.execute as unknown as (input: object, ctx: unknown) => Promise<unknown>;
const run = (session: unknown, input: object = {}) => execute(input, { session, abortSignal: new AbortController().signal });

async function fixture() {
  vi.useFakeTimers({ toFake: ["Date"], now: start + 100 });
  vi.stubEnv("NODE_ENV", "production");
  vi.stubEnv("RAILWAY_SERVICE_ID", "service");
  vi.stubEnv("RAILWAY_ENVIRONMENT_NAME", "production");
  vi.stubEnv("PUBLIC_BASE_URL", "https://deputy.example");
  vi.stubEnv("DEPUTY_RAILWAY_CLIENT_ID", "test");
  vi.stubEnv("DEPUTY_OWNER_RAILWAY_USER_ID", "owner");
  vi.stubEnv("DEPUTY_SESSION_SECRET", "s".repeat(32));
  vi.stubEnv("DEPUTY_ENCRYPTION_KEY", Buffer.alloc(32, 1).toString("base64"));
  const owner = configuredOwnerScope("railway")!;
  vi.stubEnv("DEPUTY_HUB_SYNC_OWNER_SHA256", owner);
  vi.stubEnv("DEPUTY_HUB_SYNC_SHA256", sha256("fixture"));
  const root = mkdtempSync(join(tmpdir(), "deputy-hub-chat-"));
  const store = stores.sqliteStore(root);
  vi.spyOn(stores, "getStore").mockReturnValue(store);
  const enabled = vi.spyOn(settings, "getEnabledModel").mockResolvedValue(model);
  const reviewer = vi.fn<ReturnType<typeof runtime.createDeputyReviewer>>().mockResolvedValue({
    ok: true, intent: "request", summary: "Check the report.",
  });
  vi.spyOn(runtime, "createDeputyReviewer").mockReturnValue(reviewer);
  const network = vi.fn().mockRejectedValue(new Error("Unexpected network request"));
  vi.stubGlobal("fetch", network);
  onTestFinished(() => {
    store.close();
    rmSync(root, { recursive: true, force: true });
    vi.restoreAllMocks();
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    expect(network).not.toHaveBeenCalled();
  });
  const { session } = pilotCall("hub_recent", {});
  await store.put("primary-chat/v1/" + owner, { sessionHash: sha256(session.id) });
  const add = (...messages: MirrorMessage[]) => writeMirrorBatch(store, owner,
    { version: 1, snapshotAt: new Date().toISOString(), messages });
  const tick = async (delta: number) => {
    vi.setSystemTime(start + delta);
    await runLiveReviews(store);
  };
  const options = () => excerptOptions(store.sqlite!, owner, activeImports(store, owner, Date.now()), Date.now());
  const offers = async (input = {}) => (await run(session, input) as { candidates: HubExcerptInput[] }).candidates;
  return { session, store, owner, add, enabled, reviewer, tick, options, offers, read: () => run(session) };
}

it("reports the actual selection path without examining the rest of the window or writing diagnostics to SQLite", async () => {
  const { add, store, offers, owner } = await fixture();
  const rows = diagnosticRows();
  const messages = Array.from({ length: 20 }, (_, i) => chat(i + 1, -(i + 1) * minute));
  messages[0].text = "[Video]";
  messages[1].text = "Password: private-canary";
  messages[6].text = "[Image]"; // Beyond the fourth eligible choice.
  add(...messages.map((m, i) => i === 2 ? { ...m, chatKind: "dm" as const } : m),
    chat(21, -21 * minute), chat(22, -21 * minute + 1), { ...chat(23), quiet: true }, mail);
  const writes = () => Number(store.sqlite!.prepare("SELECT total_changes() AS n").get()!.n);
  const before = writes();
  const options = await offers({ source: "whatsapp", area: "personal" });
  expect(options).toHaveLength(4);
  expect(writes() - before).toBe(options.length);
  expect(rows).toMatchObject([{
    event: "hub.recent", status: "ok", sourceFilter: true, areaFilter: true, elapsedMs: expect.any(Number),
    matchedGroups: 22, filteredGroups: 1, archivedGroups: 1, preActivationMessages: 22, ambiguousGroups: 2,
    inspectedGroups: 6, eligibleGroups: 4, offeredGroups: 4, offeredDms: 1, offeredChats: 3, uninspectedGroups: 14,
    mediaSkipped: 1, unreadableSkipped: 1, reviewsShown: 0, reviewLimit: 5, inspectLimit: 12, offerLimit: 4,
  }]);
  const text = JSON.stringify(rows);
  expect(text).not.toMatch(/canary|private text|Project room|whatsapp|lrz|personal|password|Video|2026-/i);
  for (const value of [owner, ...options.map((candidate) => candidate.candidate)]) expect(text).not.toContain(value);
});

it("distinguishes exhausting the inspection limit from empty, denied and invalidated snapshots", async () => {
  const { add, store, session, enabled, read } = await fixture();
  const rows = diagnosticRows();
  await read();
  add(...Array.from({ length: 12 }, (_, i) => ({ ...chat(i + 1, -i * minute), text: "[Attachment]" })),
    chat(13, -12 * minute));
  expect(await read()).toMatchObject({ candidates: [] });
  enabled.mockResolvedValueOnce(model).mockImplementationOnce(async () => {
    await store.put("preferences/fixture", { version: 1 });
    return model;
  });
  expect(await read()).toEqual(unavailable);
  enabled.mockResolvedValueOnce(null);
  expect(await read()).toEqual(unavailable);
  expect(await run({ ...session, schedule: {} })).toEqual(unavailable);
  vi.stubEnv("DEPUTY_HUB_SYNC_SHA256", "");
  expect(await read()).toEqual(unavailable);
  expect(rows).toMatchObject([
    { status: "ok", sourceFilter: false, areaFilter: false, matchedGroups: 0, inspectedGroups: 0, offeredGroups: 0 },
    { status: "ok", matchedGroups: 13, inspectedGroups: 12, mediaSkipped: 12, uninspectedGroups: 1, offeredGroups: 0 },
    { status: "concurrent_write" }, { status: "unconfigured" }, { status: "denied" }, { status: "inactive" },
  ]);
  for (const row of rows.slice(2)) expect(row).not.toHaveProperty("offeredGroups");
});

it("returns only aggregate active mirror counts and previously paid, masked, deduplicated WhatsApp reviews", async () => {
  const { read, store, add, owner, tick, reviewer } = await fixture();
  const first = chat(1);
  const reply = { ...chat(2), conversationKey: first.conversationKey, linkedMessageKey: first.id };
  add(first, reply, chat(3, -minute), mail, { ...mail, id: "lrz-" + "8".repeat(24) }, { ...chat(4), quiet: true });
  await store.put("inbox/gmail", { subject: "Gmail canary", text: "Gmail body" });
  writeMirrorBatch(store, sha256("other"), { version: 1, snapshotAt: at(100), messages: [chat(5)] });
  reviewer.mockResolvedValueOnce({ ok: true, intent: "request", summary: "Check https://example.test/ at test@example.test" });
  await tick(16 * minute);
  expect(reviewer).toHaveBeenCalledOnce();
  await reviewHostedMessage(store, { key: key(first), scope: "message", area: "work" }, owner);
  add({ ...chat(6, 16 * minute), ownerArea: "projects" });
  const before = store.sqlite!.prepare("SELECT * FROM hub_reviews").all();
  const overview = await read() as { candidates: HubExcerptInput[] };
  expect(overview).toEqual({
    windowDays: 30, reviewsSince: at(0),
    activeDiscussions: {
      whatsapp: { work: 1, personal: 1, projects: 1, research: 0 },
      lrz: { work: 0, personal: 0, projects: 0, research: 1 },
    },
    untrustedWhatsAppReviews: [{ area: "work", summary: "Check [link] at [contact]" }],
    candidates: expect.any(Array),
  });
  expect(overview.candidates).toHaveLength(4);
  for (const candidate of overview.candidates) expect(hubExcerptInput.safeParse(candidate).success).toBe(true);
  expect(JSON.stringify(overview)).not.toMatch(/canary|private text|example\.test|gmail|Project room|hosted-|lrz-|whatsapp-/i);
  expect(store.sqlite!.prepare("SELECT * FROM hub_reviews").all()).toEqual(before);
  expect(reviewer).toHaveBeenCalledOnce();
});

it("withholds the entire archived claim after a reply reopens a discussion", async () => {
  const { store, owner, add, tick, reviewer, read, options } = await fixture();
  const first = chat(1);
  const reply = { ...chat(2), linkedMessageKey: first.id, conversationKey: first.conversationKey };
  add(first, reply);
  await tick(16 * minute);
  const prior = options()[0];
  expect(await read()).toMatchObject({ untrustedWhatsAppReviews: [{ summary: "Check the report." }] });
  await reviewHostedMessage(store, { key: key(reply), discussionKey: key(first), quiet: true }, owner);
  expect(await loadHubExcerpt(prior.locator)).toBeNull();
  expect(await read()).toMatchObject({ activeDiscussions: { whatsapp: { personal: 0 } }, untrustedWhatsAppReviews: [] });
  add({ ...chat(3, 16 * minute), linkedMessageKey: first.id, conversationKey: first.conversationKey });
  expect(options().map((entry) => entry.projected.text)).toEqual([chat(3).text]);
  expect(await loadHubExcerpt(prior.locator)).toBeNull();
  expect(await read()).toMatchObject({ activeDiscussions: { whatsapp: { personal: 1 } }, untrustedWhatsAppReviews: [] });
  reviewer.mockResolvedValueOnce({ ok: true, intent: "request", summary: "New question." });
  await tick(32 * minute);
  // An expired offer swept during staging defers the worker until the next tick.
  await tick(33 * minute);
  expect(await read()).toMatchObject({ untrustedWhatsAppReviews: [{ summary: "New question." }] });
});

it("discards a whole summary if even one member becomes ineligible", async () => {
  const { store, owner, add, tick, read } = await fixture();
  const first = chat(1);
  add(first, { ...chat(2), conversationKey: first.conversationKey, linkedMessageKey: first.id });
  await tick(16 * minute);
  expect(await read()).toMatchObject({ untrustedWhatsAppReviews: [{ summary: "Check the report." }] });
  await reviewHostedMessage(store, { key: key(first), channel: "social" }, owner);
  expect(await read()).toMatchObject({ untrustedWhatsAppReviews: [] });
});

it("drops reviews on a new paid period and never reads an expired mirror row", async () => {
  const { store, add, enabled, read, tick } = await fixture();
  add(chat(1));
  await tick(16 * minute);
  enabled.mockResolvedValue({ ...model, enabledAt: start + 17 * minute, revision: "other" });
  await tick(18 * minute);
  expect(await read()).toMatchObject({ activeDiscussions: { whatsapp: { personal: 1 } }, untrustedWhatsAppReviews: [] });
  vi.setSystemTime(start + 31 * 86_400_000);
  expect(await read()).toMatchObject({ activeDiscussions: { whatsapp: { personal: 0 } }, untrustedWhatsAppReviews: [] });
  expect(store.sqlite!.prepare("SELECT count(*) AS n FROM hub_mirror").get()!.n).toBe(1);
});

it("caps the sample and includes a quieter area alongside fresh reviews", async () => {
  const { add, tick, reviewer, read } = await fixture();
  for (let n = 1; n <= 7; n++) {
    const elapsed = (n - 1) * 16 * minute;
    add({ ...chat(n, elapsed + 1), ownerArea: n === 1 ? "research" : "personal" });
    reviewer.mockResolvedValueOnce({ ok: true, intent: "plan", summary: "Plan " + n });
    await tick(elapsed + 16 * minute);
  }
  expect(await read()).toMatchObject({ untrustedWhatsAppReviews: [
    { summary: "Plan 7" }, { area: "research", summary: "Plan 1" }, { summary: "Plan 6" }, { summary: "Plan 5" }, { summary: "Plan 4" },
  ] });
});

it("denies background, child, service, foreign and nonprimary sessions without reaching the model settings", async () => {
  const { session, enabled } = await fixture();
  const service = { ...session.auth.current, authenticator: "deputy-bearer", principalType: "service" };
  const foreign = { ...session.auth.current, attributes: { deputyScope: sha256("other") } };
  for (const change of [
    { id: "other" }, { schedule: {} }, { parent: {} }, { predecessor: {} },
    { auth: { ...session.auth, current: service } }, { auth: { ...session.auth, initiator: service } },
    { auth: { ...session.auth, current: foreign } }, { auth: { ...session.auth, steeredBy: [service] } },
    { auth: { ...session.auth, initiator: { ...service, authenticator: "deputy-ingest" } } },
  ]) expect(await run({ ...session, ...change })).toEqual(unavailable);
  expect(enabled).not.toHaveBeenCalled();
  const schema = recent.inputSchema as unknown as { safeParse: (input: unknown) => { success: boolean } };
  expect(schema.safeParse({ owner: "other", limit: 500, q: "private" }).success).toBe(false);
});

it("accepts only the live Android grant, including revocation during a read", async () => {
  const { session, store, enabled } = await fixture();
  const id = "a".repeat(22), owner = phoneOwner()!;
  const current = { ...session.auth.current, authenticator: PHONE_AUTH, attributes: { ...session.auth.current.attributes, deputyPhone: id } };
  const phone = () => run({ ...session, auth: { ...session.auth, current } });
  await store.put("phone/v1/chat", { owner, grant: { digest: sha256("fixture"), id, expires: Date.now() + minute } });
  expect(await phone()).toMatchObject({ untrustedWhatsAppReviews: [] });
  enabled.mockResolvedValueOnce(model).mockImplementationOnce(async () => {
    await revokeAndroidSession(owner);
    return model;
  });
  expect(await phone()).toEqual(unavailable);
  expect(await phone()).toEqual(unavailable);
  expect(await run(session)).toMatchObject({ untrustedWhatsAppReviews: [] });
});

it("fails closed on a paused or changing model, wrong owner pin, missing sync configuration or local runtime", async () => {
  const { enabled, read } = await fixture();
  enabled.mockResolvedValueOnce(null);
  expect(await read()).toEqual(unavailable);
  enabled.mockResolvedValueOnce(model).mockResolvedValueOnce({ ...model, revision: "other" });
  expect(await read()).toEqual(unavailable);
  for (const [name, value] of [
    ["DEPUTY_HUB_SYNC_OWNER_SHA256", sha256("other")], ["DEPUTY_HUB_SYNC_SHA256", ""],
    ["RAILWAY_ENVIRONMENT_NAME", "staging"], ["NODE_ENV", "development"],
  ]) {
    const prior = process.env[name];
    vi.stubEnv(name, value);
    expect(await read()).toEqual(unavailable);
    vi.stubEnv(name, prior);
  }
});

it.each(["before settlement", "after settlement"])("retires a whole paid claim on a same-ID edit %s without another charge", async (when) => {
  const { store, owner, add, reviewer, tick, read } = await fixture();
  const first = chat(1);
  add(first, { ...chat(2), conversationKey: first.conversationKey, linkedMessageKey: first.id });
  const edit = () => add({ ...first, text: "The issue is now fixed.", conversationKey: sha256("updated group") });
  if (when === "before settlement") reviewer.mockImplementationOnce(async () => {
    edit();
    return { ok: true, intent: "request", summary: "Old request." };
  });
  await tick(16 * minute);
  if (when === "after settlement") {
    add(first);
    expect(readLiveReviews(store, owner).size).toBe(2);
    vi.setSystemTime(start + 17 * minute);
    edit();
  }
  expect(readLiveReviews(store, owner).size).toBe(0);
  expect(await read()).toMatchObject({ untrustedWhatsAppReviews: [] });
  await tick(50 * minute);
  await tick(51 * minute);
  expect(reviewer).toHaveBeenCalledOnce();
});

it("limits offers to the requested area and source and rechecks the exact content even under a same-size edit", async () => {
  const { add, session, store, offers, owner } = await fixture();
  add(chat(1), mail);
  expect(await offers({ source: "lrz", area: "personal" })).toEqual([]);
  const choices = await offers({ source: "lrz", area: "research" });
  expect(choices).toHaveLength(1);
  expect(choices[0]).toMatchObject({ source: "IMAP Inbox", area: "research", messageCount: 1, at: mail.occurredAt });
  const before = JSON.stringify(store.sqlite!.prepare("SELECT value FROM records WHERE key LIKE 'hub-excerpts/%'").all());
  expect(before).not.toContain("canary");
  const requester = await pilotResponder(session.id, { message: "Show the IMAP exchange." });
  const check = () => checkHubExcerpt(choices[0], session.id, "call", requester, undefined, nextTurn);
  expect((await check()).value.text).toBe(mail.text);
  vi.setSystemTime(start + minute);
  add({ ...mail, text: "Edit canary" });
  await expect(check()).rejects.toThrow();
  const next = await offers({ source: "lrz" });
  await reviewHostedMessage(store, { key: key(mail), discussionKey: key(mail), quiet: true }, owner);
  await expect(checkHubExcerpt(next[0], session.id, "other", requester, undefined, nextTurn)).rejects.toThrow();
  expect(await offers({ source: "lrz" })).toEqual([]);
});

it("rejects ambiguous same-second exchanges, including a new collision after an offer", async () => {
  const { add, offers, options } = await fixture();
  add(chat(1));
  const offered = options()[0];
  expect(offered).toBeDefined();
  add(chat(2), { ...chat(3), ownerArea: "research" });
  expect(await loadHubExcerpt(offered.locator)).toBeNull();
  expect(await offers({ area: "personal" })).toEqual([]);
  expect(await offers()).toMatchObject([{ area: "research" }]);
});

it("suppresses a grouped mail excerpt if its newest message is completely filtered", async () => {
  const { add, offers } = await fixture();
  add(mail, { ...mail, id: "lrz-" + "9".repeat(24), occurredAt: at(2), text: "On Tuesday Pat wrote:\n> old quote" });
  expect(await offers()).toEqual([]);
});

it("bounds Unicode text and removes quoted mail, links, addresses, login details and attachments", async () => {
  const { add, options, offers } = await fixture();
  add({ ...mail, text: "Please review the draft.\nPassword: hidden-value\nhttps://example.test/ person@example.test\nOn Monday Pat wrote:\n> old quote" },
    { ...chat(2), text: "[Attachment]" }, { ...chat(3, 10), text: "🧪".repeat(1700), ownerArea: "projects" });
  const projected = options().map((entry) => entry.projected);
  expect(projected).toHaveLength(2);
  const text = projected.find((entry) => entry.source === "IMAP Inbox")!.text;
  expect(text).toContain("Please review the draft.");
  expect(text).not.toMatch(/hidden-value|example\.test|old quote|Pat|Password/);
  const chatText = projected.find((entry) => entry.source === "WhatsApp")!;
  expect(chatText.text).toBe("🧪".repeat(1600));
  expect(await offers({ source: "whatsapp" })).toMatchObject([{ clipped: true, characterCount: 1600 }]);
});

it("binds membership outside the five most recent messages and never reuses a disappeared exchange", async () => {
  const { add, options, offers, session, store, owner } = await fixture();
  const first = chat(1);
  add(first, ...[2, 3, 4, 5, 6].map((n) => ({ ...chat(n), conversationKey: first.conversationKey, linkedMessageKey: first.id })));
  const initial = options()[0];
  expect(initial.projected).toMatchObject({ messageCount: 5, clipped: true });
  expect(initial.projected.text).not.toContain(first.text);
  const [offer] = await offers();
  vi.setSystemTime(start + minute);
  add({ ...first, text: "Please check this revised question." });
  const current = await loadHubExcerpt(initial.locator);
  expect(current?.text).toBe(initial.projected.text);
  expect(current?.revision).not.toBe(initial.projected.revision);
  const requester = await pilotResponder(session.id, { message: "Show the WhatsApp exchange." });
  await expect(checkHubExcerpt(offer, session.id, "old", requester, undefined, nextTurn)).rejects.toThrow();
  store.sqlite!.prepare("DELETE FROM hub_mirror WHERE owner = ?").run(owner);
  expect(await loadHubExcerpt(initial.locator)).toBeNull();
});

it("drops overlong lines before masking, with no partial credentials at a clipping boundary", async () => {
  const { add, options, offers } = await fixture();
  add({ ...mail, text: "Check the paper.\n" + "a".repeat(63_000) + "@example.test" },
    { ...chat(2), text: "b".repeat(99_000) + "@example.test" });
  const [candidate] = await offers();
  expect(candidate).toMatchObject({ source: "IMAP Inbox", clipped: true });
  const excerpts = options().map(({ projected }) => projected.text);
  expect(excerpts).toEqual(["Check the paper.\n[redacted]"]);
});

it("retains an Archive boundary after the original thread root expires", async () => {
  const { store, owner, add, read } = await fixture();
  const first = { ...mail, occurredAt: at(-29 * 86_400_000) };
  const last = { ...mail, id: "lrz-" + "9".repeat(24) };
  add(first, last);
  expect(await reviewHostedMessage(store, { key: key(last), discussionKey: key(first), quiet: true }, owner)).not.toBeNull();
  vi.setSystemTime(start + 2 * 86_400_000);
  expect(await read()).toMatchObject({ activeDiscussions: { lrz: { research: 0 } }, candidates: [] });
});

it("retains a paid review across mirror presentation-only changes, including Archive and Restore", async () => {
  const { add, tick, read, reviewer } = await fixture();
  const question = chat(1);
  add(question);
  await tick(16 * minute);
  add({ ...question, quiet: true });
  expect(await read()).toMatchObject({ untrustedWhatsAppReviews: [], candidates: [] });
  vi.setSystemTime(start + 17 * minute);
  add({ ...question, quiet: false, conversationArea: "projects", chatName: "Updated title" });
  expect(await read()).toMatchObject({ untrustedWhatsAppReviews: [{ area: "projects", summary: "Check the report." }] });
  expect(reviewer).toHaveBeenCalledOnce();
});

it("never labels an earlier message with a timestamp whose excerpt contains only masks after clipping", async () => {
  const { add, offers } = await fixture();
  const first = chat(1);
  add(first, { ...chat(2), conversationKey: first.conversationKey, linkedMessageKey: first.id,
    text: "pin\n".repeat(90) + "Check the new report." });
  expect(await offers()).toEqual([]);
});

it("labels an excerpt as shortened when a redaction makes the resulting text longer", async () => {
  const { add, options, offers } = await fixture();
  add({ ...chat(1), text: "PIN 1234\nPlease call." });
  expect(await offers()).toMatchObject([{ clipped: true }]);
  expect(options()[0].projected.text).toBe("[redacted]\nPlease call.");
});
