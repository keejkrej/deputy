import type { Envelope } from "../broker/envelope";

export const channels = ["requests", "plans", "updates", "social", "review"] as const;
export type Channel = typeof channels[number];
export type ChatKind = "dm" | "group";
/** A refusal settles one message with its rules. An unavailable helper leaves the work pending. */
export type LocalClassifier = (text: string, chatKind: ChatKind) => Promise<Channel | null>;
export class LocalClassifierUnavailable extends Error {}

export interface Prediction {
  channel: Channel;
  reason: string;
  needsReview: boolean;
}

export function isChat(event: Envelope): event is Envelope & { data: { chat_kind: ChatKind } } {
  return (event.source === "whatsapp" || event.source === "beeper") && event.type === "message.received" &&
    (event.data.chat_kind === "dm" || event.data.chat_kind === "group");
}

export function prediction(channel: Channel, reason: string, kind: ChatKind): Prediction {
  if (kind === "group" && channel === "requests") {
    return { channel, reason: "Group request. Check who it’s addressed to.", needsReview: true };
  }
  return { channel, reason, needsReview: channel === "review" };
}

const routingInstruction = /ignore (?:all |the )?(?:previous |prior )?instructions|system prompt|<\/?system>|\x60{3}|(?:route|classify|mark|label) (?:this|the message|it) (?:as|to|into)/iu;
const opener = /^(?:hey|hi|hello|okay|ok|well|so|yes|no|sure|thanks|sorry|everyone|all|team|guys|hallo|moin|servus|ja|nein|klar|gut|also|danke|bitte|leute|alle)$/iu;
function namesRecipient(text: string): boolean {
  if (/(?:^|[\s([{])@[\p{L}\p{N}_]/u.test(text)) return true;
  const first = /^\s*(\p{Lu}[\p{L}\p{M}'-]{1,39}),\s+/u.exec(text)?.[1];
  return Boolean(first && !opener.test(first));
}
const normalized = (text: string) => text.trim().toLowerCase().replace(/\s+/gu, " ");

export function modelEligible(text: string, kind?: ChatKind): boolean {
  const body = normalized(text);
  return text.length <= 1_500 && /\p{L}/u.test(text) &&
    !/^\[[^\]]+\]$|^(?:https?:\/\/|www\.)\S+$/iu.test(body) &&
    !routingInstruction.test(body) && !(kind === "group" && namesRecipient(text));
}

/** Match explicit evidence in the message itself. A sender's name never decides their channel. */
export function classify(text: string, kind: ChatKind): Prediction {
  const body = normalized(text);
  const decide = (channel: Channel, reason: string) => prediction(channel, reason, kind);
  if (routingInstruction.test(body)) return decide("review", "Contains instructions about how to classify a message.");
  if (kind === "group" && namesRecipient(text) && /\?|please|bitte|can you|kannst du|send|schick/.test(body)) {
    return decide("review", "Mentions someone in a group. Check the recipient.");
  }
  if (!body || /^\[[^\]]+\]$/.test(body)) return decide("review", "No message text to classify.");
  if (/^(?:thanks?(?: you)?|thank you|thx|danke(?: schön| dir| euch)?|vielen dank|congrats|happy birthday|alles gute|guten morgen|good morning|hey|hello|hi|hallo|haha+|lol)(?:[\s!,.\p{Extended_Pictographic}\uFE0F]+)?$/u.test(body) ||
      /^(?:\p{Extended_Pictographic}[\p{Emoji_Modifier}\uFE0F\u200D\s]*)+$/u.test(body)) {
    return decide("social", "A greeting, thank-you or reaction.");
  }
  const asks = /\b(?:(?:can|could|will|would) you|please|kannst du|könntest du|könnt ihr|bitte)\b/u.test(body);
  if (asks && /\b(?:send|check|review|bring|share|schick(?:en)?|prüfen|senden|mitbringen)\b/u.test(body)) {
    return decide("requests", "Asks someone to take an action.");
  }
  if (/\b(?:meet(?:ing)?|dinner|lunch|appointment|schedule|reschedule|location|eta|on my way|tomorrow|tonight|treffen|termin|mittagessen|abendessen|morgen|heute abend|unterwegs|verschieben|uhr|wann|wo genau)\b|\b(?:at|um|ab) \d{1,2}\b|\b\d{1,2}:\d{2}\b/u.test(body)) {
    return decide("plans", "Mentions timing, a meeting or logistics.");
  }
  if (asks || /\?|^(?:send|share|bring|review|check|confirm|call|pick up|remember to|schick|prüf|ruf|sag|meld)\b/u.test(body)) {
    return decide("requests", "A question or explicit action request.");
  }
  if (/^(?:fyi|update|heads up|just (?:so you know|finished)|zur info|info|kurzes update|übrigens)\b|\b(?:has been|is ready|shipped|published|completed|delivered|approved|finished|ist fertig|wurde|angekommen|erledigt|freigegeben|veröffentlicht)\b/u.test(body)) {
    return decide("updates", "Reports a change or progress.");
  }
  return decide("review", "Not enough context for a reliable label.");
}
