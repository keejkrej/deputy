import { randomBytes } from "node:crypto";
import { z } from "zod";

import { DEDUPE_TTL_SECONDS, type BrokerDeps } from "../broker/broker";
import { fencedJson, renderTemplate } from "../broker/render";
import { publicBaseUrl } from "../config";
import { encryptSecret, sha256 } from "../crypto";
import { getItem, isLaunchedThread, listItems, OPEN_STATUSES, publicHistory, summarizeItem, trackedRuns, updateItem, type Item, type T3Run } from "../items";
import { mapLimit, updateRecord, type Store } from "../store";
import { callMachineTool } from "./client";
import { pendingInputNotice } from "./compact";
import { eventClient, EventsUnsupported, SETTLED } from "./event-client";
import { connectionId, LEASE_PREFIX, leaseKey, openSecret, type Lease, type Pending } from "./event-webhook";
import { checkT3Runs } from "./follow-up";
import { getMachine, listMachines, type Machine } from "./machines";

const MINUTE = 60_000;
const READ_LIMIT = 10;
const ThreadState = z.object({
  thread: z.object({
    threadId: z.string(),
    activeRunId: z.null(),
    latestRunId: z.string().min(1),
    status: z.enum(["completed", "failed", "cancelled", "interrupted"]),
  }),
});

function tracks(item: Item, machine: Machine, threadId: string): boolean {
  return OPEN_STATUSES.includes(item.status) && item.threads.some((thread) =>
    isLaunchedThread(thread) && thread.machine === machine.label && thread.environmentId === machine.environmentId && thread.threadId === threadId,
  );
}

async function release(store: Store, machine: Machine, lease: Lease, send: typeof fetch) {
  // Best effort. If the machine went offline, T3 reclaims the lease at its deadline.
  if (lease.id && lease.connection === connectionId(machine)) {
    await eventClient(store, machine, send).unsubscribe(lease).catch(() => undefined);
  }
}

/** Subscribe only to tracked, directly hosted threads. The fallback covers linked environments. */
async function maintain(
  store: Store, machine: Machine, threadIds: string[], now: number, send: typeof fetch,
): Promise<Lease | null> {
  const key = leaseKey(machine.label);
  const previous = await store.get<Lease>(key);
  const connection = connectionId(machine);
  const prior = previous?.value.connection === connection ? previous.value : null;
  const active = machine.status === "active" && Date.parse(machine.expiresAt) > now;
  const enabled = active && machine.environmentId && threadIds.length && process.env.DEPUTY_T3_EVENTS !== "false";
  const origin = enabled ? publicBaseUrl() : "";
  if (!origin.startsWith("https://")) {
    if (previous) await store.delete(key);
    if (prior && active) await release(store, machine, prior, send);
    return null;
  }

  const url = `${origin}/eve/v1/t3/events/${machine.label}`;
  const same = prior && prior.url === url && JSON.stringify(threadIds) === JSON.stringify(prior.threadIds);
  if (same && prior.renewAt > now) return prior;

  // Persist the key before subscribing: T3 challenges the address during the subscribe request.
  // Reserve the renewal with compare-and-set so concurrent ticks cannot rotate the key twice.
  const next: Lease = same
    ? { ...prior, renewAt: now + 2 * MINUTE }
    : {
        connection, url, threadIds, id: null, cursor: null, pending: [], expiresAt: 0,
        renewAt: now + 2 * MINUTE,
        secretEnc: encryptSecret(randomBytes(32).toString("base64"), `t3-events:${connection}`),
      };
  await store.put(key, next, previous ? { ifVersion: previous.version } : { ifAbsent: true });
  const client = eventClient(store, machine, send);
  if (prior && !same) await release(store, machine, prior, send);
  try {
    if (!next.id) await client.discover();
    const grant = await client.subscribe(next, openSecret(next), next.cursor);
    const expiresAt = Date.parse(grant.refreshBefore);
    if (!(expiresAt > now)) throw new Error("T3 granted an expired lease");
    const renewAt = now + Math.min(20 * MINUTE, Math.floor((expiresAt - now) * 0.7));
    return await updateRecord<Lease>(store, key, (current) => {
      if (!current || current.secretEnc !== next.secretEnc) return undefined;
      // A thread may have finished between launch and the initial subscription. Check its
      // authoritative state once, and repeat that check after any interruption in coverage.
      const reconcile = grant.truncated || current.id !== grant.id || current.expiresAt <= now;
      return {
        ...current, id: grant.id, expiresAt, renewAt,
        recentMessages: current.id === grant.id ? current.recentMessages ?? [] : [],
        cursor: current.cursor === next.cursor ? grant.cursor ?? null : current.cursor,
        pending: reconcile ? threadIds.map((threadId) => ({ threadId, runId: null })) : current.pending,
      };
    });
  } catch (error) {
    // Older T3 versions keep the ordinary 15-minute sweep. Recheck capability after upgrades.
    if (!(error instanceof EventsUnsupported)) throw error;
    await updateRecord<Lease>(store, key, (current) => current?.secretEnc === next.secretEnc
      ? { ...current, id: null, expiresAt: 0, renewAt: now + 6 * 3_600_000 } : undefined);
    return null;
  }
}

