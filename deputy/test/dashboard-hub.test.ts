import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";

import { reviewHostedMessage } from "../agent/lib/hub/hosted";
import { runLiveReviews } from "../agent/lib/hub/live-review";
import * as mirror from "../agent/lib/hub/mirror";
import { mirrorKey, type MirrorMessage } from "../agent/lib/hub/mirror-wire";
import * as settings from "../agent/lib/model-settings";
import { configuredOwnerScope } from "../agent/lib/owner-scope";
import { sqliteStore } from "../agent/lib/store";
import { loadDashboard } from "../apps/web/lib/dashboard";

const start = Date.parse("2026-12-27T14:00:00.000Z");
const at = (delta = 0) => new Date(start + delta).toISOString();
const other = "a".repeat(64);
const model: settings.EnabledModel = { provider: "openai", model: "gpt-6", revision: "private-revision", enabledAt: start - 1 };
const empty = { count: 0, lastImportedAt: null };
const inactive = { reviewed: 0, reviewing: 0, failed: 0, uncertain: 0, waiting: 0, alert: null, modelState: "disabled" };
const chat = (n: number) => ({
  source: "whatsapp", id: "whatsapp-" + n.toString(16).padStart(24, "0"), conversationKey: "1".repeat(64),
  chatKind: "group", chatName: "Private room", sender: "Pat", senderKey: "2".repeat(64), text: "Check this file.",
  truncated: false, occurredAt: at(), receivedAt: at(), channel: "requests", method: "rules", needsReview: false,
} satisfies MirrorMessage);
const mail = {
  source: "lrz", id: "lrz-" + "7".repeat(24), conversationKey: "3".repeat(64), chatKind: "email",
  chatName: "Private subject", sender: "Mail sender", text: "Private mail", occurredAt: at(), receivedAt: at(), truncated: false,
} satisfies MirrorMessage;

function fixture() {
  vi.useFakeTimers({ toFake: ["Date"], now: start });
  vi.stubEnv("NODE_ENV", "production");
  vi.stubEnv("RAILWAY_SERVICE_ID", "service");
  vi.stubEnv("RAILWAY_ENVIRONMENT_NAME", "production");
  vi.stubEnv("DEPUTY_RAILWAY_CLIENT_ID", "test");
  vi.stubEnv("DEPUTY_OWNER_RAILWAY_USER_ID", "owner");
  vi.stubEnv("DEPUTY_SESSION_SECRET", "s".repeat(32));
  vi.stubEnv("DEPUTY_HUB_SYNC_SHA256", "d".repeat(64));
  vi.stubEnv("DEPUTY_BEEPER_SERVER_CONFIGURED", undefined);
  const owner = configuredOwnerScope("railway")!;
  vi.stubEnv("DEPUTY_HUB_SYNC_OWNER_SHA256", owner);
  const request = vi.fn().mockRejectedValue(new Error("Unexpected request"));
  vi.stubGlobal("fetch", request);
  const root = mkdtempSync(join(tmpdir(), "deputy-dashboard-"));
  const store = sqliteStore(root);
  const db = store.sqlite!;
  const add = (scope: string, ...messages: MirrorMessage[]) =>
    mirror.writeMirrorBatch(store, scope, { version: 1, snapshotAt: new Date().toISOString(), messages });
  onTestFinished(() => {
    store.close();
    rmSync(root, { recursive: true, force: true });
    vi.restoreAllMocks();
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    expect(request).not.toHaveBeenCalled();
  });
  return { store, owner, db, add };
}

