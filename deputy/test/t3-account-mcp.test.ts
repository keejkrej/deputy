import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { describe, expect, it } from "vitest";

import {
  ACCOUNT_HISTORY_RESET, AccountError, accountOutputs, SCRATCH_PROJECT_ID, type AccountRuntimeMode,
} from "../agent/lib/t3/account-contract";
import { createAccountMcpOperations, isTextContinuation, type WithHost } from "../agent/lib/t3/account-mcp";

const now = "2026-03-04T00:00:00.000Z";
const device = { accountId: "owner", environmentId: "chosen-host", linkedAt: now };
const threadId = "mcp:launch:" + "1".repeat(64);
const projectId = "project:one";
const runId = "run:one";
const clientRequestId = "deputy-" + "0".repeat(32);
const launch = { ...device, projectId, title: "Test", message: "Say hello", clientRequestId };
const follow = { ...device, threadId, message: "Next", clientRequestId,
  expected: { projectId, providerInstanceId: "codex", model: "selected", latestRunId: runId } };
const read = { ...device, threadId, limit: 10 };
const full = { runtimeMode: "full-access", grantId: "11111111-2222-4333-8444-555555555555" } as const;
const selection = { instanceId: "codex", model: "selected" };
const astra = { id: "gpt-6.3-astra", options: [{ id: "reasoningEffort", values: ["low", "high", "persistent"] }] };
const defaultSelection = { instanceId: "codex", model: astra.id, options: { reasoningEffort: "high" } };
const defaultSummary = { instanceId: "codex", model: astra.id, effort: "high" };
const opus = { id: "claude-opus-5-6", options: [
  { id: "effort", values: ["low", "high", "ultrathink"] }, { id: "ultracode", values: [false, true] },
] };
const project = {
  id: projectId, title: "Demo", defaultThreadEnvMode: "worktree",
  defaultModelSelection: { ...selection, options: [{ id: "_t3/session-mode", value: "yolo" }] },
  scripts: [{ runOnWorktreeCreate: true, command: "private" }], workspaceRoot: "/private", deletedAt: null,
};
const item = {
  position: 0, sourceThreadId: threadId, itemId: "item:one", type: "user_message", runId,
  text: "Prompt", textTruncated: false, status: "completed", visibility: "local", commandOutput: "private",
};
const reply = { ...item, position: 1, itemId: "item:two", type: "assistant_message", text: "Hello" };
type Args = Record<string, unknown>;
type Reply = { structuredContent?: unknown; isError?: boolean; content?: { type: string; text: string }[] };
type Handler = (args: Args) => Reply;
const ok = (structuredContent: unknown): Reply => ({ structuredContent, content: [] });
const failed = (code: string, message = "private"): Reply => ({
  isError: true, content: [{ type: "text", text: JSON.stringify({ _tag: "OrchestratorMcpFailure", code, message }) }],
});

function fixture(allowProvider?: Parameters<typeof createAccountMcpOperations>[1]) {
  const thread = {
    threadId, projectId, status: "completed", latestRunId: runId, activeRunId: null as string | null, itemCount: 2,
    title: "Demo", runtimeMode: "approval-required", interactionMode: "default", archived: false, readOnly: false,
    settled: false, pendingRequestCount: 0, updatedAt: now, worktreePath: "/private", createdBy: "agent", creationSource: "mcp",
    providerInstanceId: selection.instanceId, model: selection.model,
  };
  const page = { thread, items: [{ ...item }, { ...reply }], hasMore: false, nextPosition: 1, recentRuns: [{ private: true }] };
  const capabilities = {
    parentThreadId: null as string | null, runtimeMode: "approval-required", interactionMode: "default",
    providers: [{
      providerInstanceId: "codex", driverKind: "codex", displayName: "Codex", runtimeModes: ["approval-required", "full-access"],
      canRunChildTask: true, canRunCrossProviderChildTask: true, constraints: [] as string[],
      models: [{ id: "selected", favorite: true }, astra] as {
        id: string; favorite?: true; options?: { id: string; values: unknown[] }[];
      }[],
    }],
  };
  const receipt = { threadId, projectId, runId, status: "preparing", modelSelection: { ...selection } };
  const handlers: Record<string, Handler> = {
    orchestrator_capabilities: () => ok(capabilities),
    t3_project_list: () => ok({ projects: [project], nextCursor: null }),
    t3_project_read: () => ok(project),
    t3_thread_launch: ({ modelSelection }) => ok({ ...receipt, modelSelection: {
      ...receipt.modelSelection, options: (modelSelection as { options?: unknown }).options,
    } }),
    t3_thread_list: (args) => ok({ threads: [thread], projectId: args.projectId ?? null, total: 1, nextCursor: null }),
    t3_thread_read: () => ok(page),
    t3_thread_send: () => ok({ threadId, runId, status: "queued", delivery: "queued" }),
  };
  const calls: { name: string; args: Args }[] = [];
  const client = {
    async callTool(request: { name: string; arguments: Args }, _: unknown, options: { timeout: number; signal: AbortSignal }) {
      expect(options.timeout).toBeGreaterThan(0);
      expect(options.signal.aborted).toBe(false);
      calls.push({ name: request.name, args: request.arguments });
      return handlers[request.name](request.arguments);
    },
  } as unknown as Client;
  const session: { mode: AccountRuntimeMode } = { mode: "approval-required" };
  const withHost: WithHost = async (target, use) => {
    expect(target).toEqual(device);
    return use(client, session.mode);
  };
  const restart = () => createAccountMcpOperations(withHost, allowProvider);
  const sent = (name: string) => calls.filter((call) => call.name === name).map((call) => call.args);
  return { ...restart(), restart, calls, handlers, sent, capabilities, thread, receipt, page, session };
}

function fullHost() {
  const host = fixture();
  host.session.mode = host.capabilities.runtimeMode = host.thread.runtimeMode = full.runtimeMode;
  return host;
}

