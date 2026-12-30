import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { z } from "zod";

import {
  ACCOUNT_HISTORY_RESET, ACCOUNT_ID_PATTERN, AccountError, accountMessage, accountRuntimeMode, linkedAtSchema,
  PROJECT_ID_PATTERN, SCRATCH_PROJECT_ID, THREAD_ID_PATTERN, type AccountDevice, type AccountInput,
  type AccountGrantSelection, type AccountMcpHandlers, type AccountOutput, type AccountProject,
  type AccountRuntimeMode, type AccountThread,
} from "./account-contract";
import { HOST_RPC_MS } from "./account-timeouts";
import { capabilitiesResult, eligible, lookupModel, matchesSelection, resolveModel, routing, savedModel, visibleModels, type Provider } from "./delegation";
import { followUpState, followUpTarget, requireIdleThread, requireSameTarget, threadStatus as status, waitingOnWorker } from "./thread-state";
import { isUnauthorized } from "./transport";

// withHost checks the exact enrollment and grant, applies the requested
// transport ceiling and verifies the connected host via t3_environment_read.
export type WithHost = <T>(
  device: AccountDevice, run: (client: Client, runtimeMode: AccountRuntimeMode) => Promise<T>,
) => Promise<T>;
type AllowProvider = (identity: { driverKind: string; providerInstanceId: string; displayName: string | null }) => boolean;

const supervised = "approval-required";
const projectId = z.string().regex(PROJECT_ID_PATTERN);
const threadId = z.string().regex(THREAD_ID_PATTERN);
const runId = z.string().min(1).max(512);
const index = z.int().nonnegative();
const selection = savedModel.omit({ options: true });
const receipt = z.object({
  threadId, status, runId, runtimeMode: z.string().optional(), interactionMode: z.string().optional(),
});
const project = z.object({
  id: projectId, title: z.string().min(1), archivedAt: z.string().nullish(), deletedAt: z.string().nullish(),
  defaultModelSelection: savedModel.nullish(),
});
const thread = z.object({
  threadId, projectId, title: z.string(), status, runtimeMode: z.string(), interactionMode: z.string(),
  updatedAt: z.iso.datetime({ offset: true }), latestRunId: runId.nullable(), settled: z.boolean(),
  waitingForInput: z.boolean().optional(), readOnly: z.boolean().optional(),
  blockedOnThreadWait: z.boolean().optional(), pendingBackgroundTasks: z.array(z.unknown()).optional(),
});
const timeline = z.object({
  position: index, sourceThreadId: threadId, itemId: z.string().min(1), type: z.string(), status: z.string(),
  runId: runId.nullable(), text: z.string().max(2_000).nullable(), textTruncated: z.boolean(),
  nextTextOffset: index.nullish(),
});
// Only these tools can be called, with arguments built below. No environmentId
// is ever sent to a tool: that field would forward the call to a peer.
const outputs = {
  orchestrator_capabilities: capabilitiesResult,
  t3_project_list: z.object({ projects: z.array(project), nextCursor: index.nullable() }),
  t3_project_read: project,
  t3_thread_launch: receipt.extend({ projectId, modelSelection: savedModel }),
  t3_thread_send: receipt.extend({ projectId: projectId.optional(), delivery: z.enum(["started", "queued"]) }),
  t3_thread_list: z.object({ projectId: projectId.nullable(), threads: z.array(thread), total: index, nextCursor: index.nullable() }),
  t3_thread_read: z.object({
    thread: thread.extend({ ...followUpState.shape, itemCount: index }),
    items: z.array(timeline), hasMore: z.boolean(), nextPosition: index.nullable(),
  }),
};
type Tool = keyof typeof outputs;
type Result<K extends Tool> = z.output<typeof outputs[K]>;

function valid(condition: unknown): asserts condition {
  if (!condition) throw new AccountError("invalid_request");
}

function modeError(mode: AccountRuntimeMode) {
  return new AccountError(mode === supervised ? "supervision_required" : "mode_unavailable");
}

