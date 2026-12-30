import { Archive, Hash, MessagesSquare, Pin } from "lucide-react";
import type { HubArea, HubPage, HubQuery, HubStatus } from "@/lib/hub-types";
import { cn } from "@/lib/utils";
import { messageDay } from "./dates";
import { areaNames, historyWindows, intentName, routeName, showHubSource } from "./labels";
import { sourceName, sources, statuses } from "./message-row";
import { PinButton } from "./review";

type Props = { page: HubPage; filters: HubQuery; filter: (next: HubQuery) => void };
const choice = "flex w-full min-w-0 cursor-pointer items-center gap-2 rounded-lg px-3 py-2 text-left text-foreground/75 hover:bg-foreground/5 focus-visible:outline-2 aria-pressed:bg-foreground/10 aria-pressed:font-semibold aria-pressed:text-foreground";
const count = "ml-auto text-xs font-normal tabular-nums text-foreground/60";
const number = (value: number | undefined) => value?.toLocaleString("en-GB");
const select = "min-h-9 min-w-0 max-w-full truncate rounded-lg bg-background px-2 text-sm focus-visible:outline-2";
const compact = "min-h-9 min-w-0 max-w-full grow truncate rounded-lg px-1 text-sm font-medium focus-visible:outline-2 md:hidden";

export function compatibleSource(source: string | undefined, kind: HubQuery["chatKind"]) {
  if (!source || !kind) return true;
  if (kind === "email") return source === "lrz" || source === "gmail";
  return source === "whatsapp" || source === "beeper" || (source === "slack" && kind === "dm");
}

export function channelFilter(filters: HubQuery, value?: HubArea | "archive"): HubQuery {
  const { visibility: _visibility, area: _area, conversationKey: _scope, ...rest } = filters;
  return value === "archive" ? { ...rest, visibility: "quiet" } : { ...rest, area: value };
}

export function ChannelOverview({ page, filters, filter }: Props) {
  const areas = page.areas ?? Object.keys(areaNames) as HubArea[];
  const archived = filters.visibility === "quiet";
  const counts = archived || filters.conversationKey ? undefined : page.areaCounts;
  // The existing archive count is narrowed by a project or pin, but Archive opens globally.
  const archiveCount = filters.area || filters.conversationKey ? undefined : page.quietCount;
  const total = counts && areas.reduce((sum, area) => sum + counts[area], 0);
  const show = (area?: HubArea | "archive") => filter(channelFilter(filters, area));
  return (
    <div aria-label="Channels" className="flex min-w-0 items-center gap-0.5 md:flex-col md:items-stretch" role="group">
      <h3 className="hidden px-3 pb-2 text-xs font-medium text-foreground/65 md:block">Channels</h3>
      <select aria-label="Channel" className={compact}
        value={archived ? "archive" : filters.conversationKey ? "pinned" : filters.area ?? ""} onChange={(e) => show((e.target.value || undefined) as HubArea | "archive" | undefined)}>
        {filters.conversationKey && <option value="pinned" disabled>Channels</option>}
        <option value="">All channels</option>
        {areas.map((area) => <option key={area} value={area}>{areaNames[area]}</option>)}
        <option value="archive">Archive{archiveCount !== undefined && " (" + number(archiveCount) + ")"}</option>
      </select>
      <button aria-pressed={!archived && !filters.area && !filters.conversationKey} className={cn(choice, "hidden md:flex")} onClick={() => show()}>
        <MessagesSquare aria-hidden className="size-4" />All channels <span className={count}>{number(total)}</span>
      </button>
      {areas.map((area) => (
        <button aria-pressed={filters.area === area} className={cn(choice, "hidden md:flex")} key={area} onClick={() => show(area)}>
          <Hash aria-hidden className="size-4" />{areaNames[area]}<span className={count}>{number(counts?.[area])}</span>
        </button>
      ))}
      <div className="mx-3 my-2 hidden border-t md:block" />
      <button aria-pressed={archived} className={cn(choice, "hidden md:flex")} onClick={() => show("archive")}>
        <Archive aria-hidden className="size-4" />Archive <span className={count}>{number(archiveCount)}</span>
      </button>
    </div>
  );
}

