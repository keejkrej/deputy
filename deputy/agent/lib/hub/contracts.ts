import { z } from "zod";

import type { InboxEntry } from "../broker/broker";
import { SOURCE_PATTERN } from "../broker/envelope";
import { channels, type ChatKind } from "./classifier";
import type { LiveReview } from "./live-review-status";
import { hubAreas, mirrorKeyPattern, storedArea } from "./mirror-wire";

const Status = z.enum(["local", "imported", "queued", "delivered", "deferred", "dropped", "unknown"]);
export type HubStatus = z.infer<typeof Status>;
export { hubAreas };
const Area = storedArea;
export type HubArea = z.infer<typeof Area>;

// Suffix of an inbox key, e.g. 2026-12-17T100000000Z-whatsapp-<24 hex>.
export const cursorPattern = /^\d{4}-\d{2}-\d{2}T\d{9}Z-([a-z0-9][a-z0-9_-]{0,63}-[a-f0-9]{24})$/;
const conversation = z.string().regex(/^[a-f0-9]{64}$/);
export const HubPin = z.strictObject({ conversationKey: conversation, pinned: z.boolean() });
export type HubPin = z.infer<typeof HubPin>;
const messageKey = z.string().regex(cursorPattern);
export const HubReview = z.union([
  z.strictObject({ key: messageKey, channel: z.enum(channels) }),
  z.strictObject({ key: messageKey, area: Area, scope: z.enum(["message", "conversation"]) }),
  z.strictObject({ key: messageKey, discussionKey: messageKey, quiet: z.boolean() }),
]);
export type HubReview = z.infer<typeof HubReview>;
const queryBoolean = z.union([z.boolean(), z.enum(["true", "false"]).transform((s) => s === "true")]);
const query = z.object({
  cursor: messageKey.optional(),
  anchorKey: messageKey.optional(),
  direction: z.enum(["older", "newer"]).optional(),
  limit: z.union([z.number(), z.string().regex(/^[1-9]\d?$/).transform(Number)]).pipe(z.int().min(1).max(50)).optional(),
  source: z.string().regex(SOURCE_PATTERN).optional(),
  excludeGmail: queryBoolean.optional(),
  channel: z.string().max(256).regex(/^[a-z0-9][a-z0-9-]*$/).optional(),
  status: Status.optional(),
  needsReview: queryBoolean.optional(),
  conversationKey: conversation.optional(),
  chatKind: z.enum(["dm", "group", "email"]).optional(),
  area: Area.optional(),
  view: z.literal("discussions").optional(),
  discussionKey: messageKey.optional(),
  visibility: z.enum(["main", "quiet", "all"]).optional(),
  q: z.string().trim().max(200).optional(),
}).strict().refine((query) => !query.visibility || query.view === "discussions")
  .refine((query) => {
    if (query.anchorKey) {
      return query.excludeGmail === true && Boolean(query.discussionKey) !== Boolean(query.conversationKey) &&
        Object.keys(query).every((key) =>
          ["discussionKey", "conversationKey", "anchorKey", "direction", "limit", "excludeGmail"].includes(key));
    }
    return !query.direction && (!query.discussionKey ||
      Object.keys(query).every((key) => ["discussionKey", "cursor", "limit", "excludeGmail"].includes(key)));
  });
export const HubQuery = query.refine(({ status }) => status !== "imported");
export type HubQuery = z.infer<typeof HubQuery>;

// Owner presentation keys cannot address a local import, even for an identical provider event.
export const hostedKey = z.string().max(128).refine((value) => {
  const suffix = value.startsWith("hosted-") && cursorPattern.exec(value.slice(7))?.[1];
  return Boolean(suffix && suffix.slice(0, -25) !== "lrz");
});
export const HostedHubQuery = HubQuery.safeExtend({
  cursor: hostedKey.optional(),
  anchorKey: hostedKey.optional(),
  discussionKey: hostedKey.optional(),
  source: z.string().regex(SOURCE_PATTERN).refine((name) => name !== "lrz").optional(),
  status: Status.exclude(["local", "imported"]).optional(),
  conversationKey: z.never().optional(),
});
export type HostedHubQuery = z.infer<typeof HostedHubQuery>;
export const HostedHubReview = z.union([
  z.strictObject({ key: hostedKey, area: Area, scope: z.literal("message") }),
  z.strictObject({ key: hostedKey, discussionKey: hostedKey, quiet: z.boolean() }),
]);
export type HostedHubReview = z.infer<typeof HostedHubReview>;

