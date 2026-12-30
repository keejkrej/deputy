import { cursorPattern, hubSourceFitsKind, type HubArea, type HubMessage, type HubPage, type HubQuery } from "./contracts";
import { areaId, mirrorKeyPattern } from "./mirror-wire";
import { byKey, chatReadingOrder, chronological } from "./order";

interface Discussion {
  members: HubMessage[];
  areaFrom: HubMessage;
  strength: number;
  visibilityFrom?: HubMessage;
  autoQuiet?: boolean;
  hasLink: boolean;
}

interface Turn {
  message: HubMessage;
  discussion: Discussion;
  at: number;
  started: number;
  fragments: number;
  links: "none" | "single" | "ambiguous";
}

interface Chat {
  targets: Map<string, Discussion>;
  objects: Map<string, Discussion>;
  previous?: Turn;
  interrupted?: Turn;
}

const priority = { fallback: 0, source: 2, conversation: 3, topic: 4, owner: 5 };
const acknowledgement = /^(?:ok(?:ay)?|thanks?(?: you)?|thank you|thx|danke(?: schön| dir| euch)?|vielen dank|got it|alles klar|[👍🙏❤👏✅😊😂🙌👌])[!.,👍🙏❤👏✅😊😂🙌👌\uFE0F\p{Emoji_Modifier}\s]*$/iu;
const fragmentGap = 90_000;
const unfinished = /(?:[:,…]|\.\.\.|\b(?:(?:can|could|would) you|kannst du|könntest du|please|bitte|check|review|send|share|look at|the|this is|with|for|den|die|das|schicken|prüfen))$/iu;
const continuation = /^(?:[,…]|\.\.\.|(?:and then|because|so that|including|before|until|by|at|with|on|for|still|damit|weil|bis|um|mit|für|auf)\s)/iu;
const linkContext = /\b(?:(?:use|read|review|check|try|research|see|look at|thoughts on|nutze?|prüfe?) (?:this|that|it|das)|(?:this|that|das) (?:is|would|could|for|für|ist)|(?:for|für) (?:our|unser) (?:project|projekt))\b/iu;
const linkLead = /\b(?:(?:check|review|read|try|look at|prüfe?)\s*:|(?:das|dies) (?:mal )?(?:ansehen|anschauen|prüfen|checken)[?!.:]*)$/iu;
function projectCaption(text: string) {
  const label = /^(?:for|für) ([a-z.]+)[!?]?$/iu.exec(text)?.[1];
  const area = areaId(label?.toLowerCase().replaceAll(".", ""));
  return area && area !== "personal";
}
const request = /^(?:(?:can|could|would|will) you|please|check|review|send|share|kannst du|könntest du|könnt ihr|bitte|prüfe?|schicke?)\b/iu;
const additionalAction = /^(?:and (?:please |also )?(?:send|share|attach|include|review|check|forward)|und (?:bitte )?(?:schicke?|sende|prüfe?|teile|auch (?:die|den|das)))\s/iu;
const completion = /^(?:the|our|my|check|review|send|share|den|die|das|unsere|meine|bitte)\s/iu;

function sharedObject(link: string): string | undefined {
  let url: URL;
  try { url = new URL(link.replace(/[),.!;]+$/, "")); } catch { return; }
  if (url.username || url.password || url.port) return;
  const host = url.hostname.replace(/^www\./, "");
  const path = url.pathname.toLowerCase();
  if (host === "github.com") {
    const issue = /^\/([\w.-]+\/[\w.-]+)\/(?:issues|pull)\/(\d+)(?:\/|$)/.exec(path);
    if (issue) return "github:" + issue[1] + "#" + issue[2];
  } else if (host === "linear.app") {
    const issue = /^\/([\w-]+)\/issue\/([a-z][\w]*-\d+)(?:\/|$)/.exec(path);
    if (issue) return "linear:" + issue[1] + "/" + issue[2];
  } else if (/^(?:mobile\.)?(?:x|twitter)\.com$/.test(host)) {
    const post = /^\/(?:\w+|i\/web)\/status\/(\d+)(?:\/|$)/.exec(path);
    if (post) return "post:" + post[1];
  }
}

