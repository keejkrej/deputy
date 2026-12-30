import type { DatabaseSync } from "node:sqlite";

import { sha256 } from "./crypto";
import { maskReviewText } from "./deputy-model";
import type { HubArea } from "./hub/contracts";
import { activeImports, type ActiveImports } from "./hub/recent";
import { pinnedMirrorOwner } from "./owner-scope";
import { getStore } from "./store";
import type { HubRecentMetrics } from "./tool-diagnostics";

export interface HubExcerptSource {
  revision: string;
  source: "WhatsApp" | "IMAP Inbox";
  area: HubArea;
  at: string;
  messageCount: number;
  text: string;
  clipped: boolean;
}

export function eligibleHubOwner() {
  if (/^[a-f0-9]{64}$/.test(process.env.DEPUTY_HUB_SYNC_SHA256 ?? "")) return pinnedMirrorOwner();
}

type Group = ActiveImports[number];
const maxCharacters = 1_600;
const maxMessages = 5;
const inspectLimit = 12;
const offerLimit = 4;
// Beeper represents an attachment with no caption as a bracketed label.
const mediaPlaceholder = /^\[(?:Image|Video|Voice note|Audio|File|Sticker|Location|Attachment)\]$/iu;
const latest = (group: Group) => group.members.at(-1)!.message.occurredAt;
const locator = (owner: string, group: Group) => sha256(JSON.stringify([owner, group.source, group.members[0].message.key]));
const quote = /^(?:>|On .{1,300} wrote:|Am .{1,300} schrieb|[-_]{3,}\s*(?:Original|Forwarded|Urspr[üu]ngliche)|(?:From|Von|Subject|Betreff|To|An|CC):)/iu;
const sensitive = /\b(?:password|passwort|passcode|api[ _-]?key|token|secret|otp|pin|(?:verification|login|security|bestätigungs)[ -]?code)\b/iu;
const readable = (text: string) => text.replace(/\[(?:redacted|secret|link|contact)\]/gu, "").trim().length > 0;

function redact(raw: string, mail: boolean) {
  const clean = raw.normalize("NFKC").replace(/[\p{Cf}\p{Cc}]/gu, (c) => c === "\n" ? c : " ").trim();
  if (!clean || /^\[[^\]]+\]$/u.test(clean) || /^(?:this message was deleted|diese nachricht wurde gelöscht)[.!]?$/iu.test(clean) ||
      /-----BEGIN [\w ]*PRIVATE KEY-----/iu.test(clean)) return "";
  const lines = [];
  let remaining = 2_000;
  for (const line of clean.split("\n")) {
    if (mail && quote.test(line.trim())) break;
    // Bound the general-purpose contact matcher. Never truncate a line in
    // front of it, which could turn a long credential into an innocent prefix.
    const length = line.length > remaining * 2 ? remaining + 1 : Array.from(line).length;
    if (length > remaining) {
      lines.push("[redacted]");
      break;
    }
    remaining -= length + 1;
    lines.push(sensitive.test(line) ? "[redacted]" : maskReviewText(line)
      .replace(/\b[a-z][\w+.-]*:\/\/\S+|@[\w.-]+|\b\d{4,8}\b|[\w+/-]{28,}={0,2}/giu, "[redacted]"));
  }
  const text = lines.join("\n").trim();
  return readable(text) ? text : "";
}

/** Projection stays on the server until an exact, single-use owner decision.
 * Bind all visible members, including earlier ones outside the excerpt. */
