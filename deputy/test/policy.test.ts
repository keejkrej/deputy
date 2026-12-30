import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const client = vi.hoisted(() => ({
  callMachineTool: vi.fn(),
  writeMachineThread: vi.fn(),
  withMachine: vi.fn(),
}));
vi.mock("../agent/lib/t3/client", () => client);

process.env.DEPUTY_STORE = "file";
process.env.DEPUTY_STORE_DIR = mkdtempSync(join(tmpdir(), "deputy-policy-"));

import { sha256 } from "../agent/lib/crypto";
import { createItem, getItem, updateItem } from "../agent/lib/items";
import { runFollowUps } from "../agent/lib/broker/broker";
import { sessionKind } from "../agent/lib/sessionKind";
import { getStore } from "../agent/lib/store";
import { configuredOwnerScope } from "../agent/lib/owner-scope";
import { launchInput, sendInput } from "../agent/lib/t3/action-input";
import { checkT3Runs } from "../agent/lib/t3/follow-up";
import { getMachine, saveMachine } from "../agent/lib/t3/machines";
import itemGet from "../agent/tools/item_get";
import itemUpdate from "../agent/tools/item_update";
import machinesList from "../agent/tools/machines_list";
import t3Call from "../agent/tools/t3_call";
import { launchToolFor, threadLaunch } from "../agent/tools/thread_launch";
import threadRead from "../agent/tools/thread_read";
import threadWait from "../agent/tools/thread_wait";
import { fakeSession, fakeToolContext, memory, recordingStarter, shippedCatalog } from "./helpers";
import { approveCall, pilotCall } from "./pilot-helpers";

type Policy = (ctx: never) => unknown;
type Tool = { approval: Policy | { request: Policy }; execute: (input: never, ctx: never) => Promise<unknown> };
const approve = (tool: unknown, kind: Parameters<typeof fakeSession>[0], input: unknown) => {
  const { approval } = tool as Tool;
  return (typeof approval === "function" ? approval : approval.request)(fakeToolContext(kind, "tool", input));
};
const run = (tool: unknown, kind: Parameters<typeof fakeSession>[0], input: unknown) =>
  (tool as Tool).execute(input as never, fakeToolContext(kind, "tool", input));
const denied = expect.objectContaining({ type: "denied", reason: expect.stringContaining("waiting_owner") });

beforeEach(() => {
  vi.stubEnv("DEPUTY_OWNER_TOKEN", "test-token".repeat(4));
  vi.stubEnv("PUBLIC_BASE_URL", "https://deputy.example");
  client.callMachineTool.mockReset();
  client.writeMachineThread.mockReset();
});
afterEach(() => vi.unstubAllEnvs());

function proposal(toolName: "thread_launch" | "t3_call", input: unknown, callId?: string, sessionId?: string) {
  const tool = (toolName === "thread_launch" ? threadLaunch : t3Call) as unknown as {
    approval: { request(ctx: unknown): unknown; prompt(ctx: unknown): string };
    execute(data: unknown, ctx: unknown): Promise<unknown>;
  };
  const ctx = pilotCall(toolName, input, callId, sessionId);
  return {
    ctx,
    request: () => tool.approval.request(ctx),
    preview: () => tool.approval.prompt({ input }),
    execute: (context: unknown, data = input) => tool.execute(data, context),
    decide: (decision: "approve" | "deny" = "approve") => approveCall(ctx, toolName, input, decision),
    approved: async () => {
      expect(await tool.approval.request(ctx)).toBe("user-approval");
      return tool.execute(input, await approveCall(ctx, toolName, input));
    },
  };
}

function ownerRead(tool: unknown, input: unknown) {
  return (tool as Tool).execute(input as never, pilotCall("read", input) as never);
}

