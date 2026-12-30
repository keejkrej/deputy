import { sha256 } from "../crypto";
import { recordDigest } from "../digest";
import { classify, isChat, type Prediction } from "../hub/classifier";
import {
  createItem,
  getItem,
  isLaunchedThread,
  listItems,
  OPEN_STATUSES,
  publicHistory,
  summarizeItem,
  trackedRuns,
  updateItem,
  type Item,
} from "../items";
import type { MemorySnapshot } from "../memory";
import { mapLimit, StoreConflictError, updateRecord, type Store, type SweepResult } from "../store";
import { clip, compactJson } from "../text";
import { enrich, ENRICHERS, parseDuration, type EnrichOutcome, type PendingEnrichment } from "./enrich";
import { eventKey, normalizeEvent, type Envelope } from "./envelope";
import { fencedJson, renderEventPage, renderTemplate } from "./render";
import { explainMatch, findTrigger, type Catalog, type Deliver, type Notify, type Trigger } from "./triggers";

/**
 * Starts or continues the agent session at a channel address; returns the session id. With
 * `confirm`, throws `DuplicateDeliveryError` when eve did not take the message (its idempotency
 * key was already used, or a hook refused it), so the caller can keep what it was about to drop.
 * With `awaitTurnMs` as well, it also waits (up to that long) for the turn to settle and throws
 * `TurnIncompleteError` unless it completed.
 */
export type SessionStarter = (
  address: string,
  message: string,
  options: SessionStartOptions,
) => Promise<string>;

export interface SessionStartOptions {
  readonly idempotencyKey: string;
  readonly title: string;
  readonly confirm?: boolean;
  /** With `confirm`: wait up to this long for the turn's settlement, not just its admission. */
  readonly awaitTurnMs?: number;
}

/** eve did not deliver the message: the idempotency key was already used, or a hook refused it. */
export class DuplicateDeliveryError extends Error {
  constructor(readonly idempotencyKey: string, readonly outcome: string) {
    super(`Delivery ${idempotencyKey} was not taken (${outcome})`);
    this.name = "DuplicateDeliveryError";
  }
}

/**
 * eve took the message, but its turn did not complete: it failed (e.g. the model call errored),
 * or it was still running when the caller stopped waiting (`outcome: "running"`).
 */
export class TurnIncompleteError extends Error {
  constructor(readonly sessionId: string, readonly outcome: string) {
    super(`The turn in ${sessionId} did not complete (${outcome})`);
    this.name = "TurnIncompleteError";
  }
}

/** Settlement outcomes that mean the turn ran to the end (`awaiting-input`: it finished by asking). */
const COMPLETED_OUTCOMES: ReadonlySet<string> = new Set(["handled", "applied", "awaiting-input"]);

/** The part of eve's send receipt (`Delivery`) this module reads. */
export interface DeliveryReceipt {
  readonly sessionId: string;
  result(options?: { readonly signal?: AbortSignal }): Promise<{ readonly outcome: string }>;
}

/**
 * The session id of a send, confirming first when asked. eve settles a send whose idempotency
 * key it already remembers in the same commit that admits it (outcome `ignored`), so a result
 * within `waitMs` tells a duplicate apart; a delivery still running after that was taken.
 */
export async function confirmedSessionId(
  delivery: DeliveryReceipt,
  options: Pick<SessionStartOptions, "idempotencyKey" | "confirm" | "awaitTurnMs">,
  waitMs = 5_000,
): Promise<string> {
  if (!options.confirm) return delivery.sessionId;
  const awaitTurn = options.awaitTurnMs !== undefined;
  const signal = AbortSignal.timeout(awaitTurn ? Math.max(waitMs, options.awaitTurnMs ?? 0) : waitMs);
  let outcome: string;
  try {
    outcome = (await delivery.result({ signal })).outcome;
  } catch (error) {
    if (!signal.aborted) throw error;
    // Still running: admitted and working. Only a caller waiting for the turn treats that as unfinished.
    if (awaitTurn) throw new TurnIncompleteError(delivery.sessionId, "running");
    return delivery.sessionId;
  }
  if (outcome === "ignored" || outcome === "refused") throw new DuplicateDeliveryError(options.idempotencyKey, outcome);
  if (awaitTurn && !COMPLETED_OUTCOMES.has(outcome)) throw new TurnIncompleteError(delivery.sessionId, outcome);
  return delivery.sessionId;
}

export interface BrokerDeps {
  readonly store: Store;
  readonly catalog: Catalog;
  readonly memory: () => MemorySnapshot;
  readonly startSession: SessionStarter;
  readonly now?: () => Date;
}