// Only consecutive messages qualify. The ordinary fragment rules can skip acknowledgements.
function projectPair(first: HubMessage, second?: HubMessage) {
  if (!second || !first.senderId || first.senderId !== second.senderId || first.linkedMessageKey ||
      second.linkedMessageKey || first.truncated || second.truncated) return false;
  const gap = Date.parse(second.occurredAt) - Date.parse(first.occurredAt);
  if (gap < 0 || gap > fragmentGap) return false;
  const [post, label] = /^\s*https?:\/\//iu.test(first.text) ? [first, second] : [second, first];
  if (!label.area || label.area === "personal") return false;
  const name = /^#?([a-z.]+)[.!?:,]?$/iu.exec(label.text.trim())?.[1];
  if (areaId(name?.toLowerCase().replaceAll(".", "")) !== label.area) return false;
  const url = post.text.trim();
  return /^https?:\/\/[^\s<>]+$/iu.test(url) && sharedObject(url)?.startsWith("post:") === true;
}

function fragment(prior: Turn, message: HubMessage, text: string, links: string[], at: number,
  interrupted: boolean, paired: boolean) {
  if (!message.senderId || message.senderId !== prior.message.senderId || prior.links === "ambiguous" ||
      at < prior.at || at - prior.at > (interrupted ? 30_000 : fragmentGap) ||
      at - prior.started > 240_000 || prior.fragments >= 5 ||
      !text || text.length > 300 || links.length > 1) return false;
  const last = prior.message.text.trim();
  if (links.length) return text === links[0] && !prior.discussion.hasLink &&
    (paired || linkLead.test(last) || (!interrupted && linkContext.test(last)));
  if (prior.links === "single") return paired || projectCaption(text) || (!interrupted && linkContext.test(text));
  if (additionalAction.test(text) && request.test(last)) return true;
  if (interrupted) return unfinished.test(last) && completion.test(text);
  return unfinished.test(last) || continuation.test(text);
}

function single(message: HubMessage): Discussion {
  return { members: [message], areaFrom: message, strength: priority[message.areaMethod ?? "fallback"],
    visibilityFrom: message, hasLink: false };
}

const hostedPrefix = "hosted-";
const isReceipt = (row: HubMessage) => row.status !== "imported" && row.key.startsWith(hostedPrefix);
const timelineAt = (row: HubMessage) => isReceipt(row) ? row.receivedAt : row.occurredAt;

/** A linked reply, a shared object and the conversation panel all use this exact scope. */
export function conversationScope(message: HubMessage) {
  const { source, network, account, chatId, chatKind, conversationKey } = message;
  const origin = isReceipt(message) ? "receipt" : message.status;
  return JSON.stringify([origin, source, network, account, chatKind, conversationKey, chatKind === "email" ? null : chatId]);
}

function discussions(messages: readonly HubMessage[]) {
  const groups: Discussion[] = [];
  const conversations = new Map<string, { message: HubMessage; id?: string }[]>();
  for (const message of chronological(messages)) {
    const { key, source, chatKind, conversationKey, status, delivery } = message;
    const receipt = isReceipt(message);
    const imported = status === "imported";
    const id = imported ? mirrorKeyPattern.exec(key)?.[1] :
      cursorPattern.exec(receipt ? key.slice(hostedPrefix.length) : key)?.[1];
    // Neither prefixed nor unprefixed receipts can join imports of the same event.
    const eligible = imported ? delivery === "imported" && id?.slice(0, -25) === source :
      receipt ? status !== "local" && delivery !== "local" && delivery !== "imported" && id?.slice(0, -25) === source :
      status === "local" && delivery === "local";
    const email = chatKind === "email";
    const supported = email ? source === (receipt ? "gmail" : "lrz") :
      (source === "whatsapp" || source === "beeper") && message.type === "message.received" &&
      (chatKind === "dm" || chatKind === "group");
    if (!eligible || !supported || !conversationKey) {
      groups.push(single(message));
      continue;
    }
    const scope = conversationScope(message);
    const rows = conversations.get(scope);
    const member = { message, id: imported ? "import:" + id : id };
    if (rows) rows.push(member);
    else conversations.set(scope, [member]);
  }
  for (const rows of conversations.values()) groupConversation(rows, groups);
  // Restore canonical cursor order after resolving same-timestamp reply chains.
  for (const group of groups) if (group.members.length > 1) group.members.sort(byKey);
  return groups;
}

