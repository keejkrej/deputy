"use client";

import { Check, ChevronRight, ExternalLink, RefreshCw } from "lucide-react";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useState, type FormEvent, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import {
  T3_AUTHORIZE_ENDPOINT, T3_PROMPT_LIMIT, type T3ConnectHost, type T3ConnectProject, type T3ConnectResult, type T3RuntimeMode,
} from "@/lib/t3-connect-api";
import { cn } from "@/lib/utils";
import type { T3Action, T3Operation } from "./t3-connect";
import {
  deviceStatus, dispatchIntent, hasGrant, modeName, projectHelp, projectIssue, projectRequest, resultRequest,
  sameGrant, threadHref, type Dispatch, type DisplayHost, type Launch, type SelectedGrant, type SignedIn,
} from "./t3-connect-state";
import { createGrantReturn, createLaunchIntents } from "./t3-launch-intents";

type Props = { account: SignedIn; authorized?: T3RuntimeMode; notice?: ReactNode; busy?: T3Action; run: T3Operation; issue?: string };
const intents = createLaunchIntents(() => window.sessionStorage);
const grantReturn = createGrantReturn(() => window.sessionStorage);
const grantTime = new Intl.DateTimeFormat("en-GB", {
  year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit", timeZoneName: "short",
});

function ThreadResult({ launch, account, busy, run }: Pick<Props, "account" | "busy" | "run"> & { launch: Launch }) {
  const { host, thread } = launch;
  const href = threadHref(host.id, thread);
  const [reply, setReply] = useState<T3ConnectResult | null>();
  const request = resultRequest(account, launch);

  async function check() {
    if (!request || busy) return;
    setReply(undefined);
    const response = await run(request);
    setReply(response?.result && resultRequest(response.status, launch) ? response.result : null);
  }

  return (
    <div className="min-w-0 space-y-3 border-t pt-3">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <Check aria-hidden className="size-4 text-emerald-700 dark:text-emerald-400" />
        <span className="grow" role="status">{modeName(thread.runtimeMode)} · {host.name || host.id} · {reply === null ? "Reply unavailable" : reply?.status || thread.status}</span>
        <Button type="button" disabled={Boolean(busy) || !request} variant="outline" size="sm" onClick={() => void check()}>
          {busy === "result" ? "Checking…" : "Check reply"}
        </Button>
        {href && (
          <a className="inline-flex items-center gap-1 underline underline-offset-4" href={href} referrerPolicy="no-referrer">
            Open in T3 Code <ExternalLink aria-hidden className="size-3.5" />
          </a>
        )}
      </div>
      {request && reply && (
        <>
          {reply.waitingForInput ? (
            <p className="text-amber-800 dark:text-amber-300" role="status">T3 needs your input. Open the thread in T3 Code to review approvals or reply.</p>
          ) : !reply.answer && (
            <p role="status">{reply.settled ? "The thread finished without a text reply." : "No reply yet. Check again in a moment."}</p>
          )}
          {reply.answer && (
            <div className="max-h-72 overflow-y-auto whitespace-pre-wrap rounded-md bg-muted/50 p-3 [overflow-wrap:anywhere]"
              aria-label="Reply from T3" role="region" tabIndex={0}>{reply.answer}</div>
          )}
          {reply.truncated && <p className="text-xs text-foreground/75">Showing part of the reply. Open the thread in T3 Code to read the full text.</p>}
        </>
      )}
    </div>
  );
}

