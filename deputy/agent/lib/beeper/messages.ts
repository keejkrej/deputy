import { z } from "zod";

import { eventKey, type IncomingEvent } from "../broker/envelope";
import { sha256 } from "../crypto";
import { beeperAccountId, type Account } from "./status";

const id = z.string().min(1).max(1_000);
const name = z.string().nullish();
const account = z.object({
  accountID: beeperAccountId, network: name, status: z.string().max(64),
  bridge: z.object({ type: id }).optional(),
  user: z.object({ id, fullName: name, username: name }),
});

export function parseAccounts(input: unknown): Account[] {
  const accounts: Account[] = z.array(account).max(256).parse(input).map(({ accountID, network, status, bridge, user }) => {
    const type = (bridge?.type || network || "").toLowerCase();
    const whatsapp = type === "whatsapp";
    return {
      id: accountID, source: whatsapp ? "whatsapp" : "beeper", status,
      network: whatsapp ? "WhatsApp" : (network?.trim() || bridge?.type || "Beeper").slice(0, 100),
      name: (user.fullName?.trim() || user.username?.trim() || "Account").slice(0, 240),
      identity: sha256(user.id),
    };
  });
  const key = ({ network, name }: Account) => JSON.stringify([network, name]).toLowerCase();
  return accounts.map((entry) => {
    if (entry.name !== "Account" && !accounts.some((other) => other !== entry && key(other) === key(entry))) return entry;
    return { ...entry, name: `${entry.name} (${accountKey(entry).slice(0, 6)})` };
  });
}

const accountKey = (account: Account) => sha256(JSON.stringify([account.id, account.identity]));

// Keep the receipt id stable. Replies use the same id as the target even when it arrives later.
export const messageId = (account: Account, chatId: string, id: string) =>
  sha256(JSON.stringify([account.id, account.identity, chatId, id]));

// Strip provider payloads at the boundary. Attachments never require a download.
const hintId = id.regex(/^[^\s\x00-\x1f\x7f]+$/);
const message = z.object({
  id, accountID: beeperAccountId, chatID: id, senderID: id.optional(), senderName: name,
  timestamp: z.iso.datetime({ offset: true }), text: name, type: name,
  // Malformed optional metadata must never block a page of incoming messages.
  linkedMessageID: hintId.optional().catch(undefined),
  mentions: z.array(hintId).max(1_000).nullish().catch(undefined),
  isDeleted: z.boolean().optional(), isHidden: z.boolean().optional(), isSender: z.boolean().optional(),
  attachments: z.array(z.object({
    type: name, isSticker: z.boolean().optional(), isVoiceNote: z.boolean().optional(),
  })).nullish(),
});
export const page = z.object({
  items: z.array(message).max(100), hasMore: z.boolean(),
  oldestCursor: z.string().min(1).max(4_096).nullish(), chats: z.record(z.string(), z.unknown()).optional(),
});
export const chat = z.object({ id, accountID: beeperAccountId, type: z.enum(["group", "single"]), title: name });
export type Chat = z.infer<typeof chat>;
export const chatPage = page.extend({ items: z.array(chat.extend({ lastActivity: name })).max(200) });

export function localMessageHints(account: Account, row: z.infer<typeof message>) {
  const parent = row.linkedMessageID;
  const linkedMessageKey = parent && parent !== row.id
    ? eventKey({ source: account.source, id: messageId(account, row.chatID, parent) }) : undefined;
  const mentionsOwner = row.mentions?.some((user) => user !== "@room" && sha256(user) === account.identity);
  if (!linkedMessageKey && !mentionsOwner) return;
  return { ...(linkedMessageKey && { linkedMessageKey }), ...(mentionsOwner && { mentionsOwner: true as const }) };
}

const media = new Map([
  ["IMAGE", "Image"], ["IMG", "Image"], ["VIDEO", "Video"], ["VOICE", "Voice note"],
  ["AUDIO", "Audio"], ["FILE", "File"], ["STICKER", "Sticker"], ["LOCATION", "Location"],
]);

export function inbound(account: Account, row: z.infer<typeof message>): string | undefined {
  if (row.accountID !== account.id || row.isDeleted || row.isHidden || row.isSender ||
    !row.senderID || sha256(row.senderID) === account.identity ||
    (row.type && ["NOTICE", "REACTION", "STATE", "REDACTION"].includes(row.type))) return;
  if (row.text?.trim()) return row.text.slice(0, 100_000);
  const attachment = row.attachments?.[0];
  const kind = attachment?.isVoiceNote ? "VOICE" : attachment?.isSticker ? "STICKER" :
    row.type ?? attachment?.type?.toUpperCase() ?? "";
  const label = media.get(kind) ?? (attachment ? "Attachment" : undefined);
  return label ? `[${label}]` : undefined;
}

export function asEvent(
  account: Account, row: z.infer<typeof message>, room: z.infer<typeof chat>, text: string, eventId: string,
): IncomingEvent {
  if (room.id !== row.chatID || room.accountID !== account.id) throw new Error("Beeper chat mismatch.");
  const sender = (row.senderName?.trim() || row.senderID || "Unknown sender").slice(0, 256);
  const title = (room.title?.trim() || (room.type === "single" ? sender : room.id)).slice(0, 1_000);
  return {
    id: eventId, type: "message.received", occurredAt: row.timestamp, actor: sender, subject: title, text,
    data: {
      account: account.name, account_id: accountKey(account), network: account.network,
      chat_kind: room.type === "single" ? "dm" : "group",
      chat_id: room.id, chat_name: title, sender_id: row.senderID,
    },
  };
}
