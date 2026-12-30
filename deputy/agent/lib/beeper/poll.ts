import { randomUUID } from "node:crypto";
import { ZodError } from "zod";

import type { IncomingEvent } from "../broker/envelope";
import { sha256 } from "../crypto";
import { StoreConflictError, type Store } from "../store";
import { BeeperReadError, type BeeperRead } from "./client";
import { asEvent, chat, chatPage, inbound, localMessageHints, messageId, page, parseAccounts, type Chat } from "./messages";
import { available, connectionKey, workerKey, type Account, type Connection, type Cursor, type History, type Window } from "./status";

export type RoomCache = Map<string, { room: Chat; expires: number }>;

export interface BeeperMessageContext {
  historical: boolean;
  localHints?: ReturnType<typeof localMessageHints>;
}

export interface BeeperDeps {
  store: Store;
  read: BeeperRead;
  onMessage: (source: "whatsapp" | "beeper", event: IncomingEvent, context: BeeperMessageContext) => Promise<unknown>;
  signal?: AbortSignal;
  now?: () => Date;
  allowRecent?: boolean;
  rooms?: RoomCache;
  worker?: string;
}

const minute = 60_000;
const day = 86_400_000;

function safeError(error: unknown) {
  return error instanceof BeeperReadError ? error.message : "Beeper sync failed. Retry after checking your connection.";
}

function resetCursor(window: Cursor) {
  window.cursor = undefined;
  window.trail = undefined;
  window.failures = undefined;
}

function advance(state: Cursor, page: { hasMore: boolean; oldestCursor?: string | null }) {
  if (!page.hasMore) {
    resetCursor(state);
    return false;
  }
  const cursor = page.oldestCursor;
  if (!cursor || state.trail?.includes(sha256(cursor))) {
    resetCursor(state);
    throw new BeeperReadError("Beeper repeated a page cursor. Retrying this window.");
  }
  state.cursor = cursor;
  state.trail = [...(state.trail ?? []).slice(-15), sha256(cursor)];
  return true;
}

