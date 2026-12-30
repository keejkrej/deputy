import { clip, clipDeep } from "../text";
import { eventKey, type Envelope } from "./envelope";

const VARIABLE = /\{\{\s*([a-z_]+)\s*\}\}/g;

export function templateVariables(template: string): string[] {
  return [...new Set([...template.matchAll(VARIABLE)].map((match) => match[1] ?? ""))];
}

/**
 * Mustache-style `{{name}}` substitution without escaping. Unknown names were already rejected
 * when the catalog loaded; a missing value here is a programming error.
 */
export function renderTemplate(template: string, values: Readonly<Record<string, string>>): string {
  return template.replace(VARIABLE, (_match, name: string) => {
    const value = values[name];
    if (value === undefined) throw new Error(`Template variable {{${name}}} has no value`);
    return value;
  });
}

/**
 * A fenced JSON block. Backticks inside strings become `\u0060` (still valid JSON, same value), so
 * event text can't close the fence and pose as prompt text outside the data.
 */
export function fencedJson(value: unknown): string {
  return "```json\n" + JSON.stringify(value, null, 2).replace(/`/g, "\\u0060") + "\n```";
}

/** Total characters of fenced event JSON one prompt may carry. */
export const EVENTS_BUDGET_CHARS = 60_000;

const encodeEvent = (value: unknown) => JSON.stringify(value).replace(/`/g, "\\u0060");

/**
 * Render one bounded prefix and tell the caller exactly how many records it can acknowledge.
 * Measure escaped JSON (including the fence). If a single event can't fit even on its own,
 * show an explicit summary with a stable reference to the original instead of blocking the queue.
 */
export function renderEventPage(events: readonly Envelope[], maxStringChars = 4_000, budget = EVENTS_BUDGET_CHARS) {
  if (events.length === 0) return { text: "(none)", count: 0 };
  const start = "```json\n[\n";
  const end = "\n]\n```";
  const separator = ",\n";
  const shown: string[] = [];
  let used = start.length + end.length;
  for (const event of events) {
    let encoded = encodeEvent(clipDeep(event, maxStringChars));
    if (shown.length > 0) used += separator.length;
    if (used + encoded.length > budget && shown.length > 0) break;
    if (used + encoded.length > budget) {
      const { id, source, type, occurredAt, subject, text, data } = event;
      const summary = { truncated: true, eventKey: eventKey(event), id, source, type, occurredAt, subject, text };
      encoded = encodeEvent(clipDeep({ ...summary, dataPreview: JSON.stringify(data) }, Math.min(maxStringChars, 500)));
      if (used + encoded.length > budget) {
        // Even backticks and control characters fit the trigger schema's minimum 1,000-char budget.
        encoded = encodeEvent({ truncated: true, eventKey: summary.eventKey, source, id: clip(id, 48), type: clip(type, 32) });
      }
    }
    shown.push(encoded);
    used += encoded.length;
  }
  return { text: start + shown.join(separator) + end, count: shown.length };
}

export function renderEvents(events: readonly Envelope[], maxStringChars = 4_000, budget = EVENTS_BUDGET_CHARS): string {
  const { text, count } = renderEventPage(events, maxStringChars, budget);
  const omitted = events.length - count;
  return omitted ? text + `\n(${omitted} more event${omitted === 1 ? "" : "s"} omitted to keep this prompt small)` : text;
}
