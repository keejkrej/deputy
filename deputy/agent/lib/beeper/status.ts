import { randomUUID } from "node:crypto";
import { z } from "zod";

import { sha256 } from "../crypto";
import { type Store, updateRecord } from "../store";
import type { Chat } from "./messages";

export interface BeeperAccount {
  id: string;
  network: string;
  name: string;
  status: string;
  historyRequested?: true;
}

export interface BeeperStatus {
  roster?: string;
  state: "offline" | "disconnected" | "discovering" | "ready" | "connecting" | "connected" | "reconnecting" | "error";
  accounts: BeeperAccount[];
  selectedAccountIds: string[];
  lastSyncAt?: string;
  error?: string;
  history?: {
    state: "importing" | "partial" | "complete";
    from: string;
    until: string;
    imported: number;
    checkedRooms?: number;
    totalRooms?: number;
    emptyRooms?: number;
    incompleteRooms?: number;
  };
}

export const beeperAccountId = z.string().regex(/^[^\s\x00-\x1f\x7f]{1,256}$/);
export const beeperAccountIds = z.array(beeperAccountId).min(1).max(64).refine((ids) => new Set(ids).size === ids.length);
export const workerKey = "beeper/worker";
export const connectionKey = "beeper/connection";
export class BeeperSelectionError extends Error {}

export interface Cursor {
  cursor?: string;
  trail?: string[];
  failures?: number;
}

export interface Window extends Cursor {
  from: number;
  until: number;
}

export interface HistoryRoom extends Cursor {
  id: string;
  type: Chat["type"];
  page?: number;
  attempts?: number;
  empty?: boolean;
  search?: boolean;
}

export interface History extends Window {
  id: string;
  imported: number;
  complete: boolean;
  rooms?: HistoryRoom[];
  deferred?: HistoryRoom[];
  totalRooms?: number;
  listed?: boolean;
}

export interface Subscription {
  id: string;
  identity: string;
  since: number;
  through: number;
  pending?: Window;
  backfillThrough?: number;
  recheckAt?: number;
  history?: History;
}

export interface Account extends BeeperAccount {
  source: "whatsapp" | "beeper";
  identity: string;
}

export interface Connection {
  revision: string;
  state: BeeperStatus["state"];
  accounts: Account[];
  subscriptions: Subscription[];
  lastSyncAt?: string;
  error?: string;
}

const historyMs = 30 * 86_400_000;

/** Once the entire window has expired, room identifiers and retry cursors serve no purpose. */
export async function pruneBeeperHistory(store: Store, now = Date.now()): Promise<void> {
  await updateRecord<Connection>(store, connectionKey, (current) => {
    const expired = (sub: Subscription) => sub.history && sub.history.until <= now - historyMs;
    if (!current?.subscriptions.some(expired)) return;
    return { ...current, subscriptions: current.subscriptions.map((sub) =>
      expired(sub) ? { ...sub, history: undefined } : sub) };
  });
}

export function available(account: BeeperAccount): boolean {
  return account.status === "connected" || account.status === "backfilling";
}

function rosterToken({ revision, accounts }: Connection) {
  return sha256(JSON.stringify([revision, accounts.map(({ id, identity, network, name, status }) =>
    [id, identity, network, name, status]).sort(([a], [b]) => a.localeCompare(b))]));
}