function project(db: DatabaseSync, owner: string, group: Group, now: number): HubExcerptSource | null {
  const mail = group.source === "lrz";
  const body = mail && db.prepare(`
    SELECT body FROM hub_mirror WHERE owner = ? AND key = ? AND source = 'lrz' AND digest = ? AND expires > ?
  `);
  const chosen = group.members.slice(-maxMessages);
  const parts: string[] = [];
  let clipped = chosen.length < group.members.length;
  for (const { message, digest } of chosen) {
    const raw = body ? body.get(owner, message.key, digest, now)?.body : message.text;
    if (typeof raw !== "string") return null;
    const text = redact(raw, mail);
    // The card names the newest message. Never substitute an older one
    // when the newest is an attachment, a quote or entirely sensitive.
    if (!text && message === chosen.at(-1)!.message) return null;
    if (text) parts.push(text);
    clipped ||= message.truncated || !text || text !== raw.trim();
  }
  if (!parts.length) return null;
  const budget = Math.floor((maxCharacters - 2 * (parts.length - 1)) / parts.length);
  const visible = parts.map((part) => {
    const chars = Array.from(part);
    if (chars.length <= budget) return part;
    clipped = true;
    return chars.slice(0, budget).join("").replace(/\[[a-z]*$/iu, "");
  });
  if (!visible.every(readable)) return null;
  const text = visible.join("\n\n");
  const membership = group.members.map(({ message, arrived, digest, choiceVersion }) => [message.key, arrived, digest, choiceVersion]);
  const revision = sha256(JSON.stringify([owner, group.source, group.area, membership, text]));
  return { revision, source: mail ? "IMAP Inbox" : "WhatsApp", area: group.area, at: latest(group),
    messageCount: parts.length, text, clipped };
}

/** Both clients show seconds. Suppress every ambiguous exchange, including
 * collisions outside the offer window or added after the original offer. */
function distinctGroups(groups: ActiveImports) {
  const identity = (group: Group) => [group.source, group.area, latest(group).slice(0, 19)].join("/");
  const counts = new Map<string, number>();
  for (const group of groups) if (group.members.length) {
    const key = identity(group);
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return groups.filter((group) => group.members.length && counts.get(identity(group)) === 1);
}

/** Limit both metadata offers and the server-side previews needed to make them. */
export function excerptOptions(db: DatabaseSync, owner: string, groups: ActiveImports, now: number, metrics?: HubRecentMetrics) {
  const recent = distinctGroups(groups).sort((a, b) => latest(b).localeCompare(latest(a)));
  const other = recent.find((g) => g.source !== recent[0].source);
  if (other) recent.splice(1, 0, ...recent.splice(recent.indexOf(other), 1));
  const options = [];
  let inspectedGroups = 0, mediaSkipped = 0;
  for (const group of recent.slice(0, inspectLimit)) {
    inspectedGroups++;
    const projected = project(db, owner, group, now);
    const newest = group.members.at(-1)!.message;
    if (projected) options.push({ locator: locator(owner, group), projected, chatKind: newest.chatKind });
    else if (group.source === "whatsapp" && mediaPlaceholder.test(newest.text.trim())) mediaSkipped++;
    if (options.length === offerLimit) break;
  }
  // Never project extra groups to explain a limit. Their eligibility is unknown.
  if (metrics) Object.assign(metrics, {
    inspectLimit, offerLimit, inspectedGroups, eligibleGroups: options.length,
    ambiguousGroups: groups.length - recent.length, uninspectedGroups: recent.length - inspectedGroups,
    mediaSkipped, unreadableSkipped: inspectedGroups - options.length - mediaSkipped,
  });
  return options;
}

/** Rebuild from the pinned hosted mirror on every approval and execution.
 * No contact with a live account, fallback to local history, or lookup by raw ID. */
export async function loadHubExcerpt(candidateLocator: string): Promise<HubExcerptSource | null> {
  try {
    const owner = eligibleHubOwner();
    if (!owner || !/^[a-f0-9]{64}$/.test(candidateLocator)) return null;
    const store = getStore();
    if (!store.sqlite) return null;
    const version = store.sqlite.prepare("SELECT data_version FROM pragma_data_version");
    const before = version.get()!.data_version;
    const now = Date.now();
    const group = distinctGroups(activeImports(store, owner, now)).find((g) => locator(owner, g) === candidateLocator);
    const result = group && project(store.sqlite, owner, group, now);
    return result && version.get()!.data_version === before && eligibleHubOwner() === owner ? result : null;
  } catch {
    return null;
  }
}
