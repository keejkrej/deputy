import { sha256 } from "./crypto";
import { configuredOwnerScope } from "./owner-scope";
import { ownerDelivery, withOwnerNotice, type Delivery } from "./slack/delivery";
import { mapLimit, StoreConflictError, updateRecord, type Store } from "./store";
import type { Notify } from "./broker/triggers";
import type { AccountRuntimeMode } from "./t3/account-contract";
import { RUNTIME_MODES, SUPERVISED_MODE } from "./t3/policy";

/** The never-forget ledger: every piece of work the deputy owns until it is done or dropped. */
export const ITEM_STATUSES = ["received", "dispatched", "waiting_owner", "done", "dropped", "stuck"] as const;
export type ItemStatus = (typeof ITEM_STATUSES)[number];
export const OPEN_STATUSES: readonly ItemStatus[] = ["received", "dispatched", "waiting_owner", "stuck"];

export interface ItemThread {
  readonly machine: string;
  readonly threadId: string;
  readonly environmentId?: string;
  readonly link?: string;
  /** A manually attached link has no launch receipt and cannot wake an agent. */
  readonly referenceOnly?: true;
  /** T3 runtime mode the thread was launched with. */
  readonly runtimeMode?: string;
  /** True for `approval-required`: T3 pauses every command and file change for the owner. */
  readonly supervised?: boolean;
}

/** Older item_update links had no referenceOnly flag. Only the launch tools wrote both mode fields. */
export function isLaunchedThread(thread: ItemThread): boolean {
  return !thread.referenceOnly && RUNTIME_MODES.some((mode) => thread.runtimeMode === mode) &&
    thread.supervised === (thread.runtimeMode === SUPERVISED_MODE);
}

export function publicThreads(item: Item): readonly ItemThread[] {
  return item.threads.map((thread) => isLaunchedThread(thread) ? thread : { ...thread, referenceOnly: true });
}

/** Only a confirmed Deputy write can create this binding. An item_update link cannot. */
export interface T3Run {
  readonly machine: string;
  readonly environmentId: string;
  readonly threadId: string;
  readonly runtimeMode: string;
  readonly runId: string;
  readonly grantId?: string;
  readonly connection?: string;
  readonly state?: "running" | "question" | "approval" | "secret" | "input" | "completed" | "stopped" | "failed" | "changed" | "unavailable";
  readonly requestKey?: string;
  /** Immediate on launch. Null once the verified run ends. */
  readonly nextCheckAt?: number | null;
  readonly failures?: number;
}

export interface Item {
  readonly id: string;
  /** Private, fixed at creation. Unbound older items are never recalled automatically. */
  readonly ownerScope?: string;
  readonly title: string;
  /** Trigger name, or `agent`, `digest`, `machine-health`. */
  readonly trigger: string;
  readonly eventIds: readonly string[];
  readonly status: ItemStatus;
  readonly threads: readonly ItemThread[];
  /** Private launch receipts and status checks. Never expose grants or request keys to a model. */
  readonly t3Runs?: readonly T3Run[];
  /** A private reservation until an approved feedback launch has a receipt. */
  readonly factoryLaunch?: { readonly command: string; readonly until: number };
  /** Private launch receipt for an owner prompt. Only this run may be read back by the dashboard. */
  readonly ownerLaunch?: {
    readonly machine: string;
    readonly threadId: string;
    readonly runId: string;
    /** Receipts written before per-device mode selection are always supervised. */
    readonly runtimeMode?: AccountRuntimeMode;
    readonly grantId?: string;
  };
  readonly followUpAt?: string;
  readonly notify: Notify;
  /** Channel address of the item's agent session (`item:<id>`). */
  readonly address: string;
  /** The prompt the item's first session got, kept so a lost delivery can be retried. */
  readonly prompt?: string;
  readonly sessionId?: string;
  readonly createdAt: string;
  /** Last change by the agent or the owner. System nudges don't count. */
  readonly updatedAt: string;
  readonly lastNudgeAt?: string;
  readonly history: readonly { readonly at: string; readonly note: string }[];
  /** Private owner notification state. Never included in the agent's item summary. */
  readonly slack?: Delivery;
}

export function trackedRuns(item: Item): readonly T3Run[] {
  if (item.t3Runs) return item.t3Runs;
  // The original dashboard also wrote a private receipt. No other legacy
  // thread links establish who launched the run or which run was requested.
  const receipt = item.ownerLaunch;
  if (!receipt || item.trigger !== "t3-connect") return [];
  const runtimeMode = receipt.runtimeMode ?? "approval-required";
  const thread = item.threads.find((t) => isLaunchedThread(t) && t.machine === receipt.machine &&
    t.threadId === receipt.threadId && t.runtimeMode === runtimeMode);
  return thread?.environmentId ? [{ ...receipt, runtimeMode, environmentId: thread.environmentId }] : [];
}