export function DeviceGrant({ accountId, host, disabled, canAuthorize }: {
  accountId: string; host: DisplayHost; disabled: boolean; canAuthorize: boolean;
}) {
  if (host.needsRefresh) {
    return <p role="status">Refresh the device list to check current access, then select this device again.</p>;
  }
  const valid = hasGrant(host);
  const expires = Date.parse(host.grantExpiresAt ?? "");
  const renew = valid && host.runtimeMode === "full-access";
  async function authorize(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    await grantReturn.remember(accountId, host, "full-access");
    if (form.isConnected) form.submit();
  }
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <h4 className="font-medium">Access for {host.name || host.id}</h4>
        {valid && <strong className="font-medium">{modeName(host.runtimeMode)}</strong>}
      </div>
      {Number.isFinite(expires) && (
        <p className="text-xs text-foreground/75">
          {expires <= Date.now() ? "Access expired" : valid ? "Access expires" : "Previous expiration"}{" "}
          <time dateTime={host.grantExpiresAt}>{grantTime.format(expires)}</time>
        </p>
      )}
      {canAuthorize ? (
        <form method="post" action={T3_AUTHORIZE_ENDPOINT} onSubmit={authorize} className="space-y-2">
          <input type="hidden" name="accountId" value={accountId} />
          <input type="hidden" name="hostId" value={host.id} />
          <input type="hidden" name="linkedAt" value={host.linkedAt} />
          <input type="hidden" name="runtimeMode" value="full-access" />
          {valid && host.grantId && <input type="hidden" name="grantId" value={host.grantId} />}
          <p id="t3-full-warning" className="text-foreground/80">
            Full access lets Deputy run commands and edit files without routine approvals. Choose <strong>Full access</strong> on T3’s approval page.
          </p>
          <Button type="submit" disabled={disabled} aria-describedby="t3-full-warning"
            variant={valid ? "outline" : "default"} size={valid ? "sm" : "default"}>
            {renew ? "Renew Full access" : "Authorize Full access"}
          </Button>
        </form>
      ) : (
        <p className="text-foreground/75">Sign in to Deputy to authorize or use Full access.</p>
      )}
      {valid && (
        <p className="text-xs text-foreground/70">
          Revoke access in T3 Code under Settings → Sharing &amp; access. After reauthorization, find previous threads in{" "}
          <a className="underline underline-offset-2" href="#items">Work</a>.
        </p>
      )}
    </div>
  );
}

export function ScratchTestPrompt({ project, message, setMessage }: {
  project?: T3ConnectProject;
  message: string;
  setMessage: (update: (current: string) => string) => void;
}) {
  if (project?.id !== "__deputy-scratch__" || !project.ready || message !== "") return null;
  return (
    <Button type="button" size="sm" variant="outline"
      onClick={() => setMessage((current) => current || "Reply with READY. Do not use tools or change files.")}>
      Use test prompt
    </Button>
  );
}

/** Only a confirmed dispatch persisted a Work item. Reading replies never writes one. */
export async function dispatchThread(request: Dispatch, host: T3ConnectHost, run: T3Operation, refresh: () => void) {
  const result = await run(request);
  if (!result?.thread?.itemId || result.status.state !== "signedIn" || result.status.accountId !== request.accountId) return;
  intents.confirm(request.requestId);
  refresh();
  return { accountId: request.accountId, host, thread: result.thread };
}

