import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

import { createDeputyReviewer, maskReviewText, type ReviewExchange, type ReviewResult } from "../deputy-model";
import { getEnabledModel, type EnabledModel } from "../model-settings";
import { pinnedMirrorOwner } from "../owner-scope";
import type { Store } from "../store";
import type { HubMessage } from "./contracts";
import { reviewExchanges, substantive } from "./live-review-eligibility";
import { mirrorExpires, pruneMirror, readMirrorSince } from "./mirror";
import { MIRROR_MAX_MESSAGES } from "./mirror-wire";

const minute = 60_000;
const quietWindow = 15 * minute;
const maxAttempts = 3;

function transaction<T>(db: DatabaseSync, run: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = run();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
  }
}

// The message key prevents a repeated charge. Keep sender and source text out of the queue.
function maintain(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS hub_review_control (
      owner TEXT PRIMARY KEY, activation INTEGER NOT NULL, revision TEXT NOT NULL, alert TEXT,
      inserted INTEGER NOT NULL DEFAULT 0, sequence INTEGER NOT NULL DEFAULT 0, next_call INTEGER NOT NULL DEFAULT 0
    ) STRICT;
    CREATE TABLE IF NOT EXISTS hub_reviews (
      owner TEXT NOT NULL, key TEXT NOT NULL, arrived INTEGER NOT NULL, expires INTEGER NOT NULL,
      conversation TEXT NOT NULL, substantive INTEGER NOT NULL,
      state TEXT NOT NULL DEFAULT 'pending', attempts INTEGER NOT NULL DEFAULT 0, retry_at INTEGER NOT NULL DEFAULT 0,
      claim TEXT, started INTEGER, summary TEXT, intent TEXT, PRIMARY KEY(owner, key)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS hub_reviews_pending ON hub_reviews(owner, state, arrived);
    CREATE INDEX IF NOT EXISTS hub_reviews_expiry ON hub_reviews(expires);
  `);
  db.prepare("DELETE FROM hub_reviews WHERE expires <= ?").run(Date.now());
  // A crash cannot tell us whether the provider accepted a request. Never recycle a stale claim.
  db.prepare("UPDATE hub_reviews SET state = 'uncertain' WHERE state = 'reviewing' AND started <= ?")
    .run(Date.now() - 2 * minute);
}

function collect(store: Store, db: DatabaseSync, owner: string, model: EnabledModel | null) {
  const prior = db.prepare("SELECT * FROM hub_review_control WHERE owner = ?").get(owner);
  if (!model || prior?.activation !== model.enabledAt) {
    db.prepare("DELETE FROM hub_reviews WHERE owner = ? AND state IN ('pending', 'rate_limit')").run(owner);
    db.prepare("DELETE FROM hub_review_control WHERE owner = ?").run(owner);
    if (!model) return;
    db.prepare("INSERT INTO hub_review_control(owner, activation, revision) VALUES (?, ?, ?)")
      .run(owner, model.enabledAt, model.revision);
  } else if (prior.revision !== model.revision) {
    // Explicit re-selection can resume confirmed rejections within an uninterrupted activation.
    db.prepare("UPDATE hub_review_control SET revision = ?, alert = NULL WHERE owner = ?").run(model.revision, owner);
  } else if (prior.alert) return;

  const cursor = prior?.activation === model.enabledAt ?
    { insertedAt: Number(prior.inserted), sequence: Number(prior.sequence) } : null;
  const page = readMirrorSince(store, owner, model.enabledAt, cursor, MIRROR_MAX_MESSAGES, "whatsapp");
  if (page.next) {
    const add = db.prepare(`
      INSERT OR IGNORE INTO hub_reviews(owner, key, arrived, expires, conversation, substantive) VALUES (?, ?, ?, ?, ?, ?)
    `);
    for (const [i, row] of page.rows.entries()) {
      if (row.conversationKey && Date.parse(row.occurredAt) > model.enabledAt) {
        add.run(owner, row.key, page.arrivals![i], mirrorExpires(row), row.conversationKey, Number(!!substantive(row)));
      }
    }
    db.prepare("UPDATE hub_review_control SET inserted = ?, sequence = ? WHERE owner = ?")
      .run(page.next.insertedAt, page.next.sequence, owner);
  }
  // Drain a backlog in bounded pages before deciding that a discussion has gone quiet.
  if (page.rows.length === MIRROR_MAX_MESSAGES || Number(prior?.next_call) > Date.now()) return;
  // Limit conversations, never fragments. Include all pending replies in the selected
  // chats so the per-discussion quiet check can see activity beyond the oldest rows.
  return db.prepare(`
    WITH waiting AS (
      SELECT key, conversation, arrived, attempts, retry_at FROM hub_reviews
      WHERE owner = ? AND state IN ('pending', 'rate_limit')
    )
    SELECT * FROM waiting WHERE conversation IN (
      SELECT conversation FROM waiting GROUP BY conversation
      HAVING MIN(MAX(arrived + ?, retry_at)) <= ?
      ORDER BY MIN(MAX(arrived + ?, retry_at)), conversation LIMIT 8
    ) ORDER BY arrived, key
  `).all(owner, quietWindow, Date.now(), quietWindow);
}

function exchange(members: HubMessage[], area: HubMessage["area"]): ReviewExchange {
  const speakers = new Map<string, string>();
  return {
    source: "whatsapp", chatKind: members[0].chatKind, area,
    messages: members.map((row) => {
      const sender = speakers.get(row.senderId!) ?? "Speaker " + (speakers.size + 1);
      speakers.set(row.senderId!, sender);
      return { sender, text: maskReviewText(row.text.slice(0, 2_000)), ...(row.mentionsOwner && { mentionsOwner: true }) };
    }),
  };
}

interface Claim {
  id: string;
  input: ReviewExchange;
  attempts: number;
  expires: number;
}

function claimExchange(db: DatabaseSync, owner: string, model: EnabledModel, groups: Awaited<ReturnType<typeof reviewExchanges>>,
  pending: Map<string, { arrived: number; attempts: number; retryAt: number }>): Claim | undefined {
  const now = Date.now();
  const skip = db.prepare("DELETE FROM hub_reviews WHERE owner = ? AND key = ? AND state IN ('pending', 'rate_limit')");
  const defer = db.prepare("UPDATE hub_reviews SET retry_at = ? WHERE owner = ? AND key = ? AND retry_at < ?");
  const ready = [];
  for (const group of groups) {
    const members = group.eligible;
    let latest = 0, retryAt = 0;
    for (const row of members.length ? members : group.members) {
      const info = pending.get(row.key)!;
      latest = Math.max(latest, info.arrived);
      retryAt = Math.max(retryAt, info.retryAt);
    }
    const due = Math.max(latest + quietWindow, retryAt);
    if (due > now) {
      // Move only this discussion's stale candidates behind other ready chats. Without
      // this, the same busy conversations could occupy every slot on every sweep.
      for (const row of group.members) {
        const { arrived, retryAt } = pending.get(row.key)!;
        if (arrived + quietWindow <= now && retryAt <= now) defer.run(due, owner, row.key, due);
      }
      continue;
    }
    if (group.quiet || !members.length) {
      for (const row of group.members) skip.run(owner, row.key);
      continue;
    }
    const included = new Set(members);
    for (const row of group.members) if (!included.has(row)) skip.run(owner, row.key);
    ready.push({ group, members, latest });
  }
  for (const { group, members } of ready.sort((a, b) => a.latest - b.latest)) {
    const batch = members.slice(0, 12);
    const expires = Math.min(...batch.map(mirrorExpires));
    if (expires <= now) continue;
    const reserved = db.prepare(`
      UPDATE hub_review_control SET next_call = ?
      WHERE owner = ? AND revision = ? AND alert IS NULL AND next_call <= ?
    `).run(now + minute, owner, model.revision, now);
    if (!reserved.changes) return;
    const id = randomUUID();
    const claim = db.prepare(`
      UPDATE hub_reviews SET state = 'reviewing', started = ?, claim = ?, expires = ?
      WHERE owner = ? AND key = ? AND state IN ('pending', 'rate_limit') AND expires > ?
    `);
    for (const row of batch) {
      if (!claim.run(now, id, expires, owner, row.key, now).changes) throw new Error("Review state changed");
    }
    const attempts = 1 + Math.max(...batch.map((row) => pending.get(row.key)!.attempts));
    const area = batch.find((row) => row.key === group.areaKey)?.area ?? batch[0].area;
    return { id, expires, attempts, input: exchange(batch, area) };
  }
}

function settle(db: DatabaseSync, owner: string, model: EnabledModel, claim: Claim, result: ReviewResult) {
  const now = Date.now();
  let state = "uncertain", retryAt = 0;
  if (result.ok) state = "reviewed";
  else if (result.reason === "quota" || result.reason === "auth" || result.reason === "model") {
    const paused = db.prepare("UPDATE hub_review_control SET alert = ? WHERE owner = ? AND revision = ?")
      .run(result.reason, owner, model.revision);
    state = paused.changes ? "pending" : "failed";
  } else if (result.reason === "rate_limit") {
    retryAt = Math.min(claim.expires, now + Math.max(result.retryAfterMs ?? 0, minute * 2 ** (claim.attempts - 1)));
    const limited = db.prepare("UPDATE hub_review_control SET next_call = ? WHERE owner = ? AND revision = ?")
      .run(retryAt, owner, model.revision);
    state = limited.changes && claim.attempts < maxAttempts && retryAt < claim.expires ? "rate_limit" : "failed";
  } else if (result.reason === "invalid_response" || result.reason === "unconfigured") state = "failed";
  const attempts = state === "rate_limit" ? claim.attempts : 0;
  db.prepare(`
    UPDATE hub_reviews SET state = ?, attempts = ?, retry_at = ?, summary = ?, intent = ?
    WHERE owner = ? AND claim = ? AND state = 'reviewing' AND expires > ?
  `).run(state, attempts, retryAt, result.ok ? result.summary : null, result.ok ? result.intent : null, owner, claim.id, now);
}

/** One bounded, private review per tick. No broker, Eve session, T3 thread or external reply. */
export async function runLiveReviews(store: Store) {
  const db = store.sqlite;
  if (!db || process.env.NODE_ENV !== "production") return;
  transaction(db, () => {
    pruneMirror(store);
    maintain(db);
  });
  const owner = pinnedMirrorOwner();
  if (!owner) return;
  const model = await getEnabledModel(store);
  if (pinnedMirrorOwner() !== owner) return;
  // If the mirror, owner choices or another worker changed while staging, regroup next tick.
  const snapshot = db.prepare("SELECT data_version, total_changes() AS writes FROM pragma_data_version");
  const { rows, before } = transaction(db, () => ({ rows: collect(store, db, owner, model), before: snapshot.get()! }));
  if (!model || !rows?.length) return;
  const pending = new Map(rows.map((row) => [String(row.key), {
    arrived: Number(row.arrived), attempts: Number(row.attempts), retryAt: Number(row.retry_at),
  }]));
  const groups = await reviewExchanges(store, owner, pending, model.enabledAt);
  const current = await getEnabledModel(store);
  if (current?.revision !== model.revision || pinnedMirrorOwner() !== owner) return;
  const claim = transaction(db, () => {
    const after = snapshot.get()!;
    if (after.data_version !== before.data_version || after.writes !== before.writes) return;
    return claimExchange(db, owner, model, groups, pending);
  });
  if (!claim || claim.expires <= Date.now()) return;

  let result: ReviewResult;
  try {
    result = await createDeputyReviewer(store, model)(claim.input, AbortSignal.timeout(Math.min(20_000, claim.expires - Date.now())));
  } catch {
    result = { ok: false, reason: "unavailable" };
  }
  transaction(db, () => settle(db, owner, model, claim, result));
}
