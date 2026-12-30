import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import * as storage from "../agent/lib/store";
import { manualToolDescription } from "../agent/lib/t3/account-tools";
import { callMachineTool, machineModels, writeMachineThread } from "../agent/lib/t3/client";
import { compactRead } from "../agent/lib/t3/compact";
import { connectionId } from "../agent/lib/t3/event-webhook";
import { saveMachine, sealToken, type Machine } from "../agent/lib/t3/machines";
import t3Models from "../agent/tools/t3_models";
import { tempStore } from "./helpers";
import { pilotCall } from "./pilot-helpers";

const caller = vi.hoisted(() => vi.fn());
vi.mock("../agent/lib/t3/transport", () => ({
  withToken: async (_url: string, _token: string, use: (client: unknown) => Promise<unknown>) => use({ callTool: caller }),
  isUnauthorized: () => false,
}));

const runtimeMode = "full-access";
const peer = { environmentId: "linked" };
const astra = { id: "gpt-6.3-astra", options: [
  { id: "reasoningEffort", values: ["low", "high", "persistent"] },
  { id: "_t3/session-mode", values: ["private"] },
] };
const opus = { id: "claude-opus-5-6", options: [
  { id: "effort", values: ["low", "high", "ultrathink"], default: "high" },
  { id: "ultracode", values: [true, false] },
] };
const codex = {
  driverKind: "codex", providerInstanceId: "c", displayName: "private", canRunChildTask: true, constraints: [], models: [astra],
};
const claude = { ...codex, providerInstanceId: "a", driverKind: "claudeAgent", models: [opus] };
const args = { ...peer, projectId: "demo", runtimeMode, message: "Task", clientRequestId: "deputy-test" };
const ok = (structuredContent: unknown) => ({ structuredContent });
const writes = () => caller.mock.calls.filter(([call]) => call.name === "t3_thread_launch").map(([call]) => call.arguments);
const host = (providers: unknown[]) => ok({ parentThreadId: null, runtimeMode, interactionMode: "default", providers });
let machine: Machine;
let store: ReturnType<typeof tempStore>;

beforeEach(async () => {
  vi.stubEnv("DEPUTY_ENCRYPTION_KEY", randomBytes(32).toString("base64"));
  machine = {
    label: "demo", environmentId: "local", mcpUrl: "https://fake.invalid/mcp", tokenEnc: sealToken("demo", "private"),
    accessLevel: runtimeMode, scope: "orchestration:read orchestration:operate settings:write", status: "active",
    connectedAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 60_000).toISOString(),
  };
  store = tempStore();
  await saveMachine(store, machine);
  caller.mockReset().mockImplementation(({ name, arguments: input }) => {
    if (name === "orchestrator_capabilities") return host([claude, codex]);
    if (name === "t3_project_read") return ok({ id: "demo", defaultModelSelection: null });
    if (name === "t3_thread_list") return ok({ threads: [{
      threadId: "t", projectId: "demo", interactionMode: "default", runtimeMode, latestRunId: "r", title: "private",
    }], total: 1, nextCursor: null });
    if (name === "t3_thread_launch") return ok({
      projectId: "demo", threadId: "t", runId: "r", status: "preparing", modelSelection: input.modelSelection,
      selection: { instanceId: "private" }, extra: "private",
    });
    throw new Error("Unexpected test tool");
  });
});
afterEach(() => { vi.unstubAllEnvs(); vi.restoreAllMocks(); });