function groupConversation(rows: { message: HubMessage; id?: string }[], groups: Discussion[]) {
  const email = rows[0].message.chatKind === "email";
  const receipt = isReceipt(rows[0].message);
  const chat: Chat | undefined = email ? undefined : { targets: new Map(), objects: new Map() };
  let thread: Discussion | undefined;
  for (const [index, { message, id }] of rows.entries()) {
    const text = email ? "" : message.text.trim();
    const links = text.match(/https?:\/\/[^\s<>]+/giu) ?? [];
    const object = links.length === 1 ? sharedObject(links[0]) : undefined;
    const barePost = object?.startsWith("post:") && text === links[0] && message.area === "personal";
    const reaction = Boolean(text) && acknowledgement.test(text);
    const lowInfo = !receipt && (reaction || barePost) && !message.mentionsOwner && !message.truncated;
    const at = Date.parse(message.occurredAt);
    let started = at, fragments = 1;
    let group = thread;
    if (chat) {
      // A dangling reply is ambiguous. Never retarget it to the most recent speaker.
      if (message.linkedMessageKey) group = chat.targets.get(message.linkedMessageKey);
      else {
        group = object ? chat.objects.get(object) : undefined;
        // Only look past one known speaker, never past competing links.
        const interrupted = chat.previous?.message.senderId !== message.senderId;
        const prior = !interrupted ? chat.previous :
          chat.previous?.message.senderId && chat.previous.links === "none" ? chat.interrupted : undefined;
        // A newly captioned repost starts its own discussion. Check only its immediate
        // neighbours in this chat, before attaching it to an older copy of the object.
        const stalePost = group && barePost && message.areaMethod !== "owner" &&
          at - Date.parse(group.members.at(-1)!.occurredAt) > fragmentGap;
        const paired = prior !== undefined && prior.message === rows[index - 1]?.message &&
          (links.length === 1 || prior.links === "single") && projectPair(prior.message, message);
        const lead = stalePost && paired && prior.discussion.members.length === 1;
        if ((!group || lead) && !reaction && prior && fragment(prior, message, text, links, at, interrupted, paired)) {
          group = prior.discussion;
          started = prior.started;
          fragments = prior.fragments + 1;
        } else if (stalePost) {
          const competing = chat.previous && chat.previous.links !== "none" && at - chat.previous.at <= fragmentGap;
          if (!competing && projectPair(message, rows[index + 1]?.message)) group = undefined;
        }
      }
    }

    // A standalone post can be Personal even in a work chat. Explicit context in the
    // same discussion outweighs that provisional decision and the chat's default.
    const strength = message.areaMethod === "owner" ? priority.owner :
      reaction ? 0 : barePost ? 1 : priority[message.areaMethod ?? "fallback"];
    if (group && group.areaFrom.area !== message.area &&
        Math.min(group.strength, strength) >= priority.topic) group = undefined;
    if (!group) {
      group = single(message);
      group.strength = strength;
      group.visibilityFrom = undefined;
      group.autoQuiet = lowInfo;
      groups.push(group);
    } else {
      group.members.push(message);
      group.autoQuiet &&= lowInfo;
      if (strength > group.strength) {
        group.areaFrom = message;
        group.strength = strength;
      }
    }
    // Linked reactions on imports preserve manual choices. Every new hosted receipt
    // resurfaces the discussion, even if it repeats an earlier post.
    if ((!lowInfo || message.quiet !== undefined) &&
        (!group.visibilityFrom || group.visibilityFrom.key < message.key)) group.visibilityFrom = message;
    if (!chat) {
      thread = group;
      continue;
    }
    if (id) chat.targets.set(id, group);
    // A reply may cite another active issue without moving that issue's discussion.
    if (object && (!message.linkedMessageKey || !chat.objects.has(object))) chat.objects.set(object, group);
    group.hasLink ||= links.length > 0;
    if (!reaction) {
      const prior = chat.previous;
      const ambiguous = links.length > 1 || (prior && prior.links !== "none" &&
        prior.discussion !== group && at - prior.at <= fragmentGap);
      chat.interrupted = prior;
      chat.previous = { message, discussion: group, at, started, fragments,
        links: !links.length ? "none" : ambiguous ? "ambiguous" : "single" };
    }
  }
}

export function isAcknowledgement(text: string) {
  return acknowledgement.test(text.trim());
}

function isQuiet(group: Discussion) {
  return group.visibilityFrom?.quiet ?? Boolean(group.autoQuiet);
}

/** Resolve replies against the full conversation before dropping non-candidates. A new
 * reply can reopen the discussion without authorizing any previously archived member. */
