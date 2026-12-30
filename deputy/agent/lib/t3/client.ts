import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { z } from "zod";

import { sha256 } from "../crypto";
import { CLOSED_ITEM_TTL_SECONDS } from "../items";
import { StoreConflictError, type Store } from "../store";
import { isAccountMachine } from "./account";
import { AccountError, THREAD_ID_PATTERN } from "./account-contract";
import { HOST_RPC_MS } from "./account-timeouts";
import { callAccountTool, manualReadArgs } from "./account-tools";
import { destination, sendArgs } from "./action-input";
import {
  capabilitiesResult, eligible, lookupModel, manualOverride, matchesSelection, resolveModel, savedModel, visibleModels, type TaskKind,
} from "./delegation";
import { connectionId } from "./event-webhook";
import { getMachine, markNeedsReauth, openToken, requireMachine, type Machine } from "./machines";
import { manualDefaultMode, READ_ONLY_T3_TOOLS, RUNTIME_MODES, type RuntimeMode } from "./policy";
import { followUpTarget, inspectFollowUp, requireSameTarget, type FollowUpTarget } from "./thread-state";
import { isUnauthorized, withToken } from "./transport";

export { isUnauthorized, withToken };

/** The token was rejected (expired, revoked, or the machine's sign-ins were revoked). */
export class MachineAuthError extends Error {
  constructor(readonly label: string) {
    super(`T3 rejected the token for "${label}". Renew access in the signed-in web dashboard at /dashboard#t3.`);
    this.name = "MachineAuthError";
  }
}

export interface ToolCallResult {
  readonly isError: boolean;
  /** Resolved by Deputy, never inferred from a link supplied by a tool. */
  readonly environmentId?: string;
  /** `structuredContent` when the tool returns it, else the text content joined. */
  readonly result: unknown;
}

export function toCallResult(raw: Awaited<ReturnType<Client["callTool"]>>): ToolCallResult {
  const structured = (raw as { structuredContent?: unknown }).structuredContent;
  if (structured !== undefined) return { isError: raw.isError === true, result: structured };
  const content = (raw as { content?: { type: string; text?: string }[] }).content ?? [];
  const text = content
    .map((part) => (part.type === "text" ? (part.text ?? "") : `[${part.type}]`))
    .join("\n");
  return { isError: raw.isError === true, result: text };
}

/** Runs `fn` against a stored machine; a 401 marks it `needs_reauth`. */
export async function withMachine<T>(
  store: Store,
  label: string,
  fn: (client: Client, machine: Machine) => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  const machine = await requireMachine(store, label);
  if (Date.parse(machine.expiresAt) <= Date.now()) {
    await markNeedsReauth(store, label, "token expired", machine.tokenEnc);
    throw new MachineAuthError(label);
  }
  try {
    return await withToken(machine.mcpUrl, openToken(machine), (client) => fn(client, machine), { signal });
  } catch (error) {
    if (isUnauthorized(error)) {
      // Only the token that failed: a reconnect that landed meanwhile stays active.
      await markNeedsReauth(store, label, "401 from T3", machine.tokenEnc);
      throw new MachineAuthError(label);
    }
    throw error;
  }
}

function manualCatalog(client: Client, mode: RuntimeMode, environmentId: string | undefined, signal: AbortSignal) {
  const target = environmentId ? { environmentId } : {};
  let refreshed = false;
  const read = async (name: string, args: Record<string, unknown>) => {
    const raw = await client.callTool({ name, arguments: { ...target, ...args } }, undefined, { signal });
    if (raw.isError) throw new AccountError("provider_unavailable");
    return raw.structuredContent;
  };
  return {
    async providers(search?: string) {
      const info = capabilitiesResult.safeParse(await read("orchestrator_capabilities", {
        ...(!refreshed ? { refresh: true } : {}), ...(search ? { search } : {}),
      }));
      refreshed = true;
      if (!info.success || info.data.parentThreadId !== null || info.data.interactionMode !== "default")
        throw new AccountError("unsupported");
      if (RUNTIME_MODES.indexOf(info.data.runtimeMode as RuntimeMode) < RUNTIME_MODES.indexOf(mode))
        throw new AccountError("denied");
      return info.data.providers.filter((p) => eligible(p, mode));
    },
    async project(projectId: string) {
      const record = z.object({
        id: z.literal(projectId), deletedAt: z.null().optional(), archivedAt: z.null().optional(),
        defaultModelSelection: savedModel.nullish(),
      }).safeParse(await read("t3_project_read", { projectId }));
      if (!record.success) throw new AccountError("not_found");
      return record.data.defaultModelSelection;
    },
  };
}