export function Conversations({ page, filters, filter, refresh, onAuthError }: Props & { refresh: () => void; onAuthError: () => void }) {
  const { conversationKey } = filters;
  const { scope, pinned = [] } = page;
  const active = pinned.findIndex((chat) => chat.conversationKey === conversationKey);
  return (
    <>
      {pinned.length > 0 && (
        <div aria-label="Pinned" className="flex min-w-0 flex-col gap-0.5" role="group">
          <h3 className="hidden px-3 pb-2 text-xs font-medium text-foreground/65 md:block">Pinned</h3>
          <select aria-label="Pinned" className={compact} value={active} onChange={(e) => {
            filter({ conversationKey: pinned[Number(e.target.value)]?.conversationKey });
          }}>
            <option value={-1}>Pinned</option>
            {pinned.map((chat, index) => <option value={index} key={chat.conversationKey}>{chat.chatName} ({number(chat.count)})</option>)}
          </select>
          {pinned.map((chat) => (
            <button aria-pressed={conversationKey === chat.conversationKey} className={cn(choice, "hidden md:flex")}
              key={chat.conversationKey} onClick={() => filter({ conversationKey: chat.conversationKey })}
              title={[chat.chatName, chat.network, chat.account].filter(Boolean).join(" / ")}>
              <Pin aria-hidden className="size-3.5 shrink-0" />
              <bdi className="truncate">
                {chat.chatName}
                {(chat.account || chat.network) && pinned.some((other) => other !== chat && other.chatName === chat.chatName) && ` (${chat.account ?? chat.network})`}
              </bdi>
              <span className={count}>{number(chat.count)}</span>
            </button>
          ))}
        </div>
      )}
      {scope && scope.conversationKey === conversationKey && (
        <div className="col-span-full flex min-w-0 flex-wrap items-center justify-between gap-1 px-2">
          <div className="min-w-0 max-w-full [overflow-wrap:anywhere]">
            <h3 className="line-clamp-1 font-medium md:line-clamp-none"><bdi>{scope.chatName}</bdi></h3>
            <p className="line-clamp-1 text-xs text-foreground/70 md:line-clamp-none">
              {scope.network} {scope.chatKind === "email" ? "thread" : scope.chatKind === "group" ? "group" : "DM"}{scope.account && <> on <bdi>{scope.account}</bdi></>}
            </p>
          </div>
          <PinButton onAuthError={onAuthError} conversationKey={conversationKey} pinned={active !== -1} refresh={refresh} thread={scope.chatKind === "email"} />
        </div>
      )}
    </>
  );
}

export function Coverage({ page }: { page: HubPage }) {
  const oldest = page.oldestAt && messageDay(page.oldestAt);
  const newest = page.newestAt && messageDay(page.newestAt);
  if (page.receiptWindowDays) return (
    <>
      <span>{historyWindows(page)}, Berlin time</span>
      {oldest && newest && <span>{oldest === newest ? oldest : `${oldest} to ${newest}`}</span>}
    </>
  );
  if (!oldest || !newest) return <>Last {page.windowDays ?? 7} days, Berlin time</>;
  return <>{oldest === newest ? oldest : `${oldest} to ${newest}`}, Berlin time</>;
}

