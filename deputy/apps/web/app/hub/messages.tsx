"use client";

import { RefreshCw, Search, SlidersHorizontal, X } from "lucide-react";
import { Fragment, useState } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import type { HubPage, HubQuery } from "@/lib/hub-types";
import { cn } from "@/lib/utils";
import { timelineDay } from "./dates";
import { continuesTurn, DiscussionRow } from "./discussion";
import { ChannelOverview, Conversations, Filters } from "./filters";
import { MessageHistory } from "./history";
import { areaNames, historyWindows, intentName, routeName } from "./labels";
import { sourceName, statuses } from "./message-row";
import { MessageSheet, type SheetSelection } from "./message-sheet";
import type { MessageActions } from "./review";
import { type Loaded, messageQuery, useTimeline } from "./use-hub";

type Visibility = NonNullable<HubQuery["visibility"]>;
type Props = { channels: string[]; mode: "private" | "hosted" | "development" };

export function Messages({ channels, mode }: Props) {
  const grouped = mode !== "development";
  const hosted = mode === "hosted";
  const [filters, setFilters] = useState<HubQuery>({});
  const [showFilters, setShowFilters] = useState(false);
  const [signedOut, setSignedOut] = useState(false);
  const [sheet, setSheet] = useState<SheetSelection>();
  const [pages, setPages] = useState(1);
  const visibility = filters.visibility ?? "main";
  const archived = visibility === "quiet";
  const query = messageQuery({ ...filters, q: filters.q?.trim() || undefined,
    ...(grouped && { view: "discussions", visibility }) });
  const { data, previous, error, refresh } = useTimeline(query, pages, filters.q ? 250 : 0, Boolean(sheet) || signedOut);
  if (signedOut || error === "auth") {
    return <p className="m-auto p-4" role="alert"><a className="underline" href="/hub">Sign in again to see messages</a></p>;
  }
  const onAuthError = () => { setSheet(undefined); setSignedOut(true); };
  const summary: HubPage = data ?? (previous && { ...previous, quietCount: undefined, areaCounts: undefined }) ?? { messages: [], nextCursor: null };
  const scope = filters.conversationKey && summary.scope?.conversationKey === filters.conversationKey ? summary.scope : undefined;
  const filter = (next: HubQuery) => { setFilters(next); setPages(1); };
  const actions = grouped && data ? {
    hosted, channels: data.channels ?? [], areas: data.areas,
    pinned: new Set(hosted ? [] : data.pinned?.map((chat) => chat.conversationKey)),
    refresh, onAuthError,
  } : undefined;
  const active = [
    filters.chatKind && ({ dm: "DMs", group: "Groups", email: "Email" })[filters.chatKind],
    filters.source && sourceName(filters.source), filters.status && statuses[filters.status],
    filters.channel && (mode === "private" ? intentName(filters.channel) : routeName(summary, filters.channel)),
    filters.needsReview && "Needs review",
  ].filter(Boolean);
  return (
    <section aria-label="Messages" className={cn("flex min-h-0 min-w-0 flex-1 flex-col md:pb-3", grouped && "md:flex-row md:pr-3")}>
      {grouped && (
        <aside aria-label="Message navigation" className="grid max-h-[28%] min-w-0 grid-cols-[minmax(0,1fr)_minmax(0,42%)] gap-x-2 overflow-y-auto px-3 pb-1 md:flex md:max-h-none md:w-56 md:shrink-0 md:flex-col md:gap-6 md:pt-4 lg:w-60">
          <ChannelOverview page={summary} filters={filters} filter={filter} />
          {!hosted && <Conversations onAuthError={onAuthError} page={summary} filters={filters} filter={filter} refresh={refresh} />}
        </aside>
      )}
      <div className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-card md:rounded-2xl">
        <div className="max-h-[50%] shrink-0 overflow-y-auto border-b border-foreground/[.07] px-3 sm:px-5">
          <div className="flex flex-wrap items-center justify-between gap-1 py-1.5 sm:gap-2 sm:py-2.5">
            <h2 className="sr-only md:not-sr-only md:min-w-0 md:flex-1 md:truncate md:px-1 md:text-base md:font-semibold">
              {scope ? <bdi>{scope.chatName}</bdi> : archived ? "Archive" : filters.area ? areaNames[filters.area] : grouped ? "All channels" : "Messages"}
            </h2>
            <div className="ml-auto flex min-w-0 grow items-center justify-end gap-1 md:w-2/3 md:max-w-sm" role="search">
              <label className="relative min-w-20 grow">
                <Search aria-hidden className="absolute left-3 top-2.5 size-4 text-foreground/60" />
                <Input aria-label="Search messages" autoComplete="off" className="rounded-full border-0 bg-background pl-9 shadow-none placeholder:text-foreground/55 dark:bg-background"
                  maxLength={200} onChange={(e) => filter({ ...filters, q: e.target.value || undefined })}
                  placeholder="Search messages" spellCheck={false} type="search" value={filters.q ?? ""} />
              </label>
              <Button aria-expanded={showFilters} aria-label="Filters" aria-controls={showFilters ? "message-filters" : undefined}
                className={cn("text-foreground/70", (showFilters || active.length > 0) && "bg-muted text-foreground")}
                onClick={() => setShowFilters(!showFilters)} size="icon" title="Filters" variant="ghost">
                <SlidersHorizontal aria-hidden />
              </Button>
              <Button aria-label="Refresh messages" className="hidden text-foreground/70 sm:inline-flex" onClick={refresh} size="icon" title="Refresh messages" variant="ghost">
                <RefreshCw aria-hidden />
              </Button>
            </div>
          </div>
          {archived && (
            <p className="px-1 pb-3 text-xs leading-relaxed text-foreground/65">
              {!hosted && "Some low-priority messages are archived automatically. "}
              {summary.receiptWindowDays ? `Archive covers ${historyWindows(summary)}.` :
                `Archive uses the same ${summary.windowDays ?? (hosted ? 7 : 30)}-day history.`}
              {" "}Choose Restore in the message menu to bring an exchange back.
            </p>
          )}
          {showFilters && <Filters channels={channels} filter={filter} filters={filters} mode={mode} page={summary} />}
          {(active.length > 0 || filters.conversationKey) && (
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1 px-1 pb-2 text-xs">
              {active.map((name) => <span className="text-foreground/70" key={String(name)}>{name}</span>)}
              <button className="inline-flex cursor-pointer items-center gap-1 font-medium hover:underline" onClick={() => filter({ area: filters.area, q: filters.q, visibility: filters.visibility })}>
                <X aria-hidden className="size-3" />{filters.conversationKey ? "Exit conversation" : "Clear filters"}
              </button>
            </div>
          )}
          {!grouped && data?.messages.some((row) => row.status === "queued") && (
            <p className="pb-2 text-sm text-foreground/70">Local queues don’t send messages to the agent.</p>
          )}
        </div>
        {error ? (
          <p className="m-auto p-4" role="alert">
            Messages couldn’t load. <button className="cursor-pointer underline" onClick={refresh}>Try again</button>
          </p>
        ) : !data ? <p className="m-auto p-4 text-foreground/70" role="status">Loading messages…</p> : (
          <Timeline actions={actions} key={query} open={setSheet} filtered={Object.entries(filters).some(([name, value]) => name !== "visibility" && Boolean(value))}
            page={data} pages={pages} loadEarlier={() => setPages(pages + 1)} showArea={!filters.area} visibility={visibility} />
        )}
      </div>
      {sheet && <MessageSheet actions={actions} selection={sheet} close={() => setSheet(undefined)} />}
    </section>
  );
}

