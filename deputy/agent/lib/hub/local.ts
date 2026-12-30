import type { DatabaseSync, SQLInputValue } from "node:sqlite";

import { route, INBOX_PREFIX } from "../broker/broker";
import { eventKey, normalizeEvent, type IncomingEvent } from "../broker/envelope";
import type { Catalog } from "../broker/triggers";
import { mapLimit, type Store } from "../store";
import { areaExpression, choices, initializeAreas, listPayload, localProjection, timeline } from "./areas";
import {
  channels, isChat, LocalClassifierUnavailable, modelEligible, prediction, type Channel, type ChatKind, type LocalClassifier,
} from "./classifier";
import {
  hubAreas, HubPin, HubReview, hubSourceFitsKind, type HubArea, type HubConversation, type HubMessage, type HubPage, type HubQuery,
} from "./contracts";
import { anchoredPage, groupLocalMessages, pageTextBudget, type Hydrate } from "./groups";
import { localImapId, projectLocalImapMail, type LocalImapMail } from "./imap";
import { projectMessage, readMessage, searchable } from "./projection";

export type { LocalImapMail } from "./imap";

const WINDOW_DAYS = 30;
const WINDOW_MS = WINDOW_DAYS * 86_400_000;
const initialized = new WeakSet<DatabaseSync>();

/**
 * A local review row is a private projection, never a broker event, dedupe marker or delivery
 * claim. It cannot reach a schedule. Ordinary inbox rows share the index for a mixed timeline.
 */