export const DEDUPE_TTL_SECONDS = 7 * 86_400;
const EVENT_TTL_SECONDS = 30 * 86_400;
const FOLLOW_UP_STALE_MS = 2 * 3_600_000;
const LOST_DELIVERY_MS = 5 * 60_000;
/** A received item whose session never touched it (e.g. the model call failed). */
const UNHANDLED_MS = 30 * 60_000;
const UNHANDLED_RENUDGE_MS = 6 * 3_600_000;
const MAX_NUDGES_PER_SWEEP = 10;
const MAX_DIGEST_EVENTS = 50;
const MAX_DIGEST_ITEMS = 50;
/**
 * How long the digest schedule waits for the digest turn to finish before keeping its events
 * queued for the next run.
 */
export const DIGEST_TURN_WAIT_MS = 4 * 60_000;

/** An event whose enrichment is deferred (an enricher returned `{ status: "retry" }`). */
export interface DeferredEvent {
  /** The envelope with every enrichment finished so far. */
  readonly event: Envelope;
  readonly trigger: string;
  /** Enrichers still to run. */
  readonly pending: readonly PendingEnrichment[];
  readonly attempts: Readonly<Record<string, number>>;
  readonly firstAttemptAt: string;
  readonly dueAt: string;
  /** Runs that threw (store or enricher crash), not retries an enricher asked for. */
  readonly failures?: number;
  readonly lastError?: string;
}

export const DEFERRED_PREFIX = "enrich-pending/";
const MAX_DEFERRED_PER_RUN = 10;
/** After this many failed runs a deferred event goes to the digest with what it has. */
export const MAX_DEFERRED_FAILURES = 5;
/** Back-off after a failed run: 15 min, doubled per failure. */
const DEFERRED_FAILURE_BACKOFF_MS = 15 * 60_000;

/**
 * Sources whose events nobody's trigger matched are dropped instead of going to the digest:
 * every ordinary meeting would otherwise land there. They are still logged in `inbox/`.
 */
export const DIGEST_DROP_UNMATCHED_SOURCES: ReadonlySet<string> = new Set(["calendar"]);

/** A short log of accepted events and where they went (the dashboard's event inbox). */
export const INBOX_PREFIX = "inbox/";
const INBOX_TTL_SECONDS = DEDUPE_TTL_SECONDS;

/** Expired records each daily sweep reads at most, per prefix. */
export const MAX_SWEEP_CHECKS = 200;

/**
 * Remove expired event records and OAuth states, bounded per prefix and run. The store
 * checks expiry on every record, so longer-lived renewal links survive this sweep.
 */
export async function sweepExpiredEvents(store: Store, limit = MAX_SWEEP_CHECKS) {
  const prefixes = [
    [INBOX_PREFIX, INBOX_TTL_SECONDS],
    ["dedupe/", DEDUPE_TTL_SECONDS],
    ["events/", EVENT_TTL_SECONDS],
    ["slack/inbox/", DEDUPE_TTL_SECONDS],
    ["oauth-states/", 600],
    ["google-states/", 600],
  ] as const;
  const results: Record<string, SweepResult | { error: string }> = {};
  for (const [prefix, ttl] of prefixes) {
    try {
      results[prefix] = await store.sweepExpired(prefix, { limit, minAgeSeconds: ttl });
    } catch (error) {
      results[prefix] = { error: (error as Error).message }; // e.g. listing failed: the other prefixes still run
    }
  }
  return results;
}

export type InboxDelivery = "immediate" | "batch" | "digest" | "dropped" | "deferred";

export interface InboxEntry {
  readonly at: string;
  readonly source: string;
  readonly type: string;
  readonly id: string;
  readonly subject?: string;
  readonly trigger: string | null;
  readonly delivery: InboxDelivery;
  readonly itemId?: string;
  readonly sessionId?: string;
}

// Keys sort by receipt time, with the full event key even when the displayed id was clipped.
const inboxKey = (event: Envelope) => `${INBOX_PREFIX}${event.receivedAt.replace(/[:.]/g, "")}-${eventKey(event)}`;
const withinDedupeWindow = (stored: Envelope, incoming: Envelope) =>
  Date.parse(stored.receivedAt) + DEDUPE_TTL_SECONDS * 1_000 > Date.parse(incoming.receivedAt);

/** Reuse the original row on delivery or replay. Advancing the queue never extends inbox retention. */
async function recordInbox(
  store: Store, event: Envelope, trigger: string | null, delivery: InboxDelivery, now: Date,
  receipt?: { itemId?: string; sessionId: string },
) {
  const at = event.receivedAt;
  const ttlSeconds = INBOX_TTL_SECONDS - Math.max(0, Math.floor((now.getTime() - Date.parse(at)) / 1_000));
  if (ttlSeconds <= 0) return;
  await updateRecord<InboxEntry>(store, inboxKey(event), (current) => {
    // A delayed ingest retry may race a completed enrichment or session handoff.
    if (current?.sessionId || (current && delivery === "deferred")) return undefined;
    return {
      at, source: event.source, type: event.type, id: clip(event.id, 200),
      ...(event.subject ? { subject: clip(event.subject, 200) } : {}),
      trigger, delivery, ...receipt,
    };
  }, { ttlSeconds });
}

