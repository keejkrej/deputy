import { z } from "zod";

import { DEDUPE_TTL_SECONDS, DEFERRED_PREFIX, INBOX_PREFIX, type DeferredEvent, type InboxEntry } from "../broker/broker";
import { eventKey as envelopeKey, type Envelope } from "../broker/envelope";
import { sha256 } from "../crypto";
import { getItem } from "../items";
import type { Store } from "../store";
import { isChat } from "./classifier";
import { cursorPattern, hostedKey, type HubMessage, type HubQuery, type HubStatus } from "./contracts";

export function searchable(message: HubMessage) {
  return [message.source, message.type, message.channel, message.network, message.chatName, message.chatId,
    message.account, message.sender, message.senderId, message.text].join("\n").toLowerCase();
}

export function projectMessage(
  key: string, entry: InboxEntry, event: Envelope | undefined, status: HubStatus, sessionId: string | null,
): HubMessage {
  const { source, type, delivery, trigger, at } = entry;
  const channel = delivery === "digest" ? "digest" : trigger ?? "unrouted";
  const field = (name: string) => {
    const value = event?.data[name];
    return typeof value === "string" && value.trim() ? value.slice(0, 1_000) : null;
  };
  const kind = field("chat_kind");
  const mail = source === "gmail";
  const chatId = field(mail ? "thread_id" : "chat_id");
  const account = field("account");
  const network = source === "whatsapp" ? "WhatsApp" : field("network");
  const conversationKey = chatId && (kind === "dm" || kind === "group")
    ? sha256(JSON.stringify([source, network, field("account_id") ?? account, chatId])) : null;
  const inferred = event?.triage?.channel === channel ? event.triage : null;
  return {
    key, source, type, receivedAt: at, occurredAt: event?.occurredAt ?? at,
    network, account, conversationKey, chatId,
    chatKind: mail ? "email" : kind === "dm" || kind === "group" ? kind : "event",
    chatName: field("chat_name") ?? event?.subject ?? entry.subject ?? field("chat_id") ?? type,
    sender: (mail ? field("from") : null) ?? event?.actor ?? field("sender_id"),
    senderId: field("sender_id"),
    text: event?.text ?? (mail ? field("snippet") : null) ?? "",
    method: inferred ? "rules" : entry.trigger ? "yaml" : null,
    reason: inferred?.reason ?? (entry.trigger ? "Matched the " + entry.trigger + " routing rule." : null),
    needsReview: inferred?.needsReview ?? false, predictedChannel: event && isChat(event) ? channel : null, confirmed: false,
    channel, delivery, status, itemId: entry.itemId ?? null, sessionId,
  };
}

// The UI encodes an opaque session as one URL segment. Reject traversal, control
// characters and malformed Unicode without losing the underlying receipt.
const session = z.string().max(1_024).refine((value) =>
  value.trim() && !/[\p{Cc}\p{Cs}]/u.test(value) && !/(^|[\\/])\.{1,2}([\\/]|$)/.test(value));
const receipt = z.object({
  at: z.iso.datetime({ precision: 3 }), source: z.string(), type: z.string().min(1).max(128), id: z.string(),
  subject: z.string().optional(), trigger: z.string().regex(/^[a-z0-9][a-z0-9-]*$/).nullable(),
  delivery: z.enum(["immediate", "batch", "digest", "dropped", "deferred"]),
  itemId: z.string().regex(/^itm_[0-9a-f]{16}$/).optional().catch(undefined),
  sessionId: session.optional().catch(undefined),
});

/** Never infer a provider thread from a subject, sender, or clipped identifier. */
function hostedConversation(event: Envelope | undefined) {
  if (!event) return null;
  const { source, type, data } = event;
  const mail = source === "gmail" && type === "message.labeled";
  if (!mail && !isChat(event)) return null;
  const scope = [
    source, mail ? "Gmail" : source === "whatsapp" ? "WhatsApp" : data.network,
    data.account_id ?? data.account, mail ? "email" : data.chat_kind, mail ? data.thread_id : data.chat_id,
  ];
  return scope.every((part) => typeof part === "string" && part.trim() && part.length <= 1_000)
    ? sha256(JSON.stringify(["hosted", ...scope])) : null;
}

export async function readMessage(
  store: Store, path: string, query: HubQuery, hosted?: { now: number },
): Promise<HubMessage | null> {
  const key = path.slice(INBOX_PREFIX.length);
  // The key carries the original source + id hash, even for old rows with truncated ids.
  const eventKey = cursorPattern.exec(key)?.[1];
  if (!eventKey || !path.startsWith(INBOX_PREFIX) || (hosted && !hostedKey.safeParse("hosted-" + key).success)) return null;
  const raw = (await store.get<InboxEntry>(path))?.value;
  const entry = hosted ? receipt.safeParse(raw).data : raw;
  if (!entry || (query.excludeGmail && entry.source === "gmail") || (query.source && query.source !== entry.source)) return null;
  const { delivery, trigger } = entry;
  if (hosted && (entry.source !== eventKey.slice(0, -25) ||
      key !== entry.at.replace(/[:.]/g, "") + "-" + eventKey ||
      Date.parse(entry.at) + DEDUPE_TTL_SECONDS * 1_000 <= hosted.now ||
      (entry.id.length <= 200 && envelopeKey(entry) !== eventKey))) return null;
  const channel = delivery === "digest" ? "digest" : trigger ?? "unrouted";
  if (query.channel && query.channel !== channel) return null;

  // Older inbox rows have no delivery receipts. Only report an active queue or a known
  // session, never infer delivery just because there is no queue entry left.
  const linked = entry.itemId && !entry.sessionId ? (await getItem(store, entry.itemId))?.sessionId : undefined;
  const sessionId = entry.sessionId ?? (hosted && linked !== undefined ? session.safeParse(linked).data : linked) ?? null;
  let status: HubStatus = sessionId ? "delivered" : delivery === "dropped" ? "dropped" : "unknown";
  let event: Envelope | undefined;
  if (!sessionId && delivery === "deferred") {
    event = (await store.get<DeferredEvent>(DEFERRED_PREFIX + eventKey))?.value.event;
    if (event) status = "deferred";
  } else if (!sessionId && (delivery === "batch" || delivery === "digest")) {
    const queue = delivery === "batch" ? `queue/batch/${trigger}/` : "queue/digest/";
    event = (await store.get<{ event: Envelope }>(queue + eventKey))?.value.event;
    if (event) status = "queued";
  }
  if (query.status && query.status !== status) return null;
  event ??= (await store.get<Envelope>("events/" + eventKey))?.value;
  if (hosted && event && (event.receivedAt !== entry.at || event.type !== entry.type || envelopeKey(event) !== eventKey)) return null;
  const message = projectMessage(key, entry, event, status, sessionId);
  if (hosted) {
    message.key = "hosted-" + key;
    message.conversationKey = hostedConversation(event);
  }
  if (query.q && !searchable(message).includes(query.q.toLowerCase())) return null;
  if (query.needsReview !== undefined && message.needsReview !== query.needsReview) return null;
  if (query.chatKind && message.chatKind !== query.chatKind) return null;
  if (query.conversationKey && message.conversationKey !== query.conversationKey) return null;
  return message;
}
