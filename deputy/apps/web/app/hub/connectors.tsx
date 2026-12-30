"use client";

import { Check, ChevronDown, ChevronRight, LoaderCircle, Mail, MessagesSquare, RefreshCw, Settings2, X } from "lucide-react";
import { useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import type { BeeperAccount, BeeperStatus, HubConnectors } from "@/lib/hub-types";
import { cn } from "@/lib/utils";
import { time } from "../dashboard/time";
import { messageDay } from "./dates";
import { showHubSource } from "./labels";
import { available, importable, selectionFor, type AccountDraft } from "./selection";
import { hubRequest, useHub } from "./use-hub";

const states: Record<BeeperStatus["state"], string> = {
  offline: "Offline", disconnected: "Connect", discovering: "Checking…", ready: "Choose accounts",
  connecting: "Connecting…", connected: "Connected", reconnecting: "Reconnecting…", error: "Check setup",
};
const row = "flex min-w-0 items-center gap-1.5 px-2.5 py-2 text-left hover:bg-muted/40 focus-visible:outline-2 focus-visible:-outline-offset-2 sm:gap-3 sm:px-4 sm:py-3";
const warning = "text-amber-800 dark:text-amber-300";
const connected = "text-emerald-700 dark:text-emerald-400";
const muted = "text-foreground/70";

export function BeeperAccounts({ accounts, selected, onChange, local, recent, onRecentChange, disabled }: {
  accounts: BeeperAccount[]; selected: string[]; onChange: (selection: string[]) => void; local: boolean;
  recent?: boolean; onRecentChange?: (checked: boolean) => void; disabled?: boolean;
}) {
  const priority = (account: BeeperAccount) => account.network.toLowerCase() === "whatsapp" ? 0 : 1;
  const history = importable(accounts, selected);
  return (
    <fieldset className="min-w-0 space-y-3" disabled={disabled}>
      <legend className="mb-2 font-medium">Choose accounts to sync</legend>
      <div className="divide-y rounded-md border">
        {[...accounts].sort((a, b) => priority(a) - priority(b)).map((account) => {
          const checked = selected.includes(account.id);
          return (
            <label key={account.id} className="flex items-center gap-3 px-3 py-2 [overflow-wrap:anywhere] hover:bg-muted/40">
              <input checked={checked} className="size-4 shrink-0" disabled={!checked && (!available(account) || selected.length >= 64)}
                onChange={() => onChange(checked ? selected.filter((id) => id !== account.id) : [...selected, account.id])} type="checkbox" />
              <span className="flex min-w-0 grow flex-col gap-x-2 sm:flex-row sm:flex-wrap">
                <bdi className="font-medium">{account.network}</bdi>
                <bdi className={muted}>{account.name}</bdi>
              </span>
              <span className={cn("text-right text-xs first-letter:uppercase", available(account) ? muted : warning)}>
                {account.status === "connected" ? "Available" : account.status.replaceAll("_", " ")}
              </span>
            </label>
          );
        })}
      </div>
      {accounts.some((account) => !available(account)) && (
        <p className={warning}>Reconnect unavailable accounts in Beeper, then refresh the list.</p>
      )}
      {selected.length >= 64 && <p className={warning}>You can select up to 64 accounts.</p>}
      {local && onRecentChange && history.length > 0 && (
        <div className="space-y-1">
          <div className="text-sm [overflow-wrap:anywhere]" id="history-accounts">
            <p className="font-medium">{history.length} selected {history.length === 1 ? "account" : "accounts"} eligible for history</p>
            {history.map((account) => <bdi className="block" key={account.id}>{account.network} ({account.name})</bdi>)}
          </div>
          <label className="flex items-start gap-3">
            <input aria-describedby="history-accounts" checked={recent} className="mt-1 size-4 shrink-0"
              onChange={(e) => onRecentChange(e.target.checked)} type="checkbox" />
            Import incoming messages from the past 30 days
          </label>
        </div>
      )}
      <p className={cn("max-w-prose", muted)}>
        Deputy receives incoming DMs and group messages after you connect. It stores text, names and chat IDs for 30 days.
        {" "}{local ? "This device classifies messages without sending them to the agent." :
          "Deputy checks for batches to send to the agent every 15 minutes. Queues and agent sessions can retain copies longer."}
        {" "}Deputy won’t reply in Beeper.
      </p>
    </fieldset>
  );
}

export function HistoryProgress({ history, paused }: { history: NonNullable<BeeperStatus["history"]>; paused: boolean }) {
  const { imported, from, until, state, totalRooms, checkedRooms, incompleteRooms = 0, emptyRooms = 0 } = history;
  const complete = state === "complete";
  const partial = state === "partial";
  const unfinished = incompleteRooms + emptyRooms;
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-2 text-xs" role="status">
      <span className={cn("flex items-center gap-2 font-medium", partial && warning)}>
        {complete ? <Check aria-hidden className={cn("size-4", connected)} /> :
          !partial && !paused && <LoaderCircle aria-hidden className="size-4 motion-safe:animate-spin" />}
        {complete ? "Import complete" : partial ? "Partial import" : paused ? "Import paused" : "Importing from Beeper"}
      </span>
      <span>{imported.toLocaleString("en-GB")} {imported === 1 ? "message" : "messages"} imported</span>
      {checkedRooms !== undefined && totalRooms !== undefined && <span>{checkedRooms} of {totalRooms} chats checked</span>}
      <span className={muted}>Requested {messageDay(from)} to {messageDay(until)}</span>
      {partial && (
        <p className={cn("basis-full", warning)}>
          Beeper couldn’t return the full history for {unfinished} {unfinished === 1 ? "chat" : "chats"}.
          {" "}Expand Beeper and refresh accounts to retry.
        </p>
      )}
    </div>
  );
}