/** Never expose sync cursors, identity hashes, credentials or raw Beeper responses to a browser. */
export async function readBeeperStatus(store: Store): Promise<BeeperStatus> {
  const [runner, record] = await Promise.all([store.get(workerKey), store.get<Connection>(connectionKey)]);
  const connection = record?.value;
  const history = connection?.subscriptions.flatMap((sub) => sub.history ? [sub.history] : []) ?? [];
  const unavailable = history.flatMap((h) => h.deferred ?? []);
  const emptyRooms = unavailable.filter((room) => room.empty).length;
  const totalRooms = history.reduce((n, h) => n + (h.totalRooms ?? 0), 0);
  return {
    state: runner ? connection?.state ?? "disconnected" : "offline",
    ...(connection?.accounts.length && { roster: rosterToken(connection) }),
    accounts: connection?.accounts.map(({ id, network, name, status }) => ({
      id, network, name, status,
      ...(connection.subscriptions.some((sub) => sub.id === id && sub.history) && { historyRequested: true as const }),
    })) ?? [],
    selectedAccountIds: connection?.subscriptions.map(({ id }) => id) ?? [],
    ...(connection?.lastSyncAt && { lastSyncAt: connection.lastSyncAt }),
    ...(runner && connection?.error && { error: connection.error }),
    ...(history.length > 0 && { history: {
      state: !history.every((h) => h.complete) ? "importing" : unavailable.length ? "partial" : "complete",
      from: new Date(Math.min(...history.map((h) => h.from))).toISOString(),
      until: new Date(Math.max(...history.map((h) => h.until))).toISOString(),
      imported: history.reduce((total, h) => total + h.imported, 0),
      ...(history.every((h) => h.listed) && {
        totalRooms, checkedRooms: totalRooms - history.reduce((n, h) => n + (h.rooms?.length ?? 0), 0),
      }),
      ...(unavailable.length > 0 && { emptyRooms, incompleteRooms: unavailable.length - emptyRooms }),
    } }),
  };
}

export async function requestBeeperDiscovery(store: Store): Promise<BeeperStatus> {
  if (await store.get(workerKey)) {
    const revision = randomUUID();
    await updateRecord<Connection>(store, connectionKey, (current) => {
      const subscriptions = current?.subscriptions.map((sub) => {
        const { history } = sub;
        if (!history?.complete || !history.deferred?.length) return sub;
        // A refresh retries unavailable rooms in the original window without re-reading others.
        const rooms = history.deferred.map(({ id, type, page }) => ({ id, type, page }));
        return { ...sub, history: { ...history, rooms, deferred: undefined, complete: false } };
      }) ?? [];
      return { ...current, accounts: current?.accounts ?? [], subscriptions, revision, state: "discovering", error: undefined };
    });
  }
  return readBeeperStatus(store);
}

export async function requestBeeperConnect(
  store: Store, accountIds: string[], {
    historyAccountIds, roster,
  }: { historyAccountIds?: string[]; roster?: string },
): Promise<BeeperStatus> {
  if (!(await store.get(workerKey))) return readBeeperStatus(store);
  if (!beeperAccountIds.safeParse(accountIds).success) throw new BeeperSelectionError("Select one or more accounts.");
  if (historyAccountIds && (!beeperAccountIds.safeParse(historyAccountIds).success ||
    !historyAccountIds.every((id) => accountIds.includes(id)))) {
    throw new BeeperSelectionError("Choose history only for selected accounts.");
  }
  const revision = randomUUID();
  const since = Date.now();
  await updateRecord<Connection>(store, connectionKey, (current) => {
    if (!current) throw new BeeperSelectionError("Discover accounts first.");
    if (roster !== rosterToken(current)) throw new BeeperSelectionError("Refresh available accounts.");
    const subscriptions = accountIds.map((id) => {
      const account = current.accounts.find((entry) => entry.id === id);
      const prior = current.subscriptions.find((entry) => entry.id === id);
      if (!account) throw new BeeperSelectionError("Refresh available accounts.");
      // Even if a bridge reuses its account ID, never apply another user's consent or cursor.
      const selected = prior?.identity === account.identity ? prior : undefined;
      if (!selected && !available(account)) throw new BeeperSelectionError("Refresh available accounts.");
      const subscription = selected ?? { id, identity: account.identity, since, through: since };
      if (!historyAccountIds?.includes(id) || selected?.history) return subscription;
      const history = { id: revision, from: since - historyMs, until: since, imported: 0, complete: false };
      return { ...subscription, history };
    });
    return { revision, state: "connecting", accounts: current.accounts, subscriptions };
  });
  return readBeeperStatus(store);
}

/** Disconnect only Deputy. Never sign out of Beeper or remove a user's network account. */
export async function requestBeeperDisconnect(store: Store): Promise<BeeperStatus> {
  await store.put<Connection>(connectionKey, {
    revision: randomUUID(), state: "disconnected", accounts: [], subscriptions: [],
  });
  return readBeeperStatus(store);
}
