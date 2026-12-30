import { publicBaseUrl } from "../config";
import { DIGEST_KEY, type Digest } from "../digest";
import { closedTtl, type Item } from "../items";
import type { Store, StoredRecord } from "../store";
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

/** One direct message per tick. The item itself contains the durable intent and delivery receipt. */
export async function drainSlackOutbox(store: Store, now = Date.now(), send: typeof fetch = fetch) {
  const config = slackConfig();
  if (!config?.botToken) return "skipped";
  let next: { key: string; record: StoredRecord<Notice>; due: number } | undefined;
  for (const key of [DIGEST_KEY, ...await store.list("items/")]) {
    const record = await store.get<Notice>(key);
    const job = record?.value.slack;
    if (!record || !job || job.state !== "pending" || job.target !== config.target || job.dueAt > now) continue;
    if (!next || job.dueAt < next.due) next = { key, record, due: job.dueAt };
  }
  if (!next) return "skipped";
  const { key, record } = next;
  return deliver(store, key, record, now, (id) => postToOwner(record.value, id, send), ttl);
}