function toolFailure(raw: Awaited<ReturnType<Client["callTool"]>>, write: boolean, runtimeMode: AccountRuntimeMode) {
  // Effect encodes a declared OrchestratorMcpFailure as JSON in a text block.
  // Neither raw failures nor scripts, tool output and provider details escape.
  let detail: unknown = raw.structuredContent;
  const first = Array.isArray(raw.content) ? raw.content[0] : undefined;
  if (!detail && first?.type === "text" && typeof first.text === "string" && first.text.length <= 8_192) {
    try { detail = JSON.parse(first.text); } catch { /* Unstructured errors stay private. */ }
  }
  const failure = z.object({ code: z.string(), message: z.string().optional() }).safeParse(detail);
  switch (failure.data?.code) {
    case "capability_denied": return new AccountError("denied");
    case "runtime_mode_escalation_denied":
    case "interaction_mode_escalation_denied": return modeError(runtimeMode);
    case "model_unavailable":
    case "provider_unavailable": return new AccountError("provider_unavailable");
    case "thread_not_found":
    case "run_not_found": return new AccountError("not_found");
    case "thread_not_sendable": return new AccountError("busy");
    case "invalid_request":
      if (failure.data.message?.startsWith("Pass modelSelection:") || failure.data.message?.includes("does not offer runtime mode"))
        return new AccountError("provider_unavailable");
      if (failure.data.message?.startsWith("The project was not found")) return new AccountError("not_found");
      return new AccountError("invalid_request");
    case "thread_credential_required": return new AccountError("unsupported");
    default: return new AccountError(write ? "uncertain" : "unavailable");
  }
}

function host(client: Client, requestedMode: AccountRuntimeMode | undefined, allowProvider?: AllowProvider, refresh = false) {
  const runtimeMode = requestedMode ?? supervised;
  const deadline = Date.now() + HOST_RPC_MS;
  async function call<K extends Tool>(name: K, args: Record<string, unknown>): Promise<Result<K>> {
    const timeout = deadline - Date.now();
    if (timeout <= 0) throw new AccountError("timeout");
    const write = name === "t3_thread_launch" || name === "t3_thread_send";
    const signal = AbortSignal.timeout(timeout);
    let response: Awaited<ReturnType<Client["callTool"]>>;
    try {
      response = await client.callTool({ name, arguments: args }, undefined, { timeout, signal });
    } catch (error) {
      if (isUnauthorized(error) || error instanceof AccountError) throw error;
      const code = error && typeof error === "object" && "code" in error ? error.code : null;
      if (code === 403) throw new AccountError("denied");
      if (code === -32601) throw new AccountError("unsupported");
      if (write) throw new AccountError("uncertain");
      throw new AccountError(signal.aborted || code === -32001 ? "timeout" : "unavailable");
    }
    if (response.isError) throw toolFailure(response, write, runtimeMode);
    const parsed = outputs[name].safeParse(response.structuredContent);
    if (!parsed.success) throw new AccountError(write ? "uncertain" : "unsupported");
    return parsed.data as Result<K>;
  }
  const catalogs = new Map<string, Provider[]>();
  async function capabilities(search = "") {
    const cached = catalogs.get(search);
    if (cached) return cached;
    const info = await call("orchestrator_capabilities", { ...(search ? { search } : {}), ...(refresh && !catalogs.size ? { refresh: true } : {}) });
    // Verify the effective ceiling, even if an owner approved a wider grant.
    if (info.parentThreadId !== null || info.runtimeMode !== runtimeMode || info.interactionMode !== "default")
      throw modeError(runtimeMode);
    // T3 reports disabled, unauthenticated and missing adapters in the same
    // catalog as usable ones. canRunChildTask reflects all those checks.
    // T3 omits runtimeModes when a provider has no mode restrictions.
    const available = info.providers.filter((p) => eligible(p, runtimeMode)
      && (!allowProvider || allowProvider({
        driverKind: p.driverKind, providerInstanceId: p.providerInstanceId, displayName: p.displayName,
      })));
    catalogs.set(search, available);
    return available;
  }
  async function read(id: string, page: { limit: number; afterPosition?: number } | { itemId: string; textOffset: number }) {
    const result = await call("t3_thread_read", { threadId: id, view: "messages", runLimit: 1, maxCharsPerItem: 2_000, ...page });
    if (result.thread.threadId !== id) throw new AccountError("not_found");
    // General history is read-only across modes. Owner-tracked reads specify
    // the mode of the original request, including for every continuation.
    if (requestedMode !== undefined && result.thread.runtimeMode !== requestedMode) throw modeError(runtimeMode);
    return result;
  }
  // T3's launch and send receipts don't usually include a mode. Confirm the
  // actual thread on the same connection before reporting either write.
  async function verifyWrite(
    result: z.infer<typeof receipt>, expectedProjectId: string, model: z.infer<typeof selection>,
  ) {
    if ((result.runtimeMode !== undefined && result.runtimeMode !== runtimeMode)
      || (result.interactionMode !== undefined && result.interactionMode !== "default"))
      throw new AccountError("uncertain");
    const { thread } = await read(result.threadId, { limit: 1 }).catch(() => { throw new AccountError("uncertain"); });
    if (thread.projectId !== expectedProjectId || thread.runtimeMode !== runtimeMode || thread.interactionMode !== "default"
      || thread.providerInstanceId !== model.instanceId || thread.model !== model.model)
      throw new AccountError("uncertain");
    return {
      threadId: result.threadId, runId: result.runId, status: result.status,
      ...(requestedMode === undefined ? {} : { runtimeMode }),
    };
  }
  return { call, capabilities, read, runtimeMode, verifyWrite };
}