/** A retry after a partial ingest must preserve the original schedule, claim and event. */
async function enqueueOnce<T>(store: Store, path: string, value: T): Promise<T> {
  return await updateRecord<T>(store, path, (current) => current === null ? value : undefined) ?? value;
}

interface QueuedEvent {
  readonly event: Envelope;
  readonly enqueuedAt: string;
  readonly trigger: string | null;
  /** Set when a batch flush has assigned this event to an item. */
  readonly claimedBy?: string;
}

export type IngestResult =
  | { readonly status: "duplicate"; readonly eventId: string }
  | {
      readonly status: "accepted";
      readonly eventId: string;
      readonly trigger: string | null;
      readonly deliver: Deliver;
      readonly notify: Notify;
      readonly itemId?: string;
      readonly sessionId?: string;
      /** Set when enrichment is deferred: delivery happens after these enrichers finish. */
      readonly deferred?: { readonly until: string; readonly enrichers: readonly string[] };
    };

const nowOf = (deps: BrokerDeps) => deps.now?.() ?? new Date();

/** Routing decision for an envelope: which trigger, how to deliver. Pure. */
export function route(catalog: Catalog, envelope: Envelope) {
  // Only the broker can supply the top-level classification. A matching authored rule wins
  // before the fallback, even when its filename sorts after the semantic channels.
  let trigger = findTrigger(catalog, envelope);
  let prediction: Prediction | undefined;
  if (!trigger && isChat(envelope)) {
    const decision = classify(envelope.text ?? "", envelope.data.chat_kind);
    const classified = { ...envelope, classification: decision.channel };
    const candidate = findTrigger(catalog, classified);
    if (candidate?.name === decision.channel && candidate.prompt === "messages.md" &&
        typeof candidate.deliver === "object" && candidate.notify === "silent" && !candidate.enrich.length) {
      trigger = candidate;
      prediction = decision;
    }
  }
  return {
    trigger, prediction,
    deliver: trigger?.deliver ?? ("digest" as Deliver),
    notify: trigger?.notify ?? ("digest" as Notify),
  };
}

export function itemIdFor(trigger: string, events: readonly Envelope[]): string {
  const keys = events.map(eventKey).sort().join("\n");
  return `itm_${sha256(`${trigger}\n${keys}`).slice(0, 16)}`;
}

function triggerPage(trigger: Trigger, events: readonly Envelope[]) {
  return renderEventPage(events, trigger.render?.maxStringChars, trigger.render?.budgetChars);
}

export function renderTriggerPrompt(catalog: Catalog, trigger: Trigger, events: readonly Envelope[], itemId: string, now: Date): string {
  const template = catalog.prompts[trigger.prompt];
  if (template === undefined) throw new Error(`Missing prompt ${trigger.prompt}`);
  const page = triggerPage(trigger, events);
  if (page.count !== events.length) throw new Error("Batch exceeds the trigger's prompt budget");
  return renderTemplate(template, {
    events: page.text,
    count: String(events.length),
    trigger: trigger.name,
    item_id: itemId,
    notify: trigger.notify,
    now: now.toISOString(),
  });
}

function titleFor(trigger: Trigger, events: readonly Envelope[]): string {
  const first = events[0];
  const label = first ? clip((first.subject ?? first.text ?? first.type).replace(/\s+/g, " "), 80) : "";
  return `${trigger.name}: ${label}${events.length > 1 ? ` (+${events.length - 1} more)` : ""}`;
}

const enrichContext = (deps: Pick<BrokerDeps, "memory">, now: Date, firstAttemptAt?: Date) => ({
  memory: deps.memory,
  now,
  ...(firstAttemptAt ? { firstAttemptAt } : {}),
});

/** When the earliest pending enricher wants to run again. */
function dueAtOf(pending: readonly PendingEnrichment[], now: Date): string {
  return new Date(now.getTime() + Math.min(...pending.map((entry) => parseDuration(entry.after)))).toISOString();
}

/**
 * Ingests one connector event: normalize → dedupe → route → enrich → deliver. The HTTP inbox and
 * in-process connectors (the calendar and mail pollers) both call this. Every step is idempotent, so a retry
 * after a failure is safe. When an enricher defers, the event waits in `enrich-pending/` and
 * `runDeferredEnrichments` delivers it later.
 */