describe("sessionKind", () => {
  it("treats ingest, schedule, app-identity and anonymous sessions as unattended", () => {
    expect(sessionKind(fakeSession("owner"))).toBe("owner");
    expect(sessionKind(fakeSession("ingest"))).toBe("unattended");
    expect(sessionKind(fakeSession("schedule"))).toBe("unattended");
    expect(sessionKind(fakeSession("app"))).toBe("unattended");
    expect(sessionKind(fakeSession("anonymous"))).toBe("unattended");
    expect(sessionKind(fakeSession("anonymous-principal"))).toBe("unattended");
    // eve's anonymous principal (`none()`) is an object, not null: still nobody there.
    const anonymous = { authenticator: "none", principalId: "anonymous", principalType: "anonymous", attributes: {} };
    expect(sessionKind({ auth: { current: anonymous, initiator: anonymous } })).toBe("unattended");
    expect(sessionKind({ auth: { current: anonymous, initiator: fakeSession("owner").auth.current } })).toBe("unattended");
    // An owner message in a session an event started still leaves it unattended.
    expect(sessionKind({ auth: { current: fakeSession("owner").auth.current, initiator: fakeSession("ingest").auth.current } })).toBe("unattended");
  });
});

describe("T3 approval text", () => {
  const launch = { machine: "desk", projectId: "docs", title: "ตรวจงาน 🔎", message: "Review" };
  const send = { machine: "desk", tool: "t3_thread_send", args: { threadId: "thread", message: "Review" } };

  it("preserves multilingual text, emoji, internal whitespace and line endings exactly", () => {
    const title = "مراجعة שלום 👩🏽‍💻";
    const message = "检查这个路径  src/test.ts\r\n\tשורה שנייה\n\nहिन्दी e\u0301 · ❤️ 🇩🇪 🏳️‍🌈 👨‍👩‍👧‍👦 1️⃣";
    const task = { ...launch, title, message };
    const followUp = { ...send, args: { ...send.args, message } };
    for (const jitless of [true, false]) {
      expect(launchInput.parse(task, { jitless })).toEqual(task);
      expect(sendInput.parse(followUp, { jitless })).toEqual(followUp);
    }
  });

  it("refuses invisible controls, bidi overrides, standalone joiners and trim-sensitive padding on starts and sends", () => {
    const hidden = [
      "\0", "\b", "\r", "\u001b", "\u007f", "\u0085", "\u00ad", "\u034f", "\u061c", "\u200b", "\u200c",
      "\u200d", "\u200e", "\u200f", "\u2028", "\u2029", "\u202a", "\u202b", "\u202c", "\u202d", "\u202e",
      "\u2060", "\u2066", "\u2067", "\u2068", "\u2069", "\u2800", "\uFE0F", "\uFEFF", "\ud800", "\u{e0061}",
    ];
    for (const text of [...hidden.map((control) => "review src/" + control + "exe.ts"), " check", "check ", "\tcheck", "check\n", "\u00a0check"]) {
      expect(launchInput.safeParse({ ...launch, title: text }).success).toBe(false);
      expect(launchInput.safeParse({ ...launch, message: text }).success).toBe(false);
      expect(sendInput.safeParse({ ...send, args: { ...send.args, message: text } }).success).toBe(false);
    }
    expect(launchInput.safeParse({ ...launch, title: "title\nnew line" }).success).toBe(false);
    expect(launchInput.safeParse({ ...launch, title: "title\ttab" }).success).toBe(false);
  });

  it("rejects hidden controls in destination and model metadata", () => {
    for (const text of ["x\u202eabc", "x\u2066abc", "x\u200babc"]) {
      for (const patch of [{ machine: text }, { projectId: text }, { environmentId: text }, { itemId: "itm_" + text },
        { modelSelection: { instanceId: text, model: "model" } }, { modelSelection: { instanceId: "provider", model: text } }]) {
        expect(launchInput.safeParse({ ...launch, ...patch }).success).toBe(false);
      }
      for (const patch of [{ threadId: text }, { clientRequestId: text }]) {
        expect(sendInput.safeParse({ ...send, args: { ...send.args, ...patch } }).success).toBe(false);
      }
    }
  });
});