describe("T3 external-agent tools on one authorized host", () => {
  it.each([["routine", "low"], ["normal", "high"], ["complex", "persistent"]] as const)(
    "uses live Astra effort for %s delegations and never forwards unrelated options", async (taskKind, effort) => {
      const host = fixture();
      const model = "gpt-6.3-astra";
      const available = { id: model, options: [
        { id: "reasoningEffort", values: ["low", "high", "persistent"] },
        { id: "_t3/session-mode", values: ["yolo"] },
      ] };
      host.capabilities.providers[0].models = [available];
      host.handlers.t3_project_read = () => ok({ ...project, defaultModelSelection: null });
      host.thread.model = host.receipt.modelSelection.model = model;
      const result = await host.launch({ ...launch, taskKind });
      expect(host.sent("t3_thread_launch")).toMatchObject([{
        modelSelection: { instanceId: "codex", model, options: { reasoningEffort: effort } },
      }]);
      expect(result).toMatchObject({ selection: { instanceId: "codex", model, effort } });
      expect(JSON.stringify(host.calls)).not.toContain("session-mode");
    },
  );

  it.each([["routine", "low", false], ["normal", "high", false], ["complex", "high", true]] as const)(
    "uses live Opus settings for %s delegations and distinguishes Ultracode from ultrathink", async (taskKind, effort, ultra) => {
      const host = fullHost();
      Object.assign(host.capabilities.providers[0], { providerInstanceId: "claude", driverKind: "claudeAgent", models: [opus] });
      host.handlers.t3_project_read = () => ok({ ...project, defaultModelSelection: null });
      host.thread.model = host.receipt.modelSelection.model = opus.id;
      host.thread.providerInstanceId = host.receipt.modelSelection.instanceId = "claude";
      const result = await host.launch({ ...launch, ...full, taskKind });
      const expected = { effort, ...(ultra ? { ultracode: true } : {}) };
      expect(host.sent("t3_thread_launch")[0].modelSelection).toEqual({ instanceId: "claude", model: opus.id, options: expected });
      expect(result.selection).toEqual({ instanceId: "claude", model: opus.id, ...expected });
    },
  );

  it("keeps supervised hard Opus work at high and reports that Ultracode needs Full access", async () => {
    const host = fixture();
    Object.assign(host.capabilities.providers[0], { driverKind: "claudeAgent", models: [opus] });
    host.handlers.t3_project_read = () => ok({ ...project, defaultModelSelection: null });
    host.thread.model = host.receipt.modelSelection.model = opus.id;
    const result = await host.launch({ ...launch, taskKind: "complex" });
    expect(host.sent("t3_thread_launch")[0].modelSelection).toEqual({
      instanceId: "codex", model: opus.id, options: { effort: "high" },
    });
    expect(result.selection).toMatchObject({ effort: "high", limitation: "ultracode_requires_full_access" });
  });

  it("refreshes truncated catalogs and exposes only bounded eligible model IDs and thinking settings", async () => {
    const host = fixture();
    const [source] = host.capabilities.providers;
    const many = Array.from({ length: 44 }, (_, i) => ({ id: "new-release-" + i, label: "private" }));
    host.handlers.orchestrator_capabilities = ({ search }) => ok({ ...host.capabilities, providers: [
      { ...source, displayName: "private", omittedModels: 1, models: search ? [astra] : many },
      { ...source, providerInstanceId: "private", constraints: ["disabled"] },
    ] });
    const output = accountOutputs.models.parse(await host.models({ ...device, taskKind: "complex" }));
    expect(output.models).toHaveLength(40);
    expect(output.truncated).toBe(true);
    expect(output.models[0]).toMatchObject({ model: astra.id, efforts: ["low", "high", "persistent"] });
    expect(output.models[1].model).toBe("new-release-0");
    expect(output.recommended).toEqual({ instanceId: "codex", model: astra.id, effort: "persistent" });
    expect(JSON.stringify(output)).not.toContain("private");
    expect(host.sent("orchestrator_capabilities")).toEqual([{ refresh: true }, { search: astra.id }]);
    expect(host.sent("t3_thread_launch")).toHaveLength(0);
  });

  it("honors advertised explicit overrides and refuses unsupported efforts or raw permission options", async () => {
    const host = fullHost();
    const preferred = { instanceId: "codex", model: astra.id, options: { reasoningEffort: "low" as const } };
    host.receipt.modelSelection.model = host.thread.model = astra.id;
    await host.launch({ ...launch, ...full, taskKind: "complex", preferred });
    expect(host.sent("t3_thread_launch")[0].modelSelection).toEqual(preferred);
    for (const options of [{ effort: "low" }, { reasoningEffort: "medium" }, { ultracode: true }] as const) {
      await expect(host.launch({ ...launch, ...full, preferred: { ...preferred, options } }))
        .rejects.toMatchObject({ code: "provider_unavailable" });
    }
    const unsafe = { ...preferred, options: { ...preferred.options, "_t3/session-mode": "yolo" } };
    await expect(host.launch({ ...launch, ...full, preferred: unsafe })).rejects.toMatchObject({ code: "invalid_request" });
    await expect(fixture().launch({ ...launch, preferred })).rejects.toMatchObject({ code: "invalid_request" });
    expect(host.sent("t3_thread_launch")).toHaveLength(1);
  });

  it("uses only an available preferred route, preserving pinned models and matching scoped exhaustion", async () => {
    const host = fullHost();
    const [source] = host.capabilities.providers;
    const other = { ...source, providerInstanceId: "claude", driverKind: "claudeAgent", models: [opus] };
    const window = { id: "primary", usedPercent: 100, modelIds: [astra.id], resetsAt: new Date(Date.now() + 60_000).toISOString() };
    const usageLimits = { checkedAt: new Date().toISOString(), windows: [window] };
    const providers = [{ ...source, usageLimits }, other];
    host.handlers.orchestrator_capabilities = () => ok({ ...host.capabilities, providers });
    const check = () => host.models({ ...device, ...full, taskKind: "complex" });
    expect((await check()).recommended).toEqual({ instanceId: "claude", model: opus.id, effort: "high", ultracode: true });
    host.handlers.t3_project_read = () => ok({ ...project, defaultModelSelection: defaultSelection });
    await expect(host.launch({ ...launch, ...full })).rejects.toMatchObject({ code: "provider_unavailable" });
    host.handlers.t3_project_read = () => ok({ ...project, defaultModelSelection: null });
    host.receipt.modelSelection.instanceId = host.thread.providerInstanceId = "claude";
    host.receipt.modelSelection.model = host.thread.model = opus.id;
    await host.launch({ ...launch, ...full, taskKind: "complex" });
    expect(host.sent("t3_thread_launch")).toHaveLength(1);
    expect(host.sent("t3_thread_launch")[0].modelSelection).toMatchObject({ model: opus.id, options: { effort: "high", ultracode: true } });
    window.modelIds = ["another"];
    expect((await check()).recommended?.model).toBe(astra.id);
    window.modelIds = [astra.id];
    window.resetsAt = new Date(Date.now() - 60_000).toISOString();
    expect((await check()).recommended?.model).toBe(astra.id);
  });

  it("recognizes only applicable Claude weekly pools and standalone Codex credits", async () => {
    const host = fixture();
    const [source] = host.capabilities.providers;
    const other = { ...source, providerInstanceId: "claude", driverKind: "claudeAgent", models: [opus] };
    const checkedAt = new Date().toISOString();
    const credits = { checkedAt, windows: [{ id: "individual", usedPercent: 100 }] };
    const weekly = { checkedAt, windows: [{ id: "seven_day_opus", usedPercent: 100 }] };
    host.handlers.orchestrator_capabilities = () => ok({ ...host.capabilities, providers: [
      { ...source, usageLimits: credits }, { ...other, usageLimits: weekly },
    ] });
    expect((await host.models(device)).recommended).toBeNull();
    weekly.windows[0].id = "seven_day_sonnet";
    expect((await host.models(device)).recommended?.model).toBe(opus.id);
    for (const id of ["primary", "secondary"]) {
      credits.windows[1] = { id, usedPercent: 70 };
      expect((await host.models(device)).recommended?.model).toBe(astra.id);
    }
    credits.windows[1].usedPercent = 100;
    expect((await host.models(device)).recommended?.model).toBe(opus.id);
    weekly.windows = [{ id: "monthly_spend", usedPercent: 100 }, { id: "five_hour", usedPercent: 20 }];
    expect((await host.models(device)).recommended?.model).toBe(opus.id);
    expect(host.sent("t3_thread_launch")).toHaveLength(0);
  });

  it("does not invent effort, confuse ultrathink with Ultracode or change a continuation", async () => {
    const host = fullHost();
    const [source] = host.capabilities.providers;
    source.models = [{ id: astra.id, options: [{ id: "reasoningEffort", values: ["low"] }] }];
    host.handlers.t3_project_read = () => ok({ ...project, defaultModelSelection: null });
    await expect(host.launch({ ...launch, ...full, taskKind: "complex" })).rejects.toMatchObject({ code: "provider_unavailable" });
    host.thread.model = astra.id;
    await host.send({ ...follow, ...full, expected: { ...follow.expected, model: astra.id } });
    expect(host.sent("t3_thread_send")[0]).not.toHaveProperty("modelSelection");
    host.capabilities.providers.push({
      ...source, providerInstanceId: "claude", driverKind: "claudeAgent", models: [{ ...opus, options: [opus.options[0]] }],
    });
    const status = await host.models({ ...device, ...full, taskKind: "complex" });
    expect(status.recommended).toEqual({ instanceId: "claude", model: opus.id, effort: "high", limitation: "ultracode_unavailable" });
    expect(host.sent("t3_thread_launch")).toHaveLength(0);
  });

  it.each(["usage_limit", "429", "orchestration_error"])("never reissues a possibly received %s write", async (code) => {
    const host = fixture();
    host.handlers.t3_project_read = () => ok({ ...project, defaultModelSelection: null });
    host.capabilities.providers.push({
      ...host.capabilities.providers[0], providerInstanceId: "claude", driverKind: "claudeAgent", models: [opus],
    });
    host.handlers.t3_thread_launch = () => failed(code, "usage_limit");
    await expect(host.launch(launch)).rejects.toMatchObject({ code: "uncertain" });
    expect(host.sent("t3_thread_launch")).toHaveLength(1);
  });

  it("refreshes project preflight before marking a newly available task route unavailable", async () => {
    const host = fixture();
    const [source] = host.capabilities.providers;
    const lowOnly = { id: astra.id, options: [{ id: "reasoningEffort", values: ["low"] }] };
    host.handlers.orchestrator_capabilities = ({ refresh }) => ok({ ...host.capabilities, providers:
      refresh ? [{ ...source, models: [lowOnly] }] : [],
    });
    const check = () => host.projects({ ...device, taskKind: "routine" });
    expect((await check()).projects[0]).toMatchObject({ id: SCRATCH_PROJECT_ID, ready: true });
    expect((await host.projects(device)).projects[0]).toMatchObject({ id: SCRATCH_PROJECT_ID, ready: false });
    expect(host.sent("orchestrator_capabilities")).toEqual([{ refresh: true }, { refresh: true }]);
  });

  it("pages project metadata without activating Scratch or exposing paths, scripts or provider options", async () => {
    const host = fixture();
    host.handlers.t3_project_list = ({ cursor }) => cursor === 0
      ? ok({ projects: [project], nextCursor: 1 })
      : ok({ projects: [{ ...project, id: "archive", archivedAt: now }, { ...project, id: "other" }], nextCursor: null });
    const result = await host.projects(device);
    expect(result).toEqual({ scratch: true, projects: [
      { id: SCRATCH_PROJECT_ID, name: "No project", ready: true },
      { id: projectId, name: "Demo", ready: true },
      { id: "other", name: "Demo", ready: true },
    ] });
    expect(host.sent("t3_project_list")).toEqual([{ cursor: 0, limit: 100 }, { cursor: 1, limit: 100 }]);
    expect(host.calls.map((c) => c.name)).toEqual(["orchestrator_capabilities", "t3_project_list", "t3_project_list"]);
  });

  it("launches Scratch with verified Astra high and no caller model options, peer, script or workspace inputs", async () => {
    const host = fixture();
    host.receipt.projectId = host.thread.projectId = "host-scratch";
    host.receipt.modelSelection.model = host.thread.model = astra.id;
    host.capabilities.providers[0].models.unshift({ id: "first" });
    const request = { ...launch, projectId: SCRATCH_PROJECT_ID, modelSelection: { options: {} },
      workspaceStrategy: { type: "worktree" }, environment: "peer", attachments: [{ command: "private" }] };
    const result = accountOutputs.launch.parse(await host.launch(request));
    expect(result).toEqual({ threadId, runId, status: "preparing", selection: defaultSummary });
    expect(host.calls).toEqual([
      { name: "orchestrator_capabilities", args: { refresh: true } },
      { name: "t3_thread_launch", args: {
        scratch: true, title: launch.title, message: launch.message, runtimeMode: "approval-required",
        interactionMode: "default", clientRequestId, generateTitle: false, modelSelection: defaultSelection,
      } },
      { name: "t3_thread_read", args: { threadId, view: "messages", runLimit: 1, limit: 1, maxCharsPerItem: 2_000 } },
    ]);
    const page = await host.read(read);
    expect(page.thread).toMatchObject({ threadId, projectId: "host-scratch", latestRunId: runId, status: "completed",
      runtimeMode: "approval-required", waitingForInput: false });
    expect(page.items.at(-1)).toEqual({ position: 1, type: "assistant", text: "Hello", runId });
  });

  it("honors the advertised project model and host workspace without forwarding provider options", async () => {
    const host = fixture();
    host.capabilities.providers[0].models = [{ id: "favorite", favorite: true }, { id: "selected" }];
    await host.launch(launch);
    expect(host.sent("t3_project_read")).toEqual([{ projectId }]);
    expect(host.sent("t3_thread_launch")).toEqual([{
      projectId, title: launch.title, message: launch.message, runtimeMode: "approval-required",
      interactionMode: "default", clientRequestId, generateTitle: false, modelSelection: selection,
    }]);
    expect(host.calls.every(({ args }) => !("environmentId" in args))).toBe(true);
  });

  it.each([projectId, SCRATCH_PROJECT_ID])("launches %s under the owner's exact Full grant and verifies the result", async (id) => {
    const host = fullHost();
    const scratch = id === SCRATCH_PROJECT_ID;
    if (scratch) {
      host.receipt.projectId = host.thread.projectId = "host-scratch";
      host.receipt.modelSelection.model = host.thread.model = astra.id;
    }
    host.capabilities.providers[0].runtimeModes = [full.runtimeMode];
    expect((await host.projects({ ...device, ...full })).projects.find((p) => p.id === id)?.ready).toBe(true);
    const request = { ...launch, ...full, projectId: id, modelSelection: { options: { permissionMode: "private" } },
      workspaceStrategy: { type: "worktree" }, environment: "peer", attachments: [{ command: "private" }] };
    const result = accountOutputs.launch.parse(await host.launch(request));
    expect(result).toEqual({ threadId, runId, status: "preparing", runtimeMode: full.runtimeMode,
      selection: scratch ? defaultSummary : { ...selection, limitation: "effort_unavailable" } });
    expect(host.sent("t3_thread_launch")).toEqual([{
      ...(scratch ? { scratch: true } : { projectId }),
      title: launch.title, message: launch.message, runtimeMode: full.runtimeMode,
      interactionMode: "default", clientRequestId, generateTitle: false, modelSelection: scratch ? defaultSelection : selection,
    }]);
    expect(host.sent("t3_project_read")).toEqual(scratch ? [] : [{ projectId }]);
    expect(host.sent("t3_thread_read")).toHaveLength(1);
    expect(host.calls.every(({ args }) => !("environmentId" in args) && !("grantId" in args))).toBe(true);
  });

  it("requires a bound Full request and exact host ceiling, including for previously supervised requests", async () => {
    const host = fixture();
    for (const grantId of [undefined, "", "invalid"]) {
      await expect(host.launch({ ...launch, ...full, grantId })).rejects.toMatchObject({ code: "approval_required" });
    }
    for (const runtimeMode of [null, "auto", "inherit", "auto-accept-edits"]) {
      const request = { ...launch, ...full, runtimeMode } as typeof launch & { runtimeMode: AccountRuntimeMode };
      await expect(host.launch(request)).rejects.toMatchObject({ code: "invalid_request" });
    }
    await expect(host.launch({ ...launch, ...full })).rejects.toMatchObject({ code: "mode_unavailable" });
    await expect(host.send({ ...follow, ...full })).rejects.toMatchObject({ code: "mode_unavailable" });
    expect(host.calls).toEqual([]);
    const wider = fullHost();
    await expect(wider.launch(launch)).rejects.toMatchObject({ code: "supervision_required" });
    await expect(wider.send(follow)).rejects.toMatchObject({ code: "supervision_required" });
    expect(wider.calls).toEqual([]);
    const explicit = await host.launch({ ...launch, runtimeMode: "approval-required" });
    expect(explicit.runtimeMode).toBe("approval-required");
  });

  it("checks the effective Full ceiling on every operation and never retries a narrower launch", async () => {
    for (const changes of [
      { runtimeMode: "approval-required" }, { runtimeMode: "auto" }, { parentThreadId: "caller" }, { interactionMode: "plan" },
    ]) {
      const host = fullHost();
      Object.assign(host.capabilities, changes);
      for (const action of [
        () => host.projects({ ...device, ...full }), () => host.launch({ ...launch, ...full }),
        () => host.send({ ...follow, ...full }), () => host.read({ ...read, ...full }),
        () => host.list({ ...device, ...full, limit: 1 }),
      ]) await expect(action()).rejects.toMatchObject({ code: "mode_unavailable" });
      expect(host.calls.map((c) => c.name)).toEqual(Array(5).fill("orchestrator_capabilities"));
    }
    const host = fullHost();
    host.handlers.t3_thread_launch = () => failed("runtime_mode_escalation_denied");
    await expect(host.launch({ ...launch, ...full })).rejects.toMatchObject({ code: "mode_unavailable" });
    expect(host.sent("t3_thread_launch").map((args) => args.runtimeMode)).toEqual([full.runtimeMode]);
  });

  it("refuses incompatible Full project and follow-up providers without substituting a Supervised mode", async () => {
    for (const patch of [
      { runtimeModes: ["approval-required"] }, { runtimeModes: [] }, { canRunChildTask: false }, { models: [] },
    ]) {
      const host = fullHost();
      Object.assign(host.capabilities.providers[0], patch);
      expect((await host.projects({ ...device, ...full })).projects.every((p) => !p.ready)).toBe(true);
      await expect(host.launch({ ...launch, ...full })).rejects.toMatchObject({ code: "provider_unavailable" });
      await expect(host.send({ ...follow, ...full })).rejects.toMatchObject({ code: "provider_unavailable" });
      expect(host.sent("t3_thread_launch")).toHaveLength(0);
      expect(host.sent("t3_thread_send")).toHaveLength(0);
    }
  });

  it("accepts T3's omitted provider restrictions and never downgrades on a later provider rejection", async () => {
    const host = fullHost();
    Object.assign(host.capabilities.providers[0], { runtimeModes: undefined });
    expect(await host.launch({ ...launch, ...full })).toMatchObject({ runtimeMode: full.runtimeMode });
    host.handlers.t3_thread_launch = () => failed("invalid_request", "Provider codex does not offer runtime mode full-access.");
    await expect(host.launch({ ...launch, ...full, clientRequestId: "deputy-" + "2".repeat(32) }))
      .rejects.toMatchObject({ code: "provider_unavailable" });
    expect(host.sent("t3_thread_launch").map((args) => args.runtimeMode)).toEqual([full.runtimeMode, full.runtimeMode]);
  });

  it("reports an uncertain write if the launched project, mode or actual thread differ", async () => {
    for (const patch of [{ projectId: "elsewhere" }, { runtimeMode: "approval-required" }, { interactionMode: "plan" }]) {
      const host = fullHost();
      Object.assign(host.receipt, patch);
      await expect(host.launch({ ...launch, ...full })).rejects.toMatchObject({ code: "uncertain" });
      expect(host.sent("t3_thread_launch")).toHaveLength(1);
    }
    for (const patch of [{ projectId: "elsewhere" }, { threadId: "other" }, { runtimeMode: "approval-required" },
      { interactionMode: "plan" }, { providerInstanceId: "another" }, { model: "another" }]) {
      const host = fullHost();
      Object.assign(host.thread, patch);
      await expect(host.launch({ ...launch, ...full })).rejects.toMatchObject({ code: "uncertain" });
      expect(host.sent("t3_thread_launch")).toHaveLength(1);
    }
  });

  it("allows general read-only history and checks the original tracked mode on every page", async () => {
    const host = fixture();
    host.thread.runtimeMode = "full-access";
    expect((await host.read(read)).thread.runtimeMode).toBe("full-access");
    expect((await host.list({ ...device, limit: 1 })).threads[0].runtimeMode).toBe("full-access");
    await expect(host.read({ ...read, runtimeMode: "approval-required" })).rejects.toMatchObject({ code: "supervision_required" });
    await expect(host.send(follow)).rejects.toMatchObject({ code: "supervision_required" });
    const owner = fullHost();
    owner.handlers.t3_thread_read = (args) => ok({ ...owner.page,
      thread: args.itemId ? { ...owner.thread, runtimeMode: "approval-required" } : owner.thread,
      items: [args.itemId ? reply : { ...reply, textTruncated: true, nextTextOffset: 5 }],
    });
    const first = await owner.read({ ...read, ...full });
    await expect(owner.read({ ...read, ...full, afterPosition: first.nextPosition! })).rejects.toMatchObject({ code: "mode_unavailable" });
  });

  it("refuses a stale idle run, project, provider or model before the account write", async () => {
    for (const patch of [{ latestRunId: "another" }, { projectId: "other" }, { providerInstanceId: "other" }, { model: "other" }]) {
      const host = fullHost();
      Object.assign(host.thread, patch);
      await expect(host.send({ ...follow, ...full })).rejects.toMatchObject({ code: "conflict" });
      expect(host.sent("t3_thread_send")).toHaveLength(0);
    }
  });

  it("distinguishes an active worker from a pending owner request", async () => {
    const host = fixture();
    Object.assign(host.thread, { status: "waiting", blockedOnThreadWait: true });
    expect((await host.read(read)).thread).toMatchObject({ status: "running", waitingForInput: false });
    host.thread.pendingRequestCount = 1;
    expect((await host.read(read)).thread.waitingForInput).toBe(true);
  });

  it("sends a Full follow-up only to the same idle, writable Full thread and verifies the write", async () => {
    const host = fullHost();
    const request = { ...follow, ...full };
    const result = await host.send(request);
    expect(result).toEqual({ threadId, runId, status: "queued", runtimeMode: "full-access" });
    expect(host.calls.map((c) => c.name)).toEqual([
      "orchestrator_capabilities", "t3_thread_read", "t3_thread_send", "t3_thread_read",
    ]);
    expect(host.sent("t3_thread_send")).toEqual([{ threadId, message: follow.message, mode: "queue", clientRequestId }]);
    for (const patch of [{ runtimeMode: "approval-required" }, { readOnly: true }, { archived: true },
      { interactionMode: "plan" }, { activeRunId: runId }, { waitingForInput: true },
      { pendingQuestionRequestIds: ["private"] }, { pendingBackgroundTasks: [{}] }, { blockedOnThreadWait: true },
      { relationshipToParent: "subagent" }, { delegatedFrom: { threadId: "parent" } }, { deletedAt: now }]) {
      const blocked = fullHost();
      Object.assign(blocked.thread, patch);
      await expect(blocked.send(request)).rejects.toBeInstanceOf(AccountError);
      expect(blocked.sent("t3_thread_send")).toHaveLength(0);
    }
    for (const patch of [{ runtimeMode: "approval-required" }, { projectId: "another" }, { threadId: "another" },
      { providerInstanceId: "another" }, { model: "another" }]) {
      const changed = fullHost();
      changed.handlers.t3_thread_send = () => {
        Object.assign(changed.thread, patch);
        return ok({ threadId, runId, status: "queued", delivery: "queued" });
      };
      await expect(changed.send(request)).rejects.toMatchObject({ code: "uncertain" });
      expect(changed.sent("t3_thread_send")).toHaveLength(1);
    }
  });

  it("asks for an owner choice when neither automatic route is available", async () => {
    const host = fixture();
    host.handlers.t3_project_read = () => ok({ ...project, defaultModelSelection: null });
    host.capabilities.providers[0].models = [{ id: "selected" }, { id: "another" }];
    host.capabilities.providers.unshift({
      ...host.capabilities.providers[0], providerInstanceId: "disabled", canRunChildTask: false,
      constraints: ["Provider instance is disabled."], models: [{ id: "blocked", favorite: true }],
    });
    await expect(host.launch(launch)).rejects.toMatchObject({ code: "provider_unavailable" });
    expect(host.sent("t3_thread_launch")).toHaveLength(0);
  });

  it("requires a runnable, unconstrained supervised adapter and an advertised model", async () => {
    for (const patch of [
      { canRunChildTask: false },
      { constraints: ["Provider executable is not installed."] },
      { canRunChildTask: false, constraints: ["Provider is not authenticated."] },
      { canRunChildTask: false, constraints: ["Provider status is error."] },
      { runtimeModes: ["full-access"] },
      { models: [] },
    ]) {
      const host = fixture();
      Object.assign(host.capabilities.providers[0], patch);
      expect((await host.projects(device)).projects.every((p) => p.reason === "provider_unavailable")).toBe(true);
      await expect(host.launch(launch)).rejects.toMatchObject({ code: "provider_unavailable" });
      await expect(host.launch({ ...launch, projectId: SCRATCH_PROJECT_ID })).rejects.toMatchObject({ code: "provider_unavailable" });
      await expect(host.send(follow)).rejects.toMatchObject({ code: "provider_unavailable" });
      expect(host.sent("t3_thread_launch")).toHaveLength(0);
      expect(host.sent("t3_thread_send")).toHaveLength(0);
    }
  });

  it("does not substitute another provider or model for an unavailable explicit project default", async () => {
    const host = fixture();
    host.capabilities.providers[0].models = [{ id: "different" }];
    host.capabilities.providers.push({
      ...host.capabilities.providers[0], providerInstanceId: "different", models: [{ id: "selected", favorite: true }, astra],
    });
    const choices = await host.projects(device);
    expect(choices.projects.find((p) => p.id === projectId)?.reason).toBe("provider_unavailable");
    expect(choices.projects.find((p) => p.id === SCRATCH_PROJECT_ID)?.ready).toBe(true);
    await expect(host.launch(launch)).rejects.toMatchObject({ code: "provider_unavailable" });
    expect(host.sent("t3_thread_launch")).toHaveLength(0);
  });

  it("searches a truncated catalog for the exact saved model and rechecks eligibility", async () => {
    const host = fixture();
    const matching = host.capabilities.providers[0];
    host.handlers.orchestrator_capabilities = ({ search }) => ok({ ...host.capabilities, providers: [
      search ? matching : { ...matching, omittedModels: 1, models: [{ id: "short-list" }] },
    ] });
    await host.launch(launch);
    expect(host.sent("orchestrator_capabilities")).toEqual([{ refresh: true }, { search: selection.model }]);
    expect(host.sent("t3_thread_launch")[0].modelSelection).toEqual(selection);
    host.handlers.orchestrator_capabilities = ({ search }) => ok({ ...host.capabilities, providers: [
      search ? { ...matching, canRunChildTask: false } : { ...matching, omittedModels: 1, models: [{ id: "short-list" }] },
    ] });
    await expect(host.launch(launch)).rejects.toMatchObject({ code: "provider_unavailable" });
    expect(host.sent("t3_thread_launch")).toHaveLength(1);
  });

  it("supports an extra narrowing filter for a local trial without blocking owner choices in production", async () => {
    const trial = fixture(({ driverKind, providerInstanceId }) => driverKind === "codex" && providerInstanceId === "codex");
    const gateway = {
      ...trial.capabilities.providers[0], providerInstanceId: "vercel-gateway", driverKind: "opencode",
      displayName: "Vercel Gateway", models: [{ id: "via-gateway", favorite: true as const }],
    };
    trial.capabilities.providers.unshift(gateway);
    trial.receipt.modelSelection.model = trial.thread.model = astra.id;
    await trial.launch({ ...launch, projectId: SCRATCH_PROJECT_ID });
    expect(trial.sent("t3_thread_launch")[0].modelSelection).toEqual(defaultSelection);
    trial.capabilities.providers = [gateway];
    await expect(trial.launch({ ...launch, projectId: SCRATCH_PROJECT_ID })).rejects.toMatchObject({ code: "provider_unavailable" });
    const normal = fixture();
    normal.capabilities.providers = [gateway];
    normal.thread.providerInstanceId = normal.receipt.modelSelection.instanceId = gateway.providerInstanceId;
    normal.thread.model = normal.receipt.modelSelection.model = "via-gateway";
    await expect(normal.launch({ ...launch, projectId: SCRATCH_PROJECT_ID })).rejects.toMatchObject({ code: "provider_unavailable" });
    normal.handlers.t3_project_read = () => ok({ ...project, defaultModelSelection: normal.receipt.modelSelection });
    await normal.launch(launch);
    expect(normal.sent("t3_thread_launch")[0].modelSelection).toEqual({ instanceId: "vercel-gateway", model: "via-gateway" });
  });

  it("does not claim success if the launch receipt or checked thread selected a different model", async () => {
    const host = fixture();
    host.receipt.modelSelection.model = "different";
    await expect(host.launch(launch)).rejects.toMatchObject({ code: "uncertain" });
    host.receipt.modelSelection.model = selection.model;
    host.thread.providerInstanceId = "different";
    await expect(host.launch(launch)).rejects.toMatchObject({ code: "uncertain" });
  });

  it("rejects a thread-scoped credential, a broad ceiling or a host with no supervised provider", async () => {
    const host = fixture();
    host.capabilities.parentThreadId = "caller";
    await expect(host.launch(launch)).rejects.toMatchObject({ code: "supervision_required" });
    host.capabilities.parentThreadId = null;
    host.capabilities.runtimeMode = "full-access";
    await expect(host.launch(launch)).rejects.toMatchObject({ code: "supervision_required" });
    host.capabilities.runtimeMode = "approval-required";
    host.capabilities.providers[0].runtimeModes = ["full-access"];
    expect((await host.projects(device)).projects.every((p) => p.reason === "provider_unavailable")).toBe(true);
    await expect(host.launch(launch)).rejects.toMatchObject({ code: "provider_unavailable" });
    expect(host.sent("t3_thread_launch")).toHaveLength(0);
  });

  it("does not substitute a project or accept an unverified thread after launch", async () => {
    const host = fixture();
    await expect(host.launch({ ...launch, projectId: "other" })).rejects.toMatchObject({ code: "not_found" });
    expect(host.sent("t3_thread_launch")).toHaveLength(0);
    host.thread.runtimeMode = "full-access";
    await expect(host.launch(launch)).rejects.toMatchObject({ code: "uncertain" });
    expect(host.sent("t3_thread_launch")).toHaveLength(1);
    host.thread.runtimeMode = "approval-required";
    host.thread.threadId = "another";
    await expect(host.read(read)).rejects.toMatchObject({ code: "not_found" });
    await expect(host.send(follow)).rejects.toMatchObject({ code: "not_found" });
    expect(host.sent("t3_thread_send")).toHaveLength(0);
  });

  it("never automatically repeats a write and keeps the original host receipt key on a requested retry", async () => {
    const host = fixture();
    const receipts = new Set();
    host.handlers.t3_thread_launch = ({ clientRequestId: key }) => {
      if (receipts.has(key)) return ok(host.receipt);
      receipts.add(key);
      throw new Error("private upstream failure after commit");
    };
    await expect(host.launch(launch)).rejects.toMatchObject({ code: "uncertain" });
    expect(host.sent("t3_thread_launch")).toHaveLength(1);
    expect(await host.restart().launch(launch)).toMatchObject({ threadId, runId });
    expect([...receipts]).toEqual([clientRequestId]);
  });

  it("maps declared MCP JSON-text failures to safe codes and never leaks raw errors", async () => {
    const host = fixture();
    for (const [failure, code] of [
      [failed("model_unavailable"), "provider_unavailable"],
      [failed("invalid_request", "Pass modelSelection: no configured model"), "provider_unavailable"],
      [failed("runtime_mode_escalation_denied"), "supervision_required"],
      [failed("capability_denied"), "denied"],
      [failed("orchestration_error"), "uncertain"],
    ] as const) {
      host.handlers.t3_thread_launch = () => failure;
      const error = await host.launch(launch).catch((err: unknown) => err);
      expect(error).toBeInstanceOf(AccountError);
      expect(error).toMatchObject({ code });
      expect(String(error)).not.toContain("private");
    }
    const unauthorized = Object.assign(new Error("401"), { code: 401 });
    host.handlers.t3_thread_read = () => { throw unauthorized; };
    await expect(host.read(read)).rejects.toBe(unauthorized);
    host.handlers.t3_thread_read = () => { throw { code: 403 }; };
    await expect(host.read(read)).rejects.toMatchObject({ code: "denied" });
  });

  it("confines list filters to this host, preserves pending owner status and discards private metadata", async () => {
    const host = fixture();
    const args = { ...device, limit: 5, projectId, statuses: ["completed"], settled: false, titleContains: "Demo", cursor: 0 };
    const result = await host.list(args);
    expect(host.sent("t3_thread_list")).toEqual([{ projectId, limit: 5, statuses: args.statuses, settled: false, titleContains: "Demo", cursor: 0 }]);
    expect(result.threads[0]).toMatchObject({ projectId, threadId, runtimeMode: "approval-required" });
    await host.list({ ...device, limit: 1 });
    expect(host.sent("t3_thread_list")[1]).toEqual({ allProjects: true, limit: 1 });
    host.thread.pendingRequestCount = 1;
    host.page.items.push({ ...item, type: "command_execution", text: "private" }, { ...reply, sourceThreadId: "another", text: "private" });
    const page = await host.read(read);
    expect(page.thread.waitingForInput).toBe(true);
    expect(page.items.map((row) => row.type)).toEqual(["user", "assistant"]);
    expect(JSON.stringify({ result, page })).not.toContain("private");
  });

  it("holds the cursor and completion until the final assistant message is readable", async () => {
    const host = fixture();
    host.page.items[1].status = "running";
    const first = await host.read(read);
    expect(first.nextPosition).toBe(0);
    expect(first.thread.status).toBe("running");
    host.page.items = [{ ...reply }];
    const final = await host.read({ ...read, afterPosition: 0 });
    expect(final.thread.status).toBe("completed");
    expect(final.items[0].text).toBe("Hello");
    expect(host.sent("t3_thread_read").at(-1)).toMatchObject({ afterPosition: 0, threadId });
  });

  it("advances across a page containing only inherited messages and proposed plans", async () => {
    const host = fixture();
    host.thread.itemCount = 3;
    host.handlers.t3_thread_read = ({ afterPosition }) => afterPosition === -1
      ? ok({ ...host.page, items: [
        { ...item, sourceThreadId: "another", text: "private", textTruncated: true, nextTextOffset: 7 },
        { ...reply, type: "proposed_plan", text: "private" },
      ], hasMore: true, nextPosition: 1 })
      : ok({ ...host.page, items: [{ ...reply, position: 2 }], nextPosition: 2 });
    const first = await host.read({ ...read, limit: 2, afterPosition: -1 });
    expect(first).toMatchObject({ items: [], hasMore: true, nextPosition: 1 });
    const next = await host.read({ ...read, limit: 2, afterPosition: first.nextPosition! });
    expect(next.items).toEqual([{ position: 2, type: "assistant", text: "Hello", runId }]);
    expect(next.hasMore).toBe(false);
    expect(host.sent("t3_thread_read").map((args) => args.afterPosition)).toEqual([-1, 1]);
  });

  it.each([2_001, 4_001])("preserves the reply after a %i-character user prompt", async (length) => {
    const host = fixture();
    const prompt = "a".repeat(length - 1) + "!";
    const chunk = (start: number) => ({
      ...item, text: prompt.slice(start, start + 2_000), textTruncated: start + 2_000 < length,
      nextTextOffset: start + 2_000 < length ? start + 2_000 : null,
    });
    host.handlers.t3_thread_read = ({ itemId, textOffset, afterPosition }) => {
      if (itemId === item.itemId && typeof textOffset === "number")
        return ok({ ...host.page, items: [chunk(textOffset)], nextPosition: 0 });
      if (afterPosition === -1) return ok({ ...host.page, items: [chunk(0)], hasMore: true, nextPosition: 0 });
      if (afterPosition === 0) return ok({ ...host.page, items: [reply] });
      return ok({ ...host.page, items: [chunk(0), reply] });
    };
    let page = await host.read(read);
    let collected = "";
    for (let start = 0; start < length; start += 2_000) {
      expect(page.items).toHaveLength(1);
      expect(page.items[0].type).toBe("user");
      collected += page.items[0].text;
      expect(page.hasMore).toBe(true);
      const cursor = accountOutputs.read.parse(JSON.parse(JSON.stringify(page))).nextPosition!;
      expect(Number.isSafeInteger(cursor)).toBe(true);
      expect(isTextContinuation(cursor)).toBe(start + 2_000 < length);
      if (start + 2_000 >= length) expect(cursor).toBe(0);
      page = await host.restart().read({ ...read, afterPosition: cursor });
    }
    expect(collected).toBe(prompt);
    expect(page.items).toEqual([{ position: 1, type: "assistant", text: "Hello", runId }]);
    expect(page.hasMore).toBe(false);
    expect(host.sent("t3_thread_read").at(-1)).toMatchObject({ threadId, afterPosition: 0 });
  });

  it("rejects mismatched and regressing chunks without returning other messages", async () => {
    const host = fixture();
    const first = { ...reply, text: "a".repeat(2_000), textTruncated: true, nextTextOffset: 2_000 };
    const chunk = { ...first };
    host.handlers.t3_thread_read = (args) => ok({ ...host.page, items: [args.itemId ? chunk : first] });
    const cursor = (await host.read(read)).nextPosition!;
    const continuation = { ...read, afterPosition: cursor };
    chunk.nextTextOffset = 1_000;
    await expect(host.read(continuation)).rejects.toMatchObject({ code: "unsupported" });
    chunk.sourceThreadId = "another";
    await expect(host.read(continuation)).rejects.toMatchObject({ code: "not_found" });
    await expect(host.read({ ...read, afterPosition: cursor - 2_000 })).rejects.toMatchObject({ code: "invalid_request" });
  });

  it("continues long T3 messages by host item ID obtained from the selected thread", async () => {
    const host = fixture();
    const text = "a".repeat(2_000);
    host.handlers.t3_thread_read = (args) => ok({ ...host.page, items: [
      args.itemId ? { ...reply, text: "done" } : { ...reply, text, textTruncated: true, nextTextOffset: text.length },
    ] });
    const first = await host.read(read);
    expect(first.hasMore).toBe(true);
    expect(Number.isSafeInteger(first.nextPosition)).toBe(true);
    const next = await host.restart().read({ ...read, afterPosition: first.items[0].position });
    expect(next.items[0]).toMatchObject({ position: 1, text: "done" });
    expect(next.hasMore).toBe(false);
    expect(host.sent("t3_thread_read").at(-1)).toEqual({
      threadId, itemId: reply.itemId, textOffset: text.length, view: "messages", runLimit: 1, maxCharsPerItem: 2_000,
    });
    const reset = await host.read({ ...read, afterPosition: 30 });
    expect(reset.note).toBe(ACCOUNT_HISTORY_RESET);
  });

  it("appends an owner-approved follow-up only to an idle, supervised, writable thread", async () => {
    const host = fixture();
    host.thread.runtimeMode = "full-access";
    await expect(host.send(follow)).rejects.toMatchObject({ code: "supervision_required" });
    host.thread.runtimeMode = "approval-required";
    host.thread.pendingRequestCount = 1;
    await expect(host.send(follow)).rejects.toMatchObject({ code: "busy" });
    host.thread.pendingRequestCount = 0;
    host.thread.activeRunId = runId;
    await expect(host.send(follow)).rejects.toMatchObject({ code: "busy" });
    expect(host.sent("t3_thread_send")).toHaveLength(0);
    host.thread.activeRunId = null;
    expect(await host.send(follow)).toEqual({ threadId, runId, status: "queued" });
    expect(host.sent("t3_thread_send")).toEqual([{ threadId, message: follow.message, mode: "queue", clientRequestId }]);
  });
});