describe("owner dashboard Hub summary", () => {
  it("reports configured, empty sources without initializing the mirror or starting the reviewer", async () => {
    const { store, db } = fixture();
    const before = db.prepare("SELECT total_changes() n").get();
    expect((await loadDashboard(store)).hub).toEqual({
      whatsapp: empty, lrz: empty, serverConfigured: false, reviews: inactive,
    });
    expect(db.prepare("SELECT name FROM sqlite_schema WHERE name LIKE 'hub_%'").all()).toEqual([]);
    expect(db.prepare("SELECT total_changes() n").get()).toEqual(before);
  });

  it("skips empty queues and reads pending conversations on a read-only database without pruning expired imports", async () => {
    const { store, owner, db, add } = fixture();
    vi.spyOn(settings, "getEnabledModel").mockResolvedValue(model);
    const context = vi.spyOn(mirror, "readMirrorChatContext");
    const expiredSoon = { ...mail, occurredAt: at(-30 * 86_400_000 + 1_000) };
    add(owner, expiredSoon, chat(1));
    expect((await loadDashboard(store)).hub!.reviews.waiting).toBe(0);
    expect(context).not.toHaveBeenCalled();
    await runLiveReviews(store);
    vi.setSystemTime(start + 1_000);
    db.exec("PRAGMA query_only = ON");
    expect((await loadDashboard(store)).hub).toMatchObject({ lrz: empty, reviews: { waiting: 1 } });
    expect(context).toHaveBeenCalledExactlyOnceWith(store, owner, [mirrorKey(at(), chat(1).id)]);
    expect(db.prepare("SELECT count(*) n FROM hub_mirror").get()?.n).toBe(2);
  });

  it("omits Mac and reviewer data outside the configured, pinned Railway owner, including mid-read changes", async () => {
    const { store, owner, add } = fixture();
    add(owner, chat(1), mail);
    const enabled = vi.spyOn(settings, "getEnabledModel").mockResolvedValue(model);
    for (const [name, value] of [
      ["NODE_ENV", "development"], ["RAILWAY_SERVICE_ID", undefined], ["RAILWAY_ENVIRONMENT_NAME", "staging"],
      ["DEPUTY_HUB_SYNC_SHA256", undefined], ["DEPUTY_HUB_SYNC_SHA256", "invalid"],
      ["DEPUTY_HUB_SYNC_OWNER_SHA256", undefined], ["DEPUTY_HUB_SYNC_OWNER_SHA256", other],
      ["DEPUTY_OWNER_RAILWAY_USER_ID", "different"],
    ] as const) {
      const previous = process.env[name];
      vi.stubEnv(name, value);
      expect(await loadDashboard(store)).not.toHaveProperty("hub");
      vi.stubEnv(name, previous);
    }
    expect(await loadDashboard({ ...store, sqlite: undefined })).not.toHaveProperty("hub");
    expect(enabled).not.toHaveBeenCalled();
    enabled.mockImplementationOnce(async () => {
      vi.stubEnv("DEPUTY_HUB_SYNC_OWNER_SHA256", other);
      return model;
    });
    expect(await loadDashboard(store)).not.toHaveProperty("hub");
  });

  it("counts retained imports and distinct claims separately from queued messages without exposing content", async () => {
    const { store, owner, db, add } = fixture();
    vi.stubEnv("DEPUTY_BEEPER_SERVER_CONFIGURED", "1");
    vi.spyOn(settings, "getEnabledModel").mockResolvedValue(model);
    add(owner, ...Array.from({ length: 14 }, (_, i) => chat(i + 1)), { ...chat(15), text: "Thanks!" });
    add(other, chat(1), mail);
    vi.setSystemTime(start + 1_000);
    add(owner, mail);
    // Let the real collector initialize its private tables, before any work is due.
    await runLiveReviews(store);
    const mark = db.prepare(`
      UPDATE hub_reviews SET state = ?, claim = ?, summary = 'Private summary' WHERE owner = ? AND key = ?
    `);
    const claims = [
      ["reviewed", "first"], ["reviewed", "first"], ["reviewed", "second"],
      ["reviewing", "running"], ["reviewing", "running"], ["failed", "error"], ["failed", "error"],
      ["uncertain", "unknown"], ["uncertain", "unknown"], ["rate_limit", "retry"], ["rate_limit", "retry"],
      ["pending", null], ["reviewed", "expired"], ["pending", null],
    ] as const;
    for (const [index, [state, claim]] of claims.entries()) {
      mark.run(state, claim, owner, mirrorKey(at(), chat(index + 1).id));
    }
    db.prepare("UPDATE hub_reviews SET expires = ? WHERE key IN (?, ?)").run(
      Date.now(), mirrorKey(at(), chat(13).id), mirrorKey(at(), chat(14).id));
    db.prepare(`
      INSERT INTO hub_reviews(owner, key, arrived, expires, conversation, substantive, state, claim)
      VALUES (?, ?, ?, ?, ?, 1, 'reviewed', 'foreign')
    `).run(other, mirrorKey(at(), chat(1).id), start, start + 60_000, chat(1).conversationKey);
    const changes = db.prepare("SELECT total_changes() n");
    const before = changes.get();
    const data = await loadDashboard(store);
    expect(data.hub).toEqual({
      whatsapp: { count: 15, lastImportedAt: at() }, lrz: { count: 1, lastImportedAt: at(1_000) }, serverConfigured: true,
      reviews: { reviewed: 2, reviewing: 1, failed: 1, uncertain: 1, waiting: 3, modelState: "enabled", alert: null },
    });
    expect(data.inbox).toEqual([]);
    expect(data.items).toEqual([]);
    vi.setSystemTime(start + 30 * 86_400_000);
    expect((await loadDashboard(store)).hub).toEqual({
      whatsapp: empty, lrz: empty, serverConfigured: true, reviews: { ...inactive, modelState: "enabled" },
    });
    expect(changes.get()).toEqual(before);
  });

  it("updates enablement and alert state immediately without waiting for the next sweep", async () => {
    const { store, owner, db, add } = fixture();
    const enabled = vi.spyOn(settings, "getEnabledModel").mockResolvedValue(model);
    add(owner, chat(1));
    await runLiveReviews(store);
    db.prepare("UPDATE hub_review_control SET alert = 'quota' WHERE owner = ?").run(owner);
    const read = async () => (await loadDashboard(store)).hub?.reviews;
    expect(await read()).toEqual({ ...inactive, modelState: "paused", alert: "quota", waiting: 1 });
    enabled.mockResolvedValue({ ...model, revision: "reselected" });
    expect(await read()).toEqual({ ...inactive, modelState: "enabled", waiting: 1 });
    enabled.mockResolvedValue(null);
    expect(await read()).toEqual(inactive);
    enabled.mockResolvedValue({ ...model, enabledAt: start, revision: "reactivated" });
    expect(await read()).toEqual({ ...inactive, modelState: "enabled" });
    enabled.mockRejectedValue(new Error("Private settings error"));
    expect(await read()).toEqual({ ...inactive, modelState: "unavailable" });
  });

  it("applies Archive, linked reopen and social choices to pending or throttled messages even during a quota pause", async () => {
    const { store, owner, db, add } = fixture();
    vi.spyOn(settings, "getEnabledModel").mockResolvedValue(model);
    const parent = { ...chat(1), occurredAt: at(-1_000) };
    const reply = (n: number) => ({ ...chat(n), linkedMessageKey: parent.id, occurredAt: at(n) });
    const root = mirrorKey(parent.occurredAt, parent.id);
    const latest = mirrorKey(reply(3).occurredAt, reply(3).id);
    add(owner, parent, reply(2), reply(3));
    await runLiveReviews(store);
    db.prepare("UPDATE hub_reviews SET state = 'rate_limit' WHERE owner = ? AND key = ?").run(owner, latest);
    const read = async () => (await loadDashboard(store)).hub!.reviews;
    expect((await read()).waiting).toBe(2);
    await reviewHostedMessage(store, { key: latest, discussionKey: root, quiet: true }, owner);
    expect((await read()).waiting).toBe(0);
    add(owner, reply(4));
    await runLiveReviews(store);
    db.prepare("UPDATE hub_review_control SET alert = 'quota' WHERE owner = ?").run(owner);
    expect(await read()).toMatchObject({ waiting: 1, alert: "quota" });
    const reopened = mirrorKey(reply(4).occurredAt, reply(4).id);
    await reviewHostedMessage(store, { key: reopened, channel: "social" }, owner);
    expect((await read()).waiting).toBe(0);
    await reviewHostedMessage(store, { key: reopened, channel: "requests" }, owner);
    expect((await read()).waiting).toBe(1);
    await reviewHostedMessage(store, { key: reopened, discussionKey: root, quiet: true }, owner);
    const before = db.prepare("SELECT total_changes() n").get();
    expect(await read()).toMatchObject({ waiting: 0, alert: "quota" });
    expect(db.prepare("SELECT total_changes() n").get()).toEqual(before);
    expect(db.prepare("SELECT count(*) n FROM hub_reviews").get()?.n).toBe(3);
  });
});
