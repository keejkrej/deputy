import { TIMEZONE } from "../../../../agent/lib/config";

const formatter = new Intl.DateTimeFormat("en-GB", {
  timeZone: TIMEZONE,
  month: "short",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
});

export function time(iso: string | null | undefined) {
  return iso && Number.isFinite(Date.parse(iso)) ? formatter.format(new Date(iso)) : "–";
}