function projectChoice(ready: boolean, record?: z.infer<typeof project>): AccountProject {
  return {
    id: record?.id ?? SCRATCH_PROJECT_ID, name: record?.title.slice(0, 256) ?? "No project", ready,
    ...(!ready ? { reason: "provider_unavailable" as const } : {}),
  };
}

function summary(row: z.infer<typeof thread>, pending = 0): AccountThread {
  const status = row.status === "waiting" && waitingOnWorker(row) ? "running" : row.status;
  return {
    threadId: row.threadId, title: row.title.slice(0, 512), projectId: row.projectId, status,
    latestRunId: row.latestRunId, runtimeMode: row.runtimeMode, updatedAt: row.updatedAt,
    waitingForInput: pending > 0 || row.waitingForInput === true || status === "waiting", settled: row.settled,
  };
}

// Preserve T3's stable native positions. For a long item, carry its position
// and next text offset together in one opaque safe integer. Re-resolve the
// item ID in the selected thread; a caller can never supply an arbitrary ID.
const continuation = 2 ** 52;
const radix = 2 ** 26;
export function isTextContinuation(cursor: number) {
  return cursor >= continuation;
}

function positionFor(item: z.infer<typeof timeline>) {
  if (item.position >= radix) throw new AccountError("unsupported");
  if (!item.textTruncated) return item.position;
  const offset = item.nextTextOffset;
  if (!offset || offset >= radix) throw new AccountError("unsupported");
  return continuation + item.position * radix + offset;
}

async function messages(read: ReturnType<typeof host>["read"], input: AccountInput<"read">): Promise<AccountOutput<"read">> {
  const { threadId: id, limit, afterPosition: cursor } = input;
  const encoded = cursor !== undefined && isTextContinuation(cursor) ? cursor - continuation : undefined;
  const offset = encoded === undefined ? 0 : encoded % radix;
  valid(encoded === undefined || offset > 0);
  const position = encoded === undefined ? undefined : Math.floor(encoded / radix);
  let page = await read(id, position !== undefined ? { limit: 1, afterPosition: position - 1 }
    : { limit, ...(cursor === undefined ? {} : { afterPosition: cursor }) });
  let more = page.hasMore;
  let reset = false;
  if (position !== undefined) {
    const item = page.items[0];
    if (!item || item.position !== position || item.sourceThreadId !== id ||
      (item.type !== "assistant_message" && item.type !== "user_message")) {
      reset = true;
    } else {
      page = await read(id, { itemId: item.itemId, textOffset: offset });
      const chunk = page.items[0];
      if (page.items.length !== 1 || chunk.itemId !== item.itemId || chunk.position !== position
        || chunk.sourceThreadId !== id || chunk.type !== item.type || chunk.runId !== item.runId)
        throw new AccountError("not_found");
      if (chunk.textTruncated && (chunk.nextTextOffset ?? 0) <= offset) throw new AccountError("unsupported");
    }
  } else if (cursor !== undefined && cursor >= page.thread.itemCount) {
    reset = true;
  }
  if (reset) {
    page = await read(id, { limit });
    more = page.hasMore;
  }
  const thread = summary(page.thread, page.thread.pendingRequestCount || page.thread.pendingQuestionRequestIds?.length);
  const items: AccountOutput<"read">["items"] = [];
  let nextPosition = reset ? -1 : cursor ?? null;
  for (const item of page.items) {
    // The messages view also contains inherited rows and proposed plans.
    // Consume those positions even when a whole page contains no local text.
    if (item.sourceThreadId !== id || (item.type !== "user_message" && item.type !== "assistant_message")) {
      nextPosition = item.position;
      continue;
    }
    // A streaming reply keeps the same position when finalized.
    if (item.type === "assistant_message" && ["pending", "running", "waiting"].includes(item.status)) {
      if (thread.status === "completed") { thread.status = "running"; thread.settled = false; }
      more = false;
      break;
    }
    nextPosition = positionFor(item);
    items.push({ position: nextPosition, type: item.type === "assistant_message" ? "assistant" : "user", text: item.text ?? "", runId: item.runId });
    if (item.textTruncated) {
      more = true;
      break;
    }
  }
  return {
    thread, items, nextPosition, hasMore: more,
    ...(reset ? { note: ACCOUNT_HISTORY_RESET } : {}),
  };
}

