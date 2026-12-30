import { INBOX_PREFIX } from "../broker/broker";
import { mapLimit, type Store } from "../store";
import { HubQuery, type HubMessage, type HubPage } from "./contracts";
import { isLocalHub, readLocalHub } from "./local";
import { readMessage } from "./projection";

export * from "./contracts";
export { readHostedHub, reviewHostedMessage } from "./hosted";
export {
  classifyPendingMessages, hasLocalImapMail, pinLocalConversation, pruneLocalMessages, readLocalImapSummary,
  recordLocalImapMail, recordLocalMessage, reviewLocalMessage, type LocalImapMail,
} from "./local";

/**
 * The local SQLite timeline is sorted by occurrence. Hosted receipts use newest received first.
 * A hosted poll reads at most 200 candidates, so sparse filters may return an empty page with a continuation.
 */
export async function readHub(store: Store, options: HubQuery = {}): Promise<HubPage> {
  const query = HubQuery.parse(options);
  if (store.sqlite && isLocalHub()) return readLocalHub(store, query);
  if (query.area || query.view || query.discussionKey || query.anchorKey) throw new Error("This query requires the local hub.");
  const limit = query.limit ?? 30;
  const cap = Object.keys(query).some((key) => key !== "limit" && key !== "cursor") ? 200 : limit;
  const before = query.cursor ? INBOX_PREFIX + query.cursor : undefined;
  const paths = store.listPage
    ? await store.listPage(INBOX_PREFIX, before, cap + 1)
    : (await store.list(INBOX_PREFIX)).filter((path) => !before || path < before).sort().reverse().slice(0, cap + 1);
  const messages: HubMessage[] = [];
  let scanned = 0;
  while (scanned < Math.min(paths.length, cap) && messages.length < limit) {
    const chunk = paths.slice(scanned, Math.min(scanned + 30, cap));
    for (const message of await mapLimit(chunk, (path) => readMessage(store, path, query))) {
      scanned++;
      if (message) messages.push(message);
      if (messages.length === limit) break;
    }
  }
  const nextCursor = scanned < paths.length ? paths[scanned - 1]!.slice(INBOX_PREFIX.length) : null;
  return { messages, nextCursor, windowDays: 7 };
}