const MAX_HISTORY = 50;
/** Closed items stay readable for this long, then the store drops them. Reopening clears it. */
export const CLOSED_ITEM_TTL_SECONDS = 90 * 86_400;
export const closedTtl = (item: Item) => (OPEN_STATUSES.includes(item.status) ? undefined : CLOSED_ITEM_TTL_SECONDS);
const key = (id: string) => `items/${id}`;

// Preserve the existing ledger for unbound installations and older items. A
// change of configured owner must not expose another owner's bound records.
function visible(item: Item, owner: string | undefined) {
  return item.ownerScope === undefined || item.ownerScope === owner;
}

export function itemAddress(id: string): string {
  return `item:${id}`;
}

/** Creates the item unless it exists. Returns `created: false` for a repeat (idempotent). */
export async function createItem(
  store: Store,
  input: Omit<Item, "ownerScope" | "address" | "createdAt" | "updatedAt" | "history" | "threads" | "status" | "slack"> & {
    status?: ItemStatus;
    note?: string;
    now?: Date;
  },
  confirmed?: { thread: ItemThread; run: T3Run },
): Promise<{ created: boolean; item: Item }> {
  const at = (input.now ?? new Date()).toISOString();
  const { note, now: _now, ...fields } = input;
  const item = withOwnerNotice({
    ...fields,
    ownerScope: configuredOwnerScope(),
    status: input.status ?? "received",
    // A follow-up to a previously untracked thread must commit its verified
    // receipt in the same insert as the item. Never take this from tool input.
    threads: confirmed ? [confirmed.thread] : [],
    ...(confirmed ? { t3Runs: [confirmed.run] } : {}),
    address: itemAddress(input.id),
    createdAt: at,
    updatedAt: at,
    history: [{ at, note: note ?? "created" }],
  }, null, ownerDelivery(Date.parse(at)));
  try {
    const ttlSeconds = closedTtl(item);
    await store.put(key(item.id), item, { ifAbsent: true, ...(ttlSeconds === undefined ? {} : { ttlSeconds }) });
    return { created: true, item };
  } catch (error) {
    if (!(error instanceof StoreConflictError)) throw error;
    const existing = await store.get<Item>(key(item.id));
    if (!existing || !visible(existing.value, item.ownerScope)) throw error;
    return { created: false, item: existing.value };
  }
}

const MAX_GENERATIONS = 20;

/**
 * Like `createItem`, but never hands back a closed item: when the id belongs to a `done` or
 * `dropped` item, the next id derives from that item (id + creation time), so new work gets a
 * fresh item while a retried call still lands on the same one.
 */
export async function createOpenItem(
  store: Store,
  input: Parameters<typeof createItem>[1],
): Promise<{ created: boolean; item: Item }> {
  let id = input.id;
  for (let generation = 0; generation < MAX_GENERATIONS; generation++) {
    const result = await createItem(store, { ...input, id });
    if (result.created || OPEN_STATUSES.includes(result.item.status)) return result;
    id = `itm_${sha256(`${id}\n${result.item.createdAt}`).slice(0, 16)}`;
  }
  throw new Error(`Too many closed items for ${input.id}; use a different title`);
}

export async function getItem(store: Store, id: string): Promise<Item | null> {
  const item = (await store.get<Item>(key(id)))?.value;
  return item && visible(item, configuredOwnerScope()) ? item : null;
}

