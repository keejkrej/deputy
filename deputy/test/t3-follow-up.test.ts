import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { runFollowUps } from "../agent/lib/broker/broker";
import { createItem, getItem, listItems, summarizeItem, updateItem } from "../agent/lib/items";
import { configuredOwnerScope } from "../agent/lib/owner-scope";
import { sqliteStore, type Store } from "../agent/lib/store";
import { accountLabel } from "../agent/lib/t3/account";
import { dispatchAccountPrompt, launchAccountTask, readAccountPromptResult } from "../agent/lib/t3/account-dispatch";
import { callAccountTool } from "../agent/lib/t3/account-tools";
import { syncT3Events } from "../agent/lib/t3/event-sync";
import { checkT3Runs, continueT3Run } from "../agent/lib/t3/follow-up";
import { loadDashboard } from "../apps/web/lib/dashboard";
import { diagnosticRows } from "./diagnostic-rows";
import { memory, recordingStarter, shippedCatalog } from "./helpers";

const rpc = vi.hoisted(() => ({
  accountRequest: vi.fn(), resolveAccountDevice: vi.fn(), resolveMcpTarget: vi.fn(),
  withHost: vi.fn(), hostAccess: vi.fn(), callTool: vi.fn(),
}));
vi.mock("../agent/lib/t3/account", async (original) => ({
  ...await original<typeof import("../agent/lib/t3/account")>(),
  accountRequest: rpc.accountRequest, resolveAccountDevice: rpc.resolveAccountDevice,
}));
vi.mock("../agent/lib/t3/account-grant", () => ({ withHost: rpc.withHost, hostAccess: rpc.hostAccess }));
vi.mock("../agent/lib/t3/account-socket", () => ({ resolveMcpTarget: rpc.resolveMcpTarget }));

const target = { accountId: "owner", environmentId: "env", linkedAt: "2026-01-02T03:04:05Z" };
const grantId = randomUUID();
const host = { ...target, id: "env", access: "approved", runtimeMode: "full-access", grantId };
const machine = accountLabel(target);
const threadId = "mcp:launch:" + "a".repeat(64);
const link = "t3-thread://v2/env/" + threadId;
const runtimeMode = "full-access";
const runId = "run-one";
const untrusted = "sensitive-host-payload";
const minute = 60_000;
let folder: string;
let store: ReturnType<typeof sqliteStore>;
let now: Date;
const tick = (minutes = 0) => {
  now = new Date(now.getTime() + minutes * minute);
  return checkT3Runs(store, now);
};
const start = () => dispatchAccountPrompt(store, {
  ...target, runtimeMode, grantId, prompt: "Check tests", projectId: "project", requestId: randomUUID(),
});
const page = (overrides = {}, items: unknown[] = []) => ({
  structuredContent: {
    thread: { threadId, latestRunId: runId, activeRunId: runId, pendingRequestCount: 0, runtimeMode,
      status: "running", title: untrusted, ...overrides },
    items, extra: untrusted,
  },
});
const card = (type: string, patch = {}) => ({
  type, itemId: "private-" + untrusted, status: "waiting", sourceThreadId: threadId, runId,
  text: untrusted, title: untrusted, commandInput: untrusted, commandOutput: untrusted, ...patch,
});

