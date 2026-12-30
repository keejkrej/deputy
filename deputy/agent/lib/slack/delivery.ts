import { randomUUID } from "node:crypto";

import type { Item } from "../items";
import { StoreConflictError, updateRecord, type Store, type StoredRecord } from "../store";
import { slackConfig } from "./config";

export interface Delivery {
  readonly id: string;
  readonly target: string;
  readonly dueAt: number;
  readonly attempts: number;
  readonly state: "pending" | "sent" | "failed";
}

export function newDelivery(target: string, now: number): Delivery {
  return { id: randomUUID(), target, dueAt: now, attempts: 0, state: "pending" };
}

export function ownerDelivery(now: number): Delivery | undefined {
  const config = slackConfig();
  return config?.botToken ? newDelivery(config.target, now) : undefined;
}

/** Write intent atomically with the status change. Superseded alerts coalesce before delivery. */
export function withOwnerNotice(item: Item, previous: Item | null, notice: Delivery | undefined): Item {
  if (previous?.status === item.status || (item.notify !== "once" && item.notify !== "interrupt")) return item;
  if (item.notify === "once" && previous?.slack?.state === "sent") return item;
  const actionable = ["stuck", "waiting_owner", "done", "dropped"].includes(item.status);
  const eligible = actionable || (item.notify === "interrupt" && item.status === "received");
  return { ...item, slack: eligible ? (item.notify === "once" ? previous?.slack ?? notice : notice) : undefined };
}

type Job = { readonly slack?: Delivery };
const MAX_ATTEMPTS = 8;
const LEASE_MS = 120_000;

/** Claim by version, then settle by delivery id and attempt so a concurrent item edit survives. */
export async function deliver<T extends Job>(
  store: Store,
  key: string,
  record: StoredRecord<T>,
  now: number,
  run: (id: string) => Promise<void>,
  ttlSeconds?: (value: T) => number | undefined,
): Promise<"sent" | "retry" | "failed" | "skipped"> {
  const job = record.value.slack;
  if (!job || job.state !== "pending" || job.dueAt > now) return "skipped";
  const lease = { ...job, attempts: job.attempts + 1, dueAt: now + LEASE_MS };
  try {
    await store.put(key, { ...record.value, slack: lease }, {
      ifVersion: record.version,
      ttlSeconds: ttlSeconds?.(record.value),
    });
  } catch (error) {
    if (error instanceof StoreConflictError) return "skipped";
    throw error;
  }
  let state: Delivery["state"] = "sent";
  try {
    await run(job.id);
  } catch {
    // Never persist or log provider errors, credentials, or message bodies.
    state = lease.attempts >= MAX_ATTEMPTS ? "failed" : "pending";
  }
  const settled = { ...lease, state, dueAt: now + 60_000 * 2 ** (lease.attempts - 1) };
  await updateRecord<T>(store, key, (current) => {
    if (!current || current.slack?.id !== lease.id || current.slack.attempts !== lease.attempts) return undefined;
    return { ...current, slack: settled };
  }, { ttlSeconds });
  return state === "pending" ? "retry" : state;
}