export function T3Hosts({ account, authorized, notice, busy, run, issue }: Props) {
  const router = useRouter();
  const { accountId, hosts } = account;
  const [fresh, setFresh] = useState(false);
  const [disconnect, setDisconnect] = useState(false);
  const [selected, setSelected] = useState<SelectedGrant>();
  const [confirmed, setConfirmed] = useState<SelectedGrant>();
  const [projects, setProjects] = useState<T3ConnectProject[]>();
  const [projectId, setProjectId] = useState("");
  const [message, setMessage] = useState("");
  const [launch, setLaunch] = useState<Launch>();
  const [preparing, setPreparing] = useState(false);
  const [retryWarning, setRetryWarning] = useState("");
  const [now, setNow] = useState(Date.now);
  const host = hosts.find((device) => sameGrant(device, selected));
  const active = !busy && !preparing && fresh && !disconnect;
  const help = projects && projectHelp(projects, host?.runtimeMode);

  // Retire expired controls even when the owner leaves the dashboard open.
  useEffect(() => {
    const next = hosts.reduce((soonest, device) => {
      const expires = Date.parse(device.grantExpiresAt ?? "");
      return expires > now ? Math.min(soonest, expires) : soonest;
    }, Infinity);
    if (!Number.isFinite(next)) return;
    const timer = window.setTimeout(() => setNow(Date.now()), Math.min(next - Date.now(), 86_400_000));
    return () => window.clearTimeout(timer);
  }, [hosts, now]);

  const loadProjects = useCallback(async (device: T3ConnectHost) => {
    const request = projectRequest(accountId, device);
    if (!request) return;
    const reply = await run(request);
    if (reply?.status.state === "signedIn" && reply.status.accountId === accountId &&
        reply.status.hosts.some((current) => sameGrant(current, device) && hasGrant(current))) {
      setProjects(reply.projects);
    }
  }, [accountId, run]);

  // Discovery is passive. Only a deliberate selection in this tab can load projects.
  const discover = useCallback(async () => {
    setFresh(false);
    setProjects(undefined);
    setProjectId("");
    setConfirmed(undefined);
    const result = await run({ action: "refresh" });
    if (result?.status.state !== "signedIn" || result.status.accountId !== accountId) return;
    const current = result.status.hosts;
    setSelected((last) => current.find((device) => sameGrant(device, last)));
    const returning = await grantReturn.consume(result.status);
    if (authorized && returning && (returning.runtimeMode ?? "approval-required") === authorized && hasGrant(returning)) {
      setSelected(returning);
      setConfirmed(returning);
      if (returning.online !== false) await loadProjects(returning);
    }
    setFresh(true);
  }, [accountId, authorized, loadProjects, run]);
  useEffect(() => { void discover(); }, [discover]);

  function select(device: T3ConnectHost, retry = false) {
    if (!active) return;
    if (!sameGrant(device, selected)) setMessage("");
    setSelected(device);
    setProjects(undefined);
    setProjectId("");
    if (retry || device.online !== false) void loadProjects(device);
  }

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (!active || !host || !projects) return;
    const intent = dispatchIntent(account, host, projects, projectId, message);
    if (!intent) return;
    setPreparing(true);
    const attempt = await intents.prepare(intent).catch(() => undefined);
    setPreparing(false);
    if (!attempt) {
      setRetryWarning("This browser couldn’t prepare a safe retry. No prompt was sent.");
      return;
    }
    setRetryWarning(attempt.saved ? "" : "Tab storage is unavailable. Check T3 before resending after a reload.");
    setLaunch(undefined);
    const confirmedLaunch = await dispatchThread(attempt.request, host, run, () => router.refresh());
    if (confirmedLaunch) {
      setLaunch(confirmedLaunch);
      setMessage("");
      setRetryWarning("");
    }
  }

  return (
    <>
      {!issue && fresh && host && sameGrant(host, confirmed) && hasGrant(host, now) && notice}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-medium">Your devices <span className="ml-1 font-normal text-foreground/70">{hosts.length}</span></h3>
        <div className="flex flex-wrap items-center gap-2">
          <Button type="button" variant="outline" size="sm" disabled={Boolean(busy) || preparing || disconnect} onClick={() => void discover()}>
            <RefreshCw aria-hidden className={busy === "refresh" ? "motion-safe:animate-spin" : ""} /> Refresh
          </Button>
          <Button type="button" variant="ghost" size="sm" disabled={Boolean(busy) || preparing} aria-expanded={disconnect}
            onClick={() => setDisconnect(!disconnect)}>Disconnect</Button>
        </div>
      </div>
      {disconnect ? (
        <div className="space-y-3">
          <p>Disconnect this T3 account and remove its device grants? Deputy requests revocation on each device. If a device is offline, revoke access in T3 Code under Settings → Sharing &amp; access. Manual MCP grants stay connected.</p>
          <div className="flex flex-wrap gap-2">
            <Button type="button" disabled={Boolean(busy)} variant="destructive"
              onClick={() => void run({ action: "signOut", accountId })}>Disconnect account</Button>
            <Button type="button" disabled={Boolean(busy)} variant="outline" onClick={() => setDisconnect(false)}>Keep connected</Button>
          </div>
        </div>
      ) : !fresh ? (
        <p role="status" className="text-foreground/70">
          {issue ? "Refresh to check your devices again." : "Looking for devices…"}
        </p>
      ) : !hosts.length ? (
        <p role="status">No devices found. On each host, enable T3 Connect in Settings → Sharing &amp; access, then refresh.</p>
      ) : (
        <div className="grid min-w-0 items-start gap-4 sm:grid-cols-[minmax(0,1fr)_minmax(0,1.65fr)] sm:gap-6">
          <ul aria-label="T3 devices" className="max-h-80 divide-y overflow-y-auto rounded-md border">
            {hosts.map((device) => (
              <li key={device.id}>
                <button aria-pressed={host === device} className="flex w-full items-center gap-2 p-3 text-left hover:bg-muted/50 focus-visible:outline-2 focus-visible:-outline-offset-2 aria-pressed:bg-muted"
                  type="button" disabled={!active} onClick={() => void select(device)}>
                  <span className="min-w-0 grow">
                    <span className="block font-medium">{device.name || device.id}</span>
                    {hosts.some((other) => other.id !== device.id && other.name === device.name) &&
                      <span className="block font-mono text-xs">{device.id}</span>}
                    <span className={cn("block text-xs", device.online !== false && hasGrant(device, now)
                      ? "text-emerald-700 dark:text-emerald-400" : "text-foreground/70")}>
                      {deviceStatus(device, now)}{hasGrant(device, now) && ` · ${modeName(device.runtimeMode)}`}
                    </span>
                  </span>
                  <ChevronRight className="size-4 shrink-0" aria-hidden />
                </button>
              </li>
            ))}
          </ul>
          <div className="min-w-0 space-y-4">
            {!host && <p className="text-foreground/75">Choose a device to authorize access or load its projects.</p>}
            {host && <DeviceGrant key={host.id + ":" + host.linkedAt + ":" + host.grantId} accountId={accountId}
              host={host} disabled={!active} canAuthorize={account.fullAccessAvailable !== false} />}
            {host?.online === false && busy !== "projects" && (
              <p role="status">This device is offline. Open T3 Code on it, then retry.</p>
            )}
            {host && hasGrant(host, now) && (busy === "projects" ? (
              <p role="status">Loading projects on {host.name}…</p>
            ) : host.online === false || !projects ? (
              <Button type="button" disabled={!active} variant="outline" onClick={() => select(host, true)}>Retry loading projects</Button>
            ) : (
              <form className="flex min-w-0 flex-col gap-3" onSubmit={submit}>
                <label className="flex min-w-0 flex-col gap-1 font-medium">
                  Project on {host.name}
                  <select className="h-10 min-w-0 rounded-md border border-input bg-card px-2 text-base font-normal focus-visible:outline-2 sm:text-sm"
                    disabled={!active || !projects.length} required value={projectId} onChange={(event) => setProjectId(event.target.value)}>
                    <option value="">{projects.length ? "Choose a project" : "No projects found"}</option>
                    {projects.map((project) => (
                      <option disabled={!project.ready} key={project.id} value={project.id}>
                        {project.name || project.id}{projects.some((p) => p.id !== project.id && p.name === project.name) ? ` (${project.id})` : ""}
                        {!project.ready && ` · ${projectIssue(project)}`}
                      </option>
                    ))}
                  </select>
                </label>
                {help && <p className="text-sm text-foreground/75" role="status">{help}</p>}
                {projects.some((p) => p.ready) && (
                  <>
                    <label className="flex flex-col gap-1 font-medium">
                      Prompt
                      <Textarea className="max-h-64 min-h-24 font-normal" disabled={!active} maxLength={T3_PROMPT_LIMIT}
                        placeholder="What should T3 work on?" required value={message} onChange={(event) => setMessage(event.target.value)} />
                    </label>
                    <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
                      <Button type="submit" disabled={!active || !projectId || !message.trim()}>
                        {busy === "dispatch" ? "Starting thread…" : host.runtimeMode === "full-access" ? "Start full-access thread" : "Start supervised thread"}
                      </Button>
                      {active && <ScratchTestPrompt project={projects.find((p) => p.id === projectId)} message={message} setMessage={setMessage} />}
                      <p className="text-xs text-foreground/70">
                        {host.runtimeMode === "full-access"
                          ? "This thread can run commands and edit files without routine approvals."
                          : "Review commands and edits in T3 Code."}{" "}
                        Deputy uses the project’s saved model. Otherwise it tries Astra 6.3 High, then Opus 5.6 High.
                      </p>
                    </div>
                  </>
                )}
              </form>
            ))}
          </div>
        </div>
      )}
      {launch && fresh && !disconnect && account.hosts.some((device) => device.id === launch.host.id && device.linkedAt === launch.host.linkedAt) && (
        <ThreadResult key={launch.thread.itemId} launch={launch} account={account} busy={busy} run={run} />
      )}
      {retryWarning && <p className="text-amber-800 dark:text-amber-300" role="alert">{retryWarning}</p>}
    </>
  );
}