export function createAccountMcpOperations(withHost: WithHost, allowProvider?: AllowProvider): AccountMcpHandlers {
  async function onDevice<T>(input: AccountDevice & AccountGrantSelection, use: (rpc: ReturnType<typeof host>) => Promise<T>, refresh = false) {
    const { accountId, environmentId, linkedAt, runtimeMode: requestedMode, grantId } = input;
    const runtimeMode = requestedMode === undefined ? supervised : requestedMode;
    valid(ACCOUNT_ID_PATTERN.test(accountId) && ACCOUNT_ID_PATTERN.test(environmentId) && linkedAtSchema.safeParse(linkedAt).success);
    valid(accountRuntimeMode.safeParse(runtimeMode).success);
    if (runtimeMode === "full-access" && !z.uuid().safeParse(grantId).success) throw new AccountError("approval_required");
    return withHost({ accountId, environmentId, linkedAt }, async (client, effectiveMode) => {
      if (effectiveMode !== runtimeMode) throw modeError(runtimeMode);
      const rpc = host(client, requestedMode, allowProvider, refresh);
      if (runtimeMode === "full-access") await rpc.capabilities();
      return use(rpc);
    });
  }
  return {
    models: (input) => onDevice(input, async ({ capabilities, runtimeMode }) => {
      valid(input.search === undefined || (input.search.trim() && input.search.length <= 200));
      return visibleModels(capabilities, input.taskKind ?? "normal", runtimeMode === "full-access", input.search);
    }, true),

    projects: (input) => onDevice(input, async ({ capabilities, runtimeMode, call }) => {
      const modelFor = (saved?: z.infer<typeof savedModel> | null) =>
        resolveModel(capabilities, runtimeMode === "full-access", { taskKind: input.taskKind }, saved);
      const scratch = projectChoice(Boolean(await modelFor()));
      const projects = new Map<string, AccountProject>();
      let cursor = 0;
      do {
        const page = await call("t3_project_list", { cursor, limit: 100 });
        for (const record of page.projects) {
          if (record.id === SCRATCH_PROJECT_ID) throw new AccountError("unsupported");
          if (!record.archivedAt && !record.deletedAt)
            projects.set(record.id, projectChoice(Boolean(await modelFor(record.defaultModelSelection)), record));
        }
        if (page.nextCursor === null) break;
        if (page.nextCursor <= cursor) throw new AccountError("unsupported");
        cursor = page.nextCursor;
      } while (true);
      return { projects: [scratch, ...projects.values()], scratch: true };
    }, true),

    launch: (input) => onDevice(input, async ({ capabilities, call, runtimeMode, verifyWrite }) => {
      valid(PROJECT_ID_PATTERN.test(input.projectId) && input.title.trim() && input.title.length <= 256
        && accountMessage.safeParse(input.message).success && /^deputy-[a-f0-9]{32}$/.test(input.clientRequestId));
      await capabilities();
      const scratch = input.projectId === SCRATCH_PROJECT_ID;
      const record = scratch ? undefined : await call("t3_project_read", { projectId: input.projectId });
      if (record && (record.id !== input.projectId || record.archivedAt || record.deletedAt)) throw new AccountError("not_found");
      const route = routing.safeParse({ taskKind: input.taskKind, preferred: input.preferred });
      valid(route.success && (!input.preferred || runtimeMode === "full-access"));
      const saved = record?.defaultModelSelection;
      const choice = await resolveModel(capabilities, runtimeMode === "full-access", route.data, saved);
      if (!choice) throw new AccountError("provider_unavailable");
      // Omitting the selection allows the server to inherit unknown options
      // and an unverified fallback. Send only this host's validated choice.
      const result = await call("t3_thread_launch", {
        ...(scratch ? { scratch: true } : { projectId: input.projectId }),
        title: input.title.trim(), generateTitle: false, message: input.message, clientRequestId: input.clientRequestId,
        runtimeMode, interactionMode: "default", modelSelection: choice.selection,
      });
      if ((!scratch && result.projectId !== input.projectId) || result.projectId === SCRATCH_PROJECT_ID
        || !matchesSelection(result.modelSelection, choice)) throw new AccountError("uncertain");
      const checked = await verifyWrite(result, result.projectId, result.modelSelection);
      return { ...checked, selection: choice.summary };
    }, true),

    list: (input) => onDevice(input, async ({ call }) => {
      valid(input.projectId !== SCRATCH_PROJECT_ID && (input.projectId === undefined || PROJECT_ID_PATTERN.test(input.projectId)));
      valid(!input.statuses || (input.statuses.length <= 10 && input.statuses.every((s) => status.safeParse(s).success)));
      valid(!input.titleContains || input.titleContains.trim().length <= 256);
      const page = await call("t3_thread_list", {
        ...(input.projectId ? { projectId: input.projectId } : { allProjects: true }),
        ...(input.cursor === undefined ? {} : { cursor: input.cursor }),
        ...(input.statuses?.length ? { statuses: input.statuses } : {}),
        ...(input.titleContains?.trim() ? { titleContains: input.titleContains.trim() } : {}),
        ...(input.settled === undefined ? {} : { settled: input.settled }), limit: input.limit,
      });
      if (page.projectId !== (input.projectId ?? null) || (input.projectId && page.threads.some((t) => t.projectId !== input.projectId)))
        throw new AccountError("not_found");
      return { threads: page.threads.map((row) => summary(row)), total: page.total, nextCursor: page.nextCursor };
    }),

    read: (input) => onDevice(input, ({ read }) => {
      valid(THREAD_ID_PATTERN.test(input.threadId) && Number.isSafeInteger(input.limit) && input.limit > 0 && input.limit <= 100);
      valid(input.afterPosition === undefined || (Number.isSafeInteger(input.afterPosition) && input.afterPosition >= -1));
      return messages(read, input);
    }),

    send: (input) => onDevice(input, async ({ call, capabilities, read, runtimeMode, verifyWrite }) => {
      valid(THREAD_ID_PATTERN.test(input.threadId) && accountMessage.safeParse(input.message).success
        && /^deputy-[a-f0-9]{32}$/.test(input.clientRequestId));
      const expected = followUpTarget.safeParse(input.expected);
      if (!expected.success) throw new AccountError("denied");
      await capabilities();
      const model = { instanceId: expected.data.providerInstanceId, model: expected.data.model };
      if (!await lookupModel(capabilities, model)) throw new AccountError("provider_unavailable");
      const { thread } = await read(input.threadId, { limit: 1 });
      requireSameTarget(requireIdleThread(thread, input.threadId, runtimeMode), expected.data);
      const result = await call("t3_thread_send", {
        threadId: input.threadId, message: input.message, mode: "queue", clientRequestId: input.clientRequestId,
      });
      if (result.threadId !== input.threadId || (result.projectId !== undefined && result.projectId !== thread.projectId))
        throw new AccountError("uncertain");
      return verifyWrite(result, thread.projectId, model);
    }),
  };
}