export function Filters({ page, filters, filter, channels, mode }: Props & {
  channels: string[]; mode: "private" | "hosted" | "development";
}) {
  const local = mode === "private";
  const imports = mode === "hosted" && (page.receiptWindowDays !== undefined || filters.status === "imported");
  const sourceNames = new Set([...Object.keys(sources), ...Object.keys(page.sourceCounts ?? {}), ...page.messages.map((row) => row.source)]);
  if (local || imports) sourceNames.add("lrz");
  const choices = mode === "hosted" ? (imports ? page.channels ?? [] : []) : channels;
  const routes = new Set([...choices, ...Object.keys(page.channelCounts ?? {}), ...page.messages.map((row) => row.channel)]);
  if (filters.source) sourceNames.add(filters.source);
  if (filters.channel) routes.add(filters.channel);
  const email = filters.source === "lrz" || filters.chatKind === "email";
  return (
    <div className="grid grid-cols-2 gap-2 pb-3 sm:grid-cols-4" id="message-filters">
      {mode !== "development" && (
        <select aria-label="Conversation" className={select} value={filters.chatKind ?? ""}
          onChange={(e) => {
            const chatKind = (e.target.value || undefined) as HubQuery["chatKind"];
            filter({ ...filters, chatKind, conversationKey: undefined,
              source: compatibleSource(filters.source, chatKind) ? filters.source : undefined,
              needsReview: chatKind === "email" ? undefined : filters.needsReview,
              channel: chatKind === "email" ? undefined : filters.channel });
          }}>
          <option value="">All types</option>
          <option value="group">Groups ({number(page.groupCount)})</option>
          <option value="dm">DMs ({number(page.dmCount)})</option>
          {(local || imports || Boolean(page.emailCount) || filters.chatKind === "email") && <option value="email">Email ({number(page.emailCount)})</option>}
        </select>
      )}
      <select aria-label="Source" className={select} value={filters.source ?? ""}
        onChange={(e) => {
          const source = e.target.value || undefined;
          filter({ ...filters, source, conversationKey: undefined,
            chatKind: compatibleSource(source, filters.chatKind) ? filters.chatKind : undefined,
            needsReview: source === "lrz" ? undefined : filters.needsReview,
            channel: source === "lrz" ? undefined : filters.channel });
        }}>
        <option value="">All sources</option>
        {[...sourceNames].filter(showHubSource).map((name) => <option key={name} value={name}>{name === "beeper" ? "Other Beeper" : sourceName(name)}</option>)}
      </select>
      <select aria-label="Status" className={select} value={filters.status ?? ""}
        onChange={(e) => filter({ ...filters, status: (e.target.value || undefined) as HubStatus | undefined })}>
        <option value="">All states</option>
        {Object.entries(statuses).map(([id, name]) => (id !== "local" || local) && (id !== "imported" || imports) &&
          <option key={id} value={id}>{name}</option>)}
      </select>
      {local ? (
        <select aria-label="Intent" className={select} disabled={email} value={filters.channel ?? ""}
          onChange={(e) => filter({ ...filters, channel: e.target.value || undefined })}>
          <option value="">All intents</option>
          {page.channels?.map((name) => <option key={name} value={name}>{intentName(name)}</option>)}
        </select>
      ) : (
        <select aria-label={imports ? "Intent or delivery route" : "Delivery route"} className={select} disabled={email} value={filters.channel ?? ""}
          onChange={(e) => filter({ ...filters, channel: e.target.value || undefined })}>
          <option value="">{imports ? "All intents and routes" : "All routes"}</option>
          {[...routes].filter((name) => showHubSource(name) && name !== "lrz").map((name) =>
            <option key={name} value={name}>{routeName(page, name)}</option>)}
        </select>
      )}
      <div className="col-span-full flex flex-wrap items-baseline justify-between gap-2 px-1 text-xs text-foreground/65">
        <Coverage page={page} />
        {local && (
          <label className="flex items-center gap-1.5">
            <input checked={!!filters.needsReview} disabled={email} onChange={(e) => filter({ ...filters, needsReview: e.target.checked || undefined })} type="checkbox" />
            Needs review ({number(page.reviewCount)})
          </label>
        )}
      </div>
    </div>
  );
}