export async function ingest(source: string, body: unknown, deps: BrokerDeps): Promise<IngestResult> {
  const now = nowOf(deps);
  const envelope = normalizeEvent(source, body, now);
  const key = eventKey(envelope);
  if ((await deps.store.get(`dedupe/${key}`)) !== null) return { status: "duplicate", eventId: envelope.id };

  const { trigger, deliver, notify, prediction } = route(deps.catalog, envelope);
  const routed = prediction ? { ...envelope, triage: prediction } : envelope;
  const outcome = await enrich(routed, trigger?.enrich ?? [], enrichContext(deps, now));

  let delivered: { itemId: string; sessionId: string } | undefined;
  let deferred: { until: string; enrichers: string[] } | undefined;
  // An earlier attempt may already have finished enrichment and removed its pending record
  // before the connector retried. Resume the archived dispatch instead of starting over.
  const archived = outcome.pending.length ? (await deps.store.get<Envelope>(`events/${key}`))?.value : undefined;
  if (archived && withinDedupeWindow(archived, envelope)) {
    delivered = await dispatch(trigger, archived, deps, now);
  } else if (trigger && outcome.pending.length > 0) {
    const record: DeferredEvent = {
      event: outcome.envelope,
      trigger: trigger.name,
      pending: outcome.pending,
      attempts: outcome.attempts,
      firstAttemptAt: now.toISOString(),
      dueAt: dueAtOf(outcome.pending, now),
    };
    const pending = await enqueueOnce(deps.store, `${DEFERRED_PREFIX}${key}`, record);
    deferred = { until: pending.dueAt, enrichers: pending.pending.map((entry) => entry.name) };
    await recordInbox(deps.store, pending.event, pending.trigger, "deferred", now);
  } else {
    delivered = await dispatch(trigger, outcome.envelope, deps, now);
  }

  // Written last: a failure above leaves the event retryable.
  try {
    await deps.store.put(`dedupe/${key}`, { at: now.toISOString() }, { ttlSeconds: DEDUPE_TTL_SECONDS, ifAbsent: true });
  } catch (error) {
    if (!(error instanceof StoreConflictError)) throw error;
    return { status: "duplicate", eventId: envelope.id };
  }
  return {
    status: "accepted",
    eventId: envelope.id,
    trigger: trigger?.name ?? null,
    deliver,
    notify,
    ...(delivered ?? {}),
    ...(deferred ? { deferred } : {}),
  };
}

/**
 * Stores a fully enriched event and delivers it as its trigger says. Without a trigger it goes
 * to the digest, unless its source is in DIGEST_DROP_UNMATCHED_SOURCES.
 */
async function dispatch(trigger: Trigger | null, incoming: Envelope, deps: BrokerDeps, now: Date) {
  const key = eventKey(incoming);
  // Concurrent callbacks share the first receipt time. If the final dedupe write failed, the
  // existing inbox row proves dispatch succeeded. A retry must not reset a claim or requeue it.
  const event = await updateRecord<Envelope>(deps.store, `events/${key}`, (current) =>
    current && withinDedupeWindow(current, incoming) ? undefined : incoming, { ttlSeconds: EVENT_TTL_SECONDS }) ?? incoming;
  if (event !== incoming) {
    const prior = (await deps.store.get<InboxEntry>(inboxKey(event)))?.value;
    if (prior && prior.delivery !== "deferred") {
      return prior.itemId && prior.sessionId ? { itemId: prior.itemId, sessionId: prior.sessionId } : undefined;
    }
  }
  if (trigger && trigger.deliver === "immediate") {
    const receipt = await deliverItem(trigger, [event], deps);
    await recordInbox(deps.store, event, trigger.name, "immediate", now, receipt);
    return receipt;
  }
  if (trigger && typeof trigger.deliver === "object") {
    const queued = await enqueueOnce<QueuedEvent>(deps.store, `queue/batch/${trigger.name}/${key}`, {
      event, enqueuedAt: now.toISOString(), trigger: trigger.name,
    });
    const item = queued.claimedBy ? await getItem(deps.store, queued.claimedBy) : null;
    const receipt = item?.sessionId ? { itemId: item.id, sessionId: item.sessionId } : undefined;
    await recordInbox(deps.store, queued.event, queued.trigger, "batch", now, receipt);
    return receipt;
  } else if (trigger || !DIGEST_DROP_UNMATCHED_SOURCES.has(event.source)) {
    await queueDigest(deps, event, trigger?.name ?? null, now);
  } else {
    await recordInbox(deps.store, event, null, "dropped", now);
  }
  return undefined;
}

async function queueDigest(deps: BrokerDeps, event: Envelope, trigger: string | null, now: Date) {
  const queued = await enqueueOnce<QueuedEvent>(deps.store, `queue/digest/${eventKey(event)}`, { event, enqueuedAt: now.toISOString(), trigger });
  await recordInbox(deps.store, queued.event, queued.trigger, "digest", now);
}

/**
 * Re-runs due deferred enrichers (from the batch-flush schedule). An event whose enrichers all
 * finished is delivered like a fresh one (same item id, so a crash between delivery and cleanup
 * only re-finds the same item). Each event is isolated. A run that throws counts as a failure and
 * backs off (15 min, doubling); after MAX_DEFERRED_FAILURES the event goes to the digest as it is.
 */