describe("T3 delegation on manual machines", () => {
  const write = (overrides = {}, connection = connectionId(machine)) =>
    writeMachineThread(store, machine.label, "t3_thread_launch", { ...args, ...overrides }, connection, { taskKind: "complex" });

  it("uses the exact manual grant and checks the actual peer ceiling without a lower retry", async () => {
    vi.stubEnv("DEPUTY_OWNER_TOKEN", "test-token".repeat(4));
    vi.stubEnv("PUBLIC_BASE_URL", "https://deputy.example");
    vi.spyOn(storage, "getStore").mockReturnValue(store);
    const inspect = (mode?: string) => {
      const input = { machine: machine.label, ...peer, runtimeMode: mode };
      return (t3Models as unknown as { execute(data: unknown, ctx: unknown): Promise<unknown> })
        .execute(input, pilotCall("t3_models", input));
    };
    expect(await inspect()).toMatchObject({ runtimeMode });
    expect(await inspect("approval-required")).toMatchObject({ runtimeMode: "approval-required" });
    caller.mockResolvedValueOnce(ok({
      parentThreadId: null, runtimeMode: "approval-required", interactionMode: "default", providers: [codex],
    }));
    await expect(inspect()).rejects.toMatchObject({ code: "denied" });
    expect(caller).toHaveBeenCalledTimes(3);
    await saveMachine(store, { ...machine, accessLevel: "operate", scope: "orchestration:read orchestration:operate" });
    expect(await inspect()).toMatchObject({ runtimeMode: "approval-required" });
    await expect(inspect("full-access")).rejects.toMatchObject({ code: "mode_unavailable" });
    expect(caller).toHaveBeenCalledTimes(4);
    expect(caller.mock.calls.every(([call]) => call.arguments.environmentId === peer.environmentId)).toBe(true);
    expect(writes()).toHaveLength(0);
  });

  it("uses a bounded catalog, rechecks the linked environment and reports only the verified route", async () => {
    const catalog = await machineModels(store, machine.label, runtimeMode, peer.environmentId);
    expect(catalog.recommended).toEqual({ instanceId: "c", model: astra.id, effort: "high" });
    expect(catalog.models[1]).toMatchObject({ model: opus.id, ultracode: true, efforts: ["low", "high", "ultrathink"] });
    const result = await write();
    expect(result.result).toMatchObject({ selection: { instanceId: "c", model: astra.id, effort: "persistent" } });
    expect(writes()).toEqual([{ ...args, modelSelection: { instanceId: "c", model: astra.id, options: { reasoningEffort: "persistent" } } }]);
    expect(caller.mock.calls.map(([call]) => call.arguments.environmentId)).toEqual(Array(5).fill(peer.environmentId));
    expect(caller.mock.calls.at(-1)?.[0]).toEqual({ name: "t3_thread_list", arguments: {
      ...peer, allProjects: true, clientRequestId: args.clientRequestId, limit: 1,
    } });
    expect(caller.mock.calls.filter(([call]) => call.arguments.refresh)).toHaveLength(2);
    expect(JSON.stringify([catalog, writes(), result])).not.toContain("private");
  });

  it("does not reuse a retired recommendation, stale connection or undeclared owner option", async () => {
    await machineModels(store, machine.label, runtimeMode);
    caller.mockResolvedValueOnce(ok({ id: "demo" })).mockResolvedValueOnce(host([]));
    await expect(write()).rejects.toMatchObject({ code: "provider_unavailable" });
    await expect(write({}, "replaced")).rejects.toMatchObject({ code: "conflict" });
    await expect(write({ modelSelection: { instanceId: "c", model: astra.id, options: { other: "private" } } }))
      .rejects.toMatchObject({ code: "provider_unavailable" });
    expect(writes()).toHaveLength(0);
  });

  it.each(["replace", "expire", "revoke", "forget", "scope"])("rechecks the manual grant after capability probes (%s)", async (change) => {
    caller.mockResolvedValueOnce(ok({ id: "demo" })).mockImplementationOnce(async () => {
      if (change === "forget") await store.delete("machines/demo");
      else await saveMachine(store, {
        ...machine,
        ...(change === "replace" ? { tokenEnc: sealToken(machine.label, "replacement") } : {}),
        ...(change === "expire" ? { expiresAt: new Date(Date.now() - 1).toISOString() } : {}),
        ...(change === "revoke" ? { status: "needs_reauth" as const } : {}),
        ...(change === "scope" ? { scope: "orchestration:read orchestration:operate" } : {}),
      });
      return host([codex]);
    });
    await expect(write()).rejects.toMatchObject({ code: "conflict" });
    expect(writes()).toHaveLength(0);
  });

  it("respects a saved advertised effort without inheriting permission settings", async () => {
    caller.mockResolvedValueOnce(ok({ id: "demo", defaultModelSelection: {
      instanceId: "a", model: opus.id, options: [{ id: "effort", value: "low" }, { id: "_t3/session-mode", value: "private" }],
    } }));
    await write();
    expect(writes()[0].modelSelection).toEqual({ instanceId: "a", model: opus.id, options: { effort: "low" } });
  });

  it("retains an explicit approved effort and refuses a replay returning different options", async () => {
    const modelSelection = { instanceId: "c", model: astra.id, options: { reasoningEffort: "low" } };
    await write({ modelSelection });
    expect(writes()[0].modelSelection).toEqual(modelSelection);
    caller.mockResolvedValueOnce(host([codex])).mockResolvedValueOnce(ok({
      projectId: "demo", threadId: "t", runId: "r", status: "preparing",
      modelSelection: { ...modelSelection, options: { reasoningEffort: "high" } },
    }));
    await expect(write({ modelSelection, clientRequestId: "another" })).rejects.toMatchObject({ code: "uncertain" });
    expect(writes()).toHaveLength(2);
  });

  it.each(["approval-required", "full-access"])("never attributes a cached %s launch to another mode", async (mode) => {
    const changed = mode === "full-access" ? "approval-required" : "full-access";
    const send = async (option: string) => write({ runtimeMode: option });
    const response = caller.getMockImplementation()!;
    caller.mockImplementation(async (call) => call.name === "t3_thread_list"
      ? ok({ threads: [{ threadId: "t", projectId: "demo", interactionMode: "default", runtimeMode: mode }] })
      : response(call));
    expect((await send(mode)).result).toMatchObject({ runtimeMode: mode });
    await expect(send(changed)).rejects.toMatchObject({ code: "conflict" });
    expect(writes()).toHaveLength(1);
  });

  it("fails closed on missing, stale or conflicting metadata with no second launch after an ambiguous response", async () => {
    const row = { threadId: "t", projectId: "demo", runtimeMode, interactionMode: "default" };
    const response = caller.getMockImplementation()!;
    let cursor = 0;
    for (const metadata of [
      { threads: [] }, { threads: [row, row] }, { threads: [row], nextCursor: 1 }, { threads: [row], total: 2 },
      ...[{ threadId: "other" }, { runtimeMode: "approval-required" }, { runtimeMode: undefined },
        { projectId: "other" }, { interactionMode: "plan" }, { latestRunId: "newer" }].map((patch) => ({ threads: [{ ...row, ...patch }] })),
    ]) {
      const request = { clientRequestId: "missing-" + (++cursor) };
      caller.mockImplementation(async (call) => call.name === "t3_thread_list" ? ok(metadata) : response(call));
      await expect(write(request)).rejects.toMatchObject({ code: "uncertain" });
      await expect(write(request)).rejects.toMatchObject({ code: "uncertain" });
      expect(writes()).toHaveLength(cursor);
    }
  });

  it("never tries an unauthorized metadata read and accepts the mode directly when supplied", async () => {
    await saveMachine(store, { ...machine, scope: "orchestration:operate settings:write" });
    await expect(write()).rejects.toMatchObject({ code: "uncertain" });
    const response = caller.getMockImplementation()!;
    caller.mockImplementation(async (call) => {
      const raw = await response(call);
      return call.name === "t3_thread_launch" ? ok({ ...raw.structuredContent, runtimeMode }) : raw;
    });
    expect((await write({ clientRequestId: "verified" })).result).toMatchObject({ runtimeMode });
    expect(caller.mock.calls.some(([call]) => call.name === "t3_thread_list")).toBe(false);
  });
});

