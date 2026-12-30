import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

import { safeEqual, sha256 } from "../crypto";
import type { Store } from "../store";
import { inferArea, readProjection } from "./areas";
import { areaId } from "./mirror-wire";
import type { HubMessage, HubQuery } from "./contracts";
import type { Hydrate } from "./groups";
import {
  MIRROR_MAX_BYTES, MIRROR_MAX_MESSAGES, MIRROR_MAX_SKEW_MS, MIRROR_WINDOW_DAYS, MirrorBatch, mirrorKey, type MirrorMessage,
} from "./mirror-wire";
import { searchable } from "./projection";

type MirrorStore = Pick<Store, "sqlite">;
const initialized = new WeakSet<DatabaseSync>();
const windowMs = MIRROR_WINDOW_DAYS * 86_400_000;
export const mirrorExpires = (message: { occurredAt: string }) => Date.parse(message.occurredAt) + windowMs;

/** Callers supply the pinned owner hash separately from any HTTP input. */
function checkedDatabase(store: MirrorStore, owner: string) {
  const db = store.sqlite;
  if (!db || typeof owner !== "string" || !/^[a-f0-9]{64}$/.test(owner)) {
    throw new Error("Hosted imports require an owner and SQLite.");
  }
  return db;
}

function hasMirror(db: DatabaseSync) {
  return initialized.has(db) || !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'hub_mirror'").get();
}

