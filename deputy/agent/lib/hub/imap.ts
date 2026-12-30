import { z } from "zod";

import { eventKey } from "../broker/envelope";
import { sha256 } from "../crypto";
import type { HubMessage } from "./contracts";

const identifier = z.string().trim().min(1).max(2_048);
const header = z.string().nullish();
const Row = z.strictObject({
  id: identifier, threadId: identifier.nullish(), occurredAt: z.iso.datetime({ offset: true }),
  from: header, subject: header, text: z.string().nullish(), truncated: z.boolean().optional(),
});
export type LocalImapMail = z.input<typeof Row>;
const bodyLimit = 64_000;
const clip = (value: string, limit: number) => value.slice(0, limit).replace(/[\uD800-\uDBFF]$/, "");

export function localImapId(id: string) {
  const parsed = identifier.safeParse(id);
  if (!parsed.success) throw new Error("Invalid local IMAP message.");
  return eventKey({ source: "lrz", id: parsed.data });
}

/** Only a bounded plain-text projection enters the local index. Provider IDs never leave this function. */
export function projectLocalImapMail(input: LocalImapMail, now: number): Omit<HubMessage, "key"> {
  const result = Row.safeParse(input);
  if (!result.success || !Number.isFinite(Date.parse(result.data.occurredAt)) ||
      Date.parse(result.data.occurredAt) > now + 5 * 60_000) {
    throw new Error("Invalid local IMAP message.");
  }
  const { id, threadId, occurredAt, from, subject, text, truncated } = result.data;
  const conversationKey = sha256(JSON.stringify(["lrz", threadId ?? id]));
  const body = text?.trim() ? text : "(No plain text)";
  return {
    source: "lrz", type: "email.received", occurredAt: new Date(occurredAt).toISOString(),
    receivedAt: new Date(now).toISOString(), network: "IMAP", account: null,
    conversationKey, chatId: null, chatKind: "email", chatName: clip(subject?.trim() || "(No subject)", 512),
    sender: clip(from?.trim() || "(Unknown sender)", 320), senderId: null,
    text: clip(body, bodyLimit), truncated: Boolean(truncated) || body.length > bodyLimit,
    channel: "lrz", delivery: "local", status: "local", method: null, needsReview: false, confirmed: false,
    reason: null, predictedChannel: null, itemId: null, sessionId: null,
  };
}