describe("T3 pilot on manual machines", () => {
  const thread = {
    threadId: "review", latestRunId: "prior", projectId: args.projectId, runtimeMode, status: "completed", interactionMode: "default",
    archived: false, pendingRequestCount: 0, activeRunId: null, model: astra.id, providerInstanceId: codex.providerInstanceId,
  };
  const followUp = { ...peer, runtimeMode, threadId: thread.threadId, message: "Finish checking.\nReport back.", clientRequestId: "request" };
  const send = (patch = {}) => writeMachineThread(store, machine.label, "t3_thread_send",
    { ...followUp, ...patch }, connectionId(machine), { expected: thread });
  const sends = () => caller.mock.calls.filter(([call]) => call.name === "t3_thread_send");
  const receipt = { threadId: thread.threadId, runId: "next", delivery: "queued" };

  it("allows only read operations and supported follow-ups through discovery, never generic writes", async () => {
    const blocked = ["t3_thread_launch", "t3_thread_interrupt", "t3_pending_request", "schedule_task", "list_scheduled_tasks",
      "delegate_task", "request_secret", "__proto__", "constructor"];
    const available = new Set([...blocked, "t3_thread_read", "t3_thread_send"]);
    expect(manualToolDescription(available)).toMatchObject({ tools: [{ name: "t3_thread_read" }, { name: "t3_thread_send" }] });
    const details = manualToolDescription(available, "t3_thread_send");
    expect(details).toMatchObject({ inputSchema: { additionalProperties: false, properties: {
      threadId: {}, message: {}, clientRequestId: {}, runtimeMode: {},
    } } });
    expect(JSON.stringify(details)).not.toMatch(/"steer"|"restart"|"outputSchema"|"freshContext"/);
    for (const name of blocked) expect(() => manualToolDescription(available, name)).toThrow();
    for (const name of [...blocked, "t3_thread_send"]) {
      await expect(callMachineTool(store, machine.label, name, followUp)).rejects.toMatchObject({ code: "denied" });
    }
    for (const patch of [{ view: "activity" }, { outputSchema: {} }, { mode: "steer" }, { tool: "t3_thread_send" }]) {
      await expect(callMachineTool(store, machine.label, "t3_thread_read", { ...patch, threadId: thread.threadId }))
        .rejects.toMatchObject({ code: "invalid_request" });
    }
    expect(caller).not.toHaveBeenCalled();
  });

  it("sends the exact text to an idle peer with the existing mode and model, never a steering instruction", async () => {
    caller.mockResolvedValueOnce(host([codex]))
      .mockResolvedValueOnce(ok({ thread, items: [{ text: "private" }] }))
      .mockResolvedValueOnce(ok({ ...receipt, text: "private" }));
    expect(await send()).toEqual({ isError: false, result: receipt });
    expect(caller.mock.calls.map(([call]) => call)).toEqual([
      { name: "orchestrator_capabilities", arguments: { ...peer, refresh: true } },
      { name: "t3_thread_read", arguments: { ...peer, threadId: thread.threadId, view: "messages", runLimit: 1, limit: 1, maxCharsPerItem: 1 } },
      { name: "t3_thread_send", arguments: {
        ...peer, threadId: thread.threadId, message: followUp.message, clientRequestId: followUp.clientRequestId, mode: "queue",
      } },
    ]);
  });

  it("does not deliver to an unverified, blocked, delegated or incompatible thread", async () => {
    for (const patch of [{ pendingRequestCount: 1 }, { pendingQuestionRequestIds: ["credential"] }, { activeRunId: "run" },
      { blockedOnThreadWait: true }, { pendingBackgroundTasks: [{}] }, { waitingForInput: true }, { status: "waiting" },
      { archived: true }, { readOnly: true }, { deletedAt: "now" }, { relationshipToParent: "subagent" }, { delegatedFrom: {} },
      { runtimeMode: "approval-required" }, { interactionMode: "plan" }, { threadId: "other" }, { pendingRequestCount: undefined }]) {
      caller.mockResolvedValueOnce(host([codex])).mockResolvedValueOnce(ok({ thread: { ...thread, ...patch } }));
      await expect(send()).rejects.toThrow();
    }
    caller.mockResolvedValueOnce(host([]));
    await expect(send()).rejects.toMatchObject({ code: "provider_unavailable" });
    for (const patch of [{ mode: "steer" }, { outputSchema: {} }, { freshContext: true }, { message: ["nested"] }]) {
      await expect(send(patch)).rejects.toMatchObject({ code: "invalid_request" });
    }
    expect(sends()).toHaveLength(0);
  });

  it("refuses a missing or stale target after the final model probe", async () => {
    await expect(writeMachineThread(store, machine.label, "t3_thread_send", followUp, connectionId(machine)))
      .rejects.toMatchObject({ code: "denied" });
    for (const patch of [{ latestRunId: "different" }, { projectId: "other" }, { model: "other" }, { providerInstanceId: "other" }]) {
      caller.mockResolvedValueOnce(host([codex])).mockResolvedValueOnce(ok({ thread: { ...thread, ...patch } }));
      await expect(send()).rejects.toMatchObject({ code: "conflict" });
    }
    expect(sends()).toHaveLength(0);
  });

  it("requires the same connection through the final follow-up preflight", async () => {
    caller.mockResolvedValueOnce(host([codex])).mockImplementationOnce(async () => {
      await saveMachine(store, { ...machine, tokenEnc: sealToken(machine.label, "replacement") });
      return ok({ thread });
    });
    await expect(send()).rejects.toMatchObject({ code: "conflict" });
    expect(sends()).toHaveLength(0);
  });

  it("reports uncertain delivery without trusting changed targets or a steering receipt", async () => {
    for (const patch of [{ threadId: "other" }, { projectId: "elsewhere" }, { runtimeMode: "auto" }, { delivery: "steered" }]) {
      caller.mockResolvedValueOnce(host([codex])).mockResolvedValueOnce(ok({ thread })).mockResolvedValueOnce(ok({ ...receipt, ...patch }));
      await expect(send()).rejects.toMatchObject({ code: "uncertain" });
    }
    expect(sends()).toHaveLength(4);
  });

  it("builds links from the connection, drops host commands and error fields, and preserves safe paging", async () => {
    caller.mockResolvedValueOnce(ok({
      thread: { ...thread, link: "t3-thread://v2/wrong/review" },
      items: [{ sourceThreadId: thread.threadId, type: "assistant_message", itemId: "item", text: "OK", nextTextOffset: 2 }],
    }));
    const response = await callMachineTool(store, machine.label, "t3_thread_read", {
      threadId: thread.threadId, view: "messages", itemId: "item", textOffset: 1,
    });
    const read = compactRead("t3_thread_read", response.result, { owner: true, environmentId: response.environmentId });
    expect(read).toMatchObject({ thread: { link: "t3-thread://v2/local/review" }, items: [{ text: "OK", nextTextOffset: 2 }] });
    const projects = compactRead("t3_project_list", {
      readinessMode: "full-access", defaultRuntimeMode: "full-access",
      projects: [{ id: "p", title: "Test", scripts: ["private"], workspaceRoot: "private", defaultModelSelection: { token: "private" } }],
    }, { owner: true });
    const links = compactRead("t3_environment_links", {
      links: [{ environmentId: "peer", status: "reachable", label: "Peer", lastError: "private" }], notListed: "private",
    }, { owner: true, environmentId: "local" });
    expect(projects).toMatchObject({ projects: [{ projectId: "p", title: "Test" }] });
    expect(projects).not.toHaveProperty("readinessMode");
    expect(projects).not.toHaveProperty("defaultRuntimeMode");
    expect(links).toMatchObject({ environmentId: "local", links: [{ environmentId: "peer", label: "Peer" }] });
    expect(JSON.stringify([read, projects, links])).not.toMatch(/private|wrong/);
  });
});
