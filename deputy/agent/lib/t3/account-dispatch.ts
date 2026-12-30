import { z } from "zod";

import { sha256 } from "../crypto";
import { CLOSED_ITEM_TTL_SECONDS, createItem, getItem, trackedRuns, updateItem } from "../items";
import { StoreConflictError, type Store } from "../store";
import { accountLabel, accountRequest, accountThreadLink, requireReachable, resolveAccountDevice } from "./account";
import {
  ACCOUNT_ID_PATTERN, AccountError, accountMessage, accountRuntimeMode, linkedAtSchema, PROJECT_ID_PATTERN, SCRATCH_PROJECT_ID,
  type AccountDevice, type AccountGrantSelection, type AccountHost, type AccountInput, type AccountLaunch,
} from "./account-contract";
import { withLaunchItem } from "./feedback-launch";
import { isTextContinuation } from "./account-mcp";
import { routing, type Routing, type TaskKind } from "./delegation";
import { DEVICE_OPERATION_MS, LAUNCH_LEASE_MS } from "./account-timeouts";
import { SUPERVISED_MODE } from "./policy";

const device = z.strictObject({
  accountId: z.string().regex(ACCOUNT_ID_PATTERN),
  environmentId: z.string().regex(ACCOUNT_ID_PATTERN),
  linkedAt: linkedAtSchema,
});
const resultInput = device.extend({ itemId: z.string().regex(/^itm_[0-9a-f]{16}$/) });
const MAX_REPLY_CHARS = 8_000;
// T3 returns 2,000 characters per chunk. Leave room for a 16K prompt, an
// 8K reply and page boundaries without allowing an unbounded history scan.
const MAX_REPLY_PAGES = 16;
const ownerInput = device.extend({
  projectId: z.string().regex(PROJECT_ID_PATTERN),
  prompt: accountMessage,
  requestId: z.uuid().toLowerCase(),
  runtimeMode: accountRuntimeMode.optional(),
  grantId: z.uuid().optional(),
}).refine(({ runtimeMode, grantId }) => runtimeMode !== "full-access" || grantId !== undefined);

interface Receipt {
  intent: string;
  busyUntil: number;
  result?: AccountLaunch;
  /** Only a confirmed read-only attempt can accept a new route or grant. */
  preflightOnly?: true;
}

function unconfirmed(busyUntil: number) {
  return new AccountError("uncertain", Math.max(1, Math.ceil((busyUntil - Date.now()) / 1000)));
}

/**
 * Bind a request ID to one immutable account, target and task before doing any work.
 * The short lease prevents concurrent starts. A lost response retries the same remote
 * command IDs. A saved success repairs a missing ledger entry without contacting the host.
 */
async function launchOnce(store: Store, host: AccountHost | undefined, request: AccountInput<"launch">) {
  const { clientRequestId, accountId, environmentId, linkedAt, projectId, message, title } = request;
  const key = `t3-dispatch/${clientRequestId}`;
  // Keep the command key independent of authorization. Changing permissions
  // on a retry must conflict with the original command, never start a second one.
  const { runtimeMode = SUPERVISED_MODE, grantId } = request;
  const task = [accountId, environmentId, linkedAt, projectId, message, title];
  const taskHash = sha256(JSON.stringify(task));
  const route = request.taskKind || request.preferred ? [...task, request.taskKind, request.preferred] : task;
  const routeHash = sha256(JSON.stringify(route));
  const intent = grantId ? sha256(JSON.stringify([...route, runtimeMode, grantId])) : routeHash;
  const previous = await store.get<Receipt>(key);
  if (previous && previous.value.intent !== intent && !(previous.value.preflightOnly && previous.value.intent === taskHash)) {
    // Older dashboards recorded successful supervised receipts without a
    // grant. They can be returned, but an unfinished write cannot be migrated.
    if (runtimeMode !== SUPERVISED_MODE || !previous.value.result || previous.value.intent !== routeHash) {
      throw new AccountError("conflict");
    }
  }
  if (previous?.value.result) return previous.value.result;
  if (!host) throw new AccountError("not_found");
  requireReachable(host);
  if (grantId && host.grantId !== grantId) throw new AccountError("conflict");
  if (runtimeMode === "full-access" && (!grantId || host.runtimeMode !== runtimeMode)) throw new AccountError("mode_unavailable");
  if (previous && previous.value.busyUntil > Date.now()) throw unconfirmed(previous.value.busyUntil);

  const ttlSeconds = CLOSED_ITEM_TTL_SECONDS;
  const busyUntil = Date.now() + LAUNCH_LEASE_MS;
  const version = await store.put(key, { intent, busyUntil }, {
    ...(previous ? { ifVersion: previous.version } : { ifAbsent: true }), ttlSeconds,
  }).catch((error: unknown) => {
    if (error instanceof StoreConflictError) throw new AccountError("uncertain", 2);
    throw error;
  });
  const save = (result?: AccountLaunch) =>
    store.put(key, { intent, busyUntil: 0, result }, { ifVersion: version, ttlSeconds });

  let result: AccountLaunch;
  let attempted = false;
  try {
    const { projects, scratch } = await accountRequest("projects", {
      accountId, environmentId, linkedAt, runtimeMode, grantId, ...(request.taskKind ? { taskKind: request.taskKind } : {}),
    }, { store });
    const project = projects.find(({ id }) => id === projectId);
    if (!project || (!scratch && projectId === SCRATCH_PROJECT_ID)) throw new AccountError("not_found");
    if (!project.ready && !(request.preferred && project.reason === "provider_unavailable"))
      throw new AccountError(project.reason ?? "provider_unavailable");
    // Never initiate a write if a slow preflight exhausted its reserved time.
    if (Date.now() + DEVICE_OPERATION_MS >= busyUntil) throw new AccountError("timeout");
    attempted = true;
    result = await accountRequest("launch", request, { store });
    if ((result.runtimeMode ?? SUPERVISED_MODE) !== runtimeMode) throw new AccountError("uncertain");
  } catch (error) {
    // Losing the socket does not cancel the remote operation. Preserve the
    // durable lease across a restart so an immediate retry cannot overlap it.
    if (attempted && (!(error instanceof AccountError) || ["uncertain", "timeout", "unavailable"].includes(error.code))) {
      throw unconfirmed(busyUntil);
    }
    // A previous attempt may already have reached the host. A subsequent
    // read-only failure must never release that earlier authorization binding.
    if (!attempted && (!previous || previous.value.preflightOnly)) {
      await store.put(key, { intent: taskHash, busyUntil: 0, preflightOnly: true }, { ifVersion: version, ttlSeconds })
        .catch(() => undefined);
    } else {
      await save().catch(() => undefined); // A failed CAS leaves the original lease in place.
    }
    throw error;
  }
  await save(result).catch(() => { throw unconfirmed(busyUntil); });
  return result;
}

