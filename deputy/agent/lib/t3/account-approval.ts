import type { ApprovalStatus } from "eve/tools/approval";

import { diagnostic } from "../diagnostics";
import { consumeOwnerApproval, isOwnerChat, OwnerApprovalError, ownerApprovalResponse, requestOwnerApproval, type OwnerCall } from "../owner-approval";
import { getStore } from "../store";
import type { ToolDiagnostic } from "../tool-diagnostics";
import { requireReachable, resolveAccountDevice, isAccountMachine } from "./account";
import { ACCOUNT_ID_PATTERN, AccountError } from "./account-contract";
import { withHost } from "./account-grant";
import { resolveMcpTarget } from "./account-socket";
import { HOST_RPC_MS } from "./account-timeouts";
import { launchInput, sendInput, type WriteInput } from "./action-input";
import { withMachine } from "./client";
import { connectionId } from "./event-webhook";
import { requireMachine } from "./machines";
import { accountDefaultMode, manualDefaultMode, SUPERVISED_MODE } from "./policy";
import { inspectFollowUp, type FollowUpTarget } from "./thread-state";

type Destination = (
  | { kind: "account"; grantId: string; environmentId: string }
  | { kind: "manual"; connection: string; environmentId: string }
) & { expected?: FollowUpTarget };

const ownerRequired = "Every T3 task and follow-up needs approval in an owner chat. Leave a waiting_owner item if needed.";

type WriteEvent = ToolDiagnostic<"t3.write">;
type Modes = Pick<WriteEvent, "requestedMode" | "effectiveMode" | "allowedMode">;
type WithTurn = { readonly session: { readonly turn?: { readonly id: string } } };

function failure(error: unknown): WriteEvent["status"] {
  if (error instanceof AccountError) switch (error.code) {
    case "mode_unavailable": case "uncertain": case "expired": case "denied": return error.code;
    case "approval_required": return "denied";
    case "conflict": case "account_changed": return "changed";
  }
  return "unavailable";
}

function observe(ctx: OwnerCall & WithTurn, phase: "request" | "execute", raw: unknown) {
  const started = performance.now();
  const refs = { sessionId: ctx.session.id, turnId: ctx.session.turn?.id, callId: ctx.callId };
  const action = raw && typeof raw === "object" && "tool" in raw ? "send" : "launch";
  // Keep the grant class separate from the exact object bound to owner consent.
  const modes: Modes = {};
  const report = (status: WriteEvent["status"], runId?: string | null) =>
    diagnostic("t3.write", { ...refs, runId: runId ?? undefined }, {
      phase, action, status, ...modes, elapsedMs: Math.round(performance.now() - started),
    });
  return { modes, report };
}

/** Bind to the actual connection. A grant authorizes a device, never a task. */
async function destination(ctx: OwnerCall, input: WriteInput, modes: Modes): Promise<Destination> {
  const machine = input.machine.toLowerCase();
  const requested = "tool" in input ? input.args.runtimeMode : input.runtimeMode;
  const mode = requested ?? SUPERVISED_MODE;
  modes.requestedMode = requested ?? "default";
  modes.effectiveMode = mode;
  const store = getStore();
  const signal = AbortSignal.any([ctx.abortSignal, AbortSignal.timeout(HOST_RPC_MS)]);
  if (isAccountMachine(machine)) {
    const { host, target } = await resolveAccountDevice(machine, input.environmentId, { store });
    signal.throwIfAborted();
    requireReachable(host);
    if (!host.grantId || !accountDefaultMode(host)) throw new AccountError("approval_required");
    modes.allowedMode = host.runtimeMode;
    if (mode === "full-access" && host.runtimeMode !== mode) throw new AccountError("mode_unavailable");
    const expected = "tool" in input
      ? await withHost(store, await resolveMcpTarget(target, signal),
        (client) => inspectFollowUp(client, input.args.threadId, mode, signal), signal,
        { grantId: host.grantId, runtimeMode: SUPERVISED_MODE })
      : undefined;
    return { kind: "account", grantId: host.grantId, environmentId: host.id, expected };
  }
  const host = await requireMachine(store, machine);
  ctx.abortSignal.throwIfAborted();
  const environmentId = input.environmentId ?? host.environmentId;
  if (!environmentId || !ACCOUNT_ID_PATTERN.test(environmentId)) throw new AccountError("invalid_request");
  if (host.status !== "active" || !(Date.parse(host.expiresAt) > Date.now())) throw new AccountError("expired");
  modes.allowedMode = host.accessLevel;
  if (!manualDefaultMode(host, environmentId)) throw new AccountError("denied");
  if (mode === "full-access" && host.accessLevel !== mode) throw new AccountError("mode_unavailable");
  const connection = connectionId(host);
  const expected = "tool" in input ? await withMachine(store, machine, (client, active) => {
    if (connectionId(active) !== connection) throw new AccountError("conflict");
    return inspectFollowUp(client, input.args.threadId, mode, signal, input.environmentId);
  }, signal) : undefined;
  return { kind: "manual", connection, environmentId, expected };
}

