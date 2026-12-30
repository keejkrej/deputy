import type { DatabaseSync } from "node:sqlite";

import type { HubArea, HubMessage } from "./contracts";
import { areaId, areaKeywords, hubAreas } from "./mirror-wire";

export function readProjection(raw: string): HubMessage {
  const row = JSON.parse(raw) as HubMessage;
  if (row.area) row.area = areaId(row.area);
  if (row.defaultArea) row.defaultArea = areaId(row.defaultArea);
  return row;
}

function workArea(text: string): HubArea | undefined {
  // Support dotted abbreviations for short project names.
  const words = text.toLowerCase().match(/\b[a-z]+(?:\.[a-z]+)*\b/g)?.map(word => word.replaceAll(".", ""));
  if (!words) return;
  const index = areaKeywords().findIndex((name, index) => index < 3 && words.includes(name));
  return hubAreas[index];
}

function groupArea(name: string) {
  return workArea(name) ?? (/\bpersonal\b/iu.test(name) ? "personal" : undefined);
}

function subjectArea(subject: string) {
  const tag = /^(?:(?:re|aw|fw|fwd|wg):\s*)*\[([a-z]+)\](?=\s|$)/i.exec(subject)?.[1].toLowerCase();
  return areaId(tag);
}

export function inferArea(message: HubMessage, conversation?: HubArea, owner?: HubArea) {
  const mail = (message.status === "local" || message.status === "imported") && message.source === "lrz";
  // A contact can span projects. Only groups (or explicit owner choices) set a chat default.
  const source = mail ? "research" : message.chatKind === "group" ? groupArea(message.chatName) : undefined;
  const defaultArea = conversation ?? source ?? "personal";
  if (owner) return { area: owner, defaultArea, areaMethod: "owner" } as const;
  if (message.chatKind === "email") {
    // Only an explicit subject tag can override the source. A chosen thread area takes precedence.
    const topic = !conversation && subjectArea(message.chatName);
    if (topic) return { area: topic, defaultArea, areaMethod: "topic" } as const;
  } else {
    const topic = workArea(message.text) ??
      (/^https?:\/\/(?:(?:www|mobile)\.)?(?:x|twitter)\.com\/\w+\/status\/\d+\S*$/iu.test(message.text.trim())
        ? "personal" : undefined);
    if (topic) return { area: topic, defaultArea, areaMethod: "topic" } as const;
  }
  return { area: defaultArea, defaultArea,
    areaMethod: conversation ? "conversation" : source ? "source" : "fallback" } as const;
}

/** Separate owner choices survive action reclassification. Conversation defaults contain only an opaque hash. */
export function initializeAreas(db: DatabaseSync) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS hub_choices (
      target TEXT PRIMARY KEY, area TEXT, quiet INTEGER CHECK (quiet IN (0, 1))
    ) STRICT;
    CREATE TRIGGER IF NOT EXISTS hub_forget_choice AFTER DELETE ON hub_messages
    BEGIN
      DELETE FROM hub_choices WHERE target = OLD.key;
    END;
  `);
  db.function("hub_area_id", { deterministic: true }, value => areaId(value) ?? null);
  db.function("hub_infer_area", { deterministic: true }, (payload, conversation) =>
    inferArea(JSON.parse(String(payload)), areaId(conversation)).area);
}

// Message keys have timestamp prefixes, while conversation hashes are exactly 64 hex digits.
export const timeline = `FROM hub_messages
  LEFT JOIN hub_choices m ON m.target = key AND local_id IS NOT NULL
  LEFT JOIN hub_choices c ON c.target = conversation AND local_id IS NOT NULL`;
export const choices = "m.area AS owner_area, c.area AS conversation_area, m.quiet AS quiet";
export const listPayload = `CASE WHEN source = 'lrz' AND local_id IS NOT NULL
  THEN json_set(payload, '$.text', '') ELSE payload END`;
export const areaExpression = `COALESCE(hub_area_id(m.area), hub_infer_area(${listPayload}, c.area))`;

export function localProjection(row: Record<string, unknown>): HubMessage {
  const message: HubMessage = JSON.parse(String(row.payload));
  return {
    ...message, ...inferArea(message, areaId(row.conversation_area), areaId(row.owner_area)),
    ...(row.quiet != null && { quiet: Boolean(row.quiet), quietMethod: "owner" }),
  };
}
