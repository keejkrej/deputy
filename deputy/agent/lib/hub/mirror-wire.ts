import { z } from "zod";

// Shared by the standalone Mac exporter and the authenticated HTTP writer.
export const MIRROR_MAX_BYTES = 1_048_576;
export const MIRROR_MAX_MESSAGES = 50;
export const MIRROR_MAX_SKEW_MS = 5 * 60_000;
export const MIRROR_WINDOW_DAYS = 30;

export const mirrorKeyPattern = /^hosted-\d{4}-\d{2}-\d{2}T\d{9}Z-import:((?:whatsapp|lrz)-[a-f0-9]{24})$/;
export const mirrorKey = (occurredAt: string, id: string) =>
  "hosted-" + occurredAt.replace(/[:.]/g, "") + "-import:" + id;

const hash = z.string().regex(/^[a-f0-9]{64}$/);
const whatsappId = z.string().regex(/^whatsapp-[a-f0-9]{24}$/);
const timestamp = z.iso.datetime({ precision: 3 });
// Area IDs remain stable in the UI and in new records. A private deployment
// can retain three project keywords and accept older slugs without a migration.
// This module also runs directly in Node in the standalone sync client.
export const hubAreas = ["work", "research", "projects", "personal"] as const;
type Area = typeof hubAreas[number];

export function areaKeywords(): readonly string[] {
  const aliases = typeof process === "undefined" ? undefined : process.env.DEPUTY_HUB_AREA_ALIASES;
  if (!aliases) return hubAreas;
  const labels = aliases.split(",");
  if (labels.length !== 3 || new Set(labels).size !== 3 || labels.some((name, i) =>
      !/^[a-z]{2,32}$/.test(name) || hubAreas.some((area, index) => name === area && index !== i))) {
    throw new Error("Set three distinct lowercase keywords in DEPUTY_HUB_AREA_ALIASES.");
  }
  return [...labels, "personal"];
}

export function areaId(value: unknown): Area | undefined {
  if (typeof value !== "string") return;
  return hubAreas.find(area => area === value) ?? hubAreas[areaKeywords().indexOf(value)];
}

export const storedArea = z.preprocess(value => areaId(value) ?? value, z.enum(hubAreas));
// Preserve the original value here. The sync digest covers the exact wire
// record and must still recognize retries from a previous collector version.
const area = z.string().refine(value => areaId(value) !== undefined);
const label = (limit: number) => z.string().min(1).max(limit).refine((value) =>
  value.trim() === value && !/[\p{Cc}\p{Cs}]/u.test(value));
const body = (limit: number) => z.string().max(limit).refine((value) => !/[\x00\p{Cs}]/u.test(value));

/** Some older chat imports used a raw room or sender handle as their display fallback. */
export function isMirrorDisplayName(value: string) {
  return !/^(?:[@!#][^\s:]+:\S+|\S+@(?:s\.whatsapp\.net|g\.us|c\.us|lid))$/iu.test(value);
}

const fields = {
  occurredAt: timestamp, receivedAt: timestamp, conversationKey: hash, truncated: z.boolean(),
  ownerArea: area.optional(), conversationArea: area.optional(), quiet: z.boolean().optional(),
};
export const MirrorMessage = z.discriminatedUnion("source", [
  z.strictObject({
    ...fields, source: z.literal("whatsapp"), id: whatsappId, chatKind: z.enum(["dm", "group"]),
    chatName: label(1_000).refine(isMirrorDisplayName), sender: label(256).refine(isMirrorDisplayName),
    senderKey: hash, text: body(100_000), linkedMessageKey: whatsappId.optional(), mentionsOwner: z.literal(true).optional(),
    channel: z.enum(["requests", "plans", "updates", "social", "review"]),
    method: z.enum(["rules", "apple", "yaml", "owner"]).nullable(), needsReview: z.boolean(),
  }),
  z.strictObject({
    ...fields, source: z.literal("lrz"), id: z.string().regex(/^lrz-[a-f0-9]{24}$/), chatKind: z.literal("email"),
    chatName: label(512), sender: label(320), text: body(64_000),
  }),
]);
export type MirrorMessage = z.infer<typeof MirrorMessage>;

export const MirrorBatch = z.strictObject({
  version: z.literal(1), snapshotAt: timestamp, messages: z.array(MirrorMessage).min(1).max(MIRROR_MAX_MESSAGES),
}).refine(({ messages }) => new Set(messages.map((message) => message.id)).size === messages.length);
export type MirrorBatch = z.infer<typeof MirrorBatch>;
