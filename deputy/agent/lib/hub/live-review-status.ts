import type { Store } from "../store";

export type ReviewAlert = "quota" | "auth" | "model";
export interface LiveReview {
  state: "pending" | "reviewing" | "reviewed" | "rate_limit" | ReviewAlert | "uncertain" | "failed";
  summary?: string;
  intent?: "request" | "plan" | "update" | "social" | "unclear";
  retryAt?: number;
}

type ReviewStore = Pick<Store, "sqlite">;

// Dashboard reads work even before the first tick. Neither creates nor enqueues work.
function initialized(store: ReviewStore, owner?: string) {
  const db = store.sqlite;
  if (!db || !owner || !/^[a-f0-9]{64}$/.test(owner)) return;
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'hub_review_control'").get()) return db;
}

export function readLiveReviewAlert(store: ReviewStore, owner: string | undefined, revision: string): ReviewAlert | null {
  const db = initialized(store, owner);
  if (!db || !owner) return null;
  const alert = db.prepare("SELECT alert FROM hub_review_control WHERE owner = ? AND revision = ?").get(owner, revision)?.alert;
  return alert === "quota" || alert === "auth" || alert === "model" ? alert : null;
}

/** Restrict conversation lookups to work queued in the current activation. */
export function pendingReviewKeys(store: ReviewStore, owner: string, enabledAt: number) {
  const keys = new Set<string>();
  const db = initialized(store, owner);
  if (!db) return keys;
  for (const row of db.prepare(`
    SELECT key FROM hub_reviews JOIN hub_review_control USING (owner)
    WHERE owner = ? AND state IN ('pending', 'rate_limit') AND expires > ?
      AND activation = ? AND arrived > activation
  `).iterate(owner, Date.now(), enabledAt)) keys.add(String(row.key));
  return keys;
}

/** A claim can cover several messages. Old results survive disabling the model. */
export function readLiveReviewCounts(store: ReviewStore, owner: string) {
  const counts = { reviewed: 0, reviewing: 0, failed: 0, uncertain: 0 };
  const db = initialized(store, owner);
  if (!db) return counts;
  for (const row of db.prepare(`
    SELECT state, count(DISTINCT claim) AS batches FROM hub_reviews
    WHERE owner = ? AND expires > ? AND state IN ('reviewed','reviewing','failed','uncertain') GROUP BY state
  `).iterate(owner, Date.now())) {
    const state = row.state;
    if (state === "reviewed" || state === "reviewing" || state === "failed" || state === "uncertain") {
      counts[state] = Number(row.batches);
    }
  }
  return counts;
}

export function readLiveReviews(store: ReviewStore, owner: string) {
  const reviews = new Map<string, LiveReview>();
  const db = initialized(store, owner);
  if (!db) return reviews;
  for (const row of db.prepare(`
    SELECT key, state, summary, intent, retry_at, alert
    FROM hub_reviews LEFT JOIN hub_review_control USING (owner)
    WHERE owner = ? AND expires > ? AND state != 'superseded' AND (state != 'pending' OR substantive = 1)
  `).iterate(owner, Date.now())) {
    const blocked = (row.state === "pending" || row.state === "rate_limit") && row.alert;
    const state = (blocked || row.state) as LiveReview["state"];
    reviews.set(String(row.key), {
      state,
      ...(state === "reviewed" && { summary: String(row.summary), intent: row.intent as LiveReview["intent"] }),
      ...(state === "rate_limit" && { retryAt: Number(row.retry_at) }),
    });
  }
  return reviews;
}