function database(store: Store) {
  const db = store.sqlite;
  if (!db || !isLocalHub()) throw new Error("Local review requires an isolated development SQLite store.");
  if (!initialized.has(db)) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS hub_messages (
        key TEXT PRIMARY KEY, local_id TEXT UNIQUE, broker_key TEXT UNIQUE, broker_version TEXT,
        payload TEXT NOT NULL, terms TEXT NOT NULL, expires INTEGER NOT NULL,
        pending INTEGER NOT NULL DEFAULT 0, revision INTEGER NOT NULL DEFAULT 0,
        source TEXT AS (json_extract(payload, '$.source')) STORED,
        channel TEXT AS (json_extract(payload, '$.channel')) STORED,
        status TEXT AS (json_extract(payload, '$.status')) STORED,
        review INTEGER AS (json_extract(payload, '$.needsReview')) STORED,
        kind TEXT AS (json_extract(payload, '$.chatKind')) STORED,
        conversation TEXT AS (json_extract(payload, '$.conversationKey')) STORED,
        CHECK ((local_id IS NULL) != (broker_key IS NULL))
      ) STRICT;
      CREATE INDEX IF NOT EXISTS hub_source ON hub_messages(source, key);
      CREATE INDEX IF NOT EXISTS hub_channel ON hub_messages(channel, key);
      CREATE INDEX IF NOT EXISTS hub_conversation ON hub_messages(conversation, key);
      CREATE INDEX IF NOT EXISTS hub_pending ON hub_messages(key) WHERE pending = 1;
      CREATE INDEX IF NOT EXISTS hub_expiry ON hub_messages(expires);
      CREATE TABLE IF NOT EXISTS hub_lrz_origins (local_id TEXT PRIMARY KEY, account TEXT NOT NULL) STRICT;
      CREATE TABLE IF NOT EXISTS hub_lrz_mailbox (
        slot INTEGER PRIMARY KEY CHECK (slot = 1), account TEXT NOT NULL, verified INTEGER NOT NULL
      ) STRICT;
      CREATE TRIGGER IF NOT EXISTS hub_forget_lrz_origin AFTER DELETE ON hub_messages
      WHEN OLD.source = 'lrz' AND OLD.local_id IS NOT NULL
      BEGIN
        DELETE FROM hub_lrz_origins WHERE local_id = OLD.local_id;
      END;
      CREATE TABLE IF NOT EXISTS hub_pins (conversation TEXT PRIMARY KEY, at INTEGER NOT NULL) STRICT;
      CREATE TRIGGER IF NOT EXISTS hub_unpin_empty AFTER DELETE ON hub_messages
      WHEN OLD.local_id IS NOT NULL AND OLD.conversation IS NOT NULL
      BEGIN
        DELETE FROM hub_pins WHERE conversation = OLD.conversation AND NOT EXISTS (
          SELECT 1 FROM hub_messages WHERE conversation = OLD.conversation AND local_id IS NOT NULL
        );
      END;
    `);
    initializeAreas(db);
    initialized.add(db);
  }
  return db;
}

export function isLocalHub() {
  return process.env.NODE_ENV === "test" ||
    (process.env.NODE_ENV === "development" && process.env.DEPUTY_BEEPER_LOCAL === "1" && !process.env.RAILWAY_SERVICE_ID);
}

/** Run at listener startup and once a minute, even with no incoming messages or open dashboard. */
export function pruneLocalMessages(store: Store): number {
  const result = database(store).prepare(`
    DELETE FROM hub_messages WHERE key IN
      (SELECT key FROM hub_messages WHERE expires <= ? ORDER BY expires LIMIT 500)
  `).run(Date.now());
  return Number(result.changes);
}

const sortKey = (occurredAt: string, id: string) => new Date(occurredAt).toISOString().replace(/[:.]/g, "") + "-" + id;
const parseMessage = (payload: unknown) => JSON.parse(String(payload)) as HubMessage;

// IMAP revision zero used Exchange size estimates. Recheck only those early truncation flags.
const legacyImapClip = `source = 'lrz' AND status = 'local' AND revision = 0 AND json_extract(payload, '$.truncated') = 1`;

export function hasLocalImapMail(store: Store, id: string): boolean {
  return Boolean(database(store).prepare(`SELECT 1 FROM hub_messages WHERE local_id = ? AND expires > ? AND NOT (${legacyImapClip})`)
    .get(localImapId(id), Date.now()));
}

// Only a successful INBOX scan can establish provenance. Keep the opaque login digest
// out of message payloads and associate legacy rows only by their account-scoped ID.
export function recordLocalImapScan(store: Store, account: string, ids: string[]) {
  const db = database(store);
  const retained = JSON.stringify(ids.filter((id) => id.startsWith(account + ":INBOX:")).map(localImapId));
  const now = Date.now();
  db.exec("BEGIN IMMEDIATE");
  try {
    db.prepare(`
      INSERT INTO hub_lrz_origins(local_id, account)
      SELECT local_id, ? FROM hub_messages
      WHERE local_id IN (SELECT value FROM json_each(?)) AND broker_key IS NULL
        AND source = 'lrz' AND status = 'local' AND expires > ?
      ON CONFLICT(local_id) DO NOTHING
    `).run(account, retained, now);
    db.prepare(`
      INSERT INTO hub_lrz_mailbox(slot, account, verified) VALUES (1, ?, ?)
      ON CONFLICT(slot) DO UPDATE SET account = excluded.account, verified = excluded.verified
    `).run(account, now);
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

export function readLocalImapSummary(store: Store) {
  const row = database(store).prepare(`
    SELECT count(*) AS n, max(json_extract(payload, '$.occurredAt')) AS newest,
      max(json_extract(payload, '$.receivedAt')) AS imported
    FROM hub_messages WHERE source = 'lrz' AND local_id IS NOT NULL AND expires > ?
  `).get(Date.now())!;
  return { count: Number(row.n), newestAt: row.newest as string | null, lastImportedAt: row.imported as string | null };
}

/** The private timeline is the only destination. Never route mail through an agent or chat classifier. */
export async function recordLocalImapMail(store: Store, row: LocalImapMail) {
  const db = database(store);
  const now = Date.now();
  const projection = projectLocalImapMail(row, now);
  const expires = Date.parse(projection.occurredAt) + WINDOW_MS;
  if (expires <= now) return { status: "expired" } as const;
  const id = localImapId(row.id);
  const message = { ...projection, key: sortKey(projection.occurredAt, id) };
  const result = db.prepare(`
    INSERT INTO hub_messages(key, local_id, payload, terms, expires, revision)
    VALUES (?, ?, ?, ?, ?, 1) ON CONFLICT DO NOTHING
  `).run(message.key, id, JSON.stringify(message), searchable(message), expires);
  if (!result.changes) {
    // Never replace a message or its owner choices. Check once even if the body changed
    // or really is clipped, and clear the old flag only for an otherwise identical projection.
    db.prepare(`
      UPDATE hub_messages SET revision = 1, payload = CASE
        WHEN ? = 0 AND key = ? AND expires = ? AND conversation = ?
          AND json_extract(payload, '$.sender') = ? AND json_extract(payload, '$.chatName') = ?
          AND json_extract(payload, '$.text') = ?
        THEN json_set(payload, '$.truncated', json('false')) ELSE payload END
      WHERE local_id = ? AND expires > ? AND ${legacyImapClip}
    `).run(Number(message.truncated), message.key, expires, message.conversationKey,
      message.sender, message.chatName, message.text, id, now);
  }
  return { status: result.changes ? "accepted" : "duplicate" } as const;
}

/** Both a local listener's live events and its backfill enter this path instead of ingest(). */
export async function recordLocalMessage(
  store: Store, catalog: Catalog, source: "whatsapp" | "beeper", input: IncomingEvent,
  localHints?: Pick<HubMessage, "linkedMessageKey" | "mentionsOwner">,
) {
  const db = database(store);
  const event = normalizeEvent(source, input);
  const { trigger, prediction } = route(catalog, event);
  if (!input.id || !input.occurredAt || !isChat(event) || !trigger ||
      typeof trigger.deliver !== "object" || trigger.notify !== "silent" || trigger.enrich.length) {
    throw new Error("A local chat needs a stable id, timestamp and silent message channel.");
  }
  const id = eventKey(event);
  const expires = Date.parse(event.occurredAt) + WINDOW_MS;
  if (expires <= Date.now()) return { status: "expired", eventId: event.id } as const;
  const message = projectMessage(sortKey(event.occurredAt, id), {
    at: event.receivedAt, source, type: event.type, id: event.id, trigger: trigger.name, delivery: "batch",
  }, prediction ? { ...event, triage: prediction } : event, "local", null);
  message.delivery = "local";
  const link = localHints?.linkedMessageKey;
  if (link?.startsWith(source + "-") && /^(whatsapp|beeper)-[a-f0-9]{24}$/.test(link)) message.linkedMessageKey = link;
  if (localHints?.mentionsOwner === true) message.mentionsOwner = true;
  // Keep short replies, named group asks and media reviewable. Owner and YAML decisions never
  // enter the optional model pass, nor do high-confidence deterministic classifications.
  const pending = message.method === "rules" && message.channel === "review" &&
    modelEligible(message.text, event.data.chat_kind) && message.text.trim().split(/\s+/u).length >= 3;
  const result = db.prepare(`
    INSERT INTO hub_messages(key, local_id, payload, terms, expires, pending)
    VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING
  `).run(message.key, id, JSON.stringify(message), searchable(message), expires, Number(pending));
  return { status: result.changes ? "accepted" : "duplicate", eventId: event.id } as const;
}

/**
 * Existing Gmail, Slack and other broker receipts live in the shared KV store. Project each
 * receipt once per version, without copying its prompt or provider payload. Checking versions
 * again at write time prevents an older reader from replacing an in-flight receipt update.
 */
async function syncBroker(store: Store, db: DatabaseSync, now: number) {
  const changed = db.prepare(`
    SELECT r.key, r.version, r.expires FROM records r
    LEFT JOIN hub_messages h ON h.broker_key = r.key
    WHERE r.key >= ? AND r.key < ? AND r.key > ? AND r.expires > ?
      AND h.broker_version IS NOT r.version ORDER BY r.key LIMIT 100
  `);
  const save = db.prepare(`
    INSERT INTO hub_messages(key, broker_key, broker_version, payload, terms, expires)
    SELECT ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM records WHERE key = ? AND version = ?)
    ON CONFLICT(broker_key) DO UPDATE SET key = excluded.key, broker_version = excluded.broker_version,
      payload = excluded.payload, terms = excluded.terms, expires = excluded.expires
    ON CONFLICT(key) DO NOTHING
  `);
  let after = INBOX_PREFIX;
  for (;;) {
    const rows = changed.all(INBOX_PREFIX, INBOX_PREFIX + "\x7f", after, now);
    await mapLimit(rows, async (row) => {
      const path = String(row.key);
      const message = await readMessage(store, path, {});
      if (!message) return;
      // The same provider event may be a private import and a real delivery receipt. Neither
      // row may win a key collision over the other, or repeatedly invalidate the projection.
      message.key = sortKey(message.occurredAt, eventKey({ source: message.source, id: path }));
      save.run(message.key, path, row.version, JSON.stringify(message), searchable(message), row.expires, path, row.version);
    });
    if (rows.length < 100) break;
    after = String(rows.at(-1)!.key);
  }
}

function lookupConversation(db: DatabaseSync, key: string, now: number): HubConversation | undefined {
  const row = db.prepare(`
    SELECT ${listPayload} AS payload, ${choices}, max(key), count(*) AS n ${timeline}
    WHERE conversation = ? AND local_id IS NOT NULL AND expires > ?
  `).get(key, now);
  if (!row?.n) return;
  const message = localProjection(row);
  return {
    conversationKey: key, chatName: message.chatName, chatKind: message.chatKind as HubConversation["chatKind"],
    defaultArea: message.defaultArea,
    network: message.network, account: message.account, count: Number(row.n),
  };
}

export async function pinLocalConversation(store: Store, input: HubPin): Promise<{ pinned: boolean } | null> {
  const { conversationKey, pinned } = HubPin.parse(input);
  const db = database(store);
  const now = Date.now();
  if (!lookupConversation(db, conversationKey, now)) return null;
  if (pinned) db.prepare("INSERT OR IGNORE INTO hub_pins VALUES (?, ?)").run(conversationKey, now);
  else db.prepare("DELETE FROM hub_pins WHERE conversation = ?").run(conversationKey);
  return { pinned };
}

function saveDecision(db: DatabaseSync, message: HubMessage, revision: number): boolean {
  const updated = db.prepare(`
    UPDATE hub_messages SET payload = ?, terms = ?, pending = 0, revision = revision + 1
    WHERE key = ? AND local_id IS NOT NULL AND expires > ? AND revision = ?
  `).run(JSON.stringify(message), searchable(message), message.key, Date.now(), revision);
  return Boolean(updated.changes);
}

export async function reviewLocalMessage(store: Store, input: HubReview): Promise<HubMessage | null> {
  const command = HubReview.parse(input);
  const { key } = command;
  const db = database(store);
  const read = () => {
    const row = db.prepare(`SELECT ${listPayload} AS payload, ${choices} ${timeline}
      WHERE key = ? AND local_id IS NOT NULL AND expires > ?`)
      .get(key, Date.now());
    return row ? localProjection(row) : null;
  };
  if ("area" in command) {
    const target = command.scope === "conversation" ? "conversation" : "key";
    const result = db.prepare(`
      INSERT INTO hub_choices(target, area)
      SELECT ${target}, ? FROM hub_messages WHERE key = ? AND local_id IS NOT NULL AND expires > ? AND ${target} IS NOT NULL
      ON CONFLICT(target) DO UPDATE SET area = excluded.area
    `).run(command.area, key, Date.now());
    return result.changes ? read() : null;
  }
  if ("quiet" in command) {
    // Cover exactly the snapshot the owner saw. A later message can resurface this discussion.
    const latest = discussions(db, { discussionKey: command.discussionKey, limit: 1 }, Date.now()).messages[0];
    if (latest?.key !== key) return null;
    const result = db.prepare(`
      INSERT INTO hub_choices(target, quiet)
      SELECT key, ? FROM hub_messages WHERE key = ? AND local_id IS NOT NULL AND expires > ?
      ON CONFLICT(target) DO UPDATE SET quiet = excluded.quiet
    `).run(Number(command.quiet), key, Date.now());
    return result.changes ? read() : null;
  }
  const { channel } = command;
  const row = db.prepare("SELECT payload, revision FROM hub_messages WHERE key = ? AND local_id IS NOT NULL AND expires > ?")
    .get(key, Date.now());
  if (!row) return null;
  const message = parseMessage(row.payload);
  if (message.chatKind === "email") return null;
  if (message.confirmed && channel === message.channel) return read();
  const corrected: HubMessage = {
    ...message, channel, method: "owner", needsReview: false, confirmed: true,
    reason: channel === message.predictedChannel ? "You confirmed this channel." : "You changed this channel.",
  };
  return saveDecision(db, corrected, Number(row.revision)) ? read() : null;
}

/** Never hold a SQLite transaction while the optional on-device classifier is running. */
export async function classifyPendingMessages(
  store: Store, classify: LocalClassifier, options: { limit?: number; signal?: AbortSignal } = {},
) {
  const db = database(store);
  const limit = Math.min(50, Math.max(1, Math.floor(options.limit ?? 12)));
  const rows = db.prepare(`
    SELECT payload, revision FROM hub_messages
    WHERE pending = 1 AND local_id IS NOT NULL AND expires > ? ORDER BY key DESC LIMIT ?
  `).all(Date.now(), limit);
  let attempted = 0, updated = 0;
  for (const row of rows) {
    if (options.signal?.aborted) break;
    const message = parseMessage(row.payload);
    const kind = message.chatKind as ChatKind;
    attempted++;
    let channel: Channel | null;
    try {
      channel = await classify(message.text, kind);
    } catch {
      if (options.signal?.aborted) break;
      // Mark neither this row nor any later rows processed. Never propagate helper text.
      throw new LocalClassifierUnavailable();
    }
    if (options.signal?.aborted) break;
    if (channel === null) {
      // A refusal applies only to this message. Retain its fallback and keep draining the page.
      db.prepare("UPDATE hub_messages SET pending = 0 WHERE key = ? AND revision = ?").run(message.key, row.revision);
      continue;
    }
    if (!channels.includes(channel)) throw new LocalClassifierUnavailable();
    const reason = channel === "review" ? "The on-device model could not tell." : "Suggested by the on-device model.";
    if (saveDecision(db, {
      ...message, ...prediction(channel, reason, kind), method: "apple", predictedChannel: channel,
    }, Number(row.revision))) updated++;
  }
  return { attempted, updated };
}

const timelineWindow = (query: HubQuery) => query.excludeGmail ? "expires > ? AND source <> 'gmail'" : "expires > ?";

/** Seek through hub_conversation on each requested side. The extra row tells us whether to offer another page. */
function anchoredConversation(db: DatabaseSync, query: HubQuery, now: number, hydrate: Hydrate): HubPage {
  const select = `SELECT ${listPayload} AS payload, ${choices} ${timeline}
    WHERE conversation = ? AND local_id IS NOT NULL AND ${timelineWindow(query)} AND key`;
  const values = [query.conversationKey!, now, query.anchorKey!];
  const anchor = db.prepare(select + " = ?").get(...values);
  if (!anchor) return { messages: [], nextCursor: null, newerCursor: null };
  const count = (query.limit ?? 30) + 1;
  const older = query.direction === "newer" ? [] :
    db.prepare(select + " < ? ORDER BY key DESC LIMIT ?").all(...values, count).reverse();
  const newer = query.direction === "older" ? [] :
    db.prepare(select + " > ? ORDER BY key ASC LIMIT ?").all(...values, count);
  return anchoredPage([...older, anchor, ...newer].map(localProjection), query, hydrate);
}

/** Match full text inside SQLite, and keep email bodies out of the grouping pass. */
function discussions(db: DatabaseSync, query: HubQuery, now: number, hydrate?: Hydrate): HubPage {
  const values: SQLInputValue[] = [query.q ?? null, query.q?.toLowerCase() ?? null, now];
  let scope = "";
  if (query.anchorKey) {
    // No discussion crosses a conversation. Unscoped events are always singletons.
    const target = db.prepare(`SELECT conversation FROM hub_messages WHERE key = ? AND ${timelineWindow(query)}`)
      .get(query.anchorKey, now);
    if (!target) return { messages: [], nextCursor: null, newerCursor: null };
    scope = target.conversation ? " AND conversation = ?" : " AND key = ?";
    values.push(target.conversation ?? query.anchorKey);
  }
  const rows = db.prepare(`
    SELECT ${listPayload} AS payload, ${choices}, CASE WHEN ? IS NOT NULL THEN instr(terms, ?) > 0 END AS matched
    ${timeline} WHERE ${timelineWindow(query)}${scope} ORDER BY key DESC
  `).iterate(...values);
  const messages = Array.from(rows, (row) => {
    const message = localProjection(row);
    if (query.q) message.searchMatch = Boolean(row.matched);
    return message;
  });
  return groupLocalMessages(messages, query, hydrate);
}

function rawPage(db: DatabaseSync, query: HubQuery, now: number): HubPage {
  const conditions = [timelineWindow(query)];
  const values: SQLInputValue[] = [now];
  if (query.status) { conditions.push("status = ?"); values.push(query.status); }
  if (query.q) { conditions.push("instr(terms, ?) > 0"); values.push(query.q.toLowerCase()); }
  const counts = db.prepare(`
    SELECT source, channel, kind, review, ${areaExpression} AS assigned, (? IS NULL OR conversation = ?) AS scoped,
      count(*) AS n, min(key) AS oldest, max(key) AS newest
    ${timeline} WHERE ${conditions.join(" AND ")} GROUP BY source, channel, kind, review, assigned, scoped
  `).all(query.conversationKey ?? null, query.conversationKey ?? null, ...values);
  const channelCounts: Record<string, number> = Object.create(null);
  const sourceCounts: Record<string, number> = Object.create(null);
  const areaCounts: Record<HubArea, number> = { work: 0, research: 0, projects: 0, personal: 0 };
  let total = 0, reviewCount = 0, groupCount = 0, dmCount = 0, emailCount = 0;
  let oldest = "", newest = "";
  for (const row of counts) {
    const n = Number(row.n);
    const channel = String(row.channel), source = String(row.source);
    const sourceMatch = !query.source || source === query.source;
    const areaMatch = !query.area || query.area === row.assigned;
    const intentMatch = !query.channel || channel === query.channel;
    const reviewMatch = query.needsReview === undefined || Boolean(row.review) === query.needsReview;

    // Changing type leaves any pinned conversation. Email also clears both chat intent filters.
    if (areaMatch && (sourceMatch || !hubSourceFitsKind(query.source, row.kind as HubMessage["chatKind"]))) {
      if (row.kind === "email") emailCount += n;
      if (row.kind === "group" && intentMatch && reviewMatch) groupCount += n;
      if (row.kind === "dm" && intentMatch && reviewMatch) dmCount += n;
    }
    if (!sourceMatch || !row.scoped || (query.chatKind && row.kind !== query.chatKind)) continue;
    if (intentMatch && reviewMatch) areaCounts[row.assigned as HubArea] += n;
    if (!areaMatch) continue;
    if (intentMatch && row.review) reviewCount += n;
    if (reviewMatch) channelCounts[channel] = (channelCounts[channel] ?? 0) + n;
    if (!intentMatch || !reviewMatch) continue;
    total += n;
    sourceCounts[source] = (sourceCounts[source] ?? 0) + n;
    if (!oldest || String(row.oldest) < oldest) oldest = String(row.oldest);
    if (String(row.newest) > newest) newest = String(row.newest);
  }
  if (query.source) { conditions.push("source = ?"); values.push(query.source); }
  if (query.conversationKey) { conditions.push("conversation = ?"); values.push(query.conversationKey); }
  if (query.area) { conditions.push(areaExpression + " = ?"); values.push(query.area); }
  if (query.chatKind) { conditions.push("kind = ?"); values.push(query.chatKind); }
  if (query.needsReview !== undefined) { conditions.push("review = ?"); values.push(Number(query.needsReview)); }
  if (query.channel) { conditions.push("channel = ?"); values.push(query.channel); }
  if (query.cursor) { conditions.push("key < ?"); values.push(query.cursor); }
  const limit = query.limit ?? 30;
  const rows = db.prepare(`
    SELECT ${listPayload} AS payload, ${choices} ${timeline} WHERE ${conditions.join(" AND ")} ORDER BY key DESC LIMIT ?
  `).all(...values, limit + 1);
  const messages = rows.slice(0, limit).map(localProjection);
  const timestamp = (key: string) => {
    const at = key && db.prepare("SELECT json_extract(payload,'$.occurredAt') AS at FROM hub_messages WHERE key = ?").get(key)?.at;
    return at ? String(at) : null;
  };
  return {
    messages, nextCursor: rows.length > limit ? messages.at(-1)!.key : null,
    total, reviewCount, channelCounts, sourceCounts, oldestAt: timestamp(oldest), newestAt: timestamp(newest),
    dmCount, groupCount, emailCount, areaCounts,
  };
}

export async function readLocalHub(store: Store, query: HubQuery): Promise<HubPage> {
  const db = database(store);
  pruneLocalMessages(store);
  const localConversation = query.anchorKey && query.conversationKey;
  if (!localConversation) await syncBroker(store, db, Date.now());
  const now = Date.now();
  // Only hydrate paged raw messages and thread details. Keep bodies whole and page at message boundaries.
  const body = db.prepare("SELECT payload FROM hub_messages WHERE key = ? AND local_id IS NOT NULL AND expires > ?");
  const hydrate = (message: HubMessage) => {
    if (query.view || message.source !== "lrz" || message.status !== "local") return message;
    const row = body.get(message.key, now);
    return row && { ...message, text: parseMessage(row.payload).text };
  };
  if (localConversation) {
    return { ...anchoredConversation(db, query, now, hydrate), windowDays: WINDOW_DAYS };
  }
  const page = query.view || query.discussionKey ? discussions(db, query, now, hydrate) : rawPage(db, query, now);
  if (query.anchorKey) return { ...page, windowDays: WINDOW_DAYS };
  const scope = query.conversationKey ? lookupConversation(db, query.conversationKey, now) : undefined;
  const pinned = db.prepare("SELECT conversation FROM hub_pins ORDER BY at DESC").all().flatMap((row) =>
    lookupConversation(db, String(row.conversation), now) ?? []);

  const messages: HubMessage[] = [];
  let budget = pageTextBudget;
  for (const item of page.messages) {
    const message = hydrate(item);
    if (!message) continue;
    if (messages.length && message.text.length > budget) {
      page.nextCursor = messages.at(-1)!.key;
      break;
    }
    messages.push(message);
    budget -= message.text.length;
  }
  return {
    ...page, messages, channels, areas: hubAreas, windowDays: WINDOW_DAYS, pinned, ...(scope && { scope }),
  };
}