export async function runDeferredEnrichments(deps: BrokerDeps) {
  const now = nowOf(deps);
  const delivered: { eventId: string; trigger: string; itemId?: string }[] = [];
  const rescheduled: { eventId: string; until: string; enrichers: string[] }[] = [];
  const failed: { key: string; error: string; failures?: number; gaveUp?: boolean }[] = [];
  let processed = 0;
  for (const key of await deps.store.list(DEFERRED_PREFIX)) {
    if (processed >= MAX_DEFERRED_PER_RUN) break;
    let record: Awaited<ReturnType<typeof deps.store.get<DeferredEvent>>> = null;
    try {
      record = await deps.store.get<DeferredEvent>(key);
      if (!record || Date.parse(record.value.dueAt) > now.getTime()) continue;
      processed++;
      const deferredEvent = record.value;
      const trigger = deps.catalog.triggers.find((candidate) => candidate.name === deferredEvent.trigger) ?? null;
      let outcome: EnrichOutcome;
      if (!trigger) {
        // The trigger was removed: deliver what we have to the digest.
        await deps.store.put(`events/${eventKey(deferredEvent.event)}`, deferredEvent.event, { ttlSeconds: EVENT_TTL_SECONDS });
        await queueDigest(deps, deferredEvent.event, deferredEvent.trigger, now);
        await deps.store.delete(key);
        delivered.push({ eventId: deferredEvent.event.id, trigger: deferredEvent.trigger });
        continue;
      } else {
        const names = deferredEvent.pending.map((entry) => entry.name).filter((name) => name in ENRICHERS);
        outcome = await enrich(
          deferredEvent.event,
          names,
          enrichContext(deps, now, new Date(deferredEvent.firstAttemptAt)),
          deferredEvent.attempts,
        );
      }
      if (outcome.pending.length > 0) {
        const next: DeferredEvent = { ...deferredEvent, event: outcome.envelope, pending: outcome.pending, attempts: outcome.attempts, dueAt: dueAtOf(outcome.pending, now) };
        await deps.store.put(key, next, { ifVersion: record.version });
        rescheduled.push({ eventId: deferredEvent.event.id, until: next.dueAt, enrichers: outcome.pending.map((entry) => entry.name) });
        continue;
      }
      const result = await dispatch(trigger, outcome.envelope, deps, now);
      await deps.store.delete(key);
      delivered.push({ eventId: deferredEvent.event.id, trigger: deferredEvent.trigger, ...(result ? { itemId: result.itemId } : {}) });
    } catch (error) {
      const message = clip((error as Error).message, 300);
      if (!record) {
        failed.push({ key, error: message });
        continue;
      }
      const outcome = await recordDeferredFailure(deps, key, record, message, now).catch(() => undefined);
      failed.push({ key, error: message, ...(outcome ?? {}) });
    }
  }
  return { delivered, rescheduled, failed };
}

/** Counts a failed run: backs off, or after MAX_DEFERRED_FAILURES hands the event to the digest. */
async function recordDeferredFailure(
  deps: BrokerDeps,
  key: string,
  record: { readonly value: DeferredEvent; readonly version: string },
  error: string,
  now: Date,
): Promise<{ failures: number; gaveUp: boolean }> {
  const failures = (record.value.failures ?? 0) + 1;
  if (failures >= MAX_DEFERRED_FAILURES) {
    const { event } = record.value;
    const enrichments: Record<string, unknown> = { ...event.enrichments };
    for (const entry of record.value.pending) enrichments[entry.name] = { status: "failed", failures, error };
    const final: Envelope = { ...event, enrichments };
    await deps.store.put(`events/${eventKey(final)}`, final, { ttlSeconds: EVENT_TTL_SECONDS });
    await queueDigest(deps, final, record.value.trigger, now);
    await deps.store.delete(key);
    return { failures, gaveUp: true };
  }
  const dueAt = new Date(now.getTime() + DEFERRED_FAILURE_BACKOFF_MS * 2 ** (failures - 1)).toISOString();
  await deps.store.put<DeferredEvent>(key, { ...record.value, failures, lastError: error, dueAt }, { ifVersion: record.version });
  return { failures, gaveUp: false };
}

/**
 * What `ingest` would do, without writing anything: the trigger, why it matched, the enrichment
 * plan and the prompt. Enrichers that call other services (`external`) are
 * listed but not run.
 */
