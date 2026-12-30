import { createHmac } from "node:crypto";
import { z } from "zod";

import { readBody } from "../broker/body";
import { EnvelopeError } from "../broker/envelope";
import { decryptSecret, safeEqual, sha256 } from "../crypto";
import { updateRecord, type Store } from "../store";
import { SETTLED, type Target } from "./event-client";
import { getMachine, LABEL_PATTERN, type Machine } from "./machines";

export const LEASE_PREFIX = "t3-events/";
export const leaseKey = (label: string) => LEASE_PREFIX + label;
export const connectionId = (machine: Machine) =>
  sha256(JSON.stringify([machine.label, machine.mcpUrl, machine.environmentId, machine.tokenEnc]));

export interface Pending {
  readonly threadId: string;
  /** Null for a state check on initial connection, a gap or an expired lease. */
  readonly runId: string | null;
  readonly eventId?: string;
  readonly occurredAt?: number;
}

export interface Lease extends Target {
  readonly connection: string;
  readonly secretEnc: string;
  readonly id: string | null;
  readonly expiresAt: number;
  readonly renewAt: number;
  readonly cursor: string | null;
  readonly pending: readonly Pending[];
  readonly recentMessages?: readonly string[];
}

export const openSecret = (lease: Lease) => decryptSecret(lease.secretEnc, `t3-events:${lease.connection}`);

const id = z.string().min(1).max(256);
const cursor = z.string().max(4096).nullish();
const Delivery = z.union([
  z.object({ type: z.literal("verification"), challenge: z.string().min(1).max(1024) }),
  z.object({ type: z.literal("terminated") }),
  z.object({ type: z.literal("gap"), cursor }),
  z.object({
    type: z.undefined().optional(), eventId: id, name: z.literal(SETTLED), cursor,
    timestamp: z.iso.datetime({ offset: true }),
    data: z.object({
      type: z.literal(SETTLED), threadId: id, runId: id, isSubagentChild: z.literal(false),
      outcome: z.enum(["completed", "failed", "interrupted", "cancelled"]),
    }),
  }),
]);

/**
 * Standard Webhooks authenticates the original bytes. A signed event can only enqueue a state
 * check. Neither the payload nor its claimed outcome is ever forwarded to the model.
 */
export async function receiveT3Event(request: Request, label: string, store: Store, now = Date.now()) {
  const reject = (status: number) => new Response(null, { status });
  if (process.env.DEPUTY_T3_EVENTS === "false" || !LABEL_PATTERN.test(label)) return reject(410);
  const messageId = request.headers.get("webhook-id") ?? "";
  const timestamp = request.headers.get("webhook-timestamp") ?? "";
  const signatures = request.headers.get("webhook-signature") ?? "";
  const subscriptionId = request.headers.get("x-mcp-subscription-id");
  if (!subscriptionId || !/^[\w-]{1,256}$/.test(messageId) || !/^\d{10}$/.test(timestamp) ||
      Math.abs(Math.floor(now / 1000) - Number(timestamp)) > 300 || !signatures) return reject(401);

  const machine = await getMachine(store, label);
  const lease = (await store.get<Lease>(leaseKey(label)))?.value;
  if (!machine || machine.status !== "active" || !(Date.parse(machine.expiresAt) > now) ||
      !lease || lease.connection !== connectionId(machine)) return reject(410);
  let body: unknown;
  try {
    const raw = await readBody(request);
    const mac = createHmac("sha256", Buffer.from(openSecret(lease), "base64"))
      .update(`${messageId}.${timestamp}.`).update(raw).digest("base64");
    if (!signatures.split(" ").some((sig) => safeEqual(sig, `v1,${mac}`))) return reject(401);
    body = JSON.parse(raw.toString("utf8"));
  } catch (error) {
    return reject(error instanceof EnvelopeError && error.message.includes("exceeds") ? 413 : 400);
  }
  const parsed = Delivery.safeParse(body);
  if (!parsed.success) return reject(400);
  const event = parsed.data;
  // T3 challenges the URL during registration, before returning the subscription ID.
  if (event.type === "verification") return Response.json({ challenge: event.challenge });
  if (!lease.id) return reject(503);
  if (lease.id !== subscriptionId || lease.expiresAt <= now) return reject(410);
  if (!event.type && !lease.threadIds.includes(event.data.threadId)) return reject(410);

  // The pending check and cursor are one durable write, including while a renewal is in flight.
  const updated = await updateRecord<Lease>(store, leaseKey(label), (current) => {
    if (!current || current.secretEnc !== lease.secretEnc || current.id !== subscriptionId) return undefined;
    if (current.recentMessages?.includes(messageId)) return undefined;
    // Drop delivery retries even after processing or a restart. The longer-lived run key in
    // event-sync still prevents duplicate sessions across different subscriptions.
    const recentMessages = [...(current.recentMessages ?? []).slice(-127), messageId];
    if (event.type === "terminated") return { ...current, recentMessages, expiresAt: 0, renewAt: 0 };
    const accepted = { ...current, recentMessages, cursor: event.cursor ?? null };
    if (event.type === "gap") {
      return { ...accepted, pending: current.threadIds.map((threadId) => ({ threadId, runId: null })) };
    }
    const { threadId, runId } = event.data;
    const occurredAt = Date.parse(event.timestamp);
    if (current.pending.some((check) => check.threadId === threadId && (check.occurredAt ?? 0) > occurredAt)) return accepted;
    const pending = current.pending.filter((check) => check.threadId !== threadId);
    pending.push({ threadId, runId, eventId: event.eventId, occurredAt });
    return { ...accepted, pending };
  });
  return reject(updated?.secretEnc === lease.secretEnc && updated.id === subscriptionId ? 204 : 410);
}
