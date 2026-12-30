/** Keep tool outputs small: the agent's context is the scarce resource. */
export function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}… [${text.length - max} more chars]`;
}

/** Clip every string inside a JSON value. */
export function clipDeep(value: unknown, maxString: number): unknown {
  if (typeof value === "string") return clip(value, maxString);
  if (Array.isArray(value)) return value.map((item) => clipDeep(item, maxString));
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, clipDeep(item, maxString)]),
    );
  }
  return value;
}

/** A JSON value that fits in `maxChars` when serialized, or a clipped text rendering of it. */
export function compactJson(value: unknown, maxChars = 8_000): unknown {
  if (JSON.stringify(value).length <= maxChars) return value;
  for (const maxString of [2_000, 500, 160]) {
    const clipped = clipDeep(value, maxString);
    if (JSON.stringify(clipped).length <= maxChars) return clipped;
  }
  return { truncated: true, text: clip(JSON.stringify(clipDeep(value, 160)), maxChars) };
}

export function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
}