export async function dryRun(source: string, body: unknown, deps: Omit<BrokerDeps, "startSession">) {
  const now = nowOf(deps as BrokerDeps);
  const envelope = normalizeEvent(source, body, now);
  const duplicate = (await deps.store.get(`dedupe/${eventKey(envelope)}`)) !== null;
  const { trigger, deliver, notify, prediction } = route(deps.catalog, envelope);
  const routed = prediction ? { ...envelope, triage: prediction } : envelope;
  const matched = prediction ? { ...envelope, classification: prediction.channel } : envelope;
  const names = trigger?.enrich ?? [];
  const external = (name: string) => ENRICHERS[name]?.external === true;
  const { envelope: event } = await enrich(routed, names, enrichContext(deps, now), {}, external);
  const itemId = trigger ? itemIdFor(trigger.name, [event]) : null;
  const candidates = deps.catalog.triggers.filter(
    (candidate) => candidate.sources.includes(envelope.source) && (!candidate.types || candidate.types.includes(envelope.type)),
  );
  return {
    duplicate,
    trigger: trigger?.name ?? null,
    deliver,
    notify,
    itemId: trigger && deliver === "immediate" ? itemId : null,
    match: candidates.map((candidate) => ({
      trigger: candidate.name,
      explain: candidate.match ? explainMatch(matched, candidate.match) : { result: true },
    })),
    enrichment: names.map((name) => ({
      name,
      status: external(name) ? "runs at ingest (may defer delivery)" : "done",
      description: ENRICHERS[name]?.description ?? null,
    })),
    // Batched triggers render this prompt with the whole batch when it flushes.
    prompt: trigger && itemId ? renderTriggerPrompt(deps.catalog, trigger, [event], itemId, now) : null,
    envelope: event,
  };
}

/** Creates the item for these events (once) and starts its session (once). */
export async function deliverItem(trigger: Trigger, events: readonly Envelope[], deps: BrokerDeps) {
  const now = nowOf(deps);
  const id = itemIdFor(trigger.name, events);
  // The prompt is bounded and stored whole for a retry.
  const prompt = renderTriggerPrompt(deps.catalog, trigger, events, id, now);
  const title = titleFor(trigger, events);
  const { item } = await createItem(deps.store, {
    id,
    title,
    trigger: trigger.name,
    eventIds: events.map((event) => `${event.source}:${event.id}`),
    notify: trigger.notify,
    prompt,
    now,
  });
  if (item.sessionId) return { itemId: id, sessionId: item.sessionId };
  return { itemId: id, sessionId: await startItemSession(item, prompt, deps, now) };
}

/** Starts an item's first session (idempotent per item) and records its id. */
async function startItemSession(item: Item, prompt: string, deps: BrokerDeps, now: Date, note?: string): Promise<string> {
  const sessionId = await deps.startSession(item.address, prompt, { idempotencyKey: `${item.id}:start`, title: item.title });
  await updateItem(deps.store, item.id, { sessionId, system: true, ...(note ? { note } : {}) }, now);
  return sessionId;
}

/**
 * Flushes batched triggers whose window (from their oldest event) has passed. Entries are first
 * claimed for the item they will become, so a crash halfway re-delivers the same set (same item
 * id) instead of splitting it into a second item.
 */
export async function flushBatches(deps: BrokerDeps) {
  const now = nowOf(deps);
  const groups = new Map<string, string[]>();
  for (const key of await deps.store.list("queue/batch/")) {
    const name = key.split("/")[2] ?? "";
    const group = groups.get(name);
    if (group) group.push(key);
    else groups.set(name, [key]);
  }
  const flushed: { trigger: string; itemId: string; events: number }[] = [];
  const failed: { trigger: string; error: string }[] = [];
  for (const [name, keys] of groups) {
    try {
      const entries = (await mapLimit(keys, (k) => deps.store.get<QueuedEvent>(k)))
        .map((record, index) => ({ key: keys[index] ?? "", entry: record?.value, version: record?.version ?? "" }))
        .filter((pair): pair is { key: string; entry: QueuedEvent; version: string } => pair.entry !== undefined);
      if (entries.length === 0) continue;
      const trigger = deps.catalog.triggers.find((candidate) => candidate.name === name);
      if (!trigger || typeof trigger.deliver !== "object") {
        // The trigger was removed or no longer batches: hand its events to the digest.
        for (const { key, entry } of entries) {
          await deps.store.put(`queue/digest/${eventKey(entry.event)}`, { ...entry, claimedBy: undefined });
          await recordInbox(deps.store, entry.event, entry.trigger, "digest", now);
          await deps.store.delete(key);
        }
        continue;
      }
      // Finish an interrupted flush first, with exactly the set it claimed.
      const claimed = new Map<string, typeof entries>();
      const unclaimed: typeof entries = [];
      // Persist per-message receipts before dropping claims. Recovery reuses the item's session.
      async function finish(batch: typeof entries, receipt: { itemId: string; sessionId: string }) {
        for (const { key, entry } of batch) {
          await recordInbox(deps.store, entry.event, name, "batch", now, receipt);
          await deps.store.delete(key);
        }
        flushed.push({ trigger: name, itemId: receipt.itemId, events: batch.length });
      }
      for (const pair of entries) {
        const id = pair.entry.claimedBy;
        if (!id) unclaimed.push(pair);
        else if (claimed.has(id)) claimed.get(id)!.push(pair);
        else claimed.set(id, [pair]);
      }
      for (const [itemId, group] of claimed) {
        const existing = await getItem(deps.store, itemId);
        const groupEvents = sortEvents(group.map(({ entry }) => entry.event));
        if (!existing && (itemIdFor(trigger.name, groupEvents) !== itemId || triggerPage(trigger, groupEvents).count !== group.length)) {
          // A partial claim or smaller budget after a deploy. No item was made, so regroup.
          unclaimed.push(...group);
          continue;
        }
        // If the item exists, these events are already in it and in its stored prompt: start its
        // session from that prompt rather than from what this (possibly lagging) listing shows.
        if (!existing) await finish(group, await deliverItem(trigger, groupEvents, deps));
        else {
          if (!existing.sessionId && !existing.prompt) throw new Error("Claimed item has no session or retry prompt");
          const sessionId = existing.sessionId ?? await startItemSession(existing, existing.prompt!, deps, now);
          await finish(group, { itemId, sessionId });
        }
      }
      if (unclaimed.length === 0) continue;
      const oldest = Math.min(...unclaimed.map(({ entry }) => Date.parse(entry.enqueuedAt)));
      if (oldest + trigger.deliver.batch * 60_000 > now.getTime()) continue;
      // Claim only a prefix we can show. The next flush handles the rest.
      const candidates = sortEvents(unclaimed.map(({ entry }) => entry.event));
      const events = candidates.slice(0, triggerPage(trigger, candidates).count);
      const selected = new Set(events);
      const batch = unclaimed.filter(({ entry }) => selected.has(entry.event));
      const itemId = itemIdFor(trigger.name, events);
      for (const { key, entry, version } of batch) {
        await deps.store.put(key, { ...entry, claimedBy: itemId }, { ifVersion: version });
      }
      await finish(batch, await deliverItem(trigger, events, deps));
    } catch (error) {
      // One trigger's failure must not stop the others; the next run retries it.
      failed.push({ trigger: name, error: (error as Error).message });
    }
  }
  return { flushed, failed };
}

