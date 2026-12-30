import { z } from "zod";

import { DEDUPE_TTL_SECONDS, INBOX_PREFIX } from "../broker/broker";
import { mapLimit, updateRecord, type Store } from "../store";
import { inferArea, readProjection } from "./areas";
import { channels } from "./classifier";
import {
  HostedHubQuery, HostedHubReview, OwnerHubQuery, OwnerHubReview, hostedImportKey, hostedKey, hubAreas,
  type HubMessage, type HubPage,
} from "./contracts";
import { anchoredPage, conversationScope, groupLocalMessages } from "./groups";
import { readLiveReviews } from "./live-review-status";
import { mirrorExpires, readMirror, readMirrorChatContext, readMirrorMessage } from "./mirror";
import { MIRROR_WINDOW_DAYS, storedArea } from "./mirror-wire";
import { byKey } from "./order";
import { readMessage, searchable } from "./projection";

const chunk = 128;
const choice = z.strictObject({
  area: storedArea.optional(),
  visibility: z.strictObject({ discussionKey: hostedKey, quiet: z.boolean() }).optional(),
});
const importChoice = choice.extend({
  channel: z.enum(channels).optional(),
  visibility: z.strictObject({ discussionKey: hostedImportKey, quiet: z.boolean() }).optional(),
});
type Choice = z.infer<typeof importChoice>;
const preference = (key: string) => "hub/presentation/" + key;
const importPreferences = (owner: string) => preference("imports/" + owner + "/");
const expires = (row: HubMessage) => row.status === "imported" ? mirrorExpires(row) :
  Date.parse(row.receivedAt) + DEDUPE_TTL_SECONDS * 1_000;

function hostedOnly(owner?: string) {
  if (process.env.NODE_ENV !== "production") throw new Error("Hosted receipt presentation requires production.");
  if (owner !== undefined && (typeof owner !== "string" || !/^[a-f0-9]{64}$/.test(owner))) throw new Error("Invalid Hub owner.");
}

/** Read the entire live receipt window in bounded chunks. A thread may span any number of chunks. */
async function* recordPages(store: Store, prefix: string) {
  if (!store.listPage) {
    const paths = await store.list(prefix);
    for (let i = 0; i < paths.length; i += chunk) yield paths.slice(i, i + chunk);
    return;
  }
  let before: string | undefined;
  for (;;) {
    const paths = await store.listPage(prefix, before, chunk);
    yield paths;
    if (paths.length < chunk) return;
    before = paths.at(-1);
  }
}

function present(row: HubMessage, saved: Choice, grouped = false): HubMessage {
  // Imported projections already carry Mac group defaults and owner corrections.
  const area = row.status !== "imported" ? inferArea(row, undefined, saved.area) :
    saved.area && { area: saved.area, areaMethod: "owner" as const };
  return {
    ...row, ...area,
    ...(saved.channel && row.status === "imported" && row.source === "whatsapp" && {
      channel: saved.channel, method: "owner", needsReview: false, confirmed: true, reason: null,
    }),
    ...(grouped && saved.visibility && {
      quiet: saved.visibility.quiet, quietDiscussionKey: saved.visibility.discussionKey,
    }),
  };
}

export class HubGroupingBudgetExceeded extends Error {}

/** Private grouping input for the owner chat. Never hydrate IMAP, touch the
 * broker, or run the timeline's schema creation and expiry sweep on a read.
 * A partial conversation could hide an Archive marker, so fail the whole
 * lookup if the retained mirror exceeds the grouping budget. */
