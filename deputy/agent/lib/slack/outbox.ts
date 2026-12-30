import type { DatabaseSync, StatementSync } from "node:sqlite";

import { publicBaseUrl } from "../config";
import { DIGEST_KEY, type Digest } from "../digest";
import { closedTtl, type Item } from "../items";
import type { Store } from "../store";
import { slackConfig } from "./config";
import { deliver } from "./delivery";

type Notice = Item | Digest;
const ttl = (notice: Notice) => "status" in notice ? closedTtl(notice) : undefined;

function itemPath(item: Item): string {
  // Only open items have rows on the dashboard. Health checks don't create chat sessions.
  if (!closedTtl(item)) return `/dashboard#${encodeURIComponent(item.id)}`;
  if (item.sessionId) return `/s/${encodeURIComponent(item.sessionId)}`;
  if (item.trigger === "machine-health") return "/dashboard#t3";
  if (item.trigger === "google-health") return "/dashboard#google";
  return "/dashboard";
}

/** No titles, notes, arbitrary URLs or model-written content ever cross the Slack boundary. */
function message(notice: Notice): string {
  const base = publicBaseUrl();
  if (!("status" in notice)) {
    return `Your Deputy digest is ready. ${notice.events} events, ${notice.openItems} open items. <${base}/s/${encodeURIComponent(notice.sessionId)}|Read digest>`;
  }
  const label = {
    received: "A priority item arrived.",
    dispatched: "Work has started.",
    waiting_owner: "An item needs your input.",
    stuck: "An item is stuck.",
    done: "An item is complete.",
    dropped: "An item was dropped.",
  }[notice.status];
  return `Deputy · ${label} <${base}${itemPath(notice)}|Open Deputy>`;
}

async function postToOwner(notice: Notice, id: string, send: typeof fetch) {
  const config = slackConfig();
  if (!config?.botToken || config.target !== notice.slack?.target) throw new Error("Missing Slack destination");
  const { callSlackApi } = await import("eve/channels/slack");
  const api = {
    fetch: ((input, init) => send(input, { ...init, redirect: "error", signal: AbortSignal.timeout(5_000) })) as typeof fetch,
  };
  const credentials = { botToken: config.botToken, api };
  const auth = await callSlackApi({ ...credentials, operation: "auth.test", body: {} });
  if (!auth.ok || auth.team_id !== config.team || !auth.bot_id) throw new Error("Slack bot workspace mismatch");
  const response = await callSlackApi({
    ...credentials,
    operation: "chat.postMessage",
    body: {
      channel: config.owner,
      text: message(notice),
      client_msg_id: id,
      unfurl_links: false,
      unfurl_media: false,
    },
  });
  if (!response.ok) throw new Error("Slack notification failed");
}

/** The existing ledger is the outbox. The index includes old pending rows and newly
 * committed notices even when a producer crashes before a workflow can be started. */
const PENDING = `(key GLOB 'items/*' OR key = '${DIGEST_KEY}') AND json_extract(value, '$.slack.state') = 'pending'`;
const TARGET = "json_extract(value, '$.slack.target')";
const DUE = "json_extract(value, '$.slack.dueAt')";
const indexed = new WeakMap<DatabaseSync, StatementSync>();

export interface NoticeRef {
  readonly key: string;
  readonly id: string;
}

export async function nextSlackNotice(store: Store, now = Date.now()): Promise<NoticeRef | undefined> {
  const config = slackConfig();
  if (!config?.botToken) return;
  if (store.sqlite) {
    let select = indexed.get(store.sqlite);
    if (!select) {
      store.sqlite.exec(`CREATE INDEX IF NOT EXISTS slack_outbox ON records(${TARGET}, ${DUE}, key) WHERE ${PENDING}`);
      select = store.sqlite.prepare(`
        SELECT key, json_extract(value, '$.slack.id') AS id FROM records
        WHERE ${PENDING} AND ${TARGET} = ? AND ${DUE} <= ? AND (expires IS NULL OR expires > ?)
        ORDER BY ${DUE}, key LIMIT 1`);
      indexed.set(store.sqlite, select);
    }
    const row = select.get(config.target, now, now);
    return row && { key: String(row.key), id: String(row.id) };
  }
  let next: { ref: NoticeRef; due: number } | undefined;
  for (const key of [DIGEST_KEY, ...await store.list("items/")]) {
    const job = (await store.get<Notice>(key))?.value.slack;
    if (!job || job.state !== "pending" || job.target !== config.target || job.dueAt > now) continue;
    if (!next || job.dueAt < next.due) next = { ref: { key, id: job.id }, due: job.dueAt };
  }
  return next?.ref;
}

export async function attemptSlackNotice(store: Store, { key, id }: NoticeRef, now = Date.now(), send: typeof fetch = fetch) {
  const config = slackConfig();
  const stopped = { state: "skipped" as const, retryAt: null };
  if (!config?.botToken || (key !== DIGEST_KEY && !key.startsWith("items/"))) return stopped;
  const record = await store.get<Notice>(key);
  const job = record?.value.slack;
  if (!record || !job || job.id !== id || job.target !== config.target || job.state !== "pending") return stopped;
  const state = await deliver(store, key, record, now, (clientId) => postToOwner(record.value, clientId, send), ttl);
  // A replay can land inside the original send's lease. Wait for that lease or the
  // retry deadline only while this exact notice remains pending for this destination.
  const current = (await store.get<Notice>(key))?.value.slack;
  const retryAt = current?.id === id && current.target === config.target && current.state === "pending" ? current.dueAt : null;
  return { state, retryAt };
}

/** Compatibility path for file/Blob and Workflow versions without durable rate limits. */
export async function drainSlackOutbox(store: Store, now = Date.now(), send: typeof fetch = fetch) {
  const notice = await nextSlackNotice(store, now);
  return notice ? (await attemptSlackNotice(store, notice, now, send)).state : "skipped";
}