function sortEvents(events: Envelope[]): Envelope[] {
  return events.sort((a, b) => a.occurredAt.localeCompare(b.occurredAt) || a.id.localeCompare(b.id));
}

/** Local calendar date (YYYY-MM-DD) in a timezone. */
export function localDate(now: Date, timeZone: string): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
}

/**
 * One session over the digest bucket and the open items. Skips when there is nothing. At most
 * MAX_DIGEST_EVENTS events per run (oldest first); the rest wait for the next digest.
 *
 * Queued events are deleted only after the digest turn completed (outcome handled, applied or
 * awaiting-input), waiting up to DIGEST_TURN_WAIT_MS. A send eve ignores, a failed turn (e.g. the
 * model call errored) or a turn still running when the wait ends keeps them queued, so the next
 * digest shows them again: an event can appear in two digests, but none is lost.
 */
export async function composeDigest(deps: BrokerDeps, timeZone: string) {
  const now = nowOf(deps);
  const date = localDate(now, timeZone);
  const allKeys = await deps.store.list("queue/digest/");
  const records = await mapLimit(allKeys, (k) => deps.store.get<QueuedEvent>(k));
  const candidates = allKeys
    .map((key, index) => ({ key, entry: records[index]?.value }))
    .filter((pair): pair is { key: string; entry: QueuedEvent } => pair.entry !== undefined)
    .sort((a, b) => a.entry.enqueuedAt.localeCompare(b.entry.enqueuedAt))
    .slice(0, MAX_DIGEST_EVENTS);
  const page = renderEventPage(candidates.map(({ entry }) => entry.event), 1_500);
  const queued = candidates.slice(0, page.count);
  const open = await listItems(deps.store, OPEN_STATUSES);
  if (queued.length === 0 && open.length === 0) return { skipped: true as const, date };

  const template = deps.catalog.prompts["digest.md"];
  if (template === undefined) throw new Error("Missing prompts/digest.md");
  const shownItems = open.slice(-MAX_DIGEST_ITEMS).map(summarizeItem);
  const prompt = renderTemplate(template, {
    date,
    now: now.toISOString(),
    events: page.text,
    open_items:
      fencedJson(compactJson(shownItems, 30_000)) +
      (open.length > shownItems.length ? `\n(${open.length - shownItems.length} older open items not shown; use items_list)` : ""),
  });
  // The key names this exact set of events: a second digest the same day (the rest of a capped
  // queue, a manual run) is a new delivery, and only a retry of the same set is a duplicate.
  const eventsHash = sha256(queued.map(({ key }) => key).sort().join("\n")).slice(0, 16);
  const idempotencyKey = `digest:${date}:${eventsHash}`;
  let sessionId: string;
  try {
    sessionId = await deps.startSession(`digest:${date}`, prompt, {
      idempotencyKey,
      title: `Daily digest ${date}`,
      confirm: true,
      awaitTurnMs: DIGEST_TURN_WAIT_MS,
    });
  } catch (error) {
    // Not delivered by this send: keep the events queued for the next digest.
    if (error instanceof DuplicateDeliveryError) return { skipped: true as const, date, duplicate: true as const, events: queued.length };
    // Delivered, but the turn failed or is still running: keep them queued too (they may repeat, never vanish).
    if (error instanceof TurnIncompleteError) {
      return { skipped: false as const, date, sessionId: error.sessionId, events: queued.length, kept: true as const, outcome: error.outcome };
    }
    throw error;
  }
  // Persist the dashboard receipt and owner notification before acknowledging any events.
  await recordDigest(deps.store, { date, sessionId, events: queued.length, openItems: open.length }, now.getTime());
  for (const { key, entry } of queued) {
    await recordInbox(deps.store, entry.event, entry.trigger, "digest", now, { sessionId });
    await deps.store.delete(key);
  }
  return { skipped: false as const, date, sessionId, events: queued.length, openItems: open.length };
}

