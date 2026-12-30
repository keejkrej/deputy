import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

// Exercise Deputy's authored handlers without requiring a live Eve context.
vi.mock("eve/channels", async (original) => ({
  ...await original<typeof import("eve/channels")>(), defineChannel: (config: unknown) => config,
}));

const attach = vi.hoisted(() => vi.fn());
vi.mock("eve/server", () => ({ sessions: { attach } }));

import { conversationOf } from "eve/client";
import events from "../agent/channels/events";
import { recoverDigest as recoverScheduledDigest } from "../agent/lib/schedule-deps";
import {
  recoverDigest, composeDigest, ingest, settleDigest, INBOX_PREFIX, type BrokerDeps,
} from "../agent/lib/broker/broker";
import * as stores from "../agent/lib/store";
import { memory, shippedCatalog } from "./helpers";

const date = new Date("2026-12-17T07:00:00Z");
const late = new Date(date.getTime() + 5 * 60_000);
const receipt = { sessionId: "ses_digest", deliveryId: "d_1" } as const;

const channel = events as unknown as {
  events: Record<string, (event: unknown, ctx: unknown) => Promise<void>>;
  receive(input: unknown, ctx: unknown): Promise<typeof receipt>;
};
const appAuth = { authenticator: "app", principalType: "runtime", principalId: "eve:app", attributes: {} };
const source = { channel: "channel:events" };
const principal = { type: "runtime", id: "eve:app" } as const;
const completed = { outcome: "handled", turnOutcome: "completed" };
function viaSession(send: () => Promise<typeof receipt>) {
  return {
    create: async () => ({ session: { id: receipt.sessionId, send } }),
    send: () => { throw Error("address now belongs to a different session"); },
  };
}
const roots: string[] = [];
const close = new Set<() => void>();
function database() {
  const root = mkdtempSync(join(tmpdir(), "deputy-digest-"));
  roots.push(root);
  function open() {
    const store = stores.sqliteStore(root);
    close.add(store.close);
    return store;
  }
  const store = open();
  return { store, restart() { close.delete(store.close); store.close(); return open(); } };
}
afterEach(() => {
  vi.restoreAllMocks();
  for (const f of close) f();
  close.clear();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

async function setup() {
  const db = database();
  const startSession = vi.fn(async () => receipt);
  const deps: BrokerDeps = {
    store: db.store, catalog: shippedCatalog(), memory: () => memory, now: () => date, startSession,
  };
  await ingest("notes", { id: "original", type: "note", text: "private details" }, deps);
  return { ...db, deps, startSession };
}

describe("Eve digest delivery", () => {
  it.each(["handled", "applied", "awaiting-input"])("acknowledges only its exact batch after five minutes (%s)", async (outcome) => {
    const { store, deps, startSession } = await setup();
    await composeDigest(deps, "UTC");
    expect(await store.get("digest/latest")).toBeNull();
    expect(JSON.stringify(await store.get("digest/pending"))).not.toContain("private details");
    await ingest("notes", { id: "second", type: "note" }, deps);
    await composeDigest(deps, "UTC");
    expect(startSession).toHaveBeenCalledTimes(1);
    await settleDigest(store, { ...receipt, sessionId: "other" }, { outcome, turnOutcome: "completed" }, late);
    await settleDigest(store, { ...receipt, deliveryId: "other" }, { outcome, turnOutcome: "completed" }, late);
    expect(await store.list("queue/digest/")).toHaveLength(2);
    expect(await store.get("digest/latest")).toBeNull();
    await settleDigest(store, receipt, { outcome, turnOutcome: "completed" }, late);
    const latest = await store.get("digest/latest");
    expect(latest?.value).toMatchObject({ date: "2026-12-17", events: 1, ...receipt });
    expect(await store.get("digest/pending")).toBeNull();
    await settleDigest(store, receipt, { outcome, turnOutcome: "completed" }, late);
    expect(await store.get("digest/latest")).toEqual(latest);
    expect(await store.list("queue/digest/")).toHaveLength(1);
    const entries = await Promise.all((await store.list(INBOX_PREFIX)).map(k => store.get(k)));
    expect(entries.map(e => e?.value)).toContainEqual(expect.objectContaining({ id: "original", sessionId: "ses_digest" }));
    expect(entries.map(e => e?.value)).not.toContainEqual(expect.objectContaining({ id: "second", sessionId: "ses_digest" }));
  });

  it("binds from the actual events channel if send loses its receipt", async () => {
    const { store, deps } = await setup();
    vi.spyOn(stores, "getStore").mockReturnValue(store);
    let ctx: unknown;
    const startSession = async (address: string) => {
      const { view } = conversationOf([{
        type: "turn.started", scope: { turnId: "turn_0" },
        meta: { at: date.toISOString(), position: { line: 0, index: 0 }, endOfLine: true },
        data: { turnId: "turn_0", follows: null, cause: { deliveryId: receipt.deliveryId } },
      }, {
        type: "turn.settled", scope: { turnId: "turn_0" },
        meta: { at: late.toISOString(), position: { line: 1, index: 0 }, endOfLine: true },
        data: { turnId: "turn_0", outcome: "completed", reply: [] },
      }]);
      ctx = { channel: { continuation: { token: address } }, session: { id: receipt.sessionId }, view };
      return channel.receive({ message: "private details", target: { address }, auth: appAuth }, {
        from: () => viaSession(async () => {
          await channel.events["delivery.admitted"]!({ data: { deliveryId: receipt.deliveryId, source, principal } }, ctx);
          throw new Error("lost receipt");
        }),
      });
    };
    await expect(composeDigest({ ...deps, startSession }, "UTC")).rejects.toThrow("lost receipt");
    await channel.events["delivery.settled"]!({ data: { deliveryId: receipt.deliveryId, outcome: "handled", turnId: "turn_0" } }, ctx);
    expect((await store.get("digest/latest"))?.value).toMatchObject(receipt);
    expect(await store.list("queue/digest/")).toEqual([]);
  });

  it("refuses to send if the session cannot be saved before admission", async () => {
    const { store, deps } = await setup();
    vi.spyOn(stores, "getStore").mockReturnValue({ ...store, put: async () => { throw Error("offline"); } });
    const send = vi.fn(async () => receipt);
    const startSession = (address: string) => channel.receive({ target: { address }, auth: appAuth }, {
      from: () => viaSession(send),
    });
    await expect(composeDigest({ ...deps, startSession }, "UTC")).rejects.toThrow("offline");
    expect(send).not.toHaveBeenCalled();
    expect(await store.list("queue/digest/")).toHaveLength(1);
    expect(await store.get("digest/pending")).toBeNull();
  });

  it("reconciles an admitted turn after a crash before either delivery ID write", async () => {
    const { store, deps, restart } = await setup();
    vi.spyOn(stores, "getStore").mockReturnValue(store);
    const startSession = (address: string) => channel.receive({ target: { address }, auth: appAuth }, {
      from: () => viaSession(async () => { throw Error("crash"); }),
    });
    await expect(composeDigest({ ...deps, startSession }, "UTC")).rejects.toThrow("crash");
    const resumed = restart();
    expect((await resumed.get("digest/pending"))?.value).toMatchObject({ sessionId: receipt.sessionId });
    await recoverDigest(resumed, async function* () {
      yield { type: "delivery.admitted", data: { deliveryId: "other", source: { ...source, scheduleId: "follow-up" } } };
      yield { type: "delivery.settled", data: { deliveryId: "other", outcome: "handled" } };
      yield { type: "delivery.admitted", data: { deliveryId: receipt.deliveryId, source, principal } };
    }, late);
    expect(await resumed.list("queue/digest/")).toHaveLength(1);
    await recoverDigest(resumed, async function* () {
      yield { type: "turn.settled", data: { turnId: "turn_0", outcome: "completed" } };
      yield { type: "delivery.settled", data: { deliveryId: receipt.deliveryId, outcome: "handled", turnId: "turn_0" } };
    }, late);
    expect((await resumed.get("digest/latest"))?.value).toMatchObject(receipt);
    expect(await resumed.list("queue/digest/")).toEqual([]);
  });

  it("discards a stale reservation only after a finite read proves there was no admission", async () => {
    const { store, deps } = await setup();
    vi.spyOn(stores, "getStore").mockReturnValue(store);
    const startSession = (address: string) => channel.receive({ target: { address }, auth: appAuth }, {
      from: () => viaSession(async () => { throw Error("offline"); }),
    });
    await expect(composeDigest({ ...deps, startSession }, "UTC")).rejects.toThrow("offline");
    const tomorrow = new Date("2026-12-18T07:00:00Z");
    await expect(recoverDigest(store, async function* () { throw Error("unavailable"); }, tomorrow)).rejects.toThrow("unavailable");
    expect(await store.get("digest/pending")).not.toBeNull();
    await recoverDigest(store, async function* () {}, tomorrow);
    expect(await store.get("digest/pending")).toBeNull();
    expect(await store.list("queue/digest/")).toHaveLength(1);
  });

  it("reads only the saved Eve session on restart and waits for its own settlement", async () => {
    const { deps, restart, startSession } = await setup();
    await composeDigest(deps, "UTC");
    const store = restart();
    const read = vi.fn(async function* () {
      yield { type: "delivery.settled" as const, data: { deliveryId: "other", outcome: "handled" } };
    });
    await recoverDigest(store, read, late);
    expect(read).toHaveBeenCalledWith(receipt.sessionId);
    expect(await store.list("queue/digest/")).toHaveLength(1);
    const dayAfter = { ...deps, store, now: () => new Date("2026-12-18T07:00:00Z") };
    await composeDigest(dayAfter, "UTC");
    expect(startSession).toHaveBeenCalledOnce();
    await recoverDigest(store, async function* () {
      yield { type: "turn.settled", data: { turnId: "turn_0", outcome: "completed" } };
      yield { type: "delivery.settled", data: { deliveryId: "d_1", outcome: "handled", turnId: "turn_0" } };
    }, late);
    expect((await store.get("digest/latest"))?.value).toMatchObject({ date: "2026-12-17", ...receipt });
    expect(await composeDigest(dayAfter, "UTC")).toMatchObject({ skipped: true });
    expect(startSession).toHaveBeenCalledOnce();
  });

  it("does not consume replaced rows or new versions that arrive during settlement", async () => {
    const { deps, store } = await setup();
    await composeDigest(deps, "UTC");
    const [key] = await store.list("queue/digest/");
    const original = await store.get(key!);
    const raced = { ...store, async delete(k: string, options?: { ifVersion: string }) {
      if (k === key) await store.put(k, original!.value);
      return store.delete(k, options);
    } };
    await settleDigest(raced, receipt, completed, late);
    expect((await store.get(key!))!.version).not.toBe(original!.version);
  });

  it("recovers a receipt write failure without sending again", async () => {
    const { deps, store } = await setup();
    await composeDigest(deps, "UTC");
    const broken = { ...store, async put<T>(k: string, v: T, o?: stores.PutOptions) {
      if (k === "digest/latest") throw Error("offline");
      return store.put(k, v, o);
    } };
    await expect(settleDigest(broken, receipt, completed, late)).rejects.toThrow("offline");
    expect(await store.list("queue/digest/")).toHaveLength(1);
    const read = vi.fn(async function* () { throw Error("unavailable"); });
    await recoverDigest(store, read, late);
    expect(read).not.toHaveBeenCalled();
    expect(await store.list("queue/digest/")).toEqual([]);
  });

  it.each(["failed", "cancelled"])("retains a handled delivery when the matching model turn %s", async (outcome) => {
    const { store, deps } = await setup();
    await composeDigest(deps, "UTC");
    await settleDigest(store, receipt, { outcome: "handled" }, late); // pruned live view
    expect(await store.get("digest/pending")).not.toBeNull();
    await recoverDigest(store, async function* () {
      yield { type: "turn.settled", data: { turnId: "other", outcome: "completed" } };
      yield { type: "turn.settled", data: { turnId: "turn_0", outcome } };
      yield { type: "delivery.settled", data: { deliveryId: receipt.deliveryId, outcome: "handled", turnId: "turn_0" } };
    }, late);
    expect(await store.get("digest/latest")).toBeNull();
    expect(await store.get("digest/pending")).toBeNull();
    expect(await store.list("queue/digest/")).toHaveLength(1);
  });

  it("releases a definitively expired session without acknowledging events, and retries transient failures", async () => {
    const { store, deps, startSession } = await setup();
    await composeDigest(deps, "UTC");
    attach.mockReturnValueOnce({ stream: async function* () { throw Error("offline"); } });
    await expect(recoverScheduledDigest(store)).rejects.toThrow("offline");
    expect(await store.get("digest/pending")).not.toBeNull();
    attach.mockReturnValueOnce({ stream: async function* () {
      throw Object.assign(Error("gone"), { name: "WorkflowRunNotFoundError" });
    } });
    await recoverScheduledDigest(store);
    expect(await store.get("digest/latest")).toBeNull();
    expect(await store.get("digest/pending")).toBeNull();
    expect(await store.list("queue/digest/")).toHaveLength(1);
    await composeDigest({ ...deps, now: () => new Date("2026-12-18T07:00:00Z") }, "UTC");
    expect(startSession).toHaveBeenCalledTimes(2);
  });

  it("resumes a partial two-row acknowledgement without republishing the receipt", async () => {
    const { store, deps, restart } = await setup();
    await ingest("notes", { id: "second", type: "note" }, deps);
    await composeDigest(deps, "UTC");
    let count = 0;
    const broken = { ...store, async delete(key: string, options?: { ifVersion: string }) {
      if (++count === 2) throw Error("crash");
      return store.delete(key, options);
    } };
    await expect(settleDigest(broken, receipt, completed, late)).rejects.toThrow("crash");
    expect(await store.list("queue/digest/")).toHaveLength(1);
    const latest = await store.get("digest/latest");
    const resumed = restart();
    await recoverDigest(resumed, async function* () { throw Error("already settled"); }, late);
    expect(await resumed.get("digest/latest")).toEqual(latest);
    expect(await resumed.list("queue/digest/")).toEqual([]);
    expect(await resumed.get("digest/pending")).toBeNull();
  });

  it("accepts a reused delivery ID in a different day's session", async () => {
    const { store, deps } = await setup();
    await composeDigest(deps, "UTC");
    await settleDigest(store, receipt, completed, late);
    const next = { ...receipt, sessionId: "ses_tomorrow" };
    const tomorrow = { ...deps, now: () => new Date("2026-12-18T07:00:00Z"), startSession: async () => next };
    await ingest("notes", { id: "tomorrow", type: "note" }, tomorrow);
    await composeDigest(tomorrow, "UTC");
    await settleDigest(store, next, completed, tomorrow.now());
    expect((await store.get("digest/latest"))?.value).toMatchObject({ date: "2026-12-18", ...next });
  });

  it.each(["failed", "ignored", "refused"])("keeps events after %s and lets tomorrow's digest retry", async (outcome) => {
    const { deps, store, startSession } = await setup();
    await composeDigest(deps, "UTC");
    await settleDigest(store, receipt, { outcome, turnOutcome: "completed" }, late);
    expect(await store.get("digest/latest")).toBeNull();
    expect(await store.list("queue/digest/")).toHaveLength(1);
    await composeDigest({ ...deps, now: () => new Date("2026-12-18T07:00:00Z") }, "UTC");
    expect(startSession).toHaveBeenCalledTimes(2);
  });
});