export function ImapSummary({ summary }: { summary: NonNullable<HubConnectors["lrz"]> }) {
  const { count, lastImportedAt, status } = summary;
  const checkFailed = status?.state === "error";
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-2 px-2.5 py-2 sm:gap-3 sm:px-4 sm:py-3">
      <Mail aria-hidden className="hidden size-5 shrink-0 min-[390px]:block" />
      <div className="min-w-0 grow">
        <p className="font-medium">IMAP Mail <span className={cn("ml-1 text-xs font-normal", muted)}>Read-only</span></p>
        <p className={cn("text-xs", muted)}>Inbox only</p>
      </div>
      <div className={cn("text-right text-xs", checkFailed ? warning : muted)} role="status">
        <p>{count ? `${count.toLocaleString("en-GB")} saved` : "No saved mail"}</p>
        {status?.state === "syncing" ? <p>Checking mail…</p> :
          status?.state === "error" ? <p>Couldn’t check mail</p> :
          status?.state === "partial" ? <p>Importing mail…</p> :
          status?.checkedAt ? <p>Last check {time(status.checkedAt)}</p> :
          lastImportedAt && <p>Last import {time(lastImportedAt)}</p>}
      </div>
    </div>
  );
}

function MacImports({ mirror, refresh }: { mirror: NonNullable<HubConnectors["mirror"]>; refresh: () => void }) {
  const sources = [
    { name: "WhatsApp", detail: "Incoming DMs and groups", unit: "message", icon: MessagesSquare, ...mirror.whatsapp },
    { name: "IMAP Inbox", detail: "Read-only", unit: "email", icon: Mail, ...mirror.lrz },
  ];
  return (
    <>
      <div className="flex items-center justify-between gap-2 px-2.5 py-2 sm:px-4">
        <div>
          <p className="font-medium">Imports from your Mac</p>
          <p className={cn("text-xs", muted)}>Last 30 days, Berlin time</p>
        </div>
        <Button aria-label="Refresh import status" onClick={refresh} size="icon-sm" title="Refresh import status" variant="ghost">
          <RefreshCw aria-hidden />
        </Button>
      </div>
      {sources.map(({ name, detail, unit, icon: Icon, count, lastImportedAt }) => (
        <div className="flex min-w-0 items-center gap-2 px-2.5 py-3 sm:gap-3 sm:px-4" key={name}>
          <Icon aria-hidden className="hidden size-5 shrink-0 min-[390px]:block" />
          <div className="min-w-0 grow">
            <p className="font-medium">{name}</p>
            <p className={cn("text-xs", muted)}>{detail}</p>
          </div>
          <div className="max-w-2/3 shrink-0 text-right" role="status" aria-label={name}>
            <p>{count.toLocaleString("en-GB")} {unit}{count !== 1 && "s"}</p>
            <p className={cn("text-xs", muted)}>{lastImportedAt ? "Last import " + time(lastImportedAt) :
              count ? "Import time unavailable" : "No recent imports"}</p>
          </div>
        </div>
      ))}
    </>
  );
}

