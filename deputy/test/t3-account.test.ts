import { randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";

import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { followUpsDue } from "../agent/lib/broker/broker";
import { getItem, listItems, summarizeItem, updateItem } from "../agent/lib/items";
import { getStore, sqliteStore, type Store } from "../agent/lib/store";
import { accountLabel, accountRequest, accountSummaries } from "../agent/lib/t3/account";
import {
  ACCOUNT_HISTORY_RESET, AccountError, SCRATCH_PROJECT_ID, type AccountDevice, type AccountErrorCode, type AccountHost, type AccountOutput,
} from "../agent/lib/t3/account-contract";
import { dispatchAccountPrompt, readAccountPromptResult } from "../agent/lib/t3/account-dispatch";
import { resolveMcpTarget, socketRequest } from "../agent/lib/t3/account-socket";
import { ACCOUNT_LOOKUP_MS, DEVICE_OPERATION_MS, HOST_RPC_MS, HOST_SELECTION_MS, LAUNCH_LEASE_MS } from "../agent/lib/t3/account-timeouts";
import { callAccountTool } from "../agent/lib/t3/account-tools";
import type { launchInput } from "../agent/lib/t3/action-input";
import { callMachineTool } from "../agent/lib/t3/client";
import itemGet from "../agent/tools/item_get";
import machinesList from "../agent/tools/machines_list";
import t3Call from "../agent/tools/t3_call";
import t3Models from "../agent/tools/t3_models";
import t3Tools from "../agent/tools/t3_tools";
import { launchToolFor, threadLaunch } from "../agent/tools/thread_launch";
import threadRead from "../agent/tools/thread_read";
import threadsList from "../agent/tools/threads_list";
import threadWait from "../agent/tools/thread_wait";
import { diagnosticRows } from "./diagnostic-rows";
import { fakeSession, fakeToolContext } from "./helpers";
import { approveCall, pilotCall, pilotResponder } from "./pilot-helpers";

const unix = process.platform !== "win32";
const home = unix ? mkdtempSync("/tmp/deputy-dispatch-") : "";
const socketPath = join(home, "test.sock");
const target = { accountId: "OwnerID", environmentId: "TargetA", linkedAt: "2026-01-02T03:04:05.000Z" };
const mcpUrl = "https://prod-0123456789abcdef.t3coderelay.com/mcp";
const lookup = { accountId: target.accountId, environmentId: target.environmentId };
const machine = accountLabel(target);
const project = { id: "p:1", name: "App", ready: true };
const launch = { threadId: "mcp:launch:" + "f".repeat(64), runId: "run1", status: "running" };
const link = `t3-thread://v2/TargetA/${launch.threadId}`;
const input = () => ({ ...target, projectId: project.id, prompt: "Please review the app", requestId: randomUUID() });
const host = (patch: Partial<AccountHost> = {}): AccountHost =>
  ({ id: target.environmentId, name: "Desktop", linkedAt: target.linkedAt, online: null, access: "unknown", ...patch });

type Reply = { status?: number; body: unknown; drop?: boolean };
type Handler = (input: Record<string, unknown>) => Reply | Promise<Reply>;
let routes: Record<string, Handler>;
let calls: { op: string; args: Record<string, unknown> }[];
let socketCalls: string[];
let grantId: string;
const expected = { latestRunId: "before", projectId: project.id, providerInstanceId: "p", model: "m" };
let inspected: Record<string, unknown>;
const requests = (op: string) => calls.filter((c) => c.op === op).map((c) => c.args);

// Exercise the real discovery socket and application checks. The OAuth flow
// and host MCP operations have their own tests. Never call a real host here.
const grants = vi.hoisted(() => ({
  withHost: vi.fn(), hostAccess: vi.fn(), forgetAccountGrants: vi.fn(), pruneAccountGrants: vi.fn(),
}));
vi.mock("../agent/lib/t3/account-grant", () => grants);
vi.mock("../agent/lib/t3/account-mcp", async (original) => ({
  ...await original<typeof import("../agent/lib/t3/account-mcp")>(),
  createAccountMcpOperations: (withHost: (target: AccountDevice, run: () => Promise<unknown>) => Promise<unknown>) =>
    Object.fromEntries(["models", "projects", "launch", "send", "list", "read"].map((op) =>
      [op, (args: AccountDevice & Record<string, unknown>) => withHost(args, async () => {
        calls.push({ op, args });
        const reply = await routes[op](args);
        if (reply.drop) throw new Error("Lost response from " + mcpUrl);
        if (reply.status && reply.status >= 400) throw new AccountError((reply.body as { code: AccountErrorCode }).code);
        return reply.body;
      })],
    )),
}));

const server = createServer(async (req, res) => {
  const buffers: Buffer[] = [];
  for await (const chunk of req) buffers.push(chunk);
  const op = req.url!.slice(1);
  socketCalls.push(op);
  const args = JSON.parse(Buffer.concat(buffers).toString());
  calls.push({ op, args });
  const reply = await routes[op]?.(args) ?? { status: 400, body: { code: "unsupported" } };
  if (reply.drop) return res.destroy();
  res.writeHead(reply.status ?? 200, { "Content-Type": "application/json" });
  res.end(JSON.stringify(reply.body));
});
function run(tool: unknown, data: unknown, kind: Parameters<typeof fakeSession>[0] = "owner") {
  return (tool as { execute: (input: unknown, ctx: unknown) => Promise<unknown> }).execute(data, fakeToolContext(kind, "tool", data));
}

function useFullGrant() {
  inspected.runtimeMode = "full-access";
  grants.hostAccess.mockImplementation(() => ({ access: "approved", grantId, runtimeMode: "full-access" }));
  routes.launch = routes.send = ({ runtimeMode }) => ({ body: { ...launch, runtimeMode } });
  return { runtimeMode: "full-access" as const, grantId };
}

beforeAll(async () => {
  if (!unix) return;
  vi.stubEnv("DEPUTY_OWNER_TOKEN", "test-token".repeat(4));
  vi.stubEnv("PUBLIC_BASE_URL", "https://deputy.example");
  vi.stubEnv("DEPUTY_T3_SOCKET", socketPath);
  vi.stubEnv("DEPUTY_STORE", "file");
  vi.stubEnv("DEPUTY_STORE_DIR", join(home, "agent"));
  server.listen(socketPath);
  await once(server, "listening");
});
afterAll(async () => {
  if (!unix) return;
  vi.unstubAllEnvs();
  server.close();
  await once(server, "close");
  rmSync(home, { recursive: true, force: true });
});

beforeEach(() => {
  vi.resetAllMocks();
  calls = [];
  socketCalls = [];
  grantId = randomUUID();
  inspected = {
    ...expected, threadId: launch.threadId, status: "completed", activeRunId: null, archived: false,
    pendingRequestCount: 0, runtimeMode: "approval-required", interactionMode: "default",
  };
  grants.hostAccess.mockResolvedValue({ access: "approved" });
  grants.forgetAccountGrants.mockResolvedValue({ revoked: false, revokedCount: 0, revocationPending: false });
  grants.withHost.mockImplementation(async (_store, _target, run, _signal, selection) => {
    if (selection.grantId !== undefined && selection.grantId !== grantId) throw new AccountError("conflict");
    return run({ callTool({ name }: { name: string }) {
      if (name !== "t3_thread_read") throw new Error("Unexpected RPC");
      return { structuredContent: { thread: inspected } };
    } }, grantId, selection.runtimeMode ?? "approval-required");
  });
  const thread = {
    ...launch, latestRunId: launch.runId, status: "completed", title: "Test", projectId: project.id, runtimeMode: "approval-required",
    updatedAt: new Date().toISOString(), settled: false, waitingForInput: false,
  };
  const status = () => ({ body: { state: "signedIn", accountId: target.accountId, hosts: [host()] } });
  routes = {
    status, devices: status,
    resolveMcpTarget: () => ({ body: { mcpUrl, linkedAt: target.linkedAt } }),
    disconnect: () => ({ body: { state: "signedOut" } }),
    projects: () => ({ body: { projects: [project, { ...project, id: SCRATCH_PROJECT_ID }], scratch: true } }),
    launch: () => ({ body: launch }),
    list: () => ({ body: { threads: [thread], total: 1, nextCursor: null } }),
    read: () => ({ body: { thread, items: [{ type: "assistant", runId: launch.runId, position: 0, text: "OK" }], nextPosition: 0, hasMore: false } }),
    send: () => ({ body: launch }),
  };
});

describe.skipIf(!unix)("T3 account dispatch", () => {
  it("binds Full access to a single owner-selected grant and keeps it out of tool results", async () => {
    const store = getStore();
    const task = input();
    const full = useFullGrant();
    await expect(dispatchAccountPrompt(store, { ...task, runtimeMode: full.runtimeMode })).rejects.toMatchObject({ code: "invalid_request" });
    await expect(dispatchAccountPrompt(store, { ...task, ...full, grantId: randomUUID() })).rejects.toMatchObject({ code: "conflict" });
    grants.hostAccess.mockResolvedValueOnce({ access: "approved", grantId, runtimeMode: "approval-required" });
    await expect(dispatchAccountPrompt(store, { ...task, ...full })).rejects.toMatchObject({ code: "mode_unavailable" });
    expect(requests("projects")).toEqual([]);
    const result = await dispatchAccountPrompt(store, { ...task, ...full });
    expect(result).toMatchObject({ ...launch, link, runtimeMode: full.runtimeMode, supervised: false });
    const item = (await getItem(store, result.itemId))!;
    expect(item.ownerLaunch).toEqual({ machine, threadId: launch.threadId, runId: launch.runId, ...full });
    expect(item.threads).toMatchObject([{ machine, runtimeMode: "full-access", supervised: false }]);
    const discovered = await run(machinesList, {});
    expect(discovered).toMatchObject({ machines: [expect.objectContaining({ label: machine, accessLevel: "full-access" })] });
    const visible = await run(itemGet, { id: item.id, includePrompt: true });
    expect(visible).not.toHaveProperty("ownerLaunch");
    expect(JSON.stringify([discovered, visible, result, summarizeItem(item)])).not.toContain(grantId);
    expect(await dispatchAccountPrompt(store, { ...task, ...full })).toEqual(result);
    grantId = randomUUID();
    for (const changed of [task, { ...task, ...full, grantId }, { ...task, ...full, runtimeMode: "approval-required" as const }]) {
      await expect(dispatchAccountPrompt(store, changed)).rejects.toMatchObject({ code: "conflict" });
    }
    expect(requests("projects")).toEqual([{ ...target, ...full }]);
    expect(requests("launch")).toEqual([expect.objectContaining({ ...target, ...full })]);
  });

  it("rechecks the original Full grant and actual thread mode on every reply page", async () => {
    const store = getStore();
    const full = useFullGrant();
    const { itemId } = await dispatchAccountPrompt(store, { ...input(), ...full });
    const check = () => readAccountPromptResult(store, { ...target, itemId });
    const page = (await routes.read({})).body as AccountOutput<"read">;
    const first = { ...page, thread: { ...page.thread, runtimeMode: full.runtimeMode }, hasMore: true };
    const last = { ...first, hasMore: false };
    routes.read = ({ afterPosition }) => ({ body: afterPosition === undefined ? first : last });
    expect(await check()).toMatchObject({ text: "OK\n\nOK" });
    expect(requests("read")).toEqual([undefined, 0].map((afterPosition) => ({
      ...target, ...full, threadId: launch.threadId, limit: 100, afterPosition,
    })));
    routes.read = ({ afterPosition }) => ({ body: afterPosition === undefined ? first : page });
    await expect(check()).rejects.toMatchObject({ code: "result_unavailable" });
    routes.read = () => {
      grantId = randomUUID();
      return { body: first };
    };
    await expect(check()).rejects.toMatchObject({ code: "conflict" });
    expect(requests("read")).toHaveLength(5);
  });

  it("keeps omitted modes supervised on Full devices and can replay a pre-upgrade supervised receipt", async () => {
    const store = getStore();
    useFullGrant();
    const task = input();
    const result = await dispatchAccountPrompt(store, task);
    expect(result).toMatchObject({ runtimeMode: "approval-required", supervised: true });
    expect(requests("launch")).toEqual([expect.objectContaining({ runtimeMode: "approval-required" })]);
    const item = (await getItem(store, result.itemId))!;
    await store.put("items/" + item.id, { ...item, ownerLaunch: { machine, threadId: launch.threadId, runId: launch.runId } });
    expect(await dispatchAccountPrompt(store, { ...task, grantId, runtimeMode: "approval-required" })).toEqual(result);
    expect(requests("launch")).toHaveLength(1);
    expect(await readAccountPromptResult(store, { ...target, itemId: item.id })).toMatchObject({ text: "OK" });
    expect(requests("read")[0]).toMatchObject({ runtimeMode: "approval-required" });
    await expect(dispatchAccountPrompt(store, { ...task, grantId, runtimeMode: "full-access" })).rejects.toMatchObject({ code: "conflict" });
  });

  it("releases a failed read-only preflight for reauthorization without releasing the prompt or device", async () => {
    const store = getStore();
    const task = { ...input(), ...useFullGrant() };
    const projects = routes.projects;
    routes.projects = () => ({ status: 401, body: { code: "approval_required" } });
    await expect(dispatchAccountPrompt(store, task)).rejects.toMatchObject({ code: "approval_required" });
    expect(requests("launch")).toHaveLength(0);
    grantId = randomUUID();
    routes.projects = projects;
    await expect(dispatchAccountPrompt(store, { ...task, grantId, prompt: "Different" })).rejects.toMatchObject({ code: "conflict" });
    await expect(dispatchAccountPrompt(store, { ...task, grantId })).resolves.toMatchObject({ ...launch, supervised: false });
    expect(requests("launch")).toEqual([expect.objectContaining({ grantId })]);
  });

  it("keeps an uncertain write bound even when a later preflight fails before the launch", async () => {
    const store = getStore();
    const task = { ...input(), ...useFullGrant() };
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      routes.launch = () => ({ body: { ...launch, runtimeMode: "approval-required" } });
      await expect(dispatchAccountPrompt(store, task)).rejects.toMatchObject({ code: "uncertain" });
      vi.setSystemTime(Date.now() + LAUNCH_LEASE_MS);
      routes.projects = () => ({ status: 401, body: { code: "approval_required" } });
      await expect(dispatchAccountPrompt(store, task)).rejects.toMatchObject({ code: "approval_required" });
      grantId = randomUUID();
      await expect(dispatchAccountPrompt(store, { ...task, grantId })).rejects.toMatchObject({ code: "conflict" });
      await expect(dispatchAccountPrompt(store, { ...task, runtimeMode: "approval-required" })).rejects.toMatchObject({ code: "conflict" });
      expect(requests("launch")).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  async function trackedReply(prompt = "Check my reply") {
    const store = getStore();
    const { itemId } = await dispatchAccountPrompt(store, { ...input(), prompt });
    const page = (await routes.read({})).body as AccountOutput<"read">;
    return { page, check: () => readAccountPromptResult(store, { ...target, itemId }) };
  }

  it.each([2_001, 16_000])("follows a %i-character prompt through position zero to its assistant reply", async (size) => {
    const prompt = "P".repeat(size);
    const { page, check } = await trackedReply(prompt);
    const cursors = [undefined, ...Array.from({ length: Math.ceil(size / 2_000) - 1 }, (_, i) => 2 ** 52 + (i + 1) * 2_000), 0];
    routes.read = ({ afterPosition }) => {
      if (afterPosition === 0) return { body: page };
      const offset = afterPosition === undefined ? 0 : Number(afterPosition) - 2 ** 52;
      const text = prompt.slice(offset, offset + 2_000);
      const position = offset + text.length < prompt.length ? 2 ** 52 + offset + text.length : 0;
      return { body: { ...page, items: [{ type: "user", runId: launch.runId, position, text }], nextPosition: position, hasMore: true } };
    };
    expect(await check()).toMatchObject({ status: "completed", text: "OK", truncated: false });
    expect(requests("read").map(({ afterPosition }) => afterPosition)).toEqual(cursors);
    expect(requests("resolveMcpTarget")).toEqual(Array(cursors.length + 2).fill(lookup));
    for (const [_, resolved] of grants.withHost.mock.calls) expect(resolved).toEqual({ ...target, mcpUrl });
  });

  it("joins assistant chunks verbatim and keeps distinct messages separated", async () => {
    const { page, check } = await trackedReply();
    const cursor = 2 ** 52 + 2_000;
    const start = "A".repeat(2_000);
    routes.read = ({ afterPosition }) => {
      const position = afterPosition === undefined ? cursor : afterPosition === cursor ? 0 : 1;
      const text = position === cursor ? start : position === 0 ? "end" : "Another message";
      return { body: { ...page, items: [{ ...page.items[0], position, text }], nextPosition: position, hasMore: position !== 1 } };
    };
    expect(await check()).toMatchObject({ text: start + "end\n\nAnother message", truncated: false });
  });

  it("follows filtered pages and leaves a streaming reply unfinished until the next check", async () => {
    const { page, check } = await trackedReply();
    const first = { ...page, items: [], hasMore: true, nextPosition: 0 };
    const streaming = { ...page, thread: { ...page.thread, status: "running" }, items: [] };
    let active = true;
    routes.read = ({ afterPosition }) => ({ body: afterPosition === undefined ? first : active ? streaming : page });
    expect(await check()).toMatchObject({ text: null, truncated: false, status: "running", settled: false });
    active = false;
    expect(await check()).toMatchObject({ text: "OK", truncated: false, status: "completed" });
  });

  it("discards prior text when a continuation changes the thread, run, supervision or enrollment", async () => {
    const { page, check } = await trackedReply();
    for (const change of [{ threadId: "elsewhere" }, { latestRunId: "another" }, { runtimeMode: "full-access" }]) {
      routes.read = ({ afterPosition }) => ({ body: afterPosition === undefined
        ? { ...page, hasMore: true } : { ...page, thread: { ...page.thread, ...change } } });
      await expect(check()).rejects.toMatchObject({ code: "result_unavailable" });
    }
    routes.read = () => {
      routes.resolveMcpTarget = () => ({ body: { mcpUrl, linkedAt: "2026-03-04T05:06:07Z" } });
      return { body: { ...page, hasMore: true } };
    };
    await expect(check()).rejects.toMatchObject({ code: "not_found" });
  });

  it("stops on missing, invalid, repeated, reset and unbounded continuation cursors", async () => {
    const { page, check } = await trackedReply();
    for (const nextPosition of [null, -1, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
      routes.read = () => ({ body: { ...page, nextPosition, hasMore: true } });
      await expect(check()).rejects.toMatchObject({ code: "result_unavailable" });
    }
    let reads = 0;
    routes.read = () => ({ body: { ...page, nextPosition: reads++ % 2, hasMore: true } });
    await expect(check()).rejects.toMatchObject({ code: "result_unavailable" });
    expect(reads).toBe(3);
    routes.read = () => ({ body: { ...page, note: ACCOUNT_HISTORY_RESET } });
    await expect(check()).rejects.toMatchObject({ code: "result_unavailable" });
    reads = 0;
    routes.read = () => ({ body: { ...page, items: [], nextPosition: reads++, hasMore: true } });
    await expect(check()).rejects.toMatchObject({ code: "result_unavailable" });
    expect(reads).toBe(16);
  });

  it("uses a single deadline across the entire reply", async () => {
    const { page, check } = await trackedReply();
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      routes.read = () => {
        vi.setSystemTime(Date.now() + DEVICE_OPERATION_MS);
        return { body: { ...page, hasMore: true } };
      };
      await expect(check()).rejects.toMatchObject({ code: "timeout" });
      expect(requests("read")).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("reads only the owner's original supervised run after restart and never accepts arbitrary thread IDs", async () => {
    const folder = join(home, "owner-reply");
    const initial = sqliteStore(folder);
    const { itemId } = await dispatchAccountPrompt(initial, input());
    const item = (await getItem(initial, itemId))!;
    expect(item.ownerLaunch).toEqual({ machine, threadId: launch.threadId, runId: launch.runId, runtimeMode: "approval-required" });
    expect(summarizeItem(item)).not.toHaveProperty("ownerLaunch");
    initial.close();
    const db = sqliteStore(folder);
    try {
      const request = { ...target, itemId };
      for (const change of [
        { accountId: "other" }, { environmentId: "targeta" }, { linkedAt: "2026-03-04T00:00:00Z" }, { itemId: "itm_deadbeefdeadbeef" },
      ]) {
        await expect(readAccountPromptResult(db, { ...request, ...change })).rejects.toMatchObject({ code: "result_unavailable" });
      }
      const arbitrary = { ...request, threadId: "another" };
      await expect(readAccountPromptResult(db, arbitrary)).rejects.toMatchObject({ code: "invalid_request" });
      expect(requests("read")).toHaveLength(0);
      const original = routes.read;
      const { body } = await original({}) as { body: { thread: Record<string, unknown> } };
      const { runId, threadId } = launch;
      routes.read = () => ({ body: { ...body, items: [
        { position: 0, type: "user", runId, text: "private prompt" },
        { position: 1, type: "assistant", runId: "other", text: "other reply" },
        { position: 2, type: "tool", runId, text: "tool output" },
        { position: 3, type: "assistant", runId, text: "First" },
        { position: 4, type: "assistant", runId, text: "Second" },
      ] } });
      expect(await readAccountPromptResult(db, request)).toEqual({
        threadId, runId, status: "completed", waitingForInput: false, settled: false, text: "First\n\nSecond", truncated: false,
      });
      expect(requests("read")).toEqual([{ ...target, threadId, runtimeMode: "approval-required", limit: 100 }]);
      for (const change of [{ threadId: "other" }, { latestRunId: "other" }, { runtimeMode: "full-access" }]) {
        routes.read = () => ({ body: { ...body, thread: { ...body.thread, ...change } } });
        await expect(readAccountPromptResult(db, request)).rejects.toMatchObject({ code: "result_unavailable" });
      }
      routes.read = () => ({ body: { ...body, items: [
        { position: 1, type: "assistant", runId, text: "x".repeat(7_999) + "🙂" },
      ] } });
      expect(await readAccountPromptResult(db, request)).toMatchObject({ text: "x".repeat(7_999), truncated: true });
      grants.withHost.mockRejectedValueOnce(new AccountError("approval_required"));
      await expect(readAccountPromptResult(db, request)).rejects.toMatchObject({ code: "approval_required" });
      routes.resolveMcpTarget = () => ({ status: 403, body: { code: "signed_out" } });
      await expect(readAccountPromptResult(db, request)).rejects.toMatchObject({ code: "signed_out" });
    } finally {
      db.close();
    }
  });

  it("keeps the endpoint private and rejects invalid or stale device resolutions before opening MCP", async () => {
    expect(await resolveMcpTarget(target)).toEqual({ ...target, mcpUrl });
    await expect(socketRequest("projects" as never, target as never)).rejects.toMatchObject({ code: "invalid_request" });
    await expect(accountRequest("resolveMcpTarget" as never, lookup as never)).rejects.toMatchObject({ code: "invalid_request" });
    for (const uri of ["http://localhost/mcp", mcpUrl + "?private", mcpUrl.replace("/mcp", "/other")]) {
      routes.resolveMcpTarget = () => ({ body: { mcpUrl: uri, linkedAt: target.linkedAt } });
      await expect(accountRequest("projects", target)).rejects.toMatchObject({ code: "unavailable" });
    }
    routes.resolveMcpTarget = () => ({ body: { mcpUrl, linkedAt: "2026-03-04T05:06:07Z" } });
    await expect(accountRequest("projects", target)).rejects.toMatchObject({ code: "not_found" });
    expect(grants.withHost).not.toHaveBeenCalled();
    expect(socketCalls.every((op) => op === "resolveMcpTarget")).toBe(true);
  });

  it("rechecks membership before launching and stops if the selected device was re-enrolled", async () => {
    routes.projects = () => {
      routes.resolveMcpTarget = () => ({ body: { mcpUrl, linkedAt: "2026-03-04T05:06:07Z" } });
      return { body: { projects: [project], scratch: false } };
    };
    await expect(dispatchAccountPrompt(getStore(), input())).rejects.toMatchObject({ code: "not_found" });
    expect(requests("launch")).toHaveLength(0);
    expect(requests("resolveMcpTarget")).toEqual([lookup, lookup]);
    expect(grants.withHost).toHaveBeenCalledTimes(1);
  });

  it("cannot retry an unconfirmed write under another OAuth grant", async () => {
    const task = input();
    const store = getStore();
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      routes.launch = () => ({ drop: true, body: null });
      await expect(dispatchAccountPrompt(store, task)).rejects.toMatchObject({ code: "uncertain" });
      vi.setSystemTime(Date.now() + LAUNCH_LEASE_MS);
      grantId = randomUUID();
      await expect(dispatchAccountPrompt(store, task)).rejects.toMatchObject({ code: "conflict" });
      expect(requests("launch")).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("merges only local grant status, prunes removed hosts and disconnects the selected account", async () => {
    const store = getStore();
    const device = host({ access: "approved" });
    const stale = { ...device, mcpUrl, grantExpiresAt: "2026-12-31T12:34:56Z", token: "private" };
    routes.devices = () => ({ body: { state: "signedIn", accountId: target.accountId, hosts: [stale] } });
    grants.hostAccess.mockResolvedValue({ access: "unknown" });
    const status = await accountRequest("refresh", {}, { store });
    expect(status).toEqual({ state: "signedIn", accountId: target.accountId, hosts: [host()] });
    expect(grants.hostAccess).toHaveBeenCalledWith(store, target);
    expect(grants.pruneAccountGrants).toHaveBeenCalledWith(store, expect.objectContaining({ accountId: target.accountId }));
    grants.forgetAccountGrants.mockResolvedValueOnce({ revoked: false, revokedCount: 0, revocationPending: true });
    expect(await accountRequest("disconnect", { accountId: target.accountId }, { store }))
      .toEqual({ state: "signedOut", revocationPending: true });
    expect(grants.forgetAccountGrants.mock.calls).toEqual([[store, target.accountId, false], [store, target.accountId, true]]);
    routes.status = () => ({ body: { state: "signedOut", revocationPending: true } });
    expect(await accountRequest("status", {}, { store })).toEqual({ state: "signedOut" });
    expect(grants.pruneAccountGrants).toHaveBeenLastCalledWith(store, null);
    expect(grants.withHost).not.toHaveBeenCalled();
  });

  it("keeps the account and host revocation outcomes separate after local sign-out", async () => {
    const store = getStore();
    const signedOut = { state: "signedOut", accountRevocationPending: true };
    routes.disconnect = () => ({ body: { ...signedOut, token: "private", revocationPending: true } });
    expect(await accountRequest("disconnect", { accountId: target.accountId }, { store })).toEqual(signedOut);
    grants.forgetAccountGrants.mockResolvedValueOnce({ revocationPending: true });
    expect(await accountRequest("disconnect", { accountId: target.accountId }, { store }))
      .toEqual({ ...signedOut, revocationPending: true });
    grants.forgetAccountGrants.mockResolvedValueOnce({ revocationPending: false }).mockRejectedValueOnce(new Error("private"));
    expect(await accountRequest("disconnect", { accountId: target.accountId }, { store }))
      .toEqual({ ...signedOut, revocationPending: true });
  });

  it("clears the selected account's grants after a lost logout reply without touching another account", async () => {
    const store = getStore();
    routes.disconnect = () => ({ status: 409, body: { code: "account_changed" } });
    await expect(accountRequest("disconnect", { accountId: "other" }, { store })).rejects.toMatchObject({ code: "account_changed" });
    expect(grants.forgetAccountGrants).not.toHaveBeenCalled();
    routes.disconnect = () => ({ drop: true, body: null });
    await expect(accountRequest("disconnect", { accountId: target.accountId }, { store })).rejects.toMatchObject({ code: "unavailable" });
    expect(grants.forgetAccountGrants.mock.calls).toEqual([[store, target.accountId, false], [store, target.accountId, true]]);
    expect(grants.pruneAccountGrants).not.toHaveBeenCalled();
  });

  it("revokes with the account still signed in and warns about grants arriving during logout", async () => {
    const store = getStore();
    routes.disconnect = () => {
      expect(grants.forgetAccountGrants).toHaveBeenCalledExactlyOnceWith(store, target.accountId, false);
      grants.forgetAccountGrants.mockResolvedValueOnce({ revoked: false, revokedCount: 0, revocationPending: true });
      return { body: { state: "signedOut" } };
    };
    expect(await accountRequest("disconnect", { accountId: target.accountId }, { store }))
      .toEqual({ state: "signedOut", revocationPending: true });
    expect(grants.forgetAccountGrants).toHaveBeenLastCalledWith(store, target.accountId, true);
  });

  it("still signs out locally when discovery is unavailable and no host was authorized", async () => {
    const store = getStore();
    routes.status = () => ({ status: 503, body: { code: "unavailable" } });
    expect(await accountRequest("disconnect", { accountId: target.accountId }, { store })).toEqual({ state: "signedOut" });
    expect(grants.forgetAccountGrants.mock.calls).toEqual([[store, target.accountId, true], [store, target.accountId, true]]);
    expect(socketCalls).toEqual(["status", "disconnect"]);
  });

  it("binds an exact machine and project, survives restarts and never reopens a completed task", async () => {
    const folder = join(home, "volume");
    const db = sqliteStore(folder);
    const task = input();
    const result = await dispatchAccountPrompt(db, task);
    expect(result).toMatchObject({ ...launch, link, supervised: true, runtimeMode: "approval-required" });
    expect(requests("projects")).toEqual([{ ...target, runtimeMode: "approval-required" }]);
    expect(requests("resolveMcpTarget")).toEqual([lookup, lookup]);
    expect(socketCalls).toEqual(["status", "resolveMcpTarget", "resolveMcpTarget"]);
    for (const [store, resolved] of grants.withHost.mock.calls) {
      expect(store).toBe(db);
      expect(resolved).toEqual({ ...target, mcpUrl });
    }
    expect(requests("launch")).toEqual([{
      ...target, projectId: project.id, title: task.prompt, message: task.prompt, runtimeMode: "approval-required", clientRequestId: expect.stringMatching(/^deputy-[a-f0-9]{32}$/),
    }]);
    const item = (await getItem(db, result.itemId))!;
    expect(item).toMatchObject({ status: "dispatched", threads: [{ machine, link, threadId: launch.threadId, environmentId: target.environmentId, supervised: true }] });
    expect(followUpsDue([item], new Date(Date.now() + 16 * 60_000))).toEqual([{ item, reason: "follow_up" }]);
    await updateItem(db, item.id, { status: "done" });
    db.close();
    const reopened = sqliteStore(folder);
    try {
      routes.status = () => ({ body: { state: "signedIn", accountId: target.accountId, hosts: [host({ online: false })] } });
      expect(await dispatchAccountPrompt(reopened, task)).toEqual(result);
      expect(await dispatchAccountPrompt(reopened, { ...task, requestId: task.requestId.toUpperCase() })).toEqual(result);
      expect((await getItem(reopened, item.id))?.status).toBe("done");
      expect(requests("launch")).toHaveLength(1);
      expect(requests("projects")).toHaveLength(1);
      await expect(dispatchAccountPrompt(reopened, { ...task, prompt: "Different" })).rejects.toMatchObject({ code: "conflict" });
      await expect(dispatchAccountPrompt(reopened, { ...task, projectId: "other" })).rejects.toMatchObject({ code: "conflict" });
      await expect(dispatchAccountPrompt(reopened, { ...task, environmentId: "other" })).rejects.toMatchObject({ code: "conflict" });
      await expect(dispatchAccountPrompt(reopened, { ...task, accountId: "other" })).rejects.toMatchObject({ code: "account_changed" });
    } finally {
      reopened.close();
    }
  });

  it("repairs tracking after a local write failure without starting another thread", async () => {
    const task = { ...input(), prompt: "   Preserve my prompt\n\n " };
    const db = sqliteStore(join(home, "tracking-recovery"));
    const broken: Store = {
      ...db,
      async put(key, value, options) {
        if (key.startsWith("items/")) throw new Error("storage busy");
        return db.put(key, value, options);
      },
    };
    try {
      await expect(dispatchAccountPrompt(broken, task)).rejects.toMatchObject({ code: "uncertain" });
      expect(await listItems(db)).toHaveLength(0);
      routes.status = () => ({ body: { state: "signedIn", accountId: target.accountId, hosts: [] } });
      const result = await dispatchAccountPrompt(db, task);
      expect(await getItem(db, result.itemId)).toMatchObject({ threads: [{ threadId: launch.threadId, machine }] });
      expect(requests("launch")).toEqual([expect.objectContaining({ title: "Preserve my prompt", message: task.prompt })]);
      expect(requests("projects")).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  it.each([
    { drop: true, body: null },
    { body: { unexpected: "private token" } },
    { status: 503, body: { code: "timeout" } },
    { status: 503, body: { code: "uncertain" } },
  ])("holds the lease after an unconfirmed launch, even across a restart (%j)", async (reply) => {
    const task = input();
    const folder = join(home, task.requestId);
    let db = sqliteStore(folder);
    vi.useFakeTimers({ toFake: ["Date"] });
    const timeout = vi.spyOn(AbortSignal, "timeout");
    const started = Date.now();
    try {
      routes.launch = () => {
        vi.setSystemTime(started + 32_000); // A healthy operation can outlast the old IPC timeout.
        return reply;
      };
      await expect(dispatchAccountPrompt(db, task)).rejects.toMatchObject({
        code: "uncertain", retryAfterSeconds: (LAUNCH_LEASE_MS - 32_000) / 1000, message: expect.not.stringContaining("private"),
      });
      expect(timeout.mock.calls.map(([ms]) => ms)).toEqual([
        ACCOUNT_LOOKUP_MS, DEVICE_OPERATION_MS, ACCOUNT_LOOKUP_MS, DEVICE_OPERATION_MS, ACCOUNT_LOOKUP_MS,
      ]);
      expect(DEVICE_OPERATION_MS).toBeGreaterThan(HOST_SELECTION_MS + HOST_RPC_MS);
      db.close();
      db = sqliteStore(folder);
      vi.setSystemTime(started + LAUNCH_LEASE_MS - 1);
      await expect(dispatchAccountPrompt(db, task)).rejects.toMatchObject({ code: "uncertain", retryAfterSeconds: 1 });
      expect(requests("launch")).toHaveLength(1);
      expect(requests("projects")).toHaveLength(1);
      vi.setSystemTime(started + LAUNCH_LEASE_MS);
      routes.launch = () => ({ body: launch });
      await expect(dispatchAccountPrompt(db, task)).resolves.toMatchObject(launch);
      expect(requests("launch")).toHaveLength(2);
      expect(requests("launch")[0]).toEqual(requests("launch")[1]);
    } finally {
      timeout.mockRestore();
      vi.useRealTimers();
      db.close();
    }
  });

  it("releases a failed read-only preflight and prevents overlapping launches", async () => {
    const task = { ...input(), prompt: "Check concurrent preflights" };
    const store = getStore();
    const projects = routes.projects;
    routes.projects = () => ({ status: 503, body: { code: "timeout" } });
    await expect(dispatchAccountPrompt(store, task)).rejects.toMatchObject({ code: "timeout" });
    routes.projects = projects;
    const gate = new EventEmitter();
    const arrived = once(gate, "arrived");
    routes.launch = async () => {
      gate.emit("arrived");
      await once(gate, "release");
      return { body: launch };
    };
    const first = dispatchAccountPrompt(store, task);
    await arrived;
    try {
      await expect(dispatchAccountPrompt(store, task)).rejects.toMatchObject({ code: "uncertain", retryAfterSeconds: expect.any(Number) });
    } finally {
      gate.emit("release");
    }
    await expect(first).resolves.toMatchObject(launch);
    expect(await dispatchAccountPrompt(store, task)).toMatchObject({ threadId: launch.threadId });
    expect(requests("launch")).toHaveLength(1);
    const resultsDb = await listItems(store);
    expect(resultsDb.filter((item) => item.title === task.prompt)).toHaveLength(1);
  });

  it("does not start a launch after its time reservation has been consumed", async () => {
    const task = { ...input(), prompt: "Check timing" };
    const store = getStore();
    const projects = routes.projects;
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      routes.projects = (args) => {
        vi.setSystemTime(Date.now() + LAUNCH_LEASE_MS - DEVICE_OPERATION_MS);
        return projects(args);
      };
      await expect(dispatchAccountPrompt(store, task)).rejects.toMatchObject({ code: "timeout" });
      expect(requests("launch")).toHaveLength(0);
      routes.projects = projects;
      routes.launch = () => ({ status: 403, body: { code: "approval_required" } });
      await expect(dispatchAccountPrompt(store, task)).rejects.toMatchObject({ code: "approval_required" });
      routes.launch = () => ({ body: launch });
      await expect(dispatchAccountPrompt(store, task)).resolves.toMatchObject(launch);
    } finally {
      vi.useRealTimers();
    }
  });

  it("returns the last known state at the wait deadline and rejects a different thread", async () => {
    const thread = { machine, threadId: launch.threadId, timeoutMs: 1000 };
    const read = routes.read;
    routes.read = async (args) => {
      const { body } = await read(args) as { body: { thread: Record<string, unknown> } };
      return { body: { ...body, thread: { ...body.thread, status: "running" } } };
    };
    expect(await run(threadWait, thread, "schedule")).toMatchObject({ result: { timedOut: true, thread: { link, status: "running" } } });
    await expect(run(threadRead, { ...thread, threadId: "another" })).rejects.toMatchObject({ code: "not_found" });
  });

  it.each([
    [host({ id: "targeta" }), "not_found"],
    [host({ linkedAt: "2026-04-04T00:00:00Z" }), "account_changed"],
    [host(), "approval_required"],
    [host({ access: "pending" }), "approval_required"],
    [host({ access: "denied" }), "denied"],
  ] as const)("fails closed before sending when the selected device is unavailable (%s)", async (device, code) => {
    routes.status = () => ({ body: { state: "signedIn", accountId: target.accountId, hosts: [device] } });
    grants.hostAccess.mockResolvedValue({ access: device.access });
    await expect(dispatchAccountPrompt(getStore(), input())).rejects.toMatchObject({ code });
    expect(requests("projects")).toEqual([]);
    expect(requests("launch")).toEqual([]);
  });

  it("never substitutes a different project, a provider or Scratch", async () => {
    routes.projects = () => ({ body: { projects: [{ ...project, ready: false }], scratch: false } });
    await expect(dispatchAccountPrompt(getStore(), input())).rejects.toMatchObject({ code: "provider_unavailable" });
    routes.projects = () => ({ body: { projects: [{ ...project, ready: false, reason: "workspace_unsupported" }], scratch: false } });
    await expect(dispatchAccountPrompt(getStore(), input())).rejects.toMatchObject({ code: "workspace_unsupported" });
    expect(await run(t3Call, { machine, tool: "t3_project_list" }, "ingest")).toMatchObject({
      result: { projects: [{ projectId: project.id, ready: false, reason: "workspace_unsupported" }] },
    });
    for (const projectId of ["unknown", SCRATCH_PROJECT_ID]) {
      await expect(dispatchAccountPrompt(getStore(), { ...input(), projectId })).rejects.toMatchObject({ code: "not_found" });
    }
    await expect(dispatchAccountPrompt(getStore(), { ...input(), prompt: "  " })).rejects.toMatchObject({ code: "invalid_request" });
    expect(requests("launch")).toEqual([]);
  });

  it("accepts only typed responses and sanitized error codes across the socket", async () => {
    routes.status = () => ({ body: { state: "signedOut", token: "private" } });
    expect(await accountRequest("status", {})).toEqual({ state: "signedOut" });
    await expect(dispatchAccountPrompt(getStore(), input())).rejects.toMatchObject({ code: "signed_out" });
    routes.status = () => ({ status: 403, body: { code: "blocked", error: "private" } });
    await expect(accountRequest("status", {})).rejects.toMatchObject({ code: "unavailable", message: expect.not.stringContaining("private") });
    routes.status = () => ({ status: 429, body: { code: "rate_limited", retryAfterSeconds: 30, token: "private" } });
    await expect(accountRequest("status", {})).rejects.toMatchObject({ code: "rate_limited", retryAfterSeconds: 30 });
    routes.status = () => ({ body: { state: "signedOut", field: "x".repeat(2 * 1024 * 1024) } });
    await expect(accountRequest("status", {})).rejects.toMatchObject({ code: "unavailable" });
  });
});

describe.skipIf(!unix)("T3 Connect Eve tools", () => {
  const service = { authenticator: "deputy-bearer", principalType: "service", principalId: "deputy-owner", attributes: {} };
  const destination = { machine, environmentId: target.environmentId };
  const brief = { ...destination, runtimeMode: "full-access", scratch: true, title: "Owner brief", message: "Say OK" };
  const followUp = {
    ...destination, tool: "t3_thread_send",
    args: { threadId: launch.threadId, message: "Continue", runtimeMode: "full-access" },
  };
  type ChatTool = {
    approval: { request(ctx: unknown): unknown; response(ctx: unknown): unknown; prompt(ctx: unknown): string };
    execute(input: unknown, ctx: unknown): Promise<unknown>;
  };
  function chat(op: "launch" | "send") {
    const tool = (op === "launch" ? threadLaunch : t3Call) as unknown as ChatTool;
    const toolInput = op === "launch" ? brief : followUp;
    const changed = op === "launch" ? { ...brief, message: "Different" } : { ...followUp, args: { ...followUp.args, message: "Different" } };
    const context = pilotCall(op === "launch" ? "thread_launch" : "t3_call", toolInput);
    return { tool, toolInput, changed, context };
  }

  async function consent(tool: ChatTool, ctx: ReturnType<typeof pilotCall>, input = ctx.toolInput) {
    const proposal = { ...ctx, toolInput: input };
    expect(await tool.approval.request(proposal)).toBe("user-approval");
    return approveCall(proposal, ctx.toolName, input);
  }

  async function approved(op: "launch" | "send", input: unknown) {
    const { tool, context } = chat(op);
    return tool.execute(input, await consent(tool, context, input));
  }

  function ownerRead(tool: unknown, input: unknown) {
    return (tool as ChatTool).execute(input, pilotCall("read", input));
  }

  it("distinguishes explicit supervision on a Full device and links replayed receipts without exposing the brief", async () => {
    for (const [key, value] of Object.entries({
      DEPUTY_RAILWAY_CLIENT_ID: "client", DEPUTY_OWNER_RAILWAY_USER_ID: "owner", DEPUTY_SESSION_SECRET: "s".repeat(32),
    })) {
      const before = process.env[key];
      vi.stubEnv(key, value);
      onTestFinished(() => { vi.stubEnv(key, before); });
    }
    useFullGrant();
    const rows = diagnosticRows();
    const input = { ...brief, title: randomUUID(), runtimeMode: "approval-required" };
    for (const decision of ["deny", "approve", "approve"] as const) {
      const { tool, context } = chat("launch");
      const ctx = { ...context, toolInput: input };
      expect(await tool.approval.request(ctx)).toBe("user-approval");
      const { session, callId, toolName } = ctx;
      const interactionId = randomUUID();
      const responder = await pilotResponder(session.id, { answers: [{ interactionId, optionId: decision }] });
      expect(await tool.approval.response({
        session: { id: session.id, turn: session.turn, initiator: session.auth.initiator },
        request: { toolInput: input, interactionId, callId, toolName, principal: session.auth.current },
        response: { principal: responder, decision },
      })).toMatchObject({ status: "allowed" });
      if (decision === "deny") continue;
      expect(await tool.approval.request(ctx)).toBe("user-approval");
      expect(await tool.execute(input, { ...ctx, approval: { responder } })).toMatchObject({ supervised: true });
    }
    expect(requests("launch")).toHaveLength(1);
    expect(rows.filter((row) => row.phase === "response").map((row) => row.status)).toEqual(["denied", "approved", "approved"]);
    const receipts = rows.filter((row) => row.status === "confirmed");
    expect(receipts).toHaveLength(2);
    for (const row of receipts) expect(row).toMatchObject({
      event: "t3.write", phase: "execute", action: "launch", requestedMode: "approval-required", allowedMode: "full-access",
      effectiveMode: "approval-required", run: expect.stringMatching(/^r-[0-9a-f]{12}$/),
    });
    expect(receipts[0].call).not.toBe(receipts[1].call);
    expect(receipts[0].run).toBe(receipts[1].run);
    for (const value of [grantId, input.title, input.message, machine, target.environmentId, launch.threadId, launch.runId])
      expect(JSON.stringify(rows)).not.toContain(value);
  });

  it("uses the current device grant to read thinking levels without exposing any authorization data", async () => {
    const full = useFullGrant();
    routes.models = () => ({ body: {
      models: [{ driverKind: "codex", instanceId: "c", model: "next", favorite: true, efforts: ["high"], ultracode: false, grantId }],
      truncated: false, recommended: null, grantId,
    } });
    const input = { ...destination, runtimeMode: "full-access", search: "next", taskKind: "complex" };
    const catalog = await ownerRead(t3Models, input);
    expect(catalog).toMatchObject({ models: [{ model: "next", efforts: ["high"] }] });
    expect(JSON.stringify(catalog)).not.toContain(grantId);
    expect(requests("models")).toEqual([{ ...target, ...full, search: "next", taskKind: "complex" }]);
    await expect(run(t3Models, input, "ingest")).rejects.toThrow();
    await expect(ownerRead(t3Models, { ...input, environmentId: "wrong" })).rejects.toThrow();
    expect(requests("models")).toHaveLength(1);
  });

  it.each(["full-access", "approval-required"] as const)("uses the approved %s mode throughout discovery and the exact proposal", async (runtimeMode) => {
    const grant = { runtimeMode, grantId };
    grants.hostAccess.mockResolvedValue({ access: "approved", ...grant });
    routes.models = () => ({ body: { models: [], truncated: false, recommended: null } });
    routes.launch = (args) => ({ body: { ...launch, runtimeMode: args.runtimeMode } });
    const machines = await ownerRead(machinesList, {});
    expect(machines).toMatchObject({ machines: [{ label: machine, defaultRuntimeMode: runtimeMode }] });
    const projects = await ownerRead(t3Call, { ...destination, tool: "t3_project_list" });
    expect(projects).toMatchObject({ result: { readinessMode: runtimeMode, defaultRuntimeMode: runtimeMode } });
    const catalog = await ownerRead(t3Models, destination);
    expect(catalog).toMatchObject({ runtimeMode });
    expect(requests("projects")).toEqual([{ ...target, ...grant }]);
    expect(requests("models")).toEqual([{ ...target, ...grant }]);
    expect(JSON.stringify([machines, projects, catalog])).not.toContain(grantId);
    const { tool, context } = chat("launch");
    const raw = { ...brief, title: randomUUID(), runtimeMode: undefined };
    const schema = launchToolFor(context.session).inputSchema as typeof launchInput;
    const input = await schema.parseAsync(raw);
    expect(input).toEqual({ ...raw, runtimeMode });
    expect(await schema.parseAsync({ ...raw, runtimeMode: "approval-required" })).toEqual({ ...raw, runtimeMode: "approval-required" });
    const rows = diagnosticRows();
    const answer = await consent(tool, context, input);
    expect(tool.approval.prompt({ input })).toContain(runtimeMode === "full-access" ? "Full access" : "Supervised");
    expect(requests("launch")).toHaveLength(0);
    expect(await tool.execute(input, answer)).toMatchObject({ runtimeMode });
    expect(requests("launch")).toEqual([expect.objectContaining(grant)]);
    expect(rows.filter((row) => row.status === "confirmed")).toMatchObject([{
      phase: "execute", action: "launch", requestedMode: runtimeMode, allowedMode: runtimeMode, effectiveMode: runtimeMode,
    }]);
  });

  it("uses only the specified enrollment and rejects an invalid or revoked grant between parse and approval", async () => {
    const second = { ...target, environmentId: "Secondary" };
    const accountId = target.accountId;
    const other = { machine: accountLabel(second), environmentId: second.environmentId };
    const otherGrant = randomUUID();
    routes.status = routes.devices = () => ({ body: {
      state: "signedIn", accountId, hosts: [host({ id: second.environmentId }), host()],
    } });
    const grant = { access: "approved", grantId, runtimeMode: "full-access" };
    grants.hostAccess.mockImplementation((_store, device) => device.environmentId === target.environmentId
      ? grant : { access: "approved", grantId: otherGrant, runtimeMode: "approval-required" });
    const { tool, context } = chat("launch");
    const schema = launchToolFor(context.session).inputSchema as typeof launchInput;
    const raw = { ...brief, runtimeMode: undefined };
    const full = await schema.parseAsync(raw);
    expect(full.runtimeMode).toBe("full-access");
    expect((await schema.parseAsync({ ...raw, ...other })).runtimeMode).toBe("approval-required");
    for (const patch of [{ environmentId: other.environmentId }, { machine: other.machine }, { environmentId: undefined }]) {
      expect((await schema.safeParseAsync({ ...raw, ...patch })).success).toBe(false);
    }
    for (const patch of [
      { access: "denied" }, { runtimeMode: "approval-required", grantId: randomUUID() },
      { grantId: undefined }, { grantExpiresAt: "2000-01-01T00:00:00.000Z" },
    ]) {
      grants.hostAccess.mockResolvedValue({ ...grant, ...patch });
      expect(await tool.approval.request({ ...context, toolInput: full })).toMatchObject({ type: "denied" });
    }
    expect(requests("launch")).toEqual([]);
  });

  it("never recomputes a broader mode on an existing omitted approval", async () => {
    useFullGrant();
    const { tool, context } = chat("launch");
    const old = { ...brief, title: randomUUID(), runtimeMode: undefined };
    const answer = await consent(tool, context, old);
    const schema = launchToolFor(context.session).inputSchema as typeof launchInput;
    const newlyParsed = await schema.parseAsync(old);
    expect(newlyParsed.runtimeMode).toBe("full-access");
    expect(await tool.approval.request({ ...context, toolInput: newlyParsed })).toMatchObject({ type: "denied" });
    await expect(tool.execute(newlyParsed, answer)).rejects.toMatchObject({ code: "conflict" });
    expect(requests("launch")).toEqual([]);
    expect(await tool.execute(old, answer)).toMatchObject({ runtimeMode: "approval-required" });
  });

  it("keeps the verified grant and readiness modes on oversized project lists", async () => {
    useFullGrant();
    routes.projects = () => ({ body: {
      projects: Array.from({ length: 180 }, (_, n) => ({ id: "p" + n, name: "project".repeat(20), ready: true })), scratch: true,
    } });
    const projects = await ownerRead(t3Call, { ...destination, tool: "t3_project_list", args: { runtimeMode: "approval-required" } });
    expect(projects).toMatchObject({ result: { truncated: true, readinessMode: "approval-required", defaultRuntimeMode: "full-access" } });
  });

  it("honors narrower probes on Full devices and never uses Full for a non-owner session", async () => {
    useFullGrant();
    routes.models = () => ({ body: { models: [], truncated: false, recommended: null } });
    const low = { runtimeMode: "approval-required" };
    const projectList = { ...destination, tool: "t3_project_list" };
    expect(await ownerRead(t3Models, { ...destination, ...low })).toMatchObject(low);
    expect(await ownerRead(t3Call, { ...projectList, args: low })).toMatchObject({
      result: { readinessMode: low.runtimeMode, defaultRuntimeMode: "full-access" },
    });
    for (const kind of ["ingest", "schedule", "owner"] as const) {
      expect(await run(t3Models, destination, kind)).toMatchObject(low);
      expect(await run(t3Call, projectList, kind)).toMatchObject({ result: { readinessMode: low.runtimeMode } });
      await expect(run(t3Models, { ...destination, runtimeMode: "full-access" }, kind)).rejects.toThrow();
      await expect(run(t3Call, { ...projectList, args: { runtimeMode: "full-access" } }, kind)).rejects.toThrow();
    }
    for (const op of ["models", "projects"]) {
      expect(requests(op)).toHaveLength(4);
      for (const request of requests(op)) expect(request.runtimeMode ?? "approval-required").toBe("approval-required");
    }
  });

  it("never substitutes a lower probe on Full failure or assumes a grant when the mode is unknown", async () => {
    useFullGrant();
    routes.models = routes.projects = () => ({ status: 403, body: { code: "mode_unavailable" } });
    const projects = { ...destination, tool: "t3_project_list" };
    await expect(ownerRead(t3Models, destination)).rejects.toMatchObject({ code: "mode_unavailable" });
    await expect(ownerRead(t3Call, projects)).rejects.toMatchObject({ code: "mode_unavailable" });
    for (const host of [
      { access: "approved", grantId },
      { access: "approved", runtimeMode: "full-access" },
      { access: "pending", runtimeMode: "full-access", grantId },
      { access: "approved", runtimeMode: "full-access", grantId, grantExpiresAt: "2000-01-01T00:00:00.000Z" },
    ]) {
      grants.hostAccess.mockResolvedValue(host);
      expect(JSON.stringify(await ownerRead(machinesList, {}))).not.toContain("defaultRuntimeMode");
      await expect(ownerRead(t3Models, destination)).rejects.toThrow();
      await expect(ownerRead(t3Call, projects)).rejects.toThrow();
      const { tool, context } = chat("launch");
      expect(await tool.approval.request(context)).toMatchObject({ type: "denied" });
    }
    expect(requests("models")).toEqual([{ ...target, grantId, runtimeMode: "full-access" }]);
    expect(requests("projects")).toEqual([{ ...target, grantId, runtimeMode: "full-access" }]);
    expect(requests("launch")).toEqual([]);
  });

  it("accepts a fresh approved model after read-only rejection and binds it once a launch is possible", async () => {
    useFullGrant();
    const { tool, context: initial } = chat("launch");
    const input = { ...brief, title: randomUUID(), taskKind: "normal" };
    routes.projects = () => ({ body: {
      projects: [{ ...project, id: SCRATCH_PROJECT_ID, ready: false, reason: "provider_unavailable" }], scratch: true,
    } });
    const context = await consent(tool, initial, input);
    await expect(tool.execute(input, context)).rejects.toMatchObject({ code: "provider_unavailable" });
    const preferred = { instanceId: "codex", model: "gpt-6.3-astra", options: { reasoningEffort: "high" } };
    const retry = { ...input, modelSelection: preferred };
    await expect(tool.execute(retry, context)).rejects.toMatchObject({ code: "conflict" });
    expect(requests("launch")).toHaveLength(0);
    const approved = await consent(tool, { ...initial, callId: randomUUID() }, retry);
    routes.launch = () => ({ drop: true, body: null });
    await expect(tool.execute(retry, approved)).rejects.toMatchObject({ code: "uncertain" });
    await expect(tool.execute(input, context)).rejects.toMatchObject({ code: "conflict" });
    expect(requests("launch")).toEqual([expect.objectContaining({ preferred })]);
  });

  it("binds task and explicit effort to the same Full authorization and command", async () => {
    useFullGrant();
    const { tool, context: initial } = chat("launch");
    const modelSelection = { instanceId: "codex", model: "gpt-6.3-astra", options: { reasoningEffort: "persistent" } };
    const input = { ...brief, title: randomUUID(), taskKind: "complex", modelSelection };
    const context = await consent(tool, initial, input);
    expect(tool.approval.prompt({ input })).toContain("persistent");
    for (const change of [{ taskKind: "routine" }, { modelSelection: { ...modelSelection, options: { reasoningEffort: "low" } } }]) {
      await expect(tool.execute({ ...input, ...change }, context)).rejects.toMatchObject({ code: "conflict" });
    }
    const invalid = { ...input, modelSelection: { ...modelSelection, options: { "_t3/session-mode": "yolo" } } };
    expect(await tool.approval.request({ ...context, toolInput: invalid })).toMatchObject({ type: "denied" });
    await tool.execute(input, context);
    expect(requests("launch")).toEqual([expect.objectContaining({ taskKind: "complex", preferred: modelSelection })]);
    const changed = { ...input, taskKind: "normal" };
    const another = await consent(tool, { ...initial, callId: randomUUID() }, changed);
    await expect(tool.execute(changed, another)).rejects.toMatchObject({ code: "conflict" });
    expect(requests("launch")).toHaveLength(1);
  });

  it.each(["launch", "send"] as const)("requires a real browser owner and explicit approval for a Full %s", async (op) => {
    useFullGrant();
    const { tool, toolInput, context } = chat(op);
    const { session } = context;
    for (const other of [
      fakeSession("owner"), fakeSession("ingest"), fakeSession("schedule"), fakeSession("app"), fakeSession("anonymous"),
      { ...session, auth: { current: service, initiator: service } },
      { ...session, auth: { ...session.auth, current: service } },
      { ...session, auth: { ...session.auth, initiator: fakeSession("ingest").auth.current } },
      { ...session, auth: { ...session.auth, steeredBy: [service] } },
      { ...session, schedule: { id: "retry" } }, { ...session, parent: { sessionId: "parent" } },
      { ...session, predecessor: { sessionId: "previous" } },
    ]) {
      const ctx = { ...context, session: other };
      expect(await tool.approval.request(ctx)).toMatchObject({ type: "denied" });
      await expect(tool.execute(toolInput, ctx)).rejects.toThrow();
    }
    expect(requests("status")).toHaveLength(0);
    for (const fields of [{ environmentId: undefined }, { environmentId: "wrong" }, { grantId }]) {
      expect(await tool.approval.request({ ...context, toolInput: { ...toolInput, ...fields } })).toMatchObject({ type: "denied" });
    }
    await expect(tool.execute(toolInput, { ...context, approval: { responder: context.session.auth.current } }))
      .rejects.toMatchObject({ code: "conflict" });
    expect(await tool.approval.request(context)).toBe("user-approval");
    for (const approval of [undefined, { responder: service }]) {
      await expect(tool.execute(toolInput, { ...context, approval })).rejects.toMatchObject({ code: "denied" });
    }
    expect(requests(op)).toEqual([]);
  });

  it.each(["launch", "send"] as const)("binds the Full %s approval to the grant, device and exact brief across rechecks", async (op) => {
    const full = useFullGrant();
    const rows = diagnosticRows();
    const { tool, toolInput, changed, context: initial } = chat(op);
    grants.hostAccess.mockResolvedValueOnce({ access: "approved", grantId, runtimeMode: "approval-required" });
    expect(await tool.approval.request(initial)).toMatchObject({ type: "denied" });
    expect(rows).toMatchObject([{
      phase: "request", action: op, status: "mode_unavailable", requestedMode: "full-access", allowedMode: "approval-required",
    }]);
    const context = await consent(tool, initial);
    const prompt = tool.approval.prompt({ input: toolInput });
    expect(prompt).toContain("Full access");
    expect(prompt).toContain(target.environmentId);
    expect(prompt).not.toContain(grantId);
    expect(await tool.approval.request({ ...context, toolInput: changed })).toMatchObject({ type: "denied" });
    await expect(tool.execute(changed, context)).rejects.toMatchObject({ code: "conflict" });
    grantId = randomUUID();
    expect(await tool.approval.request(context)).toMatchObject({ type: "denied" });
    await expect(tool.execute(toolInput, context)).rejects.toMatchObject({ code: "conflict" });
    expect(requests(op)).toEqual([]);
    expect(rows.some((row) => row.status === "confirmed")).toBe(false);
    grantId = full.grantId;
    expect(await tool.approval.request(context)).toBe("user-approval");
    const result = await tool.execute(toolInput, context);
    expect(JSON.stringify(result)).not.toContain(grantId);
    expect(requests(op)).toEqual([expect.objectContaining({ ...full, ...target })]);
    if (op === "launch") {
      expect(result).toMatchObject({ ...launch, runtimeMode: "full-access", supervised: false });
      expect(requests("projects")).toEqual([{ ...full, ...target }]);
      await expect(approved("launch", { ...brief, runtimeMode: "approval-required" })).rejects.toMatchObject({ code: "conflict" });
      expect(requests("launch")).toHaveLength(1);
    } else {
      const another = await consent(tool, { ...initial, session: { ...initial.session, id: "another_chat" } });
      await tool.execute(toolInput, another);
      expect(requests("send")[0].clientRequestId).not.toEqual(requests("send")[1].clientRequestId);
    }
  });

  it("requires independent approval for supervised work on a Full device and refuses schedule actions", async () => {
    useFullGrant();
    const rows = diagnosticRows();
    const { tool, context } = chat("launch");
    const request = { ...brief, title: "Supervised", runtimeMode: undefined };
    expect(await tool.approval.request({ ...context, toolInput: request })).toBe("user-approval");
    await expect(tool.execute(request, context)).rejects.toMatchObject({ code: "denied" });
    await expect(run(threadLaunch, request, "schedule")).rejects.toThrow("waiting_owner");
    expect(await approved("launch", request)).toMatchObject({ supervised: true });
    const projects = await run(t3Call, { machine, tool: "t3_project_list" }, "ingest");
    expect(projects).toMatchObject({ result: { readinessMode: "approval-required" } });
    expect(requests("launch")).toEqual([expect.objectContaining({ runtimeMode: "approval-required", grantId })]);
    inspected.runtimeMode = "approval-required";
    const send = { ...followUp, args: { threadId: launch.threadId, message: "Supervised" } };
    await expect(run(t3Call, send, "schedule")).rejects.toThrow("waiting_owner");
    await approved("send", send);
    expect(requests("send")).toEqual([expect.objectContaining({ runtimeMode: "approval-required", grantId })]);
    expect(rows.filter((row) => row.status === "confirmed")).toMatchObject(["launch", "send"].map((action) => ({
      action, phase: "execute", requestedMode: "default", effectiveMode: "approval-required", allowedMode: "full-access",
    })));
  });

  it.each(["launch", "send"] as const)("rechecks the exact supervised grant, typed input and decision for each %s", async (op) => {
    const { tool, context } = chat(op);
    const input = op === "launch" ? { ...brief, runtimeMode: undefined, title: randomUUID() } :
      { ...followUp, args: { ...followUp.args, runtimeMode: undefined } };
    const pending = { ...context, toolInput: input };
    expect(await tool.approval.request(pending)).toMatchObject({ type: "denied" });
    grants.hostAccess.mockImplementation(() => ({ access: "approved", grantId, runtimeMode: "approval-required" }));
    const answer = await consent(tool, pending);
    const original = grantId;
    grantId = randomUUID();
    await expect(tool.execute(input, answer)).rejects.toMatchObject({ code: "conflict" });
    expect(requests(op)).toEqual([]);
    grantId = original;
    await tool.execute(input, answer);
    await expect(tool.execute(input, answer)).rejects.toMatchObject({ code: "conflict" });
    expect(requests(op)).toEqual([expect.objectContaining({ runtimeMode: "approval-required", grantId: original })]);
  });

  it("discovers without contacting any host and keeps one-time codes away from the model", async () => {
    const hosts = [host({ access: "approved" }), host({ id: "targeta", access: "pending" })];
    const state = { state: "signedIn", accountId: target.accountId, hosts } as const;
    grants.hostAccess.mockImplementation(async (_store, { environmentId }) =>
      ({ access: environmentId === target.environmentId ? "approved" : "pending" }));
    routes.devices = () => ({ body: { ...state, hosts: hosts.map((device) => ({ ...device, mcpUrl, approvalCode: "private" })) } });
    const output = await run(machinesList, {}, "schedule");
    expect(output).toMatchObject({ machines: accountSummaries(state) });
    expect(JSON.stringify(output)).not.toContain("private");
    expect(JSON.stringify(output)).not.toContain(mcpUrl);
    expect(JSON.stringify(output)).not.toContain(target.accountId);
    expect(requests("devices")).toEqual([{}]);
    expect(calls).toHaveLength(1);
    const labels = accountSummaries(state).map(({ label }) => label);
    expect(labels[0]).toBe(machine);
    expect(labels[0]).not.toBe(labels[1]);
    expect(accountLabel({ ...target, accountId: "Other" })).not.toBe(machine);
    expect(accountLabel({ ...target, linkedAt: "2026-06-11T00:00:00Z" })).not.toBe(machine);
  });

  it("routes account projects, work and readback to a single device using the returned label", async () => {
    const output = await run(t3Call, { machine, tool: "t3_project_list" }, "ingest");
    expect(output).toMatchObject({ result: { projects: [{ projectId: project.id }, { projectId: SCRATCH_PROJECT_ID }] } });
    grants.hostAccess.mockResolvedValue({ access: "approved", runtimeMode: "approval-required", grantId });
    const task = { ...destination, scratch: true, title: "Check", message: "Say OK" };
    await expect(run(threadLaunch, task, "ingest")).rejects.toThrow("waiting_owner");
    const result = await approved("launch", task);
    expect(result).toMatchObject({ threadId: launch.threadId, link, supervised: true });
    await expect(readAccountPromptResult(getStore(), { ...target, itemId: (result as { itemId: string }).itemId }))
      .rejects.toMatchObject({ code: "result_unavailable" });
    expect(await approved("launch", task)).toEqual(result);
    expect(requests("launch")).toEqual([expect.objectContaining({ ...target, projectId: SCRATCH_PROJECT_ID })]);
    const thread = { machine, threadId: launch.threadId, environmentId: target.environmentId };
    expect(await run(threadRead, thread, "schedule")).toMatchObject({ thread: { link }, items: [] });
    expect(await ownerRead(threadRead, thread)).toMatchObject({ thread: { link }, items: [{ text: "OK" }] });
    const generic = { machine, tool: "t3_thread_read", args: { threadId: launch.threadId } };
    expect(await run(t3Call, generic, "ingest")).toMatchObject({ result: { thread: { link }, items: [] } });
    expect(await ownerRead(t3Call, generic)).toMatchObject({ result: { thread: { link }, items: [{ text: "OK" }] } });
    expect(await ownerRead(threadsList, { machine })).toMatchObject({ threads: [{ link, title: "Test" }] });
    expect(await run(threadsList, { machine, limit: 3 }, "schedule")).toMatchObject({ threads: [{ link }] });
    expect(await run(threadWait, thread, "schedule")).toMatchObject({ result: { timedOut: false, thread: { link } } });
    for (const op of ["list", "read", "launch", "projects"]) {
      expect(requests(op).every((args) => args.accountId === target.accountId && args.environmentId === target.environmentId)).toBe(true);
    }
  });

  it("preserves complete 2,000-character chunks and the continuation cursor in thread_read", async () => {
    const read = routes.read;
    const text = "a".repeat(2_000);
    const afterPosition = 2 ** 49 - 1;
    const position = 2 ** 48 + 23;
    routes.read = async (args) => {
      const { body } = await read(args) as { body: Record<string, unknown> };
      return { body: {
        ...body, items: [{ type: "assistant", position, text }], nextPosition: position, hasMore: false, note: ACCOUNT_HISTORY_RESET,
      } };
    };
    const result = await ownerRead(threadRead, { machine, threadId: launch.threadId, afterPosition, limit: 1 });
    expect(result).toMatchObject({ items: [{ text, position }], nextPosition: position, hasMore: false, note: ACCOUNT_HISTORY_RESET });
    expect(requests("read")).toEqual([{ ...target, threadId: launch.threadId, afterPosition, limit: 1 }]);
  });

  it("cannot reroute to a peer or inject provider settings via an account tool", async () => {
    const base = { machine, title: "check", message: "check", scratch: true };
    for (const extra of [{ environmentId: "peer" }, { runtimeMode: "full-access" }, { modelSelection: { instanceId: "bad", model: "test" } }, { worktree: true }]) {
      await expect(run(threadLaunch, { ...base, ...extra })).rejects.toThrow();
    }
    await expect(run(t3Call, { machine, tool: "t3_thread_launch" })).rejects.toMatchObject({ code: "unsupported" });
    await expect(run(t3Call, { machine, tool: "t3_project_list", args: { accountId: "other" } })).rejects.toMatchObject({ code: "invalid_request" });
    await expect(run(t3Call, { machine, tool: "t3_project_list", environmentId: "other" })).rejects.toMatchObject({ code: "invalid_request" });
    await expect(run(t3Tools, { machine, name: "t3_pending_request" })).rejects.toMatchObject({ code: "unsupported" });
    expect(await run(t3Tools, { machine, name: "t3_thread_send" })).toMatchObject({ inputSchema: { type: "object" } });
    expect(calls.every(({ op }) => op === "status")).toBe(true);
  });

  it("binds approval to the existing turn, project, provider and model, even if the device remains idle", async () => {
    useFullGrant();
    for (const change of [{ latestRunId: "later-run" }, { projectId: "other" }, { providerInstanceId: "other" }, { model: "other" }]) {
      const { tool, context } = chat("send");
      const answer = await consent(tool, context);
      Object.assign(inspected, change);
      expect(await tool.approval.request(context)).toMatchObject({ type: "denied" });
      await expect(tool.execute(context.toolInput, answer)).rejects.toMatchObject({ code: "conflict" });
      Object.assign(inspected, expected);
    }
    inspected.pendingRequestCount = 1;
    const { tool, context } = chat("send");
    expect(await tool.approval.request(context)).toMatchObject({ type: "denied" });
    expect(requests("send")).toHaveLength(0);
  });

  it("accepts sends only from the approved path and binds transport retries to the same command", async () => {
    grants.hostAccess.mockImplementation(() => ({ access: "approved", grantId, runtimeMode: "approval-required" }));
    const args = { threadId: launch.threadId, message: "Follow up\n\nReport back" };
    const data = { ...destination, tool: "t3_thread_send", args };
    await expect(run(t3Call, data, "schedule")).rejects.toThrow("waiting_owner");
    await expect(callMachineTool(getStore(), machine, data.tool, args)).rejects.toMatchObject({ code: "denied" });
    await expect(callAccountTool(getStore(), machine, data.tool, args)).rejects.toMatchObject({ code: "denied" });
    expect(requests("send")).toHaveLength(0);
    const { tool, context } = chat("send");
    const answer = await consent(tool, context, data);
    await tool.execute(data, answer);
    await expect(tool.execute(data, answer)).rejects.toMatchObject({ code: "conflict" });
    expect(requests("send")).toHaveLength(1);
    const callKey = JSON.stringify([answer.session.id, answer.callId]);
    const retry = () => callAccountTool(getStore(), machine, data.tool, args, { sendId: callKey, grantId, expected });
    await retry();
    expect(requests("send")[0]).toEqual(requests("send")[1]);
    expect(requests("send")[0]).toMatchObject({ ...args, ...target, clientRequestId: expect.stringMatching(/^deputy-/) });
    grantId = randomUUID();
    await expect(retry()).rejects.toMatchObject({ code: "conflict" });
    expect(requests("send")).toHaveLength(2);
    for (const patch of [{ runtimeMode: "auto" }, { clientRequestId: "hidden" }, { environmentId: "other" }]) {
      await expect(tool.execute({ ...data, args: { ...args, ...patch } }, answer)).rejects.toMatchObject({ code: "invalid_request" });
    }
  });
});