export async function machineModels(store: Store, label: string, selection: RuntimeMode | ((machine: Machine) => RuntimeMode), environmentId?: string,
  search?: string, kind: TaskKind = "normal") {
  const signal = AbortSignal.timeout(HOST_RPC_MS);
  return withMachine(store, label, async (client, machine) => {
    const runtimeMode = typeof selection === "function" ? selection(machine) : selection;
    const catalog = manualCatalog(client, runtimeMode, environmentId, signal);
    return { ...await visibleModels(catalog.providers, kind, runtimeMode === "full-access", search), runtimeMode };
  }, signal);
}

const manualSend = sendArgs.extend({ environmentId: destination.environmentId }).required({ clientRequestId: true, runtimeMode: true });

/** Reuse the existing idempotency key across modes. Reserve it before dispatch
 * so a second approval cannot relabel a cached command or repeat a lost write. */
async function manualLaunchOnce(store: Store, connection: string, payload: Record<string, unknown>, run: () => Promise<ToolCallResult>) {
  const { clientRequestId } = payload;
  if (typeof clientRequestId !== "string" || !clientRequestId) throw new AccountError("invalid_request");
  const key = "t3-commands/" + sha256(JSON.stringify(["manual-launch", clientRequestId]));
  const intent = sha256(JSON.stringify([connection, payload]));
  const ttlSeconds = CLOSED_ITEM_TTL_SECONDS;
  let version: string;
  try {
    version = await store.put(key, { intent }, { ifAbsent: true, ttlSeconds });
  } catch (error) {
    if (!(error instanceof StoreConflictError)) throw error;
    const saved = await store.get<{ intent: string; receipt?: ToolCallResult }>(key);
    if (saved?.value.intent !== intent) throw new AccountError("conflict");
    if (!saved.value.receipt) throw new AccountError("uncertain");
    return saved.value.receipt;
  }
  const receipt = await run();
  await store.put(key, { intent, receipt }, { ifVersion: version, ttlSeconds })
    .catch(() => { throw new AccountError("uncertain"); });
  return receipt;
}

