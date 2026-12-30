import { relatedMemory, type MemorySnapshot } from "../memory";
import type { Envelope } from "./envelope";

export interface EnrichContext {
  readonly memory: () => MemorySnapshot;
  readonly now: Date;
  /** How many times this enricher already asked to retry for this event (0 on the first run). */
  readonly attempt: number;
  /** When this enricher first ran for this event. */
  readonly firstAttemptAt: Date;
}

/**
 * An enricher may defer: `{ status: "retry", after: "30m" }` makes the broker keep the event
 * (with every other enrichment done) and run this enricher again after that long. The batch-flush
 * schedule (every 15 minutes) picks due events up. After MAX_ENRICH_ATTEMPTS retries the broker
 * stops asking and records `{ status: "gave_up" }`; well-behaved enrichers return a final result
 * before that.
 */
export interface EnrichRetry {
  readonly status: "retry";
  /** A duration: `90s`, `30m`, `2h`, `1d`. */
  readonly after: string;
  readonly reason?: string;
}

export const MAX_ENRICH_ATTEMPTS = 8;

export function isRetry(value: unknown): value is EnrichRetry {
  return value !== null && typeof value === "object" && (value as { status?: unknown }).status === "retry" && typeof (value as { after?: unknown }).after === "string";
}

const DURATION = /^(\d+)(s|m|h|d)$/;
const UNIT_MS = { s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 } as const;

/** `30m` → 1,800,000. Between one minute and seven days. */
export function parseDuration(value: string): number {
  const match = DURATION.exec(value);
  if (!match) throw new Error(`Invalid duration "${value}" (use e.g. 90s, 30m, 2h, 1d)`);
  const ms = Number(match[1]) * UNIT_MS[match[2] as keyof typeof UNIT_MS];
  return Math.min(Math.max(ms, 60_000), 7 * 86_400_000);
}

export interface Enricher {
  readonly description: string;
  /** Calls a service outside this process (dry-run lists it but never runs it). */
  readonly external?: boolean;
  /** Deterministic: no model calls, no writes. Returns the enrichment, or an `EnrichRetry`. */
  run(envelope: Envelope, context: EnrichContext): Promise<unknown> | unknown;
}

export const ENRICHERS: Readonly<Record<string, Enricher>> = {
  memory_lookup: {
    description: "Memory paths whose content mentions the event's distinctive words.",
    run(envelope, context) {
      const text = [envelope.subject, envelope.text, envelope.actor].filter(Boolean).join("\n");
      return relatedMemory(context.memory(), text);
    },
  },
};

export interface PendingEnrichment {
  readonly name: string;
  readonly after: string;
  readonly reason?: string;
}

export interface EnrichOutcome {
  readonly envelope: Envelope;
  /** Enrichers that asked to retry; empty when the envelope is complete. */
  readonly pending: readonly PendingEnrichment[];
  /** Retry counts so far, per enricher. */
  readonly attempts: Readonly<Record<string, number>>;
}

/**
 * Runs `names` (in order) on the envelope. `attempts` carries the retry counts of a deferred
 * event; enrichers that already finished are kept from `envelope.enrichments`. `skip` leaves
 * enrichers out entirely (dry-run skips the external ones).
 */
export async function enrich(
  envelope: Envelope,
  names: readonly string[],
  context: Omit<EnrichContext, "attempt" | "firstAttemptAt"> & { readonly firstAttemptAt?: Date },
  attempts: Readonly<Record<string, number>> = {},
  skip: (name: string) => boolean = () => false,
): Promise<EnrichOutcome> {
  if (names.length === 0) return { envelope, pending: [], attempts };
  const enrichments: Record<string, unknown> = { ...envelope.enrichments };
  const nextAttempts: Record<string, number> = { ...attempts };
  const pending: PendingEnrichment[] = [];
  for (const name of names) {
    const enricher = ENRICHERS[name];
    if (!enricher) throw new Error(`Unknown enricher ${name}`);
    if (skip(name)) continue;
    const attempt = attempts[name] ?? 0;
    const result = await enricher.run(envelope, {
      ...context,
      attempt,
      firstAttemptAt: context.firstAttemptAt ?? context.now,
    });
    if (!isRetry(result)) {
      enrichments[name] = result;
      continue;
    }
    nextAttempts[name] = attempt + 1;
    if (attempt + 1 >= MAX_ENRICH_ATTEMPTS) {
      enrichments[name] = { status: "gave_up", attempts: attempt + 1, reason: result.reason ?? null };
      continue;
    }
    parseDuration(result.after); // reject a malformed duration loudly
    pending.push({ name, after: result.after, ...(result.reason ? { reason: result.reason } : {}) });
  }
  return { envelope: { ...envelope, enrichments }, pending, attempts: nextAttempts };
}