describe("T3 read policy", () => {
  const input = { machine: "desk1", threadId: "test" };
  const generic = (tool: string) => ({ machine: input.machine, tool, args: { threadId: input.threadId } });
  const link = "t3-thread://v2/env/test";
  const thread = { threadId: input.threadId, title: "sensitive-title", status: "completed", link: "t3-thread://v2/forged/test" };

  it("keeps live question, approval and secret card bodies out of both dedicated and generic reads", async () => {
    for (const [tool, name] of [[threadRead, "t3_thread_read"], [threadWait, "t3_thread_wait"]] as const) {
      for (const type of ["secret_request", "user_input_request", "approval_request"]) {
        client.callMachineTool.mockResolvedValue({ isError: false, environmentId: "env", result: {
          thread: { ...thread, latestRunId: "sensitive-run" },
          items: [{ type, status: "waiting", text: "sensitive-prompt", commandInput: "sensitive-args", runId: "sensitive-run" }],
          output: "sensitive-output",
        } });
        for (const result of [await ownerRead(tool, input), await ownerRead(t3Call, generic(name)), await run(tool, "ingest", input)]) {
          const output = JSON.stringify(result);
          expect(output).toContain("request_secret");
          expect(output).toContain(link);
          expect(output).not.toMatch(/sensitive-|forged/);
        }
      }
    }
  });

  it("does not mistake waiting for a worker for a private owner request", async () => {
    client.callMachineTool.mockResolvedValue({ isError: false, environmentId: "env", result: {
      thread: { ...thread, status: "waiting", blockedOnThreadWait: true },
    } });
    expect(await ownerRead(threadWait, input)).toMatchObject({ result: { thread: { blockedOnThreadWait: true } } });
    expect(JSON.stringify(await ownerRead(threadRead, input))).not.toContain("request_secret");
  });

  it("returns only status to unattended callers and only local message text to the signed-in owner", async () => {
    client.callMachineTool.mockResolvedValue({ isError: false, environmentId: "env", result: {
      thread, items: [
        { type: "assistant_message", text: "sensitive-reply", sourceThreadId: "test", runId: "run", position: 1 },
        { type: "user_message", text: "inherited", sourceThreadId: "other" },
        { type: "secret_request", status: "completed", text: "credential" },
        { type: "command_execution", status: "completed", text: "command" },
      ], output: "raw-result", note: "raw-note", nextPosition: 1,
    } });
    for (const [tool, data] of [[threadRead, input], [t3Call, generic("t3_thread_read")]] as const) {
      for (const kind of ["owner", "ingest", "schedule", "app", "anonymous", "anonymous-principal"] as const) {
        const status = JSON.stringify(await run(tool, kind, data));
        expect(status).toContain("completed");
        expect(status).toContain(link);
        expect(status).not.toMatch(/sensitive-|inherited|credential|command|raw-|forged/);
      }
      const result = JSON.stringify(await ownerRead(tool, data));
      expect(result).toContain("sensitive-reply");
      expect(result).toContain(link);
      expect(result).not.toMatch(/inherited|credential|command|raw-|forged/);
    }
    for (const [tool, data] of [[threadWait, input], [t3Call, generic("t3_thread_wait")]] as const) {
      expect(JSON.stringify(await ownerRead(tool, data))).not.toMatch(/sensitive-reply|inherited|credential|command|raw-|forged/);
    }
    await expect(ownerRead(threadRead, { ...input, threadId: "another" })).rejects.toMatchObject({ code: "not_found" });
    client.callMachineTool.mockResolvedValue({ isError: true, result: "raw-error" });
    expect(JSON.stringify(await ownerRead(t3Call, generic("t3_thread_read")))).not.toContain("raw-error");
  });

  it("allows listed reads and blocks generic writes, aliases and schedules even for an authenticated owner", async () => {
    for (const kind of ["owner", "ingest", "schedule", "app"] as const) {
      for (const tool of ["t3_project_list", "t3_thread_list", "t3_thread_read", "t3_thread_wait", "t3_environment_links"]) {
        expect(approve(t3Call, kind, { machine: "desk1", tool })).toBe("not-applicable");
      }
    }
    for (const tool of ["t3_thread_launch", "t3_thread_interrupt", "t3_pending_request", "t3_thread_send ",
      "delegate_task", "list_scheduled_tasks", "schedule_task", "request_secret", "t3_project_delete", "__proto__", "constructor"]) {
      const request = proposal("t3_call", generic(tool));
      expect(await request.request()).toMatchObject({ type: "denied" });
      await expect(request.execute(request.ctx)).rejects.toMatchObject({ code: "unsupported" });
    }
    await expect(ownerRead(t3Call, { machine: "desk1", tool: "t3_thread_list", args: { environmentId: "rogue" } }))
      .rejects.toMatchObject({ code: "invalid_request" });
    expect(client.callMachineTool).not.toHaveBeenCalled();
    expect(client.writeMachineThread).not.toHaveBeenCalled();
  });
});

