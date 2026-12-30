import { z } from "zod";

import { sha256 } from "../crypto";
import type { Prediction } from "../hub/classifier";
import { SOURCE_PATTERN } from "./ingest-auth";

export { SOURCE_PATTERN };

/** What a connector POSTs to `/eve/v1/events/:source`. */
export const IncomingEvent = z.object({
  /** The provider's stable event id. Retries with the same id are dropped for 7 days. */
  id: z.string().min(1).max(256).optional(),
  type: z.string().min(1).max(128),
  occurredAt: z.iso.datetime({ offset: true }).optional(),
  actor: z.string().max(256).optional(),
  subject: z.string().max(1_000).optional(),
  text: z.string().max(100_000).optional(),
  url: z.url().optional(),
  data: z.record(z.string(), z.unknown()).optional(),
});
export type IncomingEvent = z.infer<typeof IncomingEvent>;

export interface Envelope {
  readonly id: string;
  readonly source: string;
  readonly type: string;
  readonly occurredAt: string;
  readonly receivedAt: string;
  readonly actor?: string;
  readonly subject?: string;
  readonly text?: string;
  readonly url?: string;
  readonly data: Record<string, unknown>;
  /** Broker-owned semantic decision at intake. IncomingEvent never accepts this field. */
  readonly triage?: Prediction;
  /** Deterministic enrichments, keyed by enricher name. */
  readonly enrichments?: Record<string, unknown>;
}

export class EnvelopeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EnvelopeError";
  }
}

/**
 * Validates and normalizes a connector payload. Without an `id`, the id is a hash of the payload,
 * so an identical retry still dedupes.
 */
export function normalizeEvent(source: string, body: unknown, now = new Date()): Envelope {
  if (!SOURCE_PATTERN.test(source)) {
    throw new EnvelopeError(`Invalid source "${source}": use lowercase letters, digits, - and _.`);
  }
  const parsed = IncomingEvent.safeParse(body);
  if (!parsed.success) throw new EnvelopeError(z.prettifyError(parsed.error));
  const event = parsed.data;
  return {
    id: event.id ?? `sha256:${sha256(JSON.stringify(body)).slice(0, 32)}`,
    source,
    type: event.type,
    occurredAt: event.occurredAt ?? now.toISOString(),
    receivedAt: now.toISOString(),
    ...(event.actor === undefined ? {} : { actor: event.actor }),
    ...(event.subject === undefined ? {} : { subject: event.subject }),
    ...(event.text === undefined ? {} : { text: event.text }),
    ...(event.url === undefined ? {} : { url: event.url }),
    data: event.data ?? {},
  };
}

/** Store-safe identifier for `source + id`. */
export function eventKey(envelope: Pick<Envelope, "source" | "id">): string {
  return `${envelope.source}-${sha256(`${envelope.source}\n${envelope.id}`).slice(0, 24)}`;
}