export function Accounts({ local }: { local: boolean }) {
  const panel = useRef<HTMLDialogElement>(null);
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button aria-haspopup="dialog" aria-label="Accounts" size="sm" title={local ? "Accounts" : "Accounts and imports"} variant="ghost"
        onClick={() => { setOpen(true); panel.current?.showModal(); }}>
        <Settings2 aria-hidden /><span className="hidden sm:inline">Accounts</span>
      </Button>
      <dialog ref={panel} aria-labelledby="accounts" onClose={() => setOpen(false)}
        className="m-auto max-h-[85dvh] w-[min(44rem,94vw)] rounded-2xl bg-card p-4 text-foreground backdrop:bg-black/35 sm:p-6">
        <div className="mb-4 flex items-center justify-between">
          <h2 className="text-base font-semibold" id="accounts">Accounts</h2>
          <Button aria-label="Close accounts" onClick={() => panel.current?.close()} size="icon-sm" variant="ghost"><X aria-hidden /></Button>
        </div>
        {open && <Connectors local={local} />}
      </dialog>
    </>
  );
}

export function Connectors({ local }: { local: boolean }) {
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<AccountDraft>();
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<"auth" | "unavailable">();
  const { data, error, refresh, replace } = useHub<HubConnectors>("connectors", busy || failure === "auth" ? null : open ? 2_500 : 10_000);
  if (failure === "auth" || error === "auth") {
    return <p role="alert"><a className="underline" href="/hub">Sign in again to manage accounts</a></p>;
  }
  if (!data) return error ? (
    <p role="alert">Couldn’t load accounts. <button className="cursor-pointer underline" onClick={refresh}>Try again</button></p>
  ) : <p className={muted} role="status">Checking accounts…</p>;

  const { beeper, gmail, allowRecent: supportsRecent } = data;
  const mirror = !local && data.mirror;
  const showBeeper = !mirror || mirror.serverConfigured;
  const { accounts, selectedAccountIds, state, roster } = beeper;
  const { selected, historyIds, include, changed, command } = selectionFor(beeper, draft, local && supportsRecent);
  const active = selectedAccountIds.length > 0;
  const checking = state === "discovering" || state === "connecting";
  const selectable = state === "ready" || state === "connected" || state === "reconnecting";
  const completed = local && beeper.history?.state === "complete" ? beeper.history : null;
  const badge = completed && state === "connected" ? `${completed.imported.toLocaleString("en-GB")} imported` :
    local && state === "disconnected" ? "Connect WhatsApp" : states[state];

  async function change(action: "discover" | "connect" | "disconnect") {
    if (action === "connect" && !command) return;
    setBusy(true);
    setFailure(undefined);
    try {
      const body = JSON.stringify(action === "connect" ? command : { action });
      const status = await hubRequest<BeeperStatus>("beeper", body);
      replace({ beeper: status, gmail, allowRecent: supportsRecent, lrz: data?.lrz, mirror: data?.mirror });
      setDraft(undefined);
      setConfirm(false);
    } catch (error) {
      if (error instanceof Error && error.message === "auth") {
        setDraft(undefined);
        setConfirm(false);
        setFailure("auth");
        return;
      }
      setFailure("unavailable");
    } finally {
      setBusy(false);
    }
    refresh();
  }

  return (
    <section aria-label="Connectors" className="min-w-0 divide-y overflow-hidden rounded-lg border bg-card">
      <div className="grid divide-y">
        {mirror && <MacImports mirror={mirror} refresh={refresh} />}
        {showBeeper && <button aria-controls="beeper" aria-expanded={open} className={cn(row, "cursor-pointer")}
          onClick={() => { setOpen(!open); setConfirm(false); setDraft(undefined); }}>
          <MessagesSquare aria-hidden className="hidden size-5 shrink-0 min-[390px]:block" />
          <span className="flex min-w-0 grow flex-col gap-x-2 md:flex-row md:flex-wrap md:items-baseline">
            <span className="font-medium">{local ? "Beeper" : "Beeper on this server"}</span>
            <span className={cn("hidden text-xs sm:inline", muted)}>WhatsApp and other chats</span>
            <span className={cn("text-xs sm:hidden", state === "connected" ? connected : state === "error" ? warning : muted)}>{badge}</span>
          </span>
          <span className={cn("hidden text-right text-xs sm:inline", state === "connected" ? connected : state === "error" ? warning : muted)} role="status">
            {completed && !open ? badge : states[state]}
          </span>
          <ChevronDown aria-hidden className={cn("size-4 shrink-0", open && "rotate-180")} />
        </button>}
        {showHubSource("gmail") && <a className={row} href="/dashboard#google">
          <Mail aria-hidden className="hidden size-5 shrink-0 min-[390px]:block" />
          <span className="flex min-w-0 grow flex-col sm:flex-row sm:items-baseline sm:justify-between sm:gap-2">
            <span className="font-medium">Gmail</span>
            <span className={cn("truncate text-xs", gmail.connected ? connected : muted)}>
              {gmail.connected ? gmail.label ? `“${gmail.label}” label` : "Connected" : "Set up"}
            </span>
          </span>
          <ChevronRight aria-hidden className="size-4 shrink-0" />
        </a>}
        {local && data.lrz && <ImapSummary summary={data.lrz} />}
      </div>
      {!local && !mirror && <p className={cn("px-4 py-2 text-xs", muted)}>Manage WhatsApp and IMAP imports separately on your Mac.</p>}
      {local && beeper.history && (!completed || open) && (
        <HistoryProgress history={beeper.history} paused={state === "offline" || Boolean(beeper.error)} />
      )}
      {local && beeper.error && <p className={cn("px-4 py-2", warning)} role="alert">{beeper.error}</p>}
      {local && data.lrz?.status?.state === "error" && (
        <p className={cn("px-4 py-2", warning)} role="alert">Check access to your IMAP server and its mail settings. Deputy will retry automatically.</p>
      )}
      {showBeeper && <div className="space-y-3 p-4 leading-5 sm:leading-relaxed" hidden={!open} id="beeper">
        {!local && beeper.error && <p className={warning} role="alert">Check the Beeper setup on this server and refresh accounts.</p>}
        {failure && <p className={warning} role="alert">Couldn’t update Beeper. Refresh accounts and try again.</p>}
        {checking && <p role="status">{state === "discovering" ? "Looking for accounts in Beeper…" : "Connecting selected accounts…"}</p>}
        {state === "offline" && (
          <p>{local ? <>Run <code>npm run dev:hub</code> to start Deputy with its Beeper listener.</> : "Start Deputy’s Beeper listener on the host."}</p>
        )}
        {!checking && (!selectable || !accounts.length) && (
          <p className={cn("max-w-prose", muted)}>
            {state === "ready" && "No chat accounts found. "}
            Sign in to Beeper Server or Desktop on the same machine as Deputy. Link WhatsApp or another account in Beeper, then find it here.
            {" "}<a className="underline underline-offset-4" href="https://developers.beeper.com/desktop-api/" rel="noreferrer" target="_blank">Beeper setup</a>
          </p>
        )}
        {selectable && accounts.length > 0 && roster && (
          <BeeperAccounts accounts={accounts} disabled={busy || confirm} local={local} onChange={(ids) => setDraft({ ids, roster })} selected={selected}
            recent={include} onRecentChange={historyIds.length
              ? (checked) => setDraft({ ids: selected, roster, historyAccountIds: checked ? historyIds : undefined }) : undefined} />
        )}
        {active && beeper.lastSyncAt && <p className={cn("text-xs", muted)}>Last sync {time(beeper.lastSyncAt)} Berlin time</p>}
        {confirm && active ? (
          <div className="space-y-2">
            <p>Stop receiving messages from all selected accounts? Saved messages stay in Deputy. Beeper stays signed in.</p>
            <div className="flex flex-wrap gap-2">
              <Button disabled={busy} onClick={() => change("disconnect")} size="sm">Disconnect Beeper</Button>
              <Button disabled={busy} onClick={() => setConfirm(false)} size="sm" variant="ghost">Cancel</Button>
            </div>
          </div>
        ) : (
          <div className="flex flex-wrap items-center gap-2">
            {selectable && accounts.length > 0 && (
              <Button disabled={busy || !command} onClick={() => change("connect")} size="sm">
                {!changed && include ? "Import history" : active ? "Save selection" : "Connect selected"}
              </Button>
            )}
            {state === "offline" ? <Button onClick={refresh} size="sm" variant="outline">Check again</Button> : !checking && (
              <Button disabled={busy} onClick={() => change("discover")} size="sm" variant={accounts.length ? "outline" : "default"}>
                {accounts.length ? "Refresh accounts" : "Find accounts"}
              </Button>
            )}
            {active && <Button disabled={busy} onClick={() => setConfirm(true)} size="sm" variant="ghost">Disconnect</Button>}
          </div>
        )}
      </div>}
    </section>
  );
}
