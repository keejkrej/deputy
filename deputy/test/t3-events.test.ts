import { createHmac, randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { composeDigest, runFollowUps, type BrokerDeps } from "../agent/lib/broker/broker";
import { createItem, getItem, summarizeItem, updateItem } from "../agent/lib/items";
import { fileStore } from "../agent/lib/store";
import { syncT3Events } from "../agent/lib/t3/event-sync";
import { connectionId, leaseKey, receiveT3Event, type Lease } from "../agent/lib/t3/event-webhook";
import { forgetMachine, getMachine, saveMachine, sealToken, type Machine } from "../agent/lib/t3/machines";
import { memory, recordingStarter, shippedCatalog } from "./helpers";

const EVENT = "thread.run_settled";
const URL = "https://deputy.example/eve/v1/t3/events/desk";
const MINUTE = 60_000;
const legacyMode = { runtimeMode: "approval-required", supervised: true };
const extension = "io.modelcontextprotocol/events";
const withToken = vi.hoisted(() => vi.fn());
vi.mock("../agent/lib/t3/transport", async (original) => ({
  ...await original<typeof import("../agent/lib/t3/transport")>(), withToken,
}));

beforeEach(() => {
  vi.stubEnv("DEPUTY_ENCRYPTION_KEY", randomBytes(32).toString("base64"));
  vi.stubEnv("PUBLIC_BASE_URL", "https://deputy.example");
  vi.stubEnv("DEPUTY_T3_EVENTS", undefined);
});
afterEach(() => vi.unstubAllEnvs());

function event(runId = "r1", threadId = "thread-1") {
  return {
    name: EVENT, eventId: `event-${threadId}-${runId}`, cursor: `cursor-${runId}`, timestamp: "2026-12-19T10:00:00Z",
    data: { type: EVENT, threadId, runId, outcome: "completed", isSubagentChild: false, extra: "fixture-private-t3-webhook" },
  };
}

async function setup() {
  const dir = mkdtempSync(join(tmpdir(), "deputy-events-"));
  const store = fileStore(dir);
  const now = new Date("2026-12-19T10:00:00Z");
  const machine: Machine = {
    label: "desk", environmentId: "env-1", mcpUrl: "https://prod-0123456789abcdef.t3coderelay.com/mcp",
    accessLevel: "read-only", scope: "orchestration:read", connectedAt: now.toISOString(),
    expiresAt: "2027-01-19T10:00:00Z", tokenEnc: sealToken("desk", "fake-token"), status: "active",
  };
  await saveMachine(store, machine);
  await createItem(store, { id: "itm_1", title: "Test", trigger: "manual-task", eventIds: [], notify: "once", status: "dispatched", now });
  await updateItem(store, "itm_1", { addThread: { machine: "desk", threadId: "thread-1", environmentId: "env-1", ...legacyMode } }, now);
  const { startSession, calls } = recordingStarter();
  const deps: BrokerDeps = { store, catalog: shippedCatalog(), memory: () => memory, startSession, now: () => now };

  const remote = {
    secret: "", discover: true, webhook: true, methodMissing: false, status: 200, truncated: false, grantMins: 60,
    current: { threadId: "thread-1", activeRunId: "r1" as string | null, latestRunId: "r1", status: "running" },
  };
  const read = vi.fn(async () => ({ isError: false, result: { thread: remote.current, items: [{ text: "fixture-private-t3-message" }] } }));
  const request = (body: object, options: { secret?: string; age?: number; tamper?: boolean; sub?: string } = {}) => {
    const raw = JSON.stringify(body);
    const timestamp = Math.floor(now.getTime() / 1000) - (options.age ?? 0);
    const message = "eventId" in body ? String(body.eventId) : `msg_${randomBytes(8).toString("hex")}`;
    const mac = createHmac("sha256", Buffer.from(options.secret ?? remote.secret, "base64"))
      .update(`${message}.${timestamp}.${raw}`).digest("base64");
    return new Request(URL, {
      method: "POST",
      headers: {
        "webhook-id": message, "webhook-timestamp": String(timestamp),
        "webhook-signature": `v1,retired v1,${mac}`, "x-mcp-subscription-id": options.sub ?? "sub_1",
      },
      body: options.tamper ? raw + " " : raw,
    });
  };
  const receive = (body: object, options?: Parameters<typeof request>[1]) => receiveT3Event(request(body, options), "desk", store, now.getTime());
  const rpc: { method: string; cursor?: string; threadIds?: string[] }[] = [];
  const send: typeof fetch = async (url, init) => {
    expect(String(url)).toBe(machine.mcpUrl);
    expect(init?.redirect).toBe("error");
    const headers = new Headers(init?.headers);
    const { method, params } = JSON.parse(String(init?.body));
    expect(headers.get("authorization")).toBe("Bearer fake-token");
    expect(headers.get("mcp-protocol-version")).toBe("2026-07-28");
    expect(headers.get("mcp-method")).toBe(method);
    expect(headers.get("mcp-name")).toBe(params.name ?? null);
    expect(params._meta["io.modelcontextprotocol/clientCapabilities"].extensions).toEqual({ [extension]: {} });
    rpc.push({ method, cursor: params.cursor, threadIds: params.arguments?.threadIds });
    if (remote.status !== 200) return new Response(null, { status: remote.status });
    if (remote.methodMissing) return Response.json({ jsonrpc: "2.0", id: 1, error: { code: -32601, message: "Method not found" } });
    const answer = (result: unknown) => Response.json({ jsonrpc: "2.0", id: 1, result });
    if (method === "server/discover") return answer({ capabilities: { extensions: remote.discover ? { [extension]: {} } : {} } });
    if (method === "events/list") return answer({ events: [{ name: EVENT, delivery: remote.webhook ? ["webhook", "poll"] : ["poll"] }] });
    expect(params.name).toBe(EVENT);
    expect(params.delivery.url).toBe(URL);
    if (method === "events/unsubscribe") return answer({});
    if (method !== "events/subscribe") throw new Error("unexpected method");
    expect(params.delivery.mode).toBe("webhook");
    expect(params.ttlMs).toBe(3_600_000);
    expect(params.delivery.secret).toMatch(/^whsec_/);
    remote.secret = params.delivery.secret.slice("whsec_".length);
    expect(Buffer.from(remote.secret, "base64")).toHaveLength(32);
    const verification = await receive({ type: "verification", challenge: "verify-this" });
    expect(verification.status).toBe(200);
    expect(await verification.json()).toEqual({ challenge: "verify-this" });
    return answer({
      id: "sub_1", refreshBefore: new Date(now.getTime() + remote.grantMins * MINUTE).toISOString(),
      cursor: params.cursor ?? "initial", truncated: remote.truncated,
    });
  };
  const tick = (override?: Partial<BrokerDeps>) => syncT3Events({ ...deps, ...override }, send, read);
  const lease = async () => (await store.get<Lease>(leaseKey("desk")))?.value;
  const advance = (minutes: number) => now.setTime(now.getTime() + minutes * MINUTE);
  const finish = (runId = "r1") => {
    remote.current = { ...remote.current, latestRunId: runId, activeRunId: null, status: "completed" };
  };
  return { dir, store, machine, tick, now, advance, finish, lease, rpc, read, receive, remote, calls, deps };
}

describe("T3 Events signed webhooks", () => {
  it("treats pre-upgrade item_update links without matching launch metadata as references only", async () => {
    const t = await setup();
    const item = (await getItem(t.store, "itm_1"))!;
    const link = { machine: "desk", threadId: "thread-1", environmentId: "env-1", link: "t3-thread://v2/env-1/thread-1" };
    const old = { ...item, followUpAt: t.now.toISOString(), threads: [
      link, { ...link, threadId: "mismatch", runtimeMode: "full-access", supervised: true },
    ] };
    await t.store.put("items/itm_1", old);
    t.finish();
    await t.tick();
    await runFollowUps(t.deps);
    expect(t.rpc).toEqual([]);
    expect(t.read).not.toHaveBeenCalled();
    expect(t.calls).toEqual([]);
    expect(summarizeItem(old).threads.every((thread) => thread.referenceOnly)).toBe(true);
    await composeDigest(t.deps, "UTC");
    expect(t.calls[0]?.message).toMatch(/"referenceOnly":\s*true/);
  });

  it("does not subscribe to reference links or ask a model to read a pending legacy request", async () => {
    const t = await setup();
    await updateItem(t.store, "itm_1", { addThread: { machine: "desk", environmentId: "env-1", threadId: "ref", referenceOnly: true } });
    t.finish();
    const pending = { ...t.remote.current, pendingRequestCount: 1 };
    t.read.mockResolvedValue({ isError: false, result: { thread: pending, items: [{ text: "sensitive prompt" }] } });
    await t.tick();
    expect(t.rpc.at(-1)?.threadIds).toEqual(["thread-1"]);
    expect((await t.receive(event("r1", "ref"))).status).toBe(410);
    expect(t.calls).toEqual([]);
  });

  it("uses a signed completion for a confirmed Deputy run once, without starting a model session", async () => {
    const t = await setup();
    const machine = { ...t.machine, expiresAt: new Date(Date.now() + 86_400_000).toISOString() };
    await saveMachine(t.store, machine);
    const thread = { machine: "desk", environmentId: "env-1", threadId: "thread-1", ...legacyMode };
    await updateItem(t.store, "itm_1", { addThread: thread, launch: { ...thread, runId: "r1", connection: connectionId(machine) } });
    const callTool = vi.fn(async () => ({ structuredContent: {
      thread: { ...t.remote.current, runtimeMode: thread.runtimeMode, pendingRequestCount: 0 }, items: [],
    } }));
    withToken.mockImplementation((_url, _token, run) => run({ callTool }));
    await t.tick();
    expect(callTool).toHaveBeenCalledTimes(1);
    t.finish();
    await t.receive(event("other"));
    await t.tick();
    expect(callTool).toHaveBeenCalledTimes(1);
    await t.receive(event());
    await t.receive(event());
    await t.tick();
    await t.tick();
    expect(callTool).toHaveBeenCalledTimes(2);
    expect(callTool).toHaveBeenCalledWith(
      { name: "t3_thread_read", arguments: expect.objectContaining({ threadId: thread.threadId, view: "activity" }) },
      undefined, { signal: expect.any(AbortSignal) },
    );
    expect((await getItem(t.store, "itm_1"))?.history.at(-1)?.note).toMatch(/ready for review/i);
    expect(t.calls).toEqual([]);
    expect(t.read).not.toHaveBeenCalled();
    expect(await t.lease()).toBeUndefined();
  });

  it("subscribes only to tracked direct threads, persists a sealed key and resumes with the cursor before the granted expiry", async () => {
    const t = await setup();
    t.remote.grantMins = 10;
    await updateItem(t.store, "itm_1", { addThread: { machine: "desk", threadId: "linked", environmentId: "remote", ...legacyMode } });
    expect(await t.tick()).toEqual({ sent: 0, failed: 0 });
    expect(t.rpc.map((call) => call.method)).toEqual(["server/discover", "events/list", "events/subscribe"]);
    expect(t.rpc[2]).toMatchObject({ cursor: null, threadIds: ["thread-1"] });
    expect(JSON.stringify(await t.lease())).not.toContain(t.remote.secret);
    expect((await t.lease())?.secretEnc).toMatch(/^v1\./);
    expect(t.read).toHaveBeenCalledTimes(1); // check for a run that ended before subscribing
    t.advance(6);
    await t.tick();
    expect(t.rpc).toHaveLength(3);
    expect((await t.receive(event())).status).toBe(204);
    t.advance(1);
    expect(await t.tick({ store: fileStore(t.dir) })).toEqual({ sent: 0, failed: 0 });
    expect(t.rpc.at(-1)).toMatchObject({ method: "events/subscribe", cursor: "cursor-r1" });
    expect(t.calls).toEqual([]);
  });

  it("rejects tampering, unsigned challenges, wrong subscriptions, stale timestamps, unrelated threads and oversized messages", async () => {
    const t = await setup();
    await t.tick();
    expect((await t.receive(event(), { tamper: true })).status).toBe(401);
    expect((await t.receive({ type: "verification", challenge: "do-not-echo" }, { secret: "not-signed" })).status).toBe(401);
    expect((await t.receive(event(), { sub: "wrong-sub" })).status).toBe(410);
    expect((await t.receive(event(), { age: 301 })).status).toBe(401);
    expect((await t.receive(event(), { age: -301 })).status).toBe(401);
    expect((await t.receive(event("r1", "untracked"))).status).toBe(410);
    expect((await t.receive({ ...event(), name: "thread.needs_input" })).status).toBe(400);
    expect((await t.receive({ large: "x".repeat(262145) })).status).toBe(413);
    expect((await t.lease())?.pending).toEqual([]);
  });

  it("treats a signed occurrence only as a wake-up and deduplicates through restart, retry and refresh", async () => {
    const t = await setup();
    await t.tick();
    t.finish();
    expect((await t.receive(event())).status).toBe(204);
    expect((await t.receive(event())).status).toBe(204);
    expect((await t.lease())?.pending).toHaveLength(1);
    expect(await t.tick({ store: fileStore(t.dir) })).toEqual({ sent: 1, failed: 0 });
    expect(t.read).toHaveBeenLastCalledWith(expect.anything(), "desk", "t3_thread_read", expect.objectContaining({ threadId: "thread-1" }));
    expect(t.calls[0]).toMatchObject({ address: "item:itm_1", idempotencyKey: expect.stringMatching(/^t3-settled:/) });
    expect(t.calls[0]!.message).toContain("thread.run_settled");
    expect(t.calls[0]!.message).not.toContain("fixture-private-t3-");
    expect((await getItem(t.store, "itm_1"))?.status).toEqual("dispatched");
    t.advance(21);
    await t.receive(event());
    expect((await t.lease())?.pending).toEqual([]);
    await t.receive({ ...event(), eventId: "another-delivery-of-r1" });
    await t.tick();
    expect(t.calls).toHaveLength(1);
    t.finish("r2");
    await t.receive(event("r2"));
    expect(await t.tick()).toMatchObject({ sent: 1 });
    expect(t.calls[0]!.idempotencyKey).not.toBe(t.calls[1]!.idempotencyKey);
  });

  it("ignores a stale run, an unrelated thread and an active current run", async () => {
    const t = await setup();
    await t.tick();
    await t.receive(event());
    await t.tick();
    t.finish("newer");
    await t.receive(event("earlier"));
    await t.tick();
    t.remote.current.threadId = "other";
    await t.receive(event("newer"));
    await t.tick();
    expect(t.calls).toEqual([]);
  });

  it("keeps a failed check and send queued, reusing the same idempotency key after a lost reply", async () => {
    const t = await setup();
    await t.tick();
    t.finish();
    await t.receive(event());
    t.read.mockRejectedValueOnce(new Error("offline"));
    expect(await t.tick()).toEqual({ sent: 0, failed: 1 });
    expect((await t.lease())?.pending).toHaveLength(1);
    await t.tick({ startSession: async (...args) => { await t.deps.startSession(...args); throw new Error("lost reply"); } });
    expect((await t.lease())?.pending).toHaveLength(1);
    await t.tick();
    expect(t.calls[0]!.idempotencyKey).toBe(t.calls[1]!.idempotencyKey);
    expect((await getItem(t.store, "itm_1"))?.sessionId).toBe("ses_1");
    expect((await t.lease())?.pending).toEqual([]);
  });

  it("rotates ten failed reads behind the eleventh callback without losing the failed checks", async () => {
    const t = await setup();
    const missing = Array.from({ length: 10 }, (_, index) => `missing-${index}`);
    for (const threadId of missing) {
      await updateItem(t.store, "itm_1", { addThread: { machine: "desk", environmentId: "env-1", threadId, ...legacyMode } });
    }
    await t.tick();
    await t.tick();
    for (const threadId of missing) expect((await t.receive(event("r1", threadId))).status).toBe(204);
    t.finish();
    expect((await t.receive(event())).status).toBe(204);
    for (let index = 0; index < 10; index++) t.read.mockRejectedValueOnce(new Error("unavailable"));
    expect(await t.tick()).toEqual({ sent: 0, failed: 10 });
    expect((await t.lease())?.pending[0]?.threadId).toBe("thread-1");
    t.read.mockResolvedValueOnce({ isError: false, result: { thread: t.remote.current, items: [] } });
    t.read.mockRejectedValue(new Error("unavailable"));
    expect(await t.tick()).toEqual({ sent: 1, failed: 9 });
    expect((await t.lease())?.pending).toHaveLength(10);
  });

  it("preserves the newest callback if the previous check fails while another arrives", async () => {
    const t = await setup();
    await t.tick();
    await t.receive(event());
    t.read.mockImplementationOnce(async () => {
      await t.receive(event("r2"));
      throw new Error("offline");
    });
    expect(await t.tick()).toEqual({ sent: 0, failed: 1 });
    expect((await t.lease())?.pending).toMatchObject([{ threadId: "thread-1", runId: "r2", eventId: "event-thread-1-r2" }]);
  });

  it("does not replace a pending new completion with a late delivery of an earlier run", async () => {
    const t = await setup();
    await t.tick();
    t.finish("r2");
    await t.receive(event("r2"));
    await t.receive({ ...event(), timestamp: "2026-12-19T09:59:00Z" });
    expect((await t.lease())?.pending).toMatchObject([{ threadId: "thread-1", runId: "r2" }]);
    expect(await t.tick()).toEqual({ sent: 1, failed: 0 });
  });

  it("independently checks state for fast completions, gaps, terminated leases and expired leases", async () => {
    const t = await setup();
    t.finish();
    expect(await t.tick()).toMatchObject({ sent: 1 });
    t.finish("r2");
    expect((await t.receive({ type: "gap", cursor: "fresh" })).status).toBe(204);
    expect(await t.tick()).toMatchObject({ sent: 1 });
    t.finish("r3");
    await t.receive({ type: "terminated", error: { code: -32024 } });
    expect(await t.tick()).toMatchObject({ sent: 1 });
    t.advance(61);
    t.finish("r4");
    expect(await t.tick()).toMatchObject({ sent: 1 });
    t.advance(21);
    t.finish("r5");
    t.remote.truncated = true;
    expect(await t.tick()).toMatchObject({ sent: 1 });
  });

  it("unsubscribes when the tracked work closes, and rejects events left over from an old lease", async () => {
    const t = await setup();
    await t.tick();
    await t.receive(event());
    await updateItem(t.store, "itm_1", { status: "done" });
    expect(await t.tick()).toEqual({ sent: 0, failed: 0 });
    expect(t.rpc.at(-1)?.method).toBe("events/unsubscribe");
    expect(await t.lease()).toBeUndefined();
    expect((await t.receive(event())).status).toBe(410);
  });

  it("drops queued events after machine replacement and removes leases for forgotten machines", async () => {
    const t = await setup();
    await t.tick();
    t.finish();
    await t.receive(event());
    await saveMachine(t.store, { ...t.machine, tokenEnc: sealToken("desk", "new-token"), environmentId: "new-host" });
    expect((await t.receive(event())).status).toBe(410);
    await t.tick();
    expect(await t.lease()).toBeUndefined();
    expect(t.calls).toHaveLength(0);
    await saveMachine(t.store, t.machine);
    await t.tick();
    await forgetMachine(t.store, "desk");
    await t.tick();
    expect(await t.lease()).toBeUndefined();
    expect((await t.receive(event())).status).toBe(410);
  });

  it("does not send a wake-up if the machine changes while the verification request runs", async () => {
    const t = await setup();
    await t.tick();
    await t.receive(event());
    t.finish();
    t.read.mockImplementationOnce(async () => {
      await saveMachine(t.store, { ...t.machine, tokenEnc: sealToken("desk", "replacement") });
      return { isError: false, result: { thread: t.remote.current, items: [] } };
    });
    expect(await t.tick()).toEqual({ sent: 0, failed: 0 });
  });

  it("does not activate on an unsupported machine or send requests while explicitly disabled", async () => {
    for (const mode of ["discover", "webhook"] as const) {
      const t = await setup();
      t.remote[mode] = false;
      expect(await t.tick()).toEqual({ sent: 0, failed: 0 });
      t.advance(30);
      await t.tick();
      expect(t.rpc.map((r) => r.method)).toEqual(mode === "discover" ? ["server/discover"] : ["server/discover", "events/list"]);
      expect(t.read).not.toHaveBeenCalled();
    }
    const t = await setup();
    vi.stubEnv("DEPUTY_T3_EVENTS", "false");
    expect(await t.tick()).toEqual({ sent: 0, failed: 0 });
    expect(t.rpc).toEqual([]);
  });

  it("backs off for six hours after a JSON-RPC method-not-found reply without a result", async () => {
    const t = await setup();
    t.remote.methodMissing = true;
    expect(await t.tick()).toEqual({ sent: 0, failed: 0 });
    t.advance(359);
    await t.tick();
    expect(t.rpc).toHaveLength(1);
    t.advance(1);
    await t.tick();
    expect(t.rpc).toHaveLength(2);
  });

  it("marks a rejected machine for reapproval and backs off after a failed renewal", async () => {
    const t = await setup();
    await t.tick();
    t.remote.status = 503;
    t.advance(21);
    expect(await t.tick()).toEqual({ sent: 0, failed: 1 });
    const calls = t.rpc.length;
    expect(await t.tick()).toEqual({ sent: 0, failed: 0 });
    expect(t.rpc).toHaveLength(calls);
    t.remote.status = 401;
    t.advance(2);
    await t.tick();
    expect((await getMachine(t.store, "desk"))?.status).toBe("needs_reauth");
    expect((await t.receive(event())).status).toBe(410);
  });
});
