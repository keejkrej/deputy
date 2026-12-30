import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { z } from "zod";

import { sha256 } from "../crypto";
import { diagnostic } from "../diagnostics";
import { applyPatch, createItem, listItems, OPEN_STATUSES, t3Action, t3NeedsOwner, trackedRuns, type Item, type T3Run } from "../items";
import { configuredOwnerScope } from "../owner-scope";
import { ownerDelivery, withOwnerNotice } from "../slack/delivery";
import { mapLimit, updateRecord, type Store } from "../store";
import { isAccountMachine, requireReachable, resolveAccountDevice } from "./account";
import { AccountError, THREAD_ID_PATTERN } from "./account-contract";
import { hostAccess, withHost } from "./account-grant";
import { resolveMcpTarget } from "./account-socket";
import { withMachine } from "./client";
import { connectionId } from "./event-webhook";
import { getMachine, type Machine } from "./machines";

const MINUTE = 60_000;
const TIMEOUT_MS = 15_000;
type State = NonNullable<T3Run["state"]>;
type Signal = { state: State; requestKey?: string };
const terminal = new Set<State>(["completed", "failed", "stopped", "changed"]);

// Activity includes secret cards that don't appear in the messages view. Drop
// all content, titles, arguments, URLs, errors and answers at the MCP boundary.
const activity = z.object({
  thread: z.object({
    threadId: z.string(), runtimeMode: z.string(), activeRunId: z.string().nullable(), latestRunId: z.string().nullable(),
    status: z.string(), pendingRequestCount: z.int().nonnegative(), waitingForInput: z.boolean().optional(),
    pendingQuestionRequestIds: z.array(z.string()).optional(), blockedOnThreadWait: z.boolean().optional(),
    pendingBackgroundTasks: z.array(z.object({ kind: z.string(), awaited: z.boolean().optional() })).optional(),
  }),
  items: z.array(z.object({
    sourceThreadId: z.string(), runId: z.string().nullable(), type: z.string(), status: z.string(), itemId: z.string(),
  })),
});

async function observe(store: Store, run: T3Run): Promise<Signal> {
  const { machine, environmentId, threadId, runId, runtimeMode, grantId } = run;
  const signal = AbortSignal.timeout(TIMEOUT_MS);
  if (!THREAD_ID_PATTERN.test(threadId) || !runId) throw new AccountError("invalid_request");
  const read = async (client: Client, peer?: string): Promise<Signal> => {
    signal.throwIfAborted();
    const reply = await client.callTool({ name: "t3_thread_read", arguments: {
      threadId, view: "activity", runLimit: 1, limit: 12, maxCharsPerItem: 1, ...(peer ? { environmentId: peer } : {}),
    } }, undefined, { signal });
    const parsed = activity.safeParse(reply.structuredContent);
    if (reply.isError || !parsed.success) throw new AccountError("unavailable");
    const { thread, items } = parsed.data;
    if (thread.threadId !== threadId || thread.runtimeMode !== runtimeMode || !thread.latestRunId)
      throw new AccountError("result_unavailable");
    if (thread.latestRunId !== runId && thread.activeRunId !== runId) return { state: "changed" };
    if (thread.activeRunId && thread.activeRunId !== runId) return { state: "running" }; // Queued behind an earlier turn.
    const pending = items.filter((item) => item.sourceThreadId === threadId && item.runId === runId &&
      ["pending", "running", "waiting"].includes(item.status));
    for (const [type, state] of [["secret_request", "secret"], ["approval_request", "approval"], ["user_input_request", "question"]] as const) {
      const request = pending.find((item) => item.type === type);
      if (request) return { state, requestKey: sha256(request.itemId) };
    }
    if (thread.pendingQuestionRequestIds?.length) return { state: "question", requestKey: sha256(thread.pendingQuestionRequestIds[0]) };
    if (thread.pendingRequestCount || thread.waitingForInput) return { state: "input" };
    if (thread.blockedOnThreadWait || thread.pendingBackgroundTasks?.some((task) =>
      task.awaited || task.kind === "subagent" || task.kind === "background_task")) return { state: "running" };
    if (thread.status === "waiting") return { state: "input" };
    if (thread.activeRunId || pending.some((item) => item.type === "assistant_message")) return { state: "running" };
    if (thread.status === "completed" || thread.status === "failed") return { state: thread.status };
    if (["cancelled", "interrupted", "rolled_back", "idle"].includes(thread.status)) return { state: "stopped" };
    if (["preparing", "queued", "starting", "running"].includes(thread.status)) return { state: "running" };
    throw new AccountError("unsupported");
  };
  if (!isAccountMachine(machine)) {
    const verify = (host: Machine | null) => {
      if (!host || host.status !== "active" || !(Date.parse(host.expiresAt) > Date.now()) ||
          connectionId(host) !== run.connection) throw new AccountError("conflict");
    };
    verify(await getMachine(store, machine));
    return withMachine(store, machine, async (client, host) => {
      verify(host);
      const observation = await read(client, host.environmentId === environmentId ? undefined : environmentId);
      verify(await getMachine(store, machine));
      return observation;
    }, signal);
  }
  const { target, host } = await resolveAccountDevice(machine, environmentId, { store, timeoutMs: TIMEOUT_MS });
  requireReachable(host);
  if (runtimeMode === "full-access" && !grantId) throw new AccountError("approval_required");
  const resolved = await resolveMcpTarget(target, signal);
  // Even a Full launch needs only the supervised transport for status reads.
  return withHost(store, resolved, async (client, activeGrant) => {
    const observation = await read(client);
    const current = await hostAccess(store, target);
    if (current.access !== "approved" || current.grantId !== activeGrant) throw new AccountError("conflict");
    return observation;
  }, signal, { grantId, runtimeMode: "approval-required" });
}