beforeEach(() => {
  vi.resetAllMocks();
  vi.stubEnv("SLACK_BOT_TOKEN", undefined);
  folder = mkdtempSync(join(tmpdir(), "deputy-run-"));
  store = sqliteStore(folder);
  now = new Date();
  rpc.accountRequest.mockImplementation((op, input) => {
    if (op === "status") return { state: "signedIn", accountId: target.accountId, hosts: [host] };
    if (op === "projects") return { projects: [{ id: "project", ready: true }], scratch: true };
    if (op === "launch" || op === "send") return {
      threadId, status: "running", runtimeMode: input.runtimeMode, runId: op === "launch" ? runId : "next",
    };
    throw new Error("Unexpected operation");
  });
  rpc.resolveAccountDevice.mockResolvedValue({ target, host });
  rpc.resolveMcpTarget.mockResolvedValue({ ...target, mcpUrl: "https://not-a-real-host.example/mcp" });
  rpc.withHost.mockImplementation((_store, _target, fn) => fn({ callTool: rpc.callTool }, grantId, "approval-required"));
  rpc.hostAccess.mockResolvedValue(host);
  rpc.callTool.mockResolvedValue(page());
});
afterEach(() => {
  store.close();
  rmSync(folder, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

describe("Deputy-launched T3 runs", () => {
  it("reports a verified pause, failed observation and stop without the host's card or run identifiers", async () => {
    vi.stubEnv("DEPUTY_RAILWAY_CLIENT_ID", "client");
    vi.stubEnv("DEPUTY_OWNER_RAILWAY_USER_ID", "owner");
    vi.stubEnv("DEPUTY_SESSION_SECRET", "s".repeat(32));
    const { itemId } = await start();
    const rows = diagnosticRows();
    rpc.callTool.mockResolvedValueOnce(page({}, [card("secret_request")]))
      .mockRejectedValueOnce(new Error(untrusted))
      .mockResolvedValueOnce(page({ status: "interrupted", activeRunId: null }));
    await tick(1);
    await tick(10);
    expect((await getItem(store, itemId))?.status).toBe("waiting_owner");
    await tick(10);
    expect((await getItem(store, itemId))?.status).toBe("stuck");
    expect(rows).toMatchObject([
      { event: "t3.observed", status: "secret", failures: 0 },
      { event: "t3.observed", status: "unavailable", failures: 1 },
      { event: "t3.observed", status: "stopped", failures: 0 },
    ]);
    expect(rows[0].run).toMatch(/^r-[0-9a-f]{12}$/);
    expect(new Set(rows.map((row) => row.run)).size).toBe(1);
    for (const value of [grantId, threadId, runId, itemId, machine, untrusted]) expect(JSON.stringify(rows)).not.toContain(value);
  });

  it.each([["secret_request", "request_secret"], ["approval_request", "pending approval"]])(
    "keeps the first %s visible when a second run launches and both states stay unchanged",
    async (type, phrase) => {
      vi.stubEnv("SLACK_TEAM_ID", "T1234567");
      vi.stubEnv("SLACK_OWNER_USER_ID", "U1234567");
      vi.stubEnv("SLACK_BOT_TOKEN", "xoxb-fake-for-tests");
      const { itemId } = await start();
      rpc.callTool.mockImplementation(({ arguments: args }) => args.threadId === threadId ? page({}, [card(type)]) :
        page({ threadId: "other", latestRunId: "run-two", activeRunId: "run-two" }));
      await tick(1);
      const notice = (await getItem(store, itemId))?.slack;
      expect(notice?.state).toBe("pending");
      rpc.accountRequest.mockResolvedValueOnce({ projects: [{ id: "project", ready: true }], scratch: true })
        .mockResolvedValueOnce({ threadId: "other", runtimeMode, runId: "run-two", status: "running" });
      await launchAccountTask(store, { itemId, machine, projectId: "project", title: "Other", message: "Other", runtimeMode }, grantId);
      const second = (await getItem(store, itemId))!;
      expect(second.status).toBe("waiting_owner");
      expect(second.slack).toEqual(notice);
      expect(second.t3Runs).toHaveLength(2);
      expect(second.history.at(-1)?.note).toContain(phrase);
      expect((await loadDashboard(store, now)).items[0]).toMatchObject({
        statusLabel: "Needs your input", note: expect.stringContaining("Thread 1"),
        threads: [expect.objectContaining({ link }), expect.objectContaining({ link: "t3-thread://v2/env/other" })],
      });
      await tick(2);
      const same = (await getItem(store, itemId))!;
      expect(same.history).toEqual(second.history);
      expect(same.slack).toEqual(notice);
    },
  );

  it("keeps a native secret card in T3, deduplicates across restarts and follows the original run to review", async () => {
    const { itemId } = await start();
    rpc.callTool.mockResolvedValue(page({}, [card("secret_request")]));
    await tick(1);
    expect(rpc.resolveAccountDevice).toHaveBeenCalledWith(machine, "env", expect.anything());
    expect(rpc.withHost.mock.calls[0][4]).toEqual({ grantId, runtimeMode: "approval-required" });
    expect(rpc.callTool.mock.calls[0][0]).toEqual({ name: "t3_thread_read", arguments: {
      threadId, view: "activity", runLimit: 1, limit: 12, maxCharsPerItem: 1,
    } });
    const waiting = (await getItem(store, itemId))!;
    expect(waiting.status).toBe("waiting_owner");
    const dashboard = await loadDashboard(store, now);
    expect(dashboard.items[0]).toMatchObject({
      statusLabel: "Needs your input", note: expect.stringMatching(/request_secret/),
      threads: [expect.objectContaining({ link, label: "Open in T3 Code" })],
    });
    expect(JSON.stringify([dashboard, summarizeItem(waiting)])).not.toContain(grantId);
    expect(JSON.stringify([dashboard, waiting])).not.toContain(untrusted);
    store.close();
    store = sqliteStore(folder);
    await tick();
    expect(rpc.callTool).toHaveBeenCalledTimes(1);
    await tick(10);
    expect((await getItem(store, itemId))?.history).toEqual(waiting.history);
    rpc.callTool.mockResolvedValue(page({}, [card("secret_request", { status: "completed" })]));
    await tick(10);
    expect((await getItem(store, itemId))?.status).toBe("dispatched");
    rpc.callTool.mockResolvedValue(page({ status: "completed", activeRunId: null }, [card("assistant_message", { status: "completed" })]));
    await tick(10);
    const result = (await getItem(store, itemId))!;
    expect(result.status).toBe("waiting_owner");
    expect(result.history.at(-1)?.note).toMatch(/review/i);
    expect((await loadDashboard(store, now)).items[0].statusLabel).toBe("Ready for review");
    await tick(240);
    expect(rpc.callTool).toHaveBeenCalledTimes(4);
    expect(JSON.stringify(result)).not.toContain(untrusted);
    expect(rpc.accountRequest.mock.calls.map(([op]) => op)).toEqual(["status", "projects", "launch"]);
  });

  it.each([
    [{ status: "waiting", pendingRequestCount: 1 }, [card("approval_request")], "waiting_owner", /approval/i],
    [{ pendingQuestionRequestIds: [untrusted], pendingRequestCount: 1 }, [], "waiting_owner", /question/i],
    [{ status: "waiting", blockedOnThreadWait: true }, [], "dispatched", /supervised|Full access/i],
    [{ status: "failed", activeRunId: null }, [], "stuck", /failed/i],
    [{ status: "cancelled", activeRunId: null }, [], "stuck", /stopped|cancelled/i],
    [{ status: "interrupted", activeRunId: null }, [], "stuck", /stopped|interrupted/i],
    [{ status: "completed", activeRunId: null, pendingRequestCount: 1 }, [], "waiting_owner", /input/i],
  ] as const)("handles status %j without treating an input pause as completion", async (status, items, expected, note) => {
    const { itemId } = await start();
    rpc.callTool.mockResolvedValue(page(status, [...items]));
    await tick(1);
    const item = (await getItem(store, itemId))!;
    expect(item.status).toBe(expected);
    expect(item.history.at(-1)?.note).toMatch(note);
    expect(JSON.stringify(item)).not.toContain(untrusted);
  });

  it("does not adopt arbitrary item links, other runs or another thread's card", async () => {
    const id = "itm_untrusted";
    await createItem(store, { id, title: "Test", trigger: "t3-connect", eventIds: [], notify: "once", status: "dispatched" });
    await updateItem(store, id, { addThread: { machine, threadId, environmentId: "env", link, runtimeMode, supervised: false } });
    await tick(1);
    expect(rpc.resolveAccountDevice).not.toHaveBeenCalled();
    const { itemId } = await start();
    rpc.callTool.mockResolvedValue(page({}, [card("secret_request", { sourceThreadId: "elsewhere" }), card("secret_request", { runId: "other" })]));
    await tick(1);
    expect((await getItem(store, itemId))?.status).toBe("dispatched");
    rpc.callTool.mockResolvedValue(page({ latestRunId: "other", activeRunId: null, status: "completed" }));
    await tick(10);
    const item = (await getItem(store, itemId))!;
    expect(item.history.at(-1)?.note).not.toMatch(/result ready|request_secret/i);
    expect((await getItem(store, id))?.status).toBe("dispatched");
  });

  it("checks confirmed agent launches without model nudges and follows only an approved same-thread send", async () => {
    const task = { machine, projectId: "project", title: "Agent", message: "Run tests", runtimeMode };
    const { itemId } = await launchAccountTask(store, task, grantId);
    const starter = recordingStarter();
    const deps = { store, now: () => new Date(now.getTime() + 180 * minute), startSession: starter.startSession,
      catalog: shippedCatalog(), memory: () => memory };
    await runFollowUps(deps);
    expect(starter.calls).toEqual([]);
    rpc.callTool.mockResolvedValue(page({ status: "failed", activeRunId: null }));
    await tick(1);
    expect((await getItem(store, itemId))?.status).toBe("stuck");
    await callAccountTool(store, machine, "t3_thread_send", { threadId, message: "Carry on", runtimeMode }, {
      sendId: "approved", grantId, expected: { latestRunId: runId, projectId: "project", providerInstanceId: "p", model: "m" },
    });
    rpc.callTool.mockResolvedValue(page({ latestRunId: "next", activeRunId: "next" }));
    await tick(10);
    expect((await getItem(store, itemId))?.status).toBe("dispatched");
    expect(rpc.callTool).toHaveBeenCalledTimes(2);
    await updateItem(store, itemId, { status: "done" });
    await tick(20);
    expect(rpc.callTool).toHaveBeenCalledTimes(2);
  });

  it.each([false, true])("monitors an approved send without an open predecessor (closed=%s)", async (closed) => {
    vi.stubEnv("PUBLIC_BASE_URL", "https://deputy.example");
    vi.stubEnv("DEPUTY_OWNER_TOKEN", "test-token".repeat(4));
    const original = closed ? await start() : null;
    if (original) await updateItem(store, original.itemId, { status: "done" });
    const result = await callAccountTool(store, machine, "t3_thread_send", { threadId, message: untrusted, runtimeMode }, {
      sendId: "approve-one", grantId, expected: { latestRunId: runId, projectId: "project", providerInstanceId: "p", model: "m" },
    });
    if (!("itemId" in result)) throw new Error("Missing follow-up item");
    const item = (await getItem(store, result.itemId))!;
    expect(item.id).not.toBe(original?.itemId);
    expect(item.ownerScope).toBe(configuredOwnerScope());
    expect(item.ownerScope).toBeDefined();
    expect(item).toMatchObject({
      status: "dispatched", threads: [{ machine, environmentId: "env", threadId, link, runtimeMode, supervised: false }],
      t3Runs: [{ machine, environmentId: "env", threadId, runId: "next", runtimeMode, grantId, state: "running" }],
    });
    expect(JSON.stringify(item)).not.toContain(untrusted);
    rpc.callTool.mockResolvedValue(page({ latestRunId: "next", activeRunId: "next" }, [card("secret_request", { runId: "next" })]));
    await tick(1);
    const waiting = (await getItem(store, result.itemId))!;
    expect(waiting.status).toBe("waiting_owner");
    expect(waiting.history.at(-1)?.note).toContain("request_secret");
    expect(JSON.stringify(waiting)).not.toContain(untrusted);
    if (original) expect((await getItem(store, original.itemId))?.status).toBe("done");
    expect(rpc.callTool).toHaveBeenCalledTimes(1);
  });

  it("atomically persists a new tracked run across lost acknowledgement, restart and replay", async () => {
    const run = { machine, environmentId: "env", threadId, runId: "next", runtimeMode, grantId };
    const interrupted: Store = {
      ...store,
      async put(key, value, options) {
        await store.put(key, value, options);
        throw new Error("Lost acknowledgement");
      },
    };
    await expect(continueT3Run(interrupted, run, runId)).rejects.toThrow("Lost acknowledgement");
    store.close();
    store = sqliteStore(folder);
    const items = await listItems(store);
    expect(items).toMatchObject([{ threads: [{ threadId, link }], t3Runs: [run] }]);
    const itemId = items[0].id;
    expect(await continueT3Run(store, run, runId)).toBe(itemId);
    await updateItem(store, itemId, { status: "dropped" });
    expect(await continueT3Run(store, run, runId)).toBe(itemId);
    expect(await listItems(store)).toMatchObject([{ id: itemId, status: "dropped" }]);
  });

  it("uses the schedule for existing dashboard receipts without a manual machine or any model call", async () => {
    const { itemId } = await start();
    const item = (await getItem(store, itemId))!;
    await store.put("items/" + itemId, { ...item, t3Runs: undefined });
    const starter = recordingStarter();
    rpc.callTool.mockResolvedValue(page({ pendingRequestCount: 1 }));
    await syncT3Events({ store, now: () => now, startSession: starter.startSession, catalog: shippedCatalog(), memory: () => memory });
    expect(starter.calls).toHaveLength(0);
    expect((await getItem(store, itemId))?.status).toBe("waiting_owner");
    rpc.accountRequest.mockResolvedValueOnce({
      thread: { threadId, latestRunId: runId, runtimeMode, status: "running", waitingForInput: true },
      items: [{ type: "assistant", runId, text: untrusted }], hasMore: false,
    });
    expect(await readAccountPromptResult(store, { ...target, itemId })).toMatchObject({ waitingForInput: true, text: null });
  });

  it("backs off opaque failures, never leaks their details and recovers without retrying a launch", async () => {
    const { itemId } = await start();
    rpc.withHost.mockRejectedValue(new Error(untrusted));
    await tick(1);
    await tick(1);
    expect(rpc.withHost).toHaveBeenCalledTimes(1);
    await tick(1);
    await tick(4);
    const stuck = (await getItem(store, itemId))!;
    expect(stuck.status).toBe("stuck");
    expect(JSON.stringify(stuck)).not.toContain(untrusted);
    rpc.withHost.mockImplementation((_store, _target, fn) => fn({ callTool: rpc.callTool }, grantId));
    await tick(8);
    expect((await getItem(store, itemId))?.status).toBe("dispatched");
    expect(rpc.accountRequest.mock.calls.filter(([op]) => op === "launch")).toHaveLength(1);
  });

  it("drops in-flight checks after closure or grant replacement", async () => {
    const { itemId } = await start();
    rpc.hostAccess.mockResolvedValueOnce({ ...host, grantId: randomUUID() });
    rpc.callTool.mockResolvedValue(page({ status: "completed", activeRunId: null }));
    await tick(1);
    expect((await getItem(store, itemId))?.status).toBe("dispatched");
    rpc.callTool.mockImplementationOnce(async () => {
      await updateItem(store, itemId, { status: "dropped" });
      return page({}, [card("secret_request")]);
    });
    await tick(3);
    expect((await getItem(store, itemId))?.status).toBe("dropped");
  });

  it("coalesces overlapping checks into one private notice and never enqueues activity content", async () => {
    vi.stubEnv("SLACK_TEAM_ID", "T1234567");
    vi.stubEnv("SLACK_OWNER_USER_ID", "U1234567");
    vi.stubEnv("SLACK_BOT_TOKEN", "xoxb-fake-for-tests");
    const { itemId } = await start();
    rpc.callTool.mockResolvedValue(page({}, [card("secret_request")]));
    await Promise.all([tick(1), tick()]);
    const waiting = (await getItem(store, itemId))!;
    expect(waiting.history.filter(({ note }) => note.includes("request_secret"))).toHaveLength(1);
    expect(waiting.slack).toMatchObject({ state: "pending", attempts: 0 });
    await tick(5);
    const current = (await getItem(store, itemId))!;
    expect(current.slack).toEqual(waiting.slack);
    expect(JSON.stringify(current)).not.toContain(untrusted);
    expect(await store.list("queue/")).toEqual([]);
  });
});