async function binding(ctx: OwnerCall, raw: unknown, modes: Modes) {
  if (!isOwnerChat(ctx.session)) throw new AccountError("denied");
  const parsed = (raw && typeof raw === "object" && "tool" in raw ? sendInput : launchInput).safeParse(raw);
  if (!parsed.success) throw new AccountError("invalid_request");
  ctx.abortSignal.throwIfAborted();
  const input = parsed.data;
  return { name: "tool" in input ? "t3_call" : "thread_launch", input, target: await destination(ctx, input, modes) };
}

export async function requestT3Approval(ctx: OwnerCall & WithTurn, raw: unknown): Promise<ApprovalStatus> {
  const { modes, report } = observe(ctx, "request", raw);
  try {
    const { name, input, target } = await binding(ctx, raw, modes);
    const result = await requestOwnerApproval(ctx, name, input, target);
    report(result === "user-approval" ? "policy_passed" : "denied");
    return result;
  } catch (error) {
    report(failure(error));
    return { type: "denied", reason: error instanceof AccountError && error.code !== "denied" ? error.message : ownerRequired };
  }
}

export async function t3ApprovalResponse(ctx: Parameters<typeof ownerApprovalResponse>[0] & WithTurn) {
  const started = performance.now();
  const answer = await ownerApprovalResponse(ctx);
  const refs = { sessionId: ctx.session.id, turnId: ctx.session.turn?.id, callId: ctx.request.callId };
  diagnostic("t3.write", refs, {
    phase: "response", action: ctx.request.toolName === "thread_launch" ? "launch" : "send",
    status: answer.status === "rejected" ? "rejected" : ctx.response.decision === "approve" ? "approved" : "denied",
    elapsedMs: Math.round(performance.now() - started),
  });
  return answer;
}

/** Recheck both the caller and the current grant before atomically spending
 * consent. The transport must still match this same identity at the write. */
export async function approvedT3Write(ctx: OwnerCall, raw: unknown, modes: Modes = {}): Promise<Destination> {
  if (!ctx.approval?.responder || ctx.approval.responder.principalType !== "user") throw new AccountError("denied");
  const { name, input, target } = await binding(ctx, raw, modes);
  try {
    await consumeOwnerApproval(ctx, name, input, target);
  } catch (error) {
    if (error instanceof OwnerApprovalError) throw new AccountError(error.code);
    throw error;
  }
  return target;
}

/** A confirmed receipt can be replayed. Identical run references count once
 * even when two separately approved calls return the same tracked result. */
export async function runApprovedT3Write<T extends { runId?: string | null }>(
  ctx: OwnerCall & WithTurn, input: WriteInput, execute: (target: Destination) => Promise<T>,
) {
  const { modes, report } = observe(ctx, "execute", input);
  try {
    const target = await approvedT3Write(ctx, input, modes);
    const receipt = await execute(target);
    report("confirmed", receipt.runId);
    return receipt;
  } catch (error) {
    report(failure(error));
    throw error;
  }
}