export function chatImportContext(store: Store, owner: string, now: number) {
  hostedOnly(owner);
  const db = store.sqlite;
  const rows = new Map<string, { message: HubMessage; arrived: number; digest: string; choiceVersion: string }>();
  if (!db?.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'hub_mirror'").get()) return rows;
  const records = db.prepare(`
    SELECT m.key, m.source, m.inserted_at, m.digest, p.value AS choice, p.version AS choice_version,
      json_remove(m.summary, '$.sender', '$.chatName') AS summary
    FROM hub_mirror m LEFT JOIN records p ON p.key = ? || m.key AND (p.expires IS NULL OR p.expires > ?)
    WHERE m.owner = ? AND m.source IN ('whatsapp', 'lrz') AND m.expires > ?
    LIMIT 30001
  `).iterate(importPreferences(owner), now, owner, now);
  let bytes = 0;
  for (const record of records) {
    const raw = String(record.summary);
    bytes += Buffer.byteLength(raw);
    if (rows.size >= 30_000 || bytes > 32 * 1024 * 1024) throw new HubGroupingBudgetExceeded("Hub grouping budget exceeded.");
    const row = readProjection(raw);
    if (row.key !== record.key || row.source !== record.source || row.status !== "imported" || row.delivery !== "imported")
      throw new Error("Invalid Hub projection.");
    const message = record.choice === null ? row : present(row, importChoice.parse(JSON.parse(String(record.choice))), true);
    rows.set(row.key, {
      message, arrived: Number(record.inserted_at), digest: String(record.digest), choiceVersion: String(record.choice_version ?? ""),
    });
  }
  return rows;
}

/** Resolve the same owner choices as the timeline, including Archive on a later reply. */
export async function reviewContext(store: Store, owner: string, keys: readonly string[]) {
  const rows = readMirrorChatContext(store, owner, keys);
  const saved = await importChoices(store, owner, new Set(rows.map((row) => row.key)));
  return rows.map((row) => {
    const override = saved.get(row.key);
    return override ? present(row, override, true) : row;
  });
}

/** Fetch only saved overrides, not a KV lookup for each message in a 30-day import. */
async function importChoices(store: Store, owner: string, keys?: ReadonlySet<string>) {
  const prefix = importPreferences(owner);
  const saved = new Map<string, Choice>();
  for await (const paths of recordPages(store, prefix)) {
    await mapLimit(paths, async (path) => {
      if (keys && !keys.has(path.slice(prefix.length))) return;
      const parsed = importChoice.safeParse((await store.get(path))?.value);
      if (parsed.success) saved.set(path.slice(prefix.length), parsed.data);
    });
  }
  return saved;
}

async function receipts(store: Store, query: OwnerHubQuery, rows: HubMessage[]) {
  const search = query.q?.toLowerCase();
  for await (const paths of recordPages(store, INBOX_PREFIX)) {
    const messages = await mapLimit(paths, async (path) => {
      const row = await readMessage(store, path, { excludeGmail: query.excludeGmail }, { now: Date.now() });
      if (!row) return null;
      const saved = choice.safeParse((await store.get(preference(row.key)))?.value);
      if (search) row.searchMatch = searchable(row).includes(search);
      return present(row, saved.success ? saved.data : {}, query.view === "discussions");
    });
    for (const message of messages) if (message) rows.push(message);
  }
}

/** Only the authenticated web route supplies an owner. Never select a local timeline by backend. */
export async function readHostedHub(store: Store, options: OwnerHubQuery = {}, owner?: string): Promise<HubPage> {
  hostedOnly(owner);
  const query = owner ? OwnerHubQuery.parse(options) : HostedHubQuery.parse(options);
  return timeline(store, query, owner, true);
}

async function timeline(store: Store, query: OwnerHubQuery, owner: string | undefined, includeDetails: boolean) {
  const rows: HubMessage[] = [];
  if (!query.conversationKey && query.status !== "imported" && (!query.discussionKey || hostedKey.safeParse(query.discussionKey).success)) {
    await receipts(store, owner ? { ...query, excludeGmail: true } : query, rows);
  }
  const mirror = owner ? readMirror(store, owner, query) : undefined;
  if (owner && mirror?.rows.length) {
    const saved = await importChoices(store, owner);
    const reviews = readLiveReviews(store, owner);
    const search = query.q?.toLowerCase();
    for (const message of mirror.rows) {
      const override = saved.get(message.key);
      const row = override ? present(message, override, query.view === "discussions") : message;
      const liveReview = reviews.get(row.key);
      if (liveReview) row.liveReview = liveReview;
      if (search && override?.channel) row.searchMatch = searchable(row).includes(search);
      rows.push(row);
    }
  }
  const now = Date.now();
  const live = rows.filter((row) => expires(row) > now);
  const receiptWindowDays = DEDUPE_TTL_SECONDS / 86_400;
  const window = live.some((row) => row.status === "imported") ?
    { windowDays: MIRROR_WINDOW_DAYS, receiptWindowDays } : { windowDays: receiptWindowDays };
  if (query.conversationKey) {
    const anchor = live.find((row) => row.key === query.anchorKey && row.conversationKey === query.conversationKey);
    const scope = anchor && conversationScope(anchor);
    const members = scope ? live.filter((row) => conversationScope(row) === scope).sort(byKey) : [];
    return { ...anchoredPage(members, query, mirror?.hydrate), ...window };
  }
  const page = groupLocalMessages(live, query, includeDetails ? mirror?.hydrate : undefined);
  return { ...page, areas: hubAreas, channels, ...window };
}

/** Owner display preferences only. No broker item, event, receipt or delivery is changed. */
export async function reviewHostedMessage(store: Store, input: OwnerHubReview, owner?: string): Promise<HubMessage | null> {
  hostedOnly(owner);
  const command = owner ? OwnerHubReview.parse(input) : HostedHubReview.parse(input);
  const { key } = command;
  if ("quiet" in command) {
    // Validate the snapshot without retrieving any mail body.
    const current = await timeline(store, { discussionKey: command.discussionKey, limit: 1 }, owner, false);
    if (current.messages[0]?.key !== key) return null;
  }
  const imported = owner && hostedImportKey.safeParse(key).success;
  const row = imported ? readMirrorMessage(store, owner, key, false) :
    await readMessage(store, INBOX_PREFIX + key.slice(7), { excludeGmail: Boolean(owner) }, { now: Date.now() });
  if (!row || row.key !== key) return null;
  const deadline = expires(row);
  const path = imported ? importPreferences(owner) + key : preference(key);
  const saved = await updateRecord<Choice>(store, path, (current) => {
    if (Date.now() >= deadline) return undefined;
    const prior = (imported ? importChoice : choice).safeParse(current);
    const change = "quiet" in command
      ? { visibility: { discussionKey: command.discussionKey, quiet: command.quiet } }
      : "channel" in command ? { channel: command.channel } : { area: command.area };
    return { ...prior.data, ...change };
  }, { ttlSeconds: () => Math.max(0, (deadline - Date.now()) / 1_000) });
  if (!saved || Date.now() >= deadline) return null;
  return { ...present(row, saved), ...("quiet" in command && { quiet: command.quiet, quietMethod: "owner" }) };
}