export function groupExchanges(messages: readonly HubMessage[], eligible: (row: HubMessage) => boolean) {
  return discussions(messages).flatMap((group) => {
    const members = group.members.filter(eligible);
    if (!members.length) return [];
    const archived = group.members.reduce((key, row) => row.quiet && row.key > key ? row.key : key, "");
    return [{ members: chatReadingOrder(members), areaKey: group.areaFrom.key, quiet: isQuiet(group), archived }];
  });
}

function summaryText(row: HubMessage) {
  const text = row.chatKind === "email" ? "" : row.text.slice(0, 512).replace(/[\uD800-\uDBFF]$/, "");
  return { text, ...((row.truncated || text.length < row.text.length) && { truncated: true }) };
}

function chatPreview(members: HubMessage[], match: HubMessage) {
  const ordered = chatReadingOrder(members);
  const limit = 5;
  const start = Math.max(0, Math.min(ordered.length - limit, ordered.indexOf(match)));
  return ordered.slice(start, start + limit).map((row, i, visible) => {
    const previous = visible[i - 1];
    // Both the projection and Beeper's bounded actor field can fall back to a provider ID.
    const sender = row.sender === row.senderId || row.sender === row.senderId?.slice(0, 256) ? null : row.sender;
    const sameSender = sender && row.senderId && previous?.senderId === row.senderId && previous.sender === sender;
    return {
      key: row.key, sender, occurredAt: row.occurredAt, ...summaryText(row),
      ...(sameSender && { sameSender: true as const }),
    };
  });
}

function summary(group: Discussion, match: HubMessage): HubMessage {
  const first = group.members[0], newest = group.members.at(-1)!;
  const chat = match.chatKind === "dm" || match.chatKind === "group";
  const liveReview = group.members.reduce<HubMessage["liveReview"]>((last, row) => row.liveReview ?? last, undefined);
  return {
    ...match, ...summaryText(match),
    ...(liveReview && { liveReview }),
    ...(chat && group.members.length > 1 && { discussionPreview: chatPreview(group.members, match) }),
    area: group.areaFrom.area, areaMethod: group.areaFrom.areaMethod,
    discussionKey: first.key, discussionLatestKey: newest.key, discussionCount: group.members.length,
    discussionStartedAt: timelineAt(first), discussionEndedAt: timelineAt(newest),
    ...(group.members.some((row) => row.status !== match.status || row.delivery !== match.delivery) &&
      { discussionMixedDelivery: true }),
    needsReview: group.members.some((row) => row.needsReview),
    quiet: isQuiet(group), quietMethod: group.visibilityFrom?.quiet === undefined ? "rules" : "owner",
  };
}

export const pageTextBudget = 256_000;
export type Hydrate = (row: HubMessage) => HubMessage | undefined;

function publicMessage({ searchMatch: _, quietDiscussionKey: _quiet, ...row }: HubMessage) {
  return row;
}

/** Members belong to one scope, in ascending key order. Start at the selection so a body
 * budget break can never displace it. A directional page starts just beyond its boundary. */
export function anchoredPage(
  members: readonly HubMessage[], query: HubQuery, hydrate: Hydrate = (row) => row,
): HubPage {
  const anchor = members.findIndex((row) => row.key === query.anchorKey);
  const start = anchor + (query.direction === "older" ? -1 : query.direction === "newer" ? 1 : 0);
  const first = anchor >= 0 && members[start] && hydrate(members[start]);
  if (!first) return { messages: [], nextCursor: null, newerCursor: null };
  const messages = [publicMessage(first)];
  let budget = pageTextBudget - first.text.length;
  let low = start, high = start;
  let older = query.direction !== "newer", newer = query.direction !== "older";
  while (messages.length < (query.limit ?? 30) && (older || newer)) {
    const before = older && (!newer || start - low <= high - start);
    const candidate = members[before ? low - 1 : high + 1];
    const row = candidate && hydrate(candidate);
    if (!row || row.text.length > budget) {
      if (before) older = false;
      else newer = false;
      continue;
    }
    if (before) { low--; messages.push(publicMessage(row)); }
    else { high++; messages.unshift(publicMessage(row)); }
    budget -= row.text.length;
  }
  return {
    messages, nextCursor: low > 0 ? members[low].key : null,
    newerCursor: high < members.length - 1 ? members[high].key : null,
  };
}