function saveRun(store: Store, id: string, previous: T3Run, next: T3Run, now: Date) {
  const notice = ownerDelivery(now.getTime());
  return updateRecord<Item>(store, "items/" + id, (item) => {
    if (!item || !OPEN_STATUSES.includes(item.status)) return;
    const runs = trackedRuns(item);
    const current = runs.find((r) => r.machine === previous.machine && r.threadId === previous.threadId);
    // Drop a late read after another sweep, an owner-approved send or closure.
    if (!current || current.runId !== previous.runId ||
        (next.runId === previous.runId && current.nextCheckAt !== previous.nextCheckAt)) return;
    const t3Runs = runs.map((r) => r === current ? next : r);
    const changed = current.runId !== next.runId || (current.state ?? "running") !== next.state || current.requestKey !== next.requestKey;
    const earliest = Math.min(...t3Runs.flatMap((r) => r.nextCheckAt === null ? [] : [r.nextCheckAt ?? now.getTime()]));
    const followUpAt = Number.isFinite(earliest) ? new Date(earliest).toISOString() : undefined;
    const action = t3Action(item.threads, t3Runs);
    if (!changed && (!action || item.status === action.status)) return { ...item, t3Runs, followUpAt };
    const updated = applyPatch({ ...item, t3Runs }, {
      status: action?.status ?? "dispatched", note: action?.note ?? "Work resumed in the same T3 thread.", followUpAt: followUpAt ?? null,
    }, now);
    return withOwnerNotice(updated, item, notice);
  });
}

/** A confirmed send owns its run even if the thread started outside Deputy.
 * Only advance the exact open predecessor. Never reopen a closed item. */
export async function continueT3Run(store: Store, next: T3Run, previousRunId: string | null) {
  const { machine, environmentId, threadId, runId, runtimeMode, connection, grantId } = next;
  const owner = configuredOwnerScope();
  const same = (run: T3Run) => run.machine === machine && run.threadId === threadId &&
    run.environmentId === environmentId && run.runtimeMode === runtimeMode &&
    run.connection === connection && run.grantId === grantId;
  const items = (await listItems(store)).filter((item) => item.ownerScope === owner);
  const recorded = (item: Item) => trackedRuns(item).some((run) => same(run) && run.runId === runId);
  const duplicate = items.find(recorded);
  if (duplicate) return duplicate.id;
  const run = { ...next, state: "running" as const };
  let attached: string | undefined;
  for (const item of items) {
    if (!OPEN_STATUSES.includes(item.status)) continue;
    const prior = trackedRuns(item).find((candidate) => same(candidate) && candidate.runId === previousRunId);
    if (!prior) continue;
    const updated = await saveRun(store, item.id, prior, run, new Date());
    if (updated && recorded(updated)) attached ??= item.id;
  }
  if (attached) return attached;
  const id = "itm_" + sha256(JSON.stringify(["t3-send", owner, machine, environmentId, threadId, runId, connection, grantId])).slice(0, 16);
  const { item } = await createItem(store, {
    id, title: `T3 follow-up on ${environmentId} · ${threadId.slice(-12)}`, trigger: "agent",
    status: "dispatched", eventIds: [], notify: "once", note: "Following an owner-approved T3 message.",
  }, {
    run, thread: {
      machine, environmentId, threadId, runtimeMode, supervised: runtimeMode === "approval-required",
      link: `t3-thread://v2/${environmentId}/${threadId}`,
    },
  });
  if (!recorded(item)) throw new AccountError("conflict");
  return id;
}

/** Run once per T3 schedule tick. Only read confirmed launches. Never invoke a model or retry a write. */
export async function checkT3Runs(store: Store, now: Date, items?: readonly Item[], wake = new Set<T3Run>()) {
  const time = now.getTime();
  const open = items ?? await listItems(store, OPEN_STATUSES);
  const due = open.flatMap((item) => trackedRuns(item).flatMap((run) =>
    run.nextCheckAt !== null && ((run.nextCheckAt ?? 0) <= time || wake.has(run)) ? [{ item, run }] : []));
  due.sort((a, b) => (a.run.nextCheckAt ?? 0) - (b.run.nextCheckAt ?? 0));
  await mapLimit(due.slice(0, 6), async ({ item, run }) => {
    const started = performance.now();
    let result: Signal;
    let failures = 0;
    try {
      result = await observe(store, run);
    } catch {
      failures = (run.failures ?? 0) + 1;
      result = failures < 3 || (run.state && t3NeedsOwner.has(run.state))
        ? { state: run.state ?? "running", requestKey: run.requestKey } : { state: "unavailable" };
    }
    const minutes = failures ? Math.min(60, 2 ** failures) : time - Date.parse(item.createdAt) > 60 * MINUTE ? 5 : 1;
    const nextCheckAt = terminal.has(result.state) ? null : time + minutes * MINUTE;
    await saveRun(store, item.id, run, { ...run, requestKey: undefined, ...result, failures, nextCheckAt }, now);
    // A failed read can retain an earlier owner request in the ledger. It
    // supplies no fresh evidence of that request or the current run state.
    diagnostic("t3.observed", { runId: run.runId }, {
      status: failures ? "unavailable" : result.state, failures, elapsedMs: Math.round(performance.now() - started),
    });
  }, 3);
}