export function Timeline({ actions, page, pages, loadEarlier, filtered, showArea, visibility, open }: {
  open: (selection: SheetSelection) => void;
  actions?: MessageActions; page: Loaded; pages: number; loadEarlier: () => void;
  filtered: boolean; showArea: boolean; visibility: Visibility;
}) {
  const rows = page.messages.slice().reverse();
  const receiptsOnly = actions?.hosted && !page.receiptWindowDays;
  return (
    <MessageHistory page={page}>
      {page.nextCursor && (
        <div className="pt-3 text-center">
          <Button disabled={pages > page.pages} onClick={loadEarlier} size="sm" variant="ghost">{pages > page.pages ? "Loading…" : "Load earlier"}</Button>
        </div>
      )}
      {rows.map((row, index) => {
        const previous = rows[index - 1];
        const day = timelineDay(row);
        const newDay = !previous || day !== timelineDay(previous);
        return (
          <Fragment key={row.discussionKey ?? row.key}>
            {newDay && <h3 className="pt-5 text-center text-xs font-medium text-foreground/60">{receiptsOnly && "Received "}{day}</h3>}
            <DiscussionRow open={open} actions={actions} message={row} showArea={showArea} continued={!newDay && Boolean(continuesTurn(previous, row))} />
          </Fragment>
        );
      })}
      {!rows.length && (
        <div className="grid min-h-[65%] place-content-center gap-1 p-4 text-center" role="status">
          <p className="font-medium">{filtered ? "No matching messages" : visibility === "quiet" ? "Archive is empty" : "No messages yet"}</p>
          <p className="text-foreground/70">
            {page.nextCursor ? "Load earlier messages to keep searching." : filtered ? "Try another search or clear the filters." :
              visibility === "quiet" ? "Use the message menu to archive an exchange." : visibility === "main" && page.quietCount ?
              "Open Archive to see archived messages." : actions?.hosted ? "Open Accounts to check sources and imports." :
              "Check Accounts to see which sources are connected."}
          </p>
        </div>
      )}
    </MessageHistory>
  );
}