function database(store: MirrorStore, owner: string) {
  const db = checkedDatabase(store, owner);
  if (!initialized.has(db)) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS hub_mirror (
        sequence INTEGER PRIMARY KEY, inserted_at INTEGER NOT NULL,
        owner TEXT NOT NULL, id TEXT NOT NULL, key TEXT NOT NULL, source TEXT NOT NULL,
        snapshot INTEGER NOT NULL, expires INTEGER NOT NULL, digest TEXT NOT NULL,
        summary TEXT NOT NULL, body TEXT, terms TEXT NOT NULL,
        UNIQUE (owner, id), UNIQUE (owner, key)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS hub_mirror_expiry ON hub_mirror(expires);
      CREATE INDEX IF NOT EXISTS hub_mirror_counts ON hub_mirror(owner, source, expires);
      CREATE INDEX IF NOT EXISTS hub_mirror_arrivals ON hub_mirror(owner, inserted_at, sequence);
      CREATE INDEX IF NOT EXISTS hub_mirror_whatsapp ON hub_mirror(owner, json_extract(summary, '$.conversationKey'))
        WHERE source = 'whatsapp';
    `);
    initialized.add(db);
  }
  return db;
}

/** Also usable by the idle sweep, including before the first import. */
export function pruneMirror(store: MirrorStore) {
  const db = store.sqlite;
  if (!db || !hasMirror(db)) return 0;
  return Number(db.prepare("DELETE FROM hub_mirror WHERE expires <= ?").run(Date.now()).changes);
}

function project(input: MirrorMessage): HubMessage {
  const chat = input.source === "whatsapp" ? input : undefined;
  const message: HubMessage = {
    key: mirrorKey(input.occurredAt, input.id), source: input.source, type: chat ? "message.received" : "email.received",
    occurredAt: input.occurredAt, receivedAt: input.receivedAt, account: null, network: chat ? "WhatsApp" : "IMAP",
    conversationKey: input.conversationKey, chatKind: input.chatKind, chatName: input.chatName, sender: input.sender,
    chatId: chat?.conversationKey ?? null, senderId: chat?.senderKey ?? null, text: chat?.text ?? "", truncated: input.truncated,
    ...(chat?.linkedMessageKey && { linkedMessageKey: "import:" + chat.linkedMessageKey }),
    ...(chat?.mentionsOwner && { mentionsOwner: true }),
    ...(input.quiet !== undefined && { quiet: input.quiet, quietMethod: "owner" }),
    channel: chat?.channel ?? "lrz", method: chat?.method ?? null, confirmed: chat?.method === "owner",
    needsReview: chat?.needsReview ?? false, predictedChannel: null, reason: null,
    delivery: "imported", status: "imported", itemId: null, sessionId: null,
  };
  return { ...message, ...inferArea(message, areaId(input.conversationArea), areaId(input.ownerArea)) };
}

export class InvalidMirrorBatch extends Error {
  constructor() { super("Invalid Hub import."); }
}

/** Projections only. A partial batch never removes a retained message or changes broker state. */
export function writeMirrorBatch(store: MirrorStore, owner: string, input: unknown) {
  const batch = MirrorBatch.safeParse(input);
  const latest = Date.now() + MIRROR_MAX_SKEW_MS;
  if (!batch.success || Buffer.byteLength(JSON.stringify(batch.data)) > MIRROR_MAX_BYTES ||
      Date.parse(batch.data.snapshotAt) > latest || batch.data.messages.some((message) =>
        Date.parse(message.occurredAt) > latest || Date.parse(message.receivedAt) > latest)) {
    throw new InvalidMirrorBatch();
  }
  const db = database(store, owner);
  const snapshot = Date.parse(batch.data.snapshotAt);
  const find = db.prepare("SELECT key, snapshot, digest, summary FROM hub_mirror WHERE owner = ? AND id = ?");
  const touch = db.prepare("UPDATE hub_mirror SET snapshot = ? WHERE owner = ? AND id = ?");
  const save = db.prepare(`
    INSERT INTO hub_mirror(owner, id, key, source, snapshot, expires, digest, summary, body, terms, inserted_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(owner, id) DO UPDATE SET snapshot = excluded.snapshot, digest = excluded.digest,
      summary = excluded.summary, body = excluded.body, terms = excluded.terms
  `);
  const counts = { inserted: 0, updated: 0, ignored: 0 };
  let stale = 0;
  db.exec("BEGIN IMMEDIATE");
  try {
    pruneMirror(store);
    // A changed source invalidates the entire summary, including a request in
    // flight. Keep a tombstone for every member so a replay cannot bill it again.
    const supersede = db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'hub_reviews'").get() ?
      db.prepare(`
        UPDATE hub_reviews SET state = 'superseded', summary = NULL, intent = NULL
        WHERE owner = ? AND state IN ('reviewing', 'reviewed')
          AND claim = (SELECT claim FROM hub_reviews WHERE owner = ? AND key = ?)
      `) : undefined;
    const now = Date.now();
    for (const message of batch.data.messages) {
      const expires = mirrorExpires(message);
      if (expires <= now) {
        counts.ignored++;
        continue;
      }
      const previous = find.get(owner, message.id);
      const digest = sha256(JSON.stringify(message));
      if (previous?.digest === digest) {
        // A no-op can advance the watermark, but an older retry must never rewind it.
        if (snapshot > Number(previous.snapshot)) touch.run(snapshot, owner, message.id);
        counts.ignored++;
        continue;
      }
      // The occurrence is immutable. Distinguish rejected changes from exact retries
      // so the sender never caches a projection we did not accept.
      if (previous && (snapshot <= Number(previous.snapshot) ||
          previous.key !== mirrorKey(message.occurredAt, message.id))) {
        stale++;
        continue;
      }
      const row = project(message);
      if (previous && supersede && message.source === "whatsapp") {
        const old = JSON.parse(String(previous.summary)) as HubMessage;
        // Presentation changes (including Archive and area overrides) are
        // resolved when reading. They need not discard a valid paid review.
        if (old.text !== row.text || old.truncated !== row.truncated || old.senderId !== row.senderId ||
            old.conversationKey !== row.conversationKey || old.chatKind !== row.chatKind ||
            old.linkedMessageKey !== row.linkedMessageKey || old.mentionsOwner !== row.mentionsOwner)
          supersede.run(owner, owner, row.key);
      }
      save.run(owner, message.id, row.key, message.source, snapshot, expires, digest, JSON.stringify(row),
        message.source === "lrz" ? message.text : null, searchable({ ...row, text: message.text }), now);
      if (previous) counts.updated++;
      else counts.inserted++;
    }
    db.exec("COMMIT");
    return { ...counts, ...(stale > 0 && { stale }) };
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

function liveDatabase(store: MirrorStore, owner: string) {
  const db = database(store, owner);
  pruneMirror(store);
  return db;
}

/** Server arrivals only. A replay, edit or sender clock change cannot advance the last import. */
export function readMirrorStatus(store: MirrorStore, owner: string) {
  const status: Record<MirrorMessage["source"], { count: number; lastImportedAt: string | null }> = {
    whatsapp: { count: 0, lastImportedAt: null },
    lrz: { count: 0, lastImportedAt: null },
  };
  const db = checkedDatabase(store, owner);
  if (!hasMirror(db)) return status;
  const rows = db.prepare(`
    SELECT source, count(*) AS n, max(inserted_at) AS latest FROM hub_mirror
    WHERE owner = ? AND expires > ? GROUP BY source
  `).all(owner, Date.now());
  for (const row of rows) {
    if (row.source === "whatsapp" || row.source === "lrz") {
      status[row.source] = { count: Number(row.n), lastImportedAt: new Date(Number(row.latest)).toISOString() };
    }
  }
  return status;
}

/** Compare the whole retained projection in one SQLite snapshot. Only the match
 * result leaves the server, never the stored hashes or any message content. */
export function mirrorCounts(store: MirrorStore, owner: string, digest?: string) {
  const db = liveDatabase(store, owner);
  const counts = { whatsapp: 0, lrz: 0 };
  const aggregate = digest === undefined ? undefined : createHash("sha256");
  for (const row of db.prepare(`
    SELECT source, ${aggregate ? "digest" : "count(*) AS n"} FROM hub_mirror WHERE owner = ? AND expires > ?
    ${aggregate ? "ORDER BY digest" : "GROUP BY source"}
  `).iterate(owner, Date.now())) {
    if (row.source === "whatsapp" || row.source === "lrz") counts[row.source] += Number(row.n ?? 1);
    aggregate?.update(String(row.digest));
  }
  return aggregate && digest !== undefined ? { ...counts, matches: safeEqual(aggregate.digest("hex"), digest) } : counts;
}

function detail(row: Record<string, unknown>) {
  const message = readProjection(String(row.summary));
  return row.body === null ? message : { ...message, text: String(row.body) };
}

export function readMirrorMessage(store: MirrorStore, owner: string, key: string, includeBody = true): HubMessage | null {
  const row = liveDatabase(store, owner).prepare(`
    SELECT summary, ${includeBody ? "body" : "NULL AS body"} FROM hub_mirror WHERE owner = ? AND key = ? AND expires > ?
  `).get(owner, key, Date.now());
  return row ? detail(row) : null;
}

/** Reconstruct only the current WhatsApp conversations containing these pending keys.
 * Earlier messages are needed locally to resolve shared parents and Archive boundaries. */
export function readMirrorChatContext(store: MirrorStore, owner: string, keys: readonly string[]) {
  const db = checkedDatabase(store, owner);
  if (!keys.length || !hasMirror(db)) return [];
  const now = Date.now();
  const rows = db.prepare(`
    SELECT summary FROM hub_mirror
    WHERE owner = ? AND source = 'whatsapp' AND expires > ? AND json_extract(summary, '$.conversationKey') IN (
      SELECT json_extract(summary, '$.conversationKey') FROM hub_mirror
      WHERE owner = ? AND source = 'whatsapp' AND expires > ? AND key IN (SELECT value FROM json_each(?))
    )
  `).iterate(owner, now, owner, now, JSON.stringify(keys));
  return Array.from(rows, (row) => readProjection(String(row.summary)));
}

export interface MirrorCursor {
  insertedAt: number;
  sequence: number;
}

/** Separate live readers must supply a server-side activation time. Never use the
 * exporter's snapshot or receipt time as an arrival, including on updates. */
export function readMirrorSince(
  store: MirrorStore, owner: string, activatedAt: number, after?: MirrorCursor | null, limit = 20,
  source?: "whatsapp",
) {
  if (!Number.isSafeInteger(activatedAt) || activatedAt <= 0 ||
      !Number.isInteger(limit) || limit < 1 || limit > MIRROR_MAX_MESSAGES ||
      (after && (!Number.isSafeInteger(after.insertedAt) || !Number.isSafeInteger(after.sequence)))) {
    throw new Error("Invalid Hub arrival query.");
  }
  const db = liveDatabase(store, owner);
  const start = after && after.insertedAt > activatedAt ? after :
    { insertedAt: activatedAt, sequence: Number.MAX_SAFE_INTEGER };
  // Expiry is fixed at occurrence + 30 days. Exclude old backfills even when newly inserted.
  const rows = db.prepare(`
    SELECT inserted_at, sequence, summary, ${source ? "NULL AS body" : "body"} FROM hub_mirror
    WHERE owner = ? AND (inserted_at, sequence) > (?, ?) AND expires >= ? AND expires > ?
      ${source ? "AND source = 'whatsapp'" : ""}
    ORDER BY inserted_at, sequence LIMIT ?
  `).all(owner, start.insertedAt, start.sequence, activatedAt + windowMs, Date.now(), limit);
  const last = rows.at(-1);
  const next = last ? { insertedAt: Number(last.inserted_at), sequence: Number(last.sequence) } : null;
  return { rows: rows.map(detail), next, ...(source && { arrivals: rows.map((row) => Number(row.inserted_at)) }) };
}

/** Group the full window before filtering. Keep IMAP bodies in SQLite until a detail page needs one. */
export function readMirror(store: MirrorStore, owner: string, query: HubQuery = {}) {
  const db = liveDatabase(store, owner);
  const search = query.q?.toLowerCase() || null;
  const summaries = db.prepare(`
    SELECT summary, CASE WHEN ? IS NOT NULL THEN instr(terms, ?) > 0 END AS matched
    FROM hub_mirror WHERE owner = ? AND expires > ? ORDER BY key DESC
  `).iterate(search, search, owner, Date.now());
  const rows = Array.from(summaries, (summary) => {
    const row = readProjection(String(summary.summary));
    if (search) row.searchMatch = Boolean(summary.matched);
    return row;
  });
  const body = db.prepare("SELECT body FROM hub_mirror WHERE owner = ? AND key = ? AND expires > ?");
  const hydrate: Hydrate = (row) => {
    if (row.source !== "lrz" || row.status !== "imported") return row;
    const stored = body.get(owner, row.key, Date.now());
    return stored && { ...row, text: String(stored.body) };
  };
  return { rows, hydrate };
}