/** One bounded turn. A saved cursor always points to the next page, never a partially accepted page. */
export async function pollBeeper({
  store, read, onMessage, signal, now = () => new Date(), allowRecent = false, rooms = new Map(), worker,
}: BeeperDeps) {
  const record = await store.get<Connection>(connectionKey);
  if (!record || (record.value.state !== "discovering" && !record.value.subscriptions.length)) return;
  const connection = record.value;
  let version = record.version;
  const end = now().getTime();
  const current = async () => {
    signal?.throwIfAborted();
    if (worker && (await store.get(workerKey))?.value !== worker) throw new StoreConflictError(workerKey);
    if ((await store.get(connectionKey))?.version !== version) throw new StoreConflictError(connectionKey);
  };
  const save = async () => {
    await current();
    version = await store.put(connectionKey, connection, { ifVersion: version });
  };

  async function fetchPage<T>(path: string, cursor: Cursor, schema: { parse(input: unknown): T }) {
    const params = cursor.cursor && new URLSearchParams({ cursor: cursor.cursor, direction: "before" });
    await current();
    try {
      const result = schema.parse(await read(params ? path + (path.includes("?") ? "&" : "?") + params : path));
      cursor.failures = undefined;
      return result;
    } catch (error) {
      // The CLI does not always return an HTTP status. Replay the frozen window after two
      // failures even when it only reports a nonzero exit. Durable receipts suppress repeats.
      if (cursor.cursor) {
        cursor.failures = (cursor.failures ?? 0) + 1;
        if ((error instanceof BeeperReadError && error.status === 400) || cursor.failures >= 2) resetCursor(cursor);
      }
      throw error;
    }
  }

  const cacheKey = (account: Account, id: string) => JSON.stringify([account.id, account.identity, id]);
  function remember(account: Account, metadata: Chat) {
    if (rooms.size >= 512) rooms.delete(rooms.keys().next().value!);
    rooms.set(cacheKey(account, metadata.id), { room: metadata, expires: end + 5 * minute });
  }

  async function deliver(account: Account, window: Window, result: ReturnType<typeof page.parse>, room?: string, marker?: string) {
    const counted = new Set<string>();
    for (const row of result.items.reverse()) {
      const timestamp = Date.parse(row.timestamp);
      if (room && row.chatID !== room) continue;
      if (timestamp < window.from || timestamp > window.until ||
        (!room && (timestamp === window.from || timestamp === window.until))) continue;
      const text = inbound(account, row);
      if (!text) continue;
      const id = messageId(account, row.chatID, row.id);
      const receipt = `beeper/seen/${id}`;
      const seen = await store.get(receipt);
      if (seen) {
        if (seen.value === marker) counted.add(id); // Recover progress after a partial page.
        continue;
      }
      const cached = rooms.get(cacheKey(account, row.chatID));
      const inline = result.chats && Object.hasOwn(result.chats, row.chatID) ? result.chats[row.chatID] : null;
      let metadata = cached && cached.expires > end ? cached.room : undefined;
      if (!metadata || (inline && !room)) {
        await current();
        metadata = chat.parse(inline ?? await read(`/v1/chats/${encodeURIComponent(row.chatID)}`));
        remember(account, metadata);
      }
      await current();
      // These hints only assist local grouping. Never add them to the broker event.
      const localHints = allowRecent ? localMessageHints(account, row) : undefined;
      const outcome = await onMessage(account.source, asEvent(account, row, metadata, text, id), {
        historical: !!room, ...(localHints && { localHints }),
      });
      if (outcome && typeof outcome === "object" && "status" in outcome && outcome.status === "expired") continue;
      // The 30-day import and delayed sync can exceed the broker's seven-day dedupe lifetime.
      await store.put(receipt, marker ?? true);
      counted.add(id);
    }
    return counted.size;
  }

  function search(account: Account, window: Window, chatId?: string) {
    // Beeper's date bounds are strict and Server 4.3.462 accepts at most 20 search results.
    const params = new URLSearchParams({
      accountIDs: account.id, sender: "others", limit: "20", excludeLowPriority: "false", includeMuted: "true",
      ...(chatId && { chatIDs: chatId }),
      dateAfter: new Date(window.from - (chatId ? 1 : 0)).toISOString(),
      dateBefore: new Date(window.until + (chatId ? 1 : 0)).toISOString(),
    });
    return `/v1/messages/search?${params}`;
  }

  async function collect(account: Account, window: Window) {
    for (let count = 0; count < 3; count++) {
      const result = await fetchPage(search(account, window), window, page);
      await deliver(account, window, result);
      if (!advance(window, result)) return true;
      await save();
    }
    return false;
  }

  // On Server the search index can contain only a chat's latest message until its history
  // has been read. Enumerate every room (including undated, muted and archived ones) and read
  // the newest-first room endpoint directly. Apply the frozen bounds to every individual row.
  async function backfill(account: Account, history: History) {
    const queue = history.rooms ??= [];
    for (let count = 0; count < 3; count++) {
      if (!history.listed) {
        const params = new URLSearchParams({ accountIDs: account.id, includeMuted: "true", limit: "20" });
        const result = await fetchPage(`/v1/chats/search?${params}`, history, chatPage);
        const known = new Set(queue.map((room) => room.id));
        for (const { lastActivity, ...room } of result.items) {
          if (room.accountID !== account.id || known.has(room.id)) continue;
          if (lastActivity && Date.parse(lastActivity) < history.from) continue;
          remember(account, room);
          queue.push({ id: room.id, type: room.type });
          known.add(room.id);
        }
        if (!advance(history, result)) {
          history.listed = true;
          history.totalRooms = queue.length;
          queue.sort((a, b) => Number(b.type === "group") - Number(a.type === "group"));
        }
      } else {
        const room = queue[0];
        let empty = false;
        try {
          const path = room.search ? search(account, history, room.id) : `/v1/chats/${encodeURIComponent(room.id)}/messages`;
          const result = await fetchPage(path, room, page);
          empty = !room.page && !result.items.length;
          if (empty && result.hasMore && !result.oldestCursor) {
            throw new BeeperReadError("Beeper returned no room history or cursor.");
          }
          const marker = sha256(JSON.stringify([history.id, room.id, room.page ?? 0]));
          history.imported += await deliver(account, history, result, room.id, marker);
          room.page = (room.page ?? 0) + 1;
          const past = result.items.some((row) =>
            row.chatID === room.id && row.accountID === account.id && Date.parse(row.timestamp) < history.from);
          if (past || !advance(room, result)) {
            queue.shift();
            // Index search can recover records, but only a direct timeline proves completeness.
            if (room.search) (history.deferred ??= []).push({ id: room.id, type: room.type, page: room.page });
          }
        } catch (error) {
          if (!(error instanceof BeeperReadError || error instanceof ZodError)) throw error;
          queue.shift();
          room.attempts = (room.attempts ?? 0) + 1;
          if (room.attempts < 3) {
            queue.push(room);
          } else if (!room.search && !empty) {
            // Some Server builds populate the per-chat search index only after a direct read.
            resetCursor(room);
            room.search = true;
            room.attempts = 0;
            queue.push(room);
          } else {
            (history.deferred ??= []).push({ id: room.id, type: room.type, page: room.page, empty });
          }
        }
      }
      if (history.listed && !queue.length) {
        history.complete = account.status !== "backfilling";
        return;
      }
      await save();
    }
  }

  try {
    await current();
    connection.accounts = parseAccounts(await read("/v1/accounts"));
    connection.error = undefined;
    connection.subscriptions = connection.subscriptions.filter((subscription) => {
      if (!allowRecent) subscription.history = undefined;
      const account = connection.accounts.find((entry) => entry.id === subscription.id);
      if (!account || account.identity === subscription.identity) return true;
      connection.error = "A Beeper account changed. Select it again to import its messages.";
      return false;
    });
    for (const subscription of connection.subscriptions) {
      const account = connection.accounts.find((entry) => entry.id === subscription.id);
      if (!account || !available(account)) {
        connection.error = "A selected account is unavailable. Check Beeper and refresh your selection.";
        continue;
      }
      try {
        // Keep the pre-backfill lower bound. On becoming ready, revisit the whole uncertain
        // interval even when the partial index returned empty pages for hours.
        if (account.status === "backfilling") subscription.backfillThrough ??= subscription.through;
        else if (subscription.backfillThrough !== undefined) {
          subscription.pending = undefined;
          subscription.backfillThrough = undefined;
          if (subscription.history && !subscription.history.complete) {
            const { from, until, imported } = subscription.history;
            subscription.history = { id: randomUUID(), from, until, imported, complete: false };
          }
        }
        const through = subscription.backfillThrough ?? subscription.through;
        // A short overlap handles ordinary indexing lag. Reconcile a day every half hour.
        const reconcile = end >= (subscription.recheckAt ?? subscription.since + 30 * minute);
        if (through < end) {
          const window = subscription.pending ??= {
            from: Math.max(subscription.since, through - (reconcile ? day : 5 * minute)),
            until: Math.min(end, through + day),
          };
          if (await collect(account, window)) {
            if (subscription.backfillThrough !== undefined) subscription.backfillThrough = window.until;
            else subscription.through = window.until;
            if (reconcile && window.from <= Math.max(subscription.since, through - day)) {
              subscription.recheckAt = end + 30 * minute;
            }
            subscription.pending = undefined;
          }
        }
      } catch (error) {
        if (signal?.aborted || error instanceof StoreConflictError) throw error;
        connection.error = safeError(error);
      }
      // An unavailable search index must not block reading the direct room timelines.
      try {
        const history = subscription.history;
        if (history && !history.complete && !(history.listed && !history.rooms?.length)) {
          await backfill(account, history);
        }
      } catch (error) {
        if (signal?.aborted || error instanceof StoreConflictError) throw error;
        connection.error = safeError(error);
      }
    }
    if (!connection.subscriptions.length) connection.state = "ready";
    else if (connection.error) connection.state = "reconnecting";
    else {
      connection.state = "connected";
      const through = Math.min(...connection.subscriptions.map((sub) => sub.through));
      if (connection.subscriptions.every((sub) => sub.through > sub.since)) {
        connection.lastSyncAt = new Date(through).toISOString();
      }
    }
    await save();
  } catch (error) {
    if (signal?.aborted || error instanceof StoreConflictError) return;
    connection.state = connection.subscriptions.length ? "reconnecting" : "error";
    connection.error = safeError(error);
    await save().catch((error: unknown) => {
      if (!(error instanceof StoreConflictError) && !signal?.aborted) throw error;
    });
  }
}