/** Recheck the exact manual connection from the approval and issue one write. */
export async function writeMachineThread(store: Store, label: string, tool: "t3_thread_launch" | "t3_thread_send",
  args: Record<string, unknown>, expectedConnectionId: string | undefined,
  { taskKind: kind, expected }: { taskKind?: TaskKind; expected?: FollowUpTarget } = {}): Promise<ToolCallResult> {
  if (!expectedConnectionId || isAccountMachine(label)) throw new AccountError("conflict");
  if (tool !== "t3_thread_launch" && tool !== "t3_thread_send") throw new AccountError("unsupported");
  const mode = z.enum(RUNTIME_MODES).parse(args.runtimeMode);
  const environmentId = destination.environmentId.parse(args.environmentId);
  const allowed = (machine: Machine) => {
    const grant = manualDefaultMode(machine, environmentId);
    return grant !== undefined && (mode !== "full-access" || grant === mode);
  };
  const signal = AbortSignal.timeout(HOST_RPC_MS);
  return withMachine(store, label, async (client, machine) => {
    if (machine.status !== "active" || connectionId(machine) !== expectedConnectionId) throw new AccountError("conflict");
    if (!allowed(machine)) throw new AccountError("denied");
    const currentGrant = async () => {
      // The owner can replace or revoke the grant while the host is probing
      // provider catalogs. Check the stored binding immediately before use.
      const current = await getMachine(store, label);
      if (current?.status !== "active" || !allowed(current) || !(Date.parse(current.expiresAt) > Date.now())
        || connectionId(current) !== expectedConnectionId) throw new AccountError("conflict");
      signal.throwIfAborted();
      return current;
    };
    const write = async (payload: Record<string, unknown>) => {
      await currentGrant();
      try {
        return await client.callTool({ name: tool, arguments: payload }, undefined, { signal });
      } catch (error) {
        if (isUnauthorized(error)) throw error;
        throw new AccountError("uncertain");
      }
    };
    const catalog = manualCatalog(client, mode, environmentId, signal);
    if (tool === "t3_thread_send") {
      const request = manualSend.safeParse(args);
      if (!request.success) throw new AccountError("invalid_request");
      const approved = followUpTarget.safeParse(expected);
      if (!approved.success) throw new AccountError("denied");
      const { threadId, message, clientRequestId, environmentId } = request.data;
      const target = environmentId ? { environmentId } : {};
      if (!await lookupModel(catalog.providers, { instanceId: approved.data.providerInstanceId, model: approved.data.model }))
        throw new AccountError("provider_unavailable");
      const thread = await inspectFollowUp(client, threadId, mode, signal, environmentId);
      requireSameTarget(thread, approved.data);
      // The remote send API cannot select a mode or model. Never steer or
      // restart a turn, even if a run starts between inspection and delivery.
      const raw = await write({ ...target, threadId, message, clientRequestId, mode: "queue" });
      const receipt = z.object({
        threadId: z.literal(threadId), runId: z.string().min(1).max(512), delivery: z.enum(["started", "queued"]),
        projectId: z.literal(thread.projectId).optional(), runtimeMode: z.literal(mode).optional(),
        interactionMode: z.literal("default").optional(),
      }).safeParse(raw.structuredContent);
      if (raw.isError || !receipt.success) throw new AccountError("uncertain");
      return { isError: false, result: receipt.data };
    }
    const explicit = savedModel.optional().parse(args.modelSelection);
    const saved = !explicit && args.projectId ? await catalog.project(z.string().parse(args.projectId)) : undefined;
    const choice = explicit
      ? await manualOverride(catalog.providers, mode === "full-access", kind ?? "normal", explicit)
      : await resolveModel(catalog.providers, mode === "full-access", { taskKind: kind }, saved);
    if (!choice) throw new AccountError("provider_unavailable");
    const payload = { ...args, modelSelection: choice.selection };
    await currentGrant();
    return manualLaunchOnce(store, expectedConnectionId, payload, async () => {
      const raw = await write(payload);
      const receipt = z.object({
        projectId: z.string(), modelSelection: savedModel, threadId: z.string().regex(THREAD_ID_PATTERN), runId: z.string().min(1).max(512),
        status: z.string(), runtimeMode: z.literal(mode).optional(), interactionMode: z.literal("default").optional(),
      }).safeParse(raw.structuredContent);
      if (raw.isError || !receipt.success || !matchesSelection(receipt.data.modelSelection, choice)
        || (args.projectId && receipt.data.projectId !== args.projectId)) throw new AccountError("uncertain");
      const { threadId, runId, status, projectId } = receipt.data;
      if (!receipt.data.runtimeMode) {
        // Native receipts can omit mode, even on a replay. Only confirm it
        // from the exact launch's metadata on the already authorized peer.
        try {
          if (!(await currentGrant()).scope.split(/\s+/).includes("orchestration:read")) throw new AccountError("uncertain");
          const response = await client.callTool({ name: "t3_thread_list", arguments: {
            ...(environmentId ? { environmentId } : {}), allProjects: true, clientRequestId: args.clientRequestId, limit: 1,
          } }, undefined, { signal });
          const match = z.object({
            threadId: z.literal(threadId), projectId: z.literal(projectId), runtimeMode: z.literal(mode),
            interactionMode: z.literal("default"), latestRunId: z.literal(runId).optional(),
          });
          const page = z.object({ threads: z.tuple([match]), nextCursor: z.null().optional(), total: z.literal(1).optional() });
          if (response.isError || !page.safeParse(response.structuredContent).success) throw new AccountError("uncertain");
        } catch {
          throw new AccountError("uncertain");
        }
      }
      return { isError: false, result: { threadId, runId, status, runtimeMode: mode, selection: choice.summary } };
    });
  }, signal);
}

export async function callMachineTool(
  store: Store,
  label: string,
  tool: string,
  args: Record<string, unknown>,
  ownerProjects = false,
): Promise<ToolCallResult> {
  if (!READ_ONLY_T3_TOOLS.has(tool)) throw new AccountError("denied");
  if (isAccountMachine(label)) {
    const result = await callAccountTool(store, label, tool, args, undefined, ownerProjects);
    return { isError: false, result, environmentId: "environmentId" in result ? result.environmentId : undefined };
  }
  const input = manualReadArgs(tool, args);
  return withMachine(store, label, async (client, machine) => ({
    ...toCallResult(await client.callTool({ name: tool, arguments: input })),
    environmentId: input.environmentId ?? machine.environmentId,
  }));
}

/** The environment id of the machine a token belongs to. */
export async function resolveEnvironmentId(mcpUrl: string, token: string): Promise<string> {
  return withToken(mcpUrl, token, async (client) => {
    const { result } = toCallResult(await client.callTool({ name: "t3_environment_links", arguments: {} }));
    const environmentId = (result as { environmentId?: unknown }).environmentId;
    if (typeof environmentId !== "string") throw new Error("t3_environment_links returned no environmentId");
    return environmentId;
  });
}