/** Verify the current run independently. Never launch, resume or approve a T3 thread here. */
async function verify(
  deps: BrokerDeps, machine: Machine, items: Item[], signal: Pending, now: Date, read: typeof callMachineTool, wake: Set<T3Run>,
) {
  const { threadId } = signal;
  const matches = items.filter((item) => {
    if (!tracks(item, machine, threadId)) return false;
    const runs = trackedRuns(item);
    if (!runs.length) return true; // Legacy, explicitly tracked manual threads.
    // A signed wake-up only advances a status check for the original receipt.
    // The host's current status wins. Never start a second, model-driven check.
    for (const run of runs) {
      if (run.machine === machine.label && run.threadId === threadId && run.connection === connectionId(machine) &&
          (!signal.runId || signal.runId === run.runId)) wake.add(run);
    }
    return false;
  });
  if (!matches.length) return 0;
  const response = await read(deps.store, machine.label, "t3_thread_read", { threadId, limit: 1, runLimit: 1, maxCharsPerItem: 100 });
  if (response.isError) throw new Error("T3 thread read failed");
  if (pendingInputNotice(response.result)) return 0;
  const parsed = ThreadState.safeParse(response.result);
  if (!parsed.success || parsed.data.thread.threadId !== threadId) return 0;
  const runId = parsed.data.thread.latestRunId;
  if (signal.runId && signal.runId !== runId) return 0;
  let sent = 0;
  for (const match of matches) {
    const key = sha256(JSON.stringify([machine.environmentId, threadId, runId, match.id]));
    if (await deps.store.get(`dedupe/t3-${key}`)) continue;
    const item = await getItem(deps.store, match.id);
    const host = await getMachine(deps.store, machine.label);
    if (!item || trackedRuns(item).length || !tracks(item, machine, threadId) || !host || host.status !== "active" ||
        connectionId(host) !== connectionId(machine) || Date.parse(host.expiresAt) <= now.getTime()) continue;
    const prompt = renderTemplate(deps.catalog.prompts["follow-up.md"]!, {
      item_id: item.id,
      now: now.toISOString(),
      item: fencedJson({ ...summarizeItem(item), reason: SETTLED, history: publicHistory(item).slice(-5) }),
    });
    // The same key survives retries and restarts, including a crash after a send but before ack.
    const { sessionId } = await deps.startSession(item.address, prompt, { idempotencyKey: `t3-settled:${key}`, title: item.title });
    await updateItem(deps.store, item.id, { system: true, lastNudgeAt: now.toISOString(), ...(item.sessionId ? {} : { sessionId }) }, now);
    await deps.store.put(`dedupe/t3-${key}`, { at: now.toISOString() }, { ttlSeconds: DEDUPE_TTL_SECONDS });
    sent++;
  }
  return sent;
}

export async function syncT3Events(deps: BrokerDeps, send = fetch, read = callMachineTool) {
  const now = deps.now?.() ?? new Date();
  const { store } = deps;
  const machines = await listMachines(store);
  for (const key of await store.list(LEASE_PREFIX)) {
    if (!machines.some((machine) => leaseKey(machine.label) === key)) await store.delete(key);
  }
  const items = await listItems(store, OPEN_STATUSES);
  const wake = new Set<T3Run>();
  const counts = { sent: 0, failed: 0 };
  await mapLimit(machines, async (machine) => {
    const threadIds = [...new Set(items.flatMap((item) => {
      const runs = trackedRuns(item);
      const threads = runs.length ? runs.filter((run) => run.nextCheckAt !== null && run.connection === connectionId(machine))
        : item.threads.filter(isLaunchedThread);
      return threads.filter((thread) => thread.machine === machine.label && thread.environmentId === machine.environmentId)
        .map((thread) => thread.threadId);
    }))].sort();
    try {
      const lease = await maintain(store, machine, threadIds, now.getTime(), send);
      if (!lease?.id || lease.connection !== connectionId(machine)) return;
      for (const check of lease.pending.slice(0, READ_LIMIT)) {
        let retry = false;
        try {
          counts.sent += await verify(deps, machine, items, check, now, read, wake);
        } catch {
          counts.failed++;
          retry = true;
        }
        await updateRecord<Lease>(store, leaseKey(machine.label), (current) => {
          if (!current || current.secretEnc !== lease.secretEnc) return undefined;
          // Keep any newer webhook, and rotate failed checks behind work that hasn't run yet.
          const pending = current.pending.filter((next) => next.threadId !== check.threadId ||
            next.runId !== check.runId || next.eventId !== check.eventId);
          if (pending.length === current.pending.length) return undefined;
          if (retry) pending.push(check);
          return { ...current, pending };
        });
      }
    } catch {
      counts.failed++; // Never log provider responses, URLs, credentials or subscription bodies.
    }
  }, 3);
  await checkT3Runs(store, now, items, wake);
  return counts;
}