export async function listItems(store: Store, statuses?: readonly ItemStatus[]): Promise<Item[]> {
  const owner = configuredOwnerScope();
  const keys = await store.list("items/");
  const items = await mapLimit(keys, async (k) => (await store.get<Item>(k))?.value);
  return items
    .filter((item): item is Item => item !== undefined && visible(item, owner) && (!statuses || statuses.includes(item.status)))
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

export interface ItemPatch {
  /** Recheck a precondition on each compare-and-set attempt. */
  readonly check?: (item: Item) => void;
  readonly status?: ItemStatus;
  readonly note?: string;
  /** ISO time, or null to clear. */
  readonly followUpAt?: string | null;
  readonly addThread?: ItemThread;
  /** Server-side only. Never accepted by the item_update tool. */
  readonly launch?: T3Run;
  readonly sessionId?: string;
  /** System changes (nudges, session bookkeeping) leave `updatedAt` alone. */
  readonly system?: boolean;
  readonly lastNudgeAt?: string;
}

type RunState = NonNullable<T3Run["state"]>;
export const t3NeedsOwner: ReadonlySet<RunState> = new Set(["secret", "approval", "question", "input"]);
const runNotes: Record<Exclude<RunState, "running">, string> = {
  secret: "Open the request_secret card in T3 Code. Review the request there or decline it. Never paste passwords or codes in chat.",
  approval: "Review the pending approval in T3 Code. Deputy cannot approve it for you.",
  question: "Answer the question in T3 Code. For passwords or codes, use only a native request_secret card.",
  input: "T3 Code needs your input. Open the thread and use only a native request_secret card for credentials.",
  completed: "Result ready for review. Open the T3 thread and check the outcome before closing this item.",
  failed: "The T3 run failed. Inspect the thread before deciding whether to continue.",
  stopped: "The T3 run stopped. Check the thread for partial work before continuing.",
  changed: "The original T3 run is no longer current. Review the thread in T3 Code.",
  unavailable: "Deputy could not verify this run. Check the device and its access in T3 Code.",
};

/** A second launch or a resumed run must not displace another thread's pending action. */
export function t3Action(threads: readonly ItemThread[], runs: readonly T3Run[]) {
  const notes: string[] = [];
  let waiting = false;
  for (const { state, machine, threadId } of runs) {
    if (!state || state === "running") continue;
    waiting ||= t3NeedsOwner.has(state) || state === "completed";
    const index = threads.findIndex((t) => t.threadId === threadId && t.machine === machine);
    notes.push((threads.length > 1 ? `Thread ${index + 1} · ` : "") + runNotes[state]);
  }
  return notes.length ? { status: waiting ? "waiting_owner" : "stuck", note: notes.join("\n") } as const : undefined;
}

export function applyPatch(item: Item, patch: ItemPatch, now = new Date()): Item {
  const at = now.toISOString();
  const sameThread = (t: ItemThread) => t.machine === patch.addThread?.machine && t.threadId === patch.addThread.threadId;
  // A replay of the original launch must not rewind a subsequent run or reopen a closed item.
  if (patch.launch && trackedRuns(item).some(sameThread)) return item;
  const threads = patch.addThread && (patch.launch || !item.threads.some(sameThread))
    ? [...item.threads.filter((t) => !sameThread(t)), patch.addThread] : item.threads;
  const t3Runs = patch.launch ? [...trackedRuns(item), patch.launch] : undefined;
  const action = patch.addThread && isLaunchedThread(patch.addThread) ? t3Action(threads, t3Runs ?? trackedRuns(item)) : undefined;
  const status = action?.status ?? patch.status ?? item.status;
  const notes = [
    status !== item.status ? `status ${item.status} → ${status}` : null,
    patch.addThread && threads !== item.threads ? `thread ${patch.addThread.machine}/${patch.addThread.threadId}` : null,
    patch.note ?? null,
    action?.note ?? null,
  ].filter((note): note is string => note !== null);
  const { followUpAt: _drop, ...rest } = item;
  const followUpAt = patch.followUpAt === undefined ? item.followUpAt : patch.followUpAt ?? undefined;
  return {
    ...rest,
    ...(followUpAt === undefined ? {} : { followUpAt }),
    status,
    threads,
    ...(t3Runs ? { t3Runs } : {}),
    ...(item.factoryLaunch && patch.addThread && isLaunchedThread(patch.addThread) ? { factoryLaunch: undefined } : {}),
    ...(patch.sessionId === undefined ? {} : { sessionId: patch.sessionId }),
    ...(patch.lastNudgeAt === undefined ? {} : { lastNudgeAt: patch.lastNudgeAt }),
    updatedAt: patch.system ? item.updatedAt : at,
    history: notes.length === 0 ? item.history : [...item.history, ...notes.map((note) => ({ at, note }))].slice(-MAX_HISTORY),
  };
}

export async function updateItem(store: Store, id: string, patch: ItemPatch, now = new Date()): Promise<Item> {
  const notice = patch.status ? ownerDelivery(now.getTime()) : undefined;
  const next = await updateRecord<Item>(store, key(id), (current) => {
    if (current === null || !visible(current, configuredOwnerScope())) throw new Error(`No item ${id}`);
    if (current.trigger === "factory" && !OPEN_STATUSES.includes(current.status) && patch.addThread)
      throw new Error("Feedback is already closed.");
    patch.check?.(current);
    return withOwnerNotice(applyPatch(current, patch, now), current, notice);
  }, { ttlSeconds: closedTtl });
  if (next === null) throw new Error(`No item ${id}`);
  return next;
}

/** Older machine health notices contain private OAuth links, including one-time state. */
export function publicHistory(item: Item): Item["history"] {
  return item.trigger === "machine-health"
    ? [{ at: item.updatedAt, note: "Manage machine access in the signed-in web dashboard at /dashboard#t3." }]
    : item.history;
}

/** What the agent sees in lists: no prompt, no full history. */
export function summarizeItem(item: Item) {
  return {
    id: item.id,
    title: item.title,
    status: item.status,
    trigger: item.trigger,
    notify: item.notify,
    threads: publicThreads(item),
    ...(trackedRuns(item).length ? { t3Monitored: true } : {}),
    followUpAt: item.followUpAt ?? null,
    updatedAt: item.updatedAt,
    lastNote: publicHistory(item).at(-1)?.note ?? null,
  };
}