// Only the owner route can combine explicitly synced imports and broker receipts.
// The server supplies the owner scope separately from these strict request bodies.
export const hostedImportKey = z.string().regex(mirrorKeyPattern);
const ownerHubKey = z.union([hostedKey, hostedImportKey]);
const importSource = (key: string) => mirrorKeyPattern.exec(key)?.[1].slice(0, -25);
export const OwnerHubQuery = query.safeExtend({
  cursor: ownerHubKey.optional(),
  anchorKey: ownerHubKey.optional(),
  discussionKey: ownerHubKey.optional(),
  status: Status.exclude(["local"]).optional(),
}).refine(({ conversationKey, anchorKey, discussionKey, cursor }) => {
  if (conversationKey) return Boolean(anchorKey && importSource(anchorKey));
  const boundary = anchorKey ?? cursor;
  return !discussionKey || !boundary || importSource(discussionKey) === importSource(boundary);
});
export type OwnerHubQuery = z.infer<typeof OwnerHubQuery>;
export const OwnerHubReview = z.union([
  HostedHubReview,
  z.strictObject({ key: hostedImportKey, area: Area, scope: z.literal("message") }),
  z.strictObject({ key: hostedImportKey.refine((key) => importSource(key) === "whatsapp"), channel: z.enum(channels) }),
  z.strictObject({ key: hostedImportKey, discussionKey: hostedImportKey, quiet: z.boolean() })
    .refine(({ key, discussionKey }) => importSource(key) === importSource(discussionKey)),
]);
export type OwnerHubReview = z.infer<typeof OwnerHubReview>;

/** A type switch clears an incompatible source, as in the local sidebar. */
export function hubSourceFitsKind(source: string | undefined, kind: HubMessage["chatKind"] | undefined) {
  if (!source || !kind) return true;
  if (kind === "email") return source === "lrz" || source === "gmail";
  return source === "whatsapp" || source === "beeper" || (source === "slack" && kind === "dm");
}

/** Owner-facing projection. No provider payloads, enrichments, session prompts or arbitrary links. */
export interface HubMessage {
  key: string;
  source: string;
  type: string;
  occurredAt: string;
  receivedAt: string;
  network: string | null;
  account: string | null;
  conversationKey: string | null;
  chatKind: "dm" | "group" | "email" | "event";
  chatId: string | null;
  chatName: string;
  sender: string | null;
  senderId: string | null;
  text: string;
  truncated?: boolean;
  area?: HubArea;
  defaultArea?: HubArea;
  areaMethod?: "source" | "conversation" | "topic" | "owner" | "fallback";
  discussionKey?: string;
  discussionLatestKey?: string;
  discussionCount?: number;
  /** Up to five chat messages in reading order, including the matching receipt. */
  discussionPreview?: readonly (Pick<HubMessage, "key" | "sender" | "occurredAt" | "text" | "truncated"> & {
    /** Same known sender as the preceding visible message. */
    sameSender?: true;
  })[];
  discussionMixedDelivery?: boolean;
  /** Private model review, independent of broker delivery and session status. */
  liveReview?: LiveReview;
  discussionStartedAt?: string;
  discussionEndedAt?: string;
  linkedMessageKey?: string;
  mentionsOwner?: true;
  quiet?: boolean;
  quietMethod?: "owner" | "rules";
  /** Private input to discussion grouping. Removed before returning results. */
  searchMatch?: boolean;
  quietDiscussionKey?: string;
  channel: string;
  delivery: InboxEntry["delivery"] | "local" | "imported";
  method: "rules" | "yaml" | "apple" | "owner" | null;
  needsReview: boolean;
  reason: string | null;
  predictedChannel: string | null;
  confirmed: boolean;
  /** Delivered means the broker handed the message to a session, not that the agent finished. */
  status: HubStatus;
  itemId: string | null;
  sessionId: string | null;
}

export interface HubConversation {
  conversationKey: string;
  chatName: string;
  chatKind: ChatKind | "email";
  defaultArea?: HubArea;
  network: string | null;
  account: string | null;
  count: number;
}

export interface HubPage {
  messages: HubMessage[];
  nextCursor: string | null;
  /** Anchored pages use their first and last keys as exclusive boundaries for newer and older reads. */
  newerCursor?: string | null;
  total?: number;
  channelCounts?: Record<string, number>;
  areas?: readonly HubArea[];
  areaCounts?: Record<HubArea, number>;
  sourceCounts?: Record<string, number>;
  reviewCount?: number;
  quietCount?: number;
  oldestAt?: string | null;
  newestAt?: string | null;
  windowDays?: number;
  /** On a mixed timeline, receipts have a shorter lifetime than imported messages. */
  receiptWindowDays?: number;
  channels?: readonly string[];
  pinned?: HubConversation[];
  scope?: HubConversation;
  groupCount?: number;
  dmCount?: number;
  emailCount?: number;
}
