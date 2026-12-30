import { TIMEZONE } from "../../../../agent/lib/config";
import type { HubMessage } from "../../lib/hub-types";

const day = new Intl.DateTimeFormat("en-GB", { timeZone: TIMEZONE, day: "numeric", month: "short", year: "numeric" });
const clock = new Intl.DateTimeFormat("en-GB", { timeZone: TIMEZONE, hour: "2-digit", minute: "2-digit" });

export function messageDay(iso: string) {
  return Number.isFinite(Date.parse(iso)) ? day.format(new Date(iso)) : "Unknown date";
}

export function timelineDay(row: HubMessage) {
  return messageDay(row.discussionEndedAt ?? (row.status === "imported" ? row.occurredAt : row.receivedAt));
}

export function messageTime(iso: string) {
  return Number.isFinite(Date.parse(iso)) ? clock.format(new Date(iso)) : "–";
}
