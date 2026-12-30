import type { HubMessage } from "./contracts";

export const byKey = (a: HubMessage, b: HubMessage) => a.key < b.key ? -1 : a.key > b.key ? 1 : 0;

/** At a shared timestamp, process parents before replies regardless of the id hash.
 * The chat-scoped target map still decides whether the reply can attach. */
export function* chronological(messages: readonly HubMessage[]) {
  const pending = new Map([...messages].sort(byKey).map((row) => [row.key, row]));
  for (const row of pending.values()) {
    pending.delete(row.key);
    if (!row.linkedMessageKey) {
      yield row;
      continue;
    }
    const prefix = row.key.slice(0, row.key.indexOf("Z-") + 2);
    const chain = [row];
    let target: string | undefined = row.linkedMessageKey;
    while (target) {
      const parent = pending.get(prefix + target);
      if (!parent) break;
      pending.delete(parent.key);
      chain.push(parent);
      target = parent.linkedMessageKey;
    }
    while (chain.length) yield chain.pop()!;
  }
}

/** Display one chat in sent order, preserving parent-first ties and leaving keyset pages untouched. */
export function chatReadingOrder(messages: readonly HubMessage[]) {
  const byTime = (a: HubMessage, b: HubMessage) => Date.parse(a.occurredAt) - Date.parse(b.occurredAt);
  if (messages.some((row) => row.linkedMessageKey)) return [...chronological(messages)].sort(byTime);
  return [...messages].sort((a, b) => byTime(a, b) || byKey(a, b));
}