/** Group the retained window before search, visibility, owner filters or keyset paging. */
export function groupLocalMessages(
  messages: readonly HubMessage[], query: HubQuery, hydrate?: Hydrate,
): HubPage {
  const grouped = query.view === "discussions";
  let groups: Discussion[];
  if (query.discussionKey) {
    const group = discussions(messages).find((item) => item.members[0].key === query.discussionKey);
    if (query.anchorKey) return anchoredPage(group?.members ?? [], query, hydrate);
    groups = group?.members.map(single) ?? [];
  } else {
    groups = grouped ? discussions(messages) : messages.map(single);
  }
  const areaCounts: Record<HubArea, number> = { work: 0, research: 0, projects: 0, personal: 0 };
  const channelCounts: Record<string, number> = Object.create(null);
  const sourceCounts: Record<string, number> = Object.create(null);
  let total = 0, reviewCount = 0, groupCount = 0, dmCount = 0, emailCount = 0, quietCount = 0;
  let oldest: HubMessage | undefined, newest: HubMessage | undefined;
  const results: { group: Discussion; match: HubMessage; latest: HubMessage }[] = [];
  for (const group of groups) {
    const matches = group.members.filter((row) =>
      (!query.status || row.status === query.status) && (!query.q || row.searchMatch));
    const last = matches.at(-1);
    if (!last) continue;
    const area = group.areaFrom.area ?? "personal";
    const areaMatch = !query.area || query.area === area;
    const kindMatch = !query.chatKind || query.chatKind === last.chatKind;
    const sourceMatch = !query.source || query.source === last.source;
    const scopeMatch = sourceMatch && (!query.conversationKey || query.conversationKey === last.conversationKey);
    const reviewed = query.needsReview === undefined ? matches : matches.filter((row) => row.needsReview === query.needsReview);
    const match = (query.channel ? reviewed.filter((row) => row.channel === query.channel) : reviewed).at(-1);
    if (grouped) {
      // Hosted Quiet also expires when an edit or retention changes the discussion's first receipt.
      const saved = group.visibilityFrom?.quietDiscussionKey;
      if (saved && saved !== group.members[0].key) group.visibilityFrom = undefined;
      const quiet = isQuiet(group);
      if (quiet && match && scopeMatch && kindMatch && areaMatch) quietCount++;
      if (query.visibility !== "all" && quiet !== (query.visibility === "quiet")) continue;
    }
    // Switching type drops a pinned conversation and incompatible sources.
    // Email also clears both chat intent filters. Area and Quiet keep them.
    if (areaMatch && (sourceMatch || !hubSourceFitsKind(query.source, last.chatKind))) {
      if (last.chatKind === "email") emailCount++;
      if (match && last.chatKind === "group") groupCount++;
      if (match && last.chatKind === "dm") dmCount++;
    }
    if (!scopeMatch || !kindMatch) continue;
    if (match) areaCounts[area]++;
    if (!areaMatch) continue;
    if (matches.some((row) => row.needsReview && (!query.channel || row.channel === query.channel))) reviewCount++;
    for (const channel of new Set(reviewed.map((row) => row.channel))) {
      channelCounts[channel] = (channelCounts[channel] ?? 0) + 1;
    }
    if (!match) continue;
    total++;
    sourceCounts[last.source] = (sourceCounts[last.source] ?? 0) + 1;
    const first = group.members[0], latest = group.members.at(-1)!;
    if (!oldest || first.key < oldest.key) oldest = first;
    if (!newest || latest.key > newest.key) newest = latest;
    if (query.cursor && latest.key >= query.cursor) continue;
    results.push({ group, match, latest });
  }
  results.sort((a, b) => byKey(b.latest, a.latest));
  const page: HubMessage[] = [];
  let budget = pageTextBudget;
  let scanned = 0, lastKey: string | null = null;
  for (; scanned < results.length; scanned++) {
    if (page.length >= (query.limit ?? 30)) break;
    const { group, match, latest } = results[scanned];
    // A mail body can expire between the summary scan and this explicit detail read.
    const detail = query.discussionKey && match.status === "imported" && hydrate ? hydrate(match) : match;
    if (!detail) continue;
    const row = publicMessage(grouped ? summary(group, match) : detail);
    if (page.length && row.text.length > budget) break;
    page.push(row);
    lastKey = latest.key;
    budget -= row.text.length;
  }
  return {
    messages: page, nextCursor: scanned < results.length ? lastKey : null,
    total, reviewCount, quietCount, areaCounts, channelCounts, sourceCounts, groupCount, dmCount, emailCount,
    oldestAt: oldest ? timelineAt(oldest) : null, newestAt: newest ? timelineAt(newest) : null,
  };
}