export type FollowUpReason = "lost_delivery" | "unhandled" | "follow_up" | "stale";

/** Which open items need a session now, and why. Pure. */
export function followUpsDue(items: readonly Item[], now: Date) {
  const due: { item: Item; reason: FollowUpReason }[] = [];
  const t = now.getTime();
  for (const item of items) {
    if (!OPEN_STATUSES.includes(item.status)) continue;
    const lastTouch = Math.max(Date.parse(item.updatedAt), item.lastNudgeAt ? Date.parse(item.lastNudgeAt) : 0);
    // A trigger item whose first session never started: resend its original prompt.
    if (item.status === "received" && !item.sessionId && item.prompt) {
      if (Date.parse(item.createdAt) + LOST_DELIVERY_MS <= t) due.push({ item, reason: "lost_delivery" });
      continue;
    }
    if (item.followUpAt) {
      if (Date.parse(item.followUpAt) <= t) due.push({ item, reason: "follow_up" });
      continue; // a scheduled check overrides the staleness rules
    }
    // Never touched by the agent (its first turn may have failed). Back off after one nudge.
    const neverHandled = item.status === "received" && item.updatedAt === item.createdAt;
    if (neverHandled && lastTouch + (item.lastNudgeAt ? UNHANDLED_RENUDGE_MS : UNHANDLED_MS) <= t) {
      due.push({ item, reason: "unhandled" });
      continue;
    }
    if (item.status === "dispatched" && lastTouch + FOLLOW_UP_STALE_MS <= t) {
      due.push({ item, reason: "stale" });
    }
  }
  return due;
}

/**
 * Sends due items back to their sessions to check threads and update the ledger. Each item is
 * isolated: a failed send is reported and retried by the next run, and never stops the others.
 */
export async function runFollowUps(deps: BrokerDeps) {
  const now = nowOf(deps);
  // Confirmed T3 runs have a status-only watcher, including while paused. A
  // second model nudge here could read protected prompts or duplicate work.
  const due = followUpsDue(await listItems(deps.store, OPEN_STATUSES), now)
    .filter(({ item, reason }) => !trackedRuns(item).length && (reason === "lost_delivery" || reason === "unhandled" ||
      !item.threads.length || item.threads.some(isLaunchedThread)))
    .slice(0, MAX_NUDGES_PER_SWEEP);
  const template = deps.catalog.prompts["follow-up.md"];
  if (template === undefined) throw new Error("Missing prompts/follow-up.md");
  const sent: { itemId: string; reason: FollowUpReason; sessionId: string }[] = [];
  const failed: { itemId: string; reason: FollowUpReason; error: string }[] = [];
  for (const { item, reason } of due) {
    try {
      if (reason === "lost_delivery") {
        const sessionId = await startItemSession(item, item.prompt ?? "", deps, now, "session started on retry");
        sent.push({ itemId: item.id, reason, sessionId });
        continue;
      }
      const message = renderTemplate(template, {
        item_id: item.id,
        now: now.toISOString(),
        item: fencedJson({ ...summarizeItem(item), reason, history: publicHistory(item).slice(-5) }),
      });
      const sessionId = await deps.startSession(item.address, message, {
        idempotencyKey: `${item.id}:nudge:${now.toISOString().slice(0, 16)}`,
        title: item.title,
      });
      // Recorded after the send: a failed send leaves the item due for the next run.
      await updateItem(
        deps.store,
        item.id,
        { ...(reason === "follow_up" ? { followUpAt: null } : {}), lastNudgeAt: now.toISOString(), system: true, ...(item.sessionId ? {} : { sessionId }) },
        now,
      );
      sent.push({ itemId: item.id, reason, sessionId });
    } catch (error) {
      failed.push({ itemId: item.id, reason, error: (error as Error).message });
    }
  }
  return { sent, failed };
}