describe("thread_launch policy", () => {
  let observed: Record<string, unknown>;

  it("accepts item_update links only as references, never as proof of a launch", async () => {
    const id = "itm_reference";
    const store = getStore();
    await createItem(store, { id, title: "Test", trigger: "agent", eventIds: [], notify: "silent" });
    await run(itemUpdate, "owner", {
      id, status: "dispatched", addThread: { machine: "desk1", threadId: "ref", environmentId: "test_env", referenceOnly: false },
      followUpAt: "2000-01-01T00:00:00.000Z",
    });
    expect((await getItem(store, id))?.threads).toMatchObject([{ referenceOnly: true }]);
    const starter = recordingStarter();
    await runFollowUps({ store, catalog: shippedCatalog(), memory: () => memory, startSession: starter.startSession });
    expect(starter.calls).toHaveLength(0);
  });

  beforeEach(async () => {
    observed = {
      latestRunId: "run_1", projectId: "project", providerInstanceId: "c", model: "test",
      status: "completed", runtimeMode: "approval-required", interactionMode: "default",
      archived: false, pendingRequestCount: 0, activeRunId: null,
    };
    client.withMachine.mockImplementation(async (store, label, use) => use({
      callTool: ({ arguments: args }: { arguments: { threadId: string } }) =>
        ({ structuredContent: { thread: { ...observed, threadId: args.threadId } } }),
    }, await getMachine(store, label)));
    client.writeMachineThread.mockImplementation((store, machine, operation, args, connection) => {
      expect(connection).toMatch(/^[a-f0-9]{64}$/);
      return client.callMachineTool(store, machine, operation, args);
    });
    await saveMachine(getStore(), {
      label: "desk1", mcpUrl: "https://prod-0123456789abcdef.t3coderelay.com/mcp", environmentId: "test_env",
      status: "active", accessLevel: "full-access", scope: "orchestration:operate settings:write", connectedAt: "2026-01-01",
      expiresAt: new Date(Date.now() + 60_000).toISOString(), tokenEnc: "test",
    });
  });
  const launched = { isError: false, result: { threadId: "thr_1", link: "https://app.t3.codes/t/thr_1", status: "running", runId: "run_1" } };
  const base = { machine: "desk1", scratch: true, title: "Fix it", message: "Do the thing" };

  const followUp = { machine: base.machine, tool: "t3_thread_send", args: { threadId: "manual-send", message: "Next" } };
  const sent = { isError: false, result: { threadId: followUp.args.threadId, runId: "r1", delivery: "started" } };

  it("uses a stable project request ID per destination and worktree and preserves legacy scratch keys", async () => {
    client.callMachineTool.mockImplementation((_store, _machine, _name, args) => ({
      ...launched, result: { ...launched.result, threadId: args.clientRequestId },
    }));
    const project = { ...base, scratch: false, projectId: "demo" };
    for (const input of [
      project, { ...project, worktree: false }, { ...project, projectId: "second" },
      { ...project, worktree: true }, { ...project, environmentId: "peer" }, base,
    ]) await proposal("thread_launch", input).approved();
    const ids = client.writeMachineThread.mock.calls.map((call) => call[3].clientRequestId);
    expect(ids[0]).toBe(ids[1]);
    expect(new Set(ids.slice(1))).toHaveLength(5);
    expect(ids[5]).toBe("deputy-" + sha256([base.machine, "", "", base.title, base.message].join("\n")).slice(0, 32));
  });

  it("requires a fresh explicit owner decision for every mode, even supervised starts and sends", async () => {
    for (const runtimeMode of [undefined, "approval-required", "auto", "full-access", "auto-accept-edits"]) {
      observed.runtimeMode = runtimeMode ?? "approval-required";
      for (const [tool, name, input] of [
        [threadLaunch, "thread_launch", { ...base, runtimeMode }],
        [t3Call, "t3_call", { ...followUp, args: { ...followUp.args, runtimeMode } }],
      ] as const) {
        for (const kind of ["owner", "ingest", "schedule", "app", "anonymous", "anonymous-principal"] as const) {
          expect(await approve(tool, kind, input)).toEqual(denied);
          await expect(run(tool, kind, input)).rejects.toThrow("waiting_owner");
        }
        const request = proposal(name, input);
        await expect(request.execute(request.ctx)).rejects.toMatchObject({ code: "denied" });
        // A pre-pilot event, even with an apparently valid browser responder, has no exact proposal and decision.
        const legacy = { ...request.ctx, approval: { responder: request.ctx.session.auth.current } };
        await expect(request.execute(legacy)).rejects.toMatchObject({ code: "conflict" });
        expect(await request.request()).toBe("user-approval");
        await expect(request.execute(legacy)).rejects.toMatchObject({ code: "conflict" });
      }
    }
    expect(client.writeMachineThread).not.toHaveBeenCalled();
  });

  it("binds a manual follow-up to the exact idle run and route before consuming approval", async () => {
    for (const patch of [{ latestRunId: "next" }, { projectId: "other" }, { providerInstanceId: "other" }, { model: "other" }]) {
      const request = proposal("t3_call", followUp);
      expect(await request.request()).toBe("user-approval");
      const answer = await request.decide();
      const previous = observed;
      observed = { ...observed, ...patch };
      expect(await request.request()).toMatchObject({ type: "denied" });
      await expect(request.execute(answer)).rejects.toMatchObject({ code: "conflict" });
      observed = previous;
    }
    observed.pendingRequestCount = 1;
    expect(await proposal("t3_call", followUp).request()).toMatchObject({ type: "denied" });
    expect(client.writeMachineThread).not.toHaveBeenCalled();
  });

  it("applies a mixed selection only once and keeps consent separate between calls", async () => {
    const start = proposal("thread_launch", base);
    const skipped = proposal("thread_launch", { ...base, title: "Skipped" });
    const send = proposal("t3_call", followUp);
    for (const request of [start, skipped, send]) expect(await request.request()).toBe("user-approval");
    const startApproval = await start.decide();
    const skippedApproval = await skipped.decide("deny");
    const sendApproval = await send.decide();
    await expect(skipped.execute(skippedApproval)).rejects.toMatchObject({ code: "conflict" });
    await expect(send.execute({ ...send.ctx, approval: startApproval.approval })).rejects.toMatchObject({ code: "conflict" });
    expect(client.writeMachineThread).not.toHaveBeenCalled();
    client.callMachineTool.mockResolvedValueOnce(launched).mockResolvedValueOnce(sent);
    expect(await start.execute(startApproval)).toMatchObject({ supervised: true });
    expect(await send.execute(sendApproval)).toMatchObject({ result: { delivery: "started" } });
    await expect(start.execute(startApproval)).rejects.toMatchObject({ code: "conflict" });
    await expect(send.execute(sendApproval)).rejects.toMatchObject({ code: "conflict" });
    expect(client.writeMachineThread.mock.calls.map((call) => call[2])).toEqual(["t3_thread_launch", "t3_thread_send"]);
  });

  it("keeps a send ID scoped to the session and call, preserves explicit IDs and refuses an uncertain replay", async () => {
    const first = proposal("t3_call", followUp, "call_1", "ses_1");
    expect(await first.request()).toBe("user-approval");
    const approval = await first.decide();
    client.callMachineTool.mockResolvedValueOnce({ isError: true, result: null }).mockResolvedValue(sent);
    await expect(first.execute(approval)).rejects.toMatchObject({ code: "uncertain" });
    await expect(first.execute(approval)).rejects.toMatchObject({ code: "conflict" });
    await proposal("t3_call", followUp, "call_1", "ses_2").approved();
    await proposal("t3_call", followUp, "call_2", "ses_1").approved();
    await proposal("t3_call", { ...followUp, args: { ...followUp.args, clientRequestId: "owner-id" } }).approved();
    const ids = client.writeMachineThread.mock.calls.map((call) => call[3].clientRequestId);
    expect(ids[0]).toMatch(/^deputy-[a-f0-9]{32}$/);
    expect(new Set(ids.slice(0, 3))).toHaveLength(3);
    expect(ids[3]).toBe("owner-id");
    expect(client.writeMachineThread).toHaveBeenCalledTimes(4);
  });

  it("previews the complete text, routing, access and exact linked environment", () => {
    const message = "A".repeat(15_968) + "\nUnabridged ending 👋";
    const launch = proposal("thread_launch", {
      ...base, title: "Task title", scratch: false, runtimeMode: "full-access", environmentId: "linked_peer",
      projectId: "project", worktree: true, taskKind: "complex", itemId: "itm_policy", message,
      modelSelection: { instanceId: "plan", model: "selected-model", options: { effort: "high", ultracode: true } },
    }).preview();
    for (const term of ["desk1", "linked_peer", "Task title", "project", "worktree", "complex", "itm_policy", "Full access",
      "without further approval", "selected-model", "plan", "high", "ultracode", message]) expect(launch).toContain(term);
    expect(launch).not.toContain("Scratch");
    const send = proposal("t3_call", { ...followUp, environmentId: "peer", args: { ...followUp.args, message } }).preview();
    for (const term of ["desk1", "peer", "manual-send", "approval-required", message]) expect(send).toContain(term);
    expect(proposal("thread_launch", base).preview()).toContain("saved project model");
    expect(proposal("thread_launch", { ...base, taskKind: "routine" }).preview()).toContain("Low");
  });

  it("rejects ambiguous targets, alternate write controls, invalid text and permission overrides at both boundaries", async () => {
    const unsafe = { instanceId: "codex", model: "gpt-5", options: { "_t3/session-mode": "yolo" } };
    const invalidLaunches = [
      { projectId: "also" }, { scratch: false }, { worktree: true }, { environmentId: "../peer" },
      { modelSelection: unsafe }, { modelSelection: { ...unsafe, options: [unsafe.options] } },
      { modelSelection: { ...unsafe, options: "yolo" } }, { modelSelection: [unsafe] },
      { message: " " }, { message: "a".repeat(16_001) }, { title: " " }, { message: "n\u0000" },
      { tool: "t3_thread_send" }, { provider: { runtimeMode: "full-access" } }, { clientRequestId: "unexpected" },
    ];
    for (const patch of invalidLaunches) {
      const request = proposal("thread_launch", { ...base, ...patch });
      expect(await request.request()).toMatchObject({ type: "denied" });
      await expect(request.execute(request.ctx)).rejects.toMatchObject({ code: "invalid_request" });
    }
    const invalidArgs = [
      { mode: "steer" }, { mode: "restart" }, { environmentId: "hidden" }, { args: [followUp] },
      { threadId: "../other" }, { freshContext: true }, { runtimeMode: ["full-access"] }, { message: ["two"] },
      { message: " " }, { message: "e".repeat(16_001) }, { outputSchema: {} }, { clientRequestId: " " },
    ].map((patch) => ({ ...followUp.args, ...patch }));
    for (const args of [...invalidArgs, [followUp.args], [[followUp.args]]]) {
      const request = proposal("t3_call", { ...followUp, args });
      expect(await request.request()).toMatchObject({ type: "denied" });
      await expect(request.execute(request.ctx)).rejects.toMatchObject({ code: "invalid_request" });
    }
    expect(client.writeMachineThread).not.toHaveBeenCalled();
  });

  it("tracks a standalone launch and only advances it on a matching approved send", async () => {
    const threadId = "manual-thread";
    client.callMachineTool.mockResolvedValueOnce({ ...launched, result: { ...launched.result, threadId } });
    const result = await proposal("thread_launch", { ...base, title: "Standalone" }).approved() as { itemId: string };
    const get = () => getItem(getStore(), result.itemId);
    expect((await get())?.t3Runs).toMatchObject([{ threadId, runId: "run_1" }]);
    const send = () => proposal("t3_call", { ...followUp, args: { threadId, message: "Next" } }).approved();
    for (const receipt of [{ threadId: "elsewhere", delivery: "started" }, { threadId, delivery: "steered" }]) {
      client.callMachineTool.mockResolvedValueOnce({ isError: false, result: { ...receipt, runId: "unexpected" } });
      await expect(send()).rejects.toMatchObject({ code: "uncertain" });
    }
    expect((await get())?.t3Runs).toMatchObject([{ threadId, runId: "run_1" }]);
    client.callMachineTool.mockResolvedValueOnce({ isError: false, result: { threadId, runId: "run_2", delivery: "started", text: "private" } });
    expect(JSON.stringify(await send())).not.toContain("private");
    expect((await get())?.t3Runs).toMatchObject([{ threadId, runId: "run_2" }]);
  });

  it("tracks sends to unrelated or closed manual threads and matches the approved run to its own reply", async () => {
    const threadId = "external-thread";
    const machine = base.machine;
    const data = { ...followUp, environmentId: "peer", args: { threadId, message: "Private follow-up" } };
    const send = async (runId: string) => {
      client.callMachineTool.mockResolvedValueOnce({ isError: false, result: { threadId, runId, delivery: "started" } });
      const { result } = await proposal("t3_call", data).approved() as { result: { itemId: string } };
      return result.itemId;
    };
    const id = await send("approved-turn");
    const item = (await getItem(getStore(), id))!;
    expect(item.ownerScope).toBe(configuredOwnerScope());
    expect(item.t3Runs).toMatchObject([{
      machine, environmentId: "peer", threadId, runId: "approved-turn", connection: expect.stringMatching(/^[a-f0-9]{64}$/),
    }]);
    expect(JSON.stringify(item)).not.toContain(data.args.message);
    const owner = await ownerRead(itemGet, { id });
    expect(owner).toMatchObject({ threads: [{ threadId, runId: "approved-turn", link: "t3-thread://v2/peer/external-thread" }] });
    expect(JSON.stringify(owner)).not.toMatch(/connection|ownerScope|t3Runs|grantId/);
    expect(JSON.stringify(await run(itemGet, "schedule", { id }))).not.toContain("approved-turn");
    client.callMachineTool.mockResolvedValue({ isError: false, environmentId: "peer", result: {
      thread: { threadId, status: "completed", latestRunId: "later-turn" },
      items: [
        { type: "assistant_message", status: "completed", runId: "approved-turn", text: "First result" },
        { type: "assistant_message", status: "completed", runId: "later-turn", text: "Second result" },
      ],
    } });
    const read = { machine, threadId, environmentId: "peer" };
    expect(await ownerRead(threadRead, read)).toMatchObject({
      thread: { latestRunId: "later-turn" },
      items: [{ runId: "approved-turn", text: "First result" }, { runId: "later-turn", text: "Second result" }],
    });
    expect(JSON.stringify(await run(threadRead, "ingest", read))).not.toMatch(/approved-turn|later-turn|result/);
    const activity = vi.fn(() => ({ structuredContent: {
      thread: { threadId, latestRunId: "approved-turn", activeRunId: "approved-turn", runtimeMode: "approval-required",
        pendingRequestCount: 1, status: "waiting" },
      items: [{ type: "secret_request", status: "waiting", sourceThreadId: threadId, runId: "approved-turn",
        itemId: "private-card", text: "sensitive-prompt" }],
    } }));
    client.withMachine.mockImplementationOnce(async (store, label, use) => use({ callTool: activity }, await getMachine(store, label)));
    await checkT3Runs(getStore(), new Date(), [item]);
    expect(activity).toHaveBeenCalledWith(
      { name: "t3_thread_read", arguments: expect.objectContaining({ environmentId: "peer", threadId, view: "activity" }) },
      undefined, expect.anything(),
    );
    const waiting = JSON.stringify(await ownerRead(itemGet, { id }));
    expect(waiting).toContain("request_secret");
    expect(waiting).not.toMatch(/approved-turn|private-card|sensitive-prompt|requestKey|connection/);
    await updateItem(getStore(), id, { status: "done" });
    observed.latestRunId = "later-turn";
    const next = await send("next-approved-turn");
    expect(next).not.toBe(id);
    expect((await getItem(getStore(), id))?.status).toBe("done");
    expect((await getItem(getStore(), next))?.status).toBe("dispatched");
  });

  it("keeps the raw legacy approval supervised and records the exact connected environment", async () => {
    await createItem(getStore(), { id: "itm_policy", title: "t", trigger: "manual-task", eventIds: [], notify: "once" });
    client.callMachineTool.mockResolvedValue(launched);
    const result = await proposal("thread_launch", { ...base, itemId: "itm_policy" }).approved();
    expect(client.callMachineTool).toHaveBeenCalledWith(expect.anything(), "desk1", "t3_thread_launch", expect.objectContaining({ runtimeMode: "approval-required" }));
    expect(result).toMatchObject({ threadId: "thr_1", runtimeMode: "approval-required", supervised: true });
    const item = await getItem(getStore(), "itm_policy");
    expect(item?.threads).toEqual([expect.objectContaining({ threadId: "thr_1", runtimeMode: "approval-required", supervised: true })]);
    expect(item?.t3Runs).toMatchObject([{ threadId: "thr_1", runId: "run_1", environmentId: "test_env" }]);
    expect(item?.history.at(-1)?.note).toContain("supervised");
  });

  it("offers the owner a concrete manual mode without upgrading an explicit choice or a follow-up", async () => {
    const session = pilotCall("thread_launch", base).session;
    const schema = launchToolFor(session).inputSchema as typeof launchInput;
    const full = await schema.parseAsync(base);
    expect(full).toEqual({ ...base, runtimeMode: "full-access" });
    expect(await ownerRead(machinesList, {})).toMatchObject({ machines: [{ label: base.machine, defaultRuntimeMode: "full-access" }] });
    for (const runtimeMode of ["approval-required", "auto", "auto-accept-edits"]) {
      expect(await schema.parseAsync({ ...base, runtimeMode })).toEqual({ ...base, runtimeMode });
    }
    const request = proposal("thread_launch", full);
    expect(await request.request()).toBe("user-approval");
    expect(request.preview()).toContain("Full access");
    const approved = await request.decide();
    const machine = (await getMachine(getStore(), base.machine))!;
    await saveMachine(getStore(), { ...machine, accessLevel: "operate", scope: "orchestration:operate" });
    await expect(request.execute(approved)).rejects.toMatchObject({ code: "mode_unavailable" });
    expect(await schema.parseAsync(base)).toEqual({ ...base, runtimeMode: "approval-required" });
    expect(await ownerRead(machinesList, {})).toMatchObject({ machines: [{ defaultRuntimeMode: "approval-required" }] });
    await saveMachine(getStore(), machine);
    expect(await proposal("t3_call", { ...followUp, args: { ...followUp.args, runtimeMode: "full-access" } }).request())
      .toMatchObject({ type: "denied" });
    expect(await proposal("t3_call", followUp).request()).toBe("user-approval");
    expect(client.writeMachineThread).not.toHaveBeenCalled();
  });

  it("never grants an omitted proposal mode to a non-owner, unknown or invalid manual connection", async () => {
    const session = pilotCall("thread_launch", base).session;
    for (const other of [
      ...(["owner", "ingest", "schedule", "app", "anonymous", "anonymous-principal"] as const).map(fakeSession),
      { ...session, auth: { ...session.auth, steeredBy: [session.auth.current] } }, { ...session, parent: {} },
    ]) {
      expect(launchToolFor(other as never)).toBe(threadLaunch);
    }
    const schema = launchToolFor(session).inputSchema as typeof launchInput;
    expect((await schema.safeParseAsync({ ...base, machine: "missing" })).success).toBe(false);
    const machine = (await getMachine(getStore(), base.machine))!;
    for (const patch of [
      { accessLevel: "read-only" as const }, { status: "needs_reauth" as const }, { scope: "orchestration:read" },
      { expiresAt: "2000-01-01T00:00:00.000Z" }, { environmentId: undefined },
    ]) {
      await saveMachine(getStore(), { ...machine, ...patch });
      expect((await schema.safeParseAsync(base)).success).toBe(false);
      expect(JSON.stringify(await ownerRead(machinesList, {}))).not.toContain("defaultRuntimeMode");
      expect(await proposal("thread_launch", { ...base, runtimeMode: "full-access" }).request()).toMatchObject({ type: "denied" });
    }
    expect(client.writeMachineThread).not.toHaveBeenCalled();
  });

  it("binds the manual peer, route and effort to consent and forwards only the confirmed options", async () => {
    const modelSelection = { instanceId: "codex", model: "gpt-6.3-astra", options: { reasoningEffort: "high" } };
    const input = { ...base, machine: "DESK1", modelSelection, environmentId: "peer", runtimeMode: "full-access" };
    const request = proposal("thread_launch", input);
    expect(await request.request()).toBe("user-approval");
    const approval = await request.decide();
    for (const change of [{ environmentId: "other" }, { modelSelection: undefined }, { message: "Different" }, { runtimeMode: "auto" }]) {
      await expect(request.execute(approval, { ...input, ...change })).rejects.toMatchObject({ code: "conflict" });
    }
    client.callMachineTool.mockResolvedValue(launched);
    await expect(request.execute(approval)).resolves.toMatchObject({ supervised: false, link: "t3-thread://v2/peer/thr_1" });
    expect(client.callMachineTool).toHaveBeenCalledWith(expect.anything(), "desk1", "t3_thread_launch",
      expect.objectContaining({ runtimeMode: "full-access", environmentId: "peer", modelSelection }));
  });
});
