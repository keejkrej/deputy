import { randomUUID } from "node:crypto";
import { setTimeout as wait } from "node:timers/promises";

import { StoreConflictError } from "../store";
import { beeperReader } from "./client";
import { pollBeeper, type BeeperDeps, type RoomCache } from "./poll";
import { connectionKey, workerKey, type Connection } from "./status";

interface Options extends Pick<BeeperDeps, "store" | "onMessage"> {
  signal: AbortSignal;
  pollMs?: number;
  allowRecent?: boolean;
  onActive?: (signal: AbortSignal) => Promise<void>;
}

const leaseSeconds = 15;

async function pause(ms: number, signal: AbortSignal) {
  try { await wait(ms, undefined, { signal }); }
  catch (error) { if (!signal.aborted) throw error; }
}

/** An expired lease (for example after sleep) can be reclaimed, never shared with a replacement. */
export async function runBeeper(options: Options): Promise<void> {
  const { store, signal } = options;
  while (!signal.aborted) {
    const worker = randomUUID();
    let version: string;
    try {
      version = await store.put(workerKey, worker, { ifAbsent: true, ttlSeconds: leaseSeconds });
    } catch (error) {
      if (!(error instanceof StoreConflictError)) throw error;
      await pause(2_000, signal);
      continue;
    }
    await listen(options, worker, version);
  }
}

async function listen(
  { store, onMessage, signal: parent, pollMs = 10_000, allowRecent = false, onActive }: Options, worker: string, version: string,
) {
  const stopped = new AbortController();
  const signal = AbortSignal.any([parent, stopped.signal]);
  const heartbeat = async () => {
    while (!signal.aborted) {
      await pause(5_000, signal);
      if (!signal.aborted) version = await store.put(workerKey, worker, { ifVersion: version, ttlSeconds: leaseSeconds });
    }
  };
  const lease = heartbeat().catch(() => stopped.abort());
  // An unavailable optional classifier must never disable intake or spin the lease loop.
  const local = onActive?.(signal).catch(() => undefined);
  try {
    const read = beeperReader(signal);
    const rooms: RoomCache = new Map();
    let revision: string | undefined;
    let nextPoll = 0;
    while (!signal.aborted) {
      if ((await store.get(workerKey))?.value !== worker) break;
      const connection = (await store.get<Connection>(connectionKey))?.value;
      if (connection?.revision !== revision) rooms.clear();
      if (connection && (connection.revision !== revision || Date.now() >= nextPoll)) {
        revision = connection.revision;
        await pollBeeper({ store, read, signal, onMessage, allowRecent, rooms, worker });
        const backlog = !connection.error && connection.subscriptions.some((sub) =>
          sub.pending || (sub.history && !sub.history.complete && sub.backfillThrough === undefined));
        nextPoll = Date.now() + (backlog ? Math.min(250, pollMs) : pollMs);
      }
      await pause(Math.min(1_000, pollMs, nextPoll > Date.now() ? nextPoll - Date.now() : 1_000), signal);
    }
  } finally {
    stopped.abort();
    await Promise.all([lease, local]);
    // Never delete a replacement worker's lease.
    await store.put(workerKey, worker, { ifVersion: version, ttlSeconds: 0 }).catch((error: unknown) => {
      if (!(error instanceof StoreConflictError)) throw error;
    });
  }
}