async function trackedLaunch(
  store: Store,
  target: AccountDevice,
  host: AccountHost | undefined,
  task: AccountGrantSelection & Routing & { requestKey: string; projectId: string; title: string; message: string; itemId?: string; ownerPrompt?: boolean },
) {
  const { title, projectId, message, runtimeMode = SUPERVISED_MODE, grantId } = task;
  const supervised = runtimeMode === SUPERVISED_MODE;
  const key = sha256(task.requestKey);
  const machine = accountLabel(target);
  const itemId = task.itemId ?? `itm_${key.slice(0, 16)}`;
  const result = await withLaunchItem(store, task.itemId, key, () => launchOnce(store, host, {
    ...target, projectId, title, message, runtimeMode, grantId, clientRequestId: `deputy-${key.slice(0, 32)}`,
    ...(task.taskKind ? { taskKind: task.taskKind } : {}), ...(task.preferred ? { preferred: task.preferred } : {}),
  }));
  if ((result.runtimeMode ?? SUPERVISED_MODE) !== runtimeMode) throw new AccountError("conflict");
  const { threadId } = result;
  const link = accountThreadLink(target, threadId);
  try {
    const item = task.itemId ? await getItem(store, itemId) : (await createItem(store, {
      id: itemId, title, trigger: "t3-connect", eventIds: [], notify: "once", status: "dispatched",
      ...(task.ownerPrompt && result.runId ? { ownerLaunch: { machine, threadId, runId: result.runId, runtimeMode, grantId } } : {}),
    })).item;
    if (!item) throw new AccountError("uncertain");
    if (!trackedRuns(item).some((t) => t.machine === machine && t.threadId === threadId)) {
      await updateItem(store, itemId, {
        status: "dispatched",
        addThread: { machine, environmentId: target.environmentId, threadId, link, runtimeMode, supervised },
        ...(result.runId ? { launch: {
          machine, environmentId: target.environmentId, threadId, runtimeMode, runId: result.runId, grantId: grantId ?? host?.grantId,
        } } : {}),
        followUpAt: new Date(Date.now() + 15 * 60_000).toISOString(),
        note: supervised ? "Started a supervised thread. Approve commands and edits in T3." : "Started a thread with owner-approved Full access.",
      });
    }
  } catch {
    // The remote launch was confirmed. Retrying with a different ID could duplicate work.
    throw new AccountError("uncertain");
  }
  return { ...result, itemId, link, runtimeMode, supervised };
}

/** Owner form, after the web app validates the session, exact origin and request size. */
export async function dispatchAccountPrompt(store: Store, input: z.input<typeof ownerInput>) {
  const parsed = ownerInput.safeParse(input);
  if (!parsed.success) throw new AccountError("invalid_request");
  const { accountId, environmentId, linkedAt, projectId, prompt, requestId, runtimeMode, grantId } = parsed.data;
  const current = await accountRequest("status", {}, { store });
  if (current.state !== "signedIn") throw new AccountError("signed_out");
  if (current.accountId !== accountId) throw new AccountError("account_changed");
  const host = current.hosts.find(({ id }) => id === environmentId);
  if (host && host.linkedAt !== linkedAt) throw new AccountError("account_changed");
  return trackedLaunch(store, { accountId, environmentId, linkedAt }, host, {
    requestKey: `owner:${requestId}`, projectId, ownerPrompt: true, runtimeMode, grantId,
    title: [...prompt.trim().replace(/\s+/gu, " ")].slice(0, 60).join(""), message: prompt,
  });
}

/** The owner supplies a tracked item, never a caller-selected thread or run. */
export async function readAccountPromptResult(store: Store, input: z.input<typeof resultInput>) {
  const parsed = resultInput.safeParse(input);
  if (!parsed.success) throw new AccountError("invalid_request");
  const { itemId, ...target } = parsed.data;
  const item = await getItem(store, itemId);
  const receipt = item?.ownerLaunch;
  const runtimeMode = receipt?.runtimeMode ?? SUPERVISED_MODE;
  const grantId = receipt?.grantId;
  if (!item || item.trigger !== "t3-connect" || !receipt || receipt.machine !== accountLabel(target) ||
      !accountRuntimeMode.safeParse(runtimeMode).success ||
      ((runtimeMode === "full-access" || grantId !== undefined) && !z.uuid().safeParse(grantId).success) ||
      !item.threads.some((thread) => thread.machine === receipt.machine && thread.environmentId === target.environmentId &&
        thread.threadId === receipt.threadId && thread.runtimeMode === runtimeMode && thread.supervised === (runtimeMode === SUPERVISED_MODE))) {
    throw new AccountError("result_unavailable");
  }
  const { threadId, runId } = receipt;
  const deadline = Date.now() + DEVICE_OPERATION_MS;
  const seen = new Set<number>();
  let afterPosition: number | undefined;
  let reply = "";
  for (let count = 1; count <= MAX_REPLY_PAGES; count++) {
    const timeoutMs = deadline - Date.now();
    if (timeoutMs <= 0) throw new AccountError("timeout");
    // Each read re-resolves this exact enrollment and checks its current grant.
    const page = await accountRequest("read", {
      ...target, threadId, runtimeMode, grantId, limit: 100, ...(afterPosition === undefined ? {} : { afterPosition }),
    }, { store, timeoutMs });
    const { thread } = page;
    if (thread.threadId !== threadId || thread.latestRunId !== runId || thread.runtimeMode !== runtimeMode || page.note) {
      throw new AccountError("result_unavailable");
    }
    if (thread.waitingForInput || thread.status === "waiting") {
      return { threadId, runId, status: thread.status, waitingForInput: true, settled: false, text: null, truncated: false };
    }

    for (const [index, entry] of page.items.entries()) {
      if (entry.type !== "assistant" || entry.runId !== runId) continue;
      const continuation = index === 0 && afterPosition !== undefined && isTextContinuation(afterPosition);
      if (reply && !continuation) reply += "\n\n";
      reply += entry.text;
      if (reply.length > MAX_REPLY_CHARS) break;
    }
    if (!page.hasMore || reply.length >= MAX_REPLY_CHARS || (count === MAX_REPLY_PAGES && reply)) {
      const text = reply.slice(0, MAX_REPLY_CHARS).replace(/[\uD800-\uDBFF]$/, "");
      return {
        threadId, runId, status: thread.status, waitingForInput: thread.waitingForInput, settled: thread.settled,
        text: text || null, truncated: page.hasMore || text.length < reply.length,
      };
    }

    // The final chunk of the first message can move from an opaque cursor
    // back to position zero. Only cycles, not decreases, indicate a bad page.
    const next = page.nextPosition;
    if (next === null || !Number.isSafeInteger(next) || next < 0 || seen.has(next)) break;
    seen.add(next);
    afterPosition = next;
  }
  throw new AccountError("result_unavailable");
}

/** Eve tool. The grant binding comes from the approval gate, never from tool input. */
export async function launchAccountTask(store: Store, input: {
  machine: string; environmentId?: string; projectId?: string; scratch?: boolean;
  title: string; message: string; itemId?: string; runtimeMode?: string; worktree?: boolean; modelSelection?: unknown; taskKind?: TaskKind;
}, approvedGrantId: string) {
  const runtimeMode = input.runtimeMode ?? SUPERVISED_MODE;
  const route = routing.safeParse({ taskKind: input.taskKind, preferred: input.modelSelection });
  if (!route.success || (runtimeMode !== SUPERVISED_MODE && runtimeMode !== "full-access")
    || (input.modelSelection && runtimeMode !== "full-access") || input.worktree) {
    throw new AccountError("invalid_request");
  }
  if (!approvedGrantId) throw new AccountError("denied");
  const projectId = input.scratch ? SCRATCH_PROJECT_ID : input.projectId;
  if (!projectId || !PROJECT_ID_PATTERN.test(projectId) || (input.projectId && input.scratch) || !accountMessage.safeParse(input.message).success) {
    throw new AccountError("invalid_request");
  }
  const { target, host } = await resolveAccountDevice(input.machine, input.environmentId, { store });
  return trackedLaunch(store, target, host, {
    ...route.data,
    requestKey: JSON.stringify(["agent", input.machine, projectId, input.itemId ?? null, input.title, input.message]),
    projectId, title: input.title, message: input.message, itemId: input.itemId, runtimeMode, grantId: approvedGrantId,
  });
}
