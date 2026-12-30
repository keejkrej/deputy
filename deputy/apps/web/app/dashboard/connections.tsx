import { CalendarDays, ChevronRight, Mail, MessagesSquare, MessageSquare, Plus, type LucideIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { connectorNotice } from "@/lib/connector-forms";
import type { Dashboard } from "@/lib/dashboard";
import { cn } from "@/lib/utils";
import { googleCallbackUrl, publicBaseUrl } from "../../../../agent/lib/config";
import { WARN_DAYS } from "../../../../agent/lib/t3/health";
import { DashboardDialog } from "./dashboard-dialog";
import { googleIssue } from "./source-status";
import { T3Connect } from "./t3-connect";
import { time } from "./time";

const link = "underline underline-offset-4 hover:text-foreground";
const muted = "text-foreground/70";
const warning = "text-amber-800 dark:text-amber-300";
type Props = { data: Dashboard; notice?: string };

function hasPublicUrl() {
  try { publicBaseUrl(); return true; } catch { return false; }
}

function SetupOrigin() {
  return <p>Set <code>PUBLIC_BASE_URL</code> to this deployment’s origin to enable connector setup.</p>;
}

function Notice({ code }: { code?: string }) {
  const message = connectorNotice(code);
  if (!message) return null;
  const success = code === "google-removed" || code === "t3-forgotten" || code === "t3-authorized" || code === "t3-authorized-full";
  return <p className={success ? "text-emerald-700 dark:text-emerald-400" : warning} role="status">{message}</p>;
}

function MachineForm({ machine }: { machine?: Dashboard["machines"][number] }) {
  const label = machine?.label;
  return (
    <form action="/api/connectors/t3" className="grid gap-3 sm:grid-cols-[auto_1fr_auto] sm:items-end" method="post">
      <input name="action" type="hidden" value={label ? "replace" : "connect"} />
      {machine && <input name="connection" type="hidden" value={machine.connection} />}
      {label ? (
        <input name="label" type="hidden" value={label} />
      ) : (
        <label className="flex flex-col gap-1 font-medium">
          Machine label
          <Input autoCapitalize="none" autoComplete="off" className="font-normal sm:w-36" maxLength={32} name="label"
            pattern={"[a-z0-9][a-z0-9_\\-]{0,31}"} placeholder="laptop" required spellCheck={false}
            title="Lowercase letters, digits, hyphens and underscores. Start with a letter or digit." />
        </label>
      )}
      <label className={cn("flex min-w-0 flex-col gap-1 font-medium", label && "sm:col-span-2")}>
        {label ? "New MCP URL" : "MCP URL"}
        <Input autoCapitalize="none" autoComplete="off" className="font-normal" maxLength={256} name="mcpUrl"
          placeholder="Paste your T3 Connect URL" required spellCheck={false} type="url" />
      </label>
      {label && (
        <label className="flex items-start gap-2 sm:order-last sm:col-span-full">
          <input className="mt-1 size-4 shrink-0" name="confirm" required type="checkbox" value={label} />
          Replace the machine attached to {label} after I approve the new URL.
        </label>
      )}
      <Button type="submit">{label ? "Replace in T3" : "Continue to T3"}</Button>
    </form>
  );
}

function Machine({ machine }: { machine: Dashboard["machines"][number] }) {
  const { label, status, expiresAt, daysLeft, accessLevel, lastProbe } = machine;
  const needsRenewal = status !== "active" || daysLeft < WARN_DAYS;
  const access = accessLevel === "operate" ? "Can run threads" : accessLevel === "full-access" ? "Full access" : "Read only";
  return (
    <div className="flex flex-col gap-2 border-b pb-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <p className="font-medium">{label} <span className={cn("ml-1 font-normal", muted)}>{access}</span></p>
          <p className={needsRenewal ? warning : muted}>
            {status === "needs_reauth" ? "Approval required" : `${status === "expired" ? "Expired" : "Expires"} ${time(expiresAt)}`}
          </p>
        </div>
        <form action="/api/connectors/t3" method="post">
          <input name="label" type="hidden" value={label} />
          <input name="connection" type="hidden" value={machine.connection} />
          <Button aria-label={`Renew access for ${label}`} name="action" size="sm" type="submit" value="renew" variant={needsRenewal ? "default" : "outline"}>
            Renew access
          </Button>
        </form>
      </div>
      {lastProbe ? (
        <div className={muted}>
          <p>
            <span className={lastProbe.ok ? "text-emerald-700 dark:text-emerald-400" : warning}>{lastProbe.ok ? "Reachable" : "Check failed"}</span>
            {" "}at {time(lastProbe.at)} ({lastProbe.latencyMs} ms). {machine.probesOk} of {machine.probes} recent {machine.probes === 1 ? "check" : "checks"} passed.
          </p>
          {lastProbe.links.length > 0 && <p>Linked environments include {lastProbe.links.map((env) => `${env.label} (${env.status})`).join(", ")}.</p>}
        </div>
      ) : <p className={muted}>Waiting for the first connection check.</p>}
      <div className="flex flex-wrap gap-2">
        <DashboardDialog title={`Replace URL for ${label}`} trigger="Replace URL">
          <MachineForm machine={machine} />
        </DashboardDialog>
        <DashboardDialog title={`Forget ${label}?`} trigger="Forget">
          <form action="/api/connectors/t3" className="space-y-3" method="post">
            <input name="label" type="hidden" value={label} />
            <input name="connection" type="hidden" value={machine.connection} />
            <p className={muted}>To also revoke access in T3 Code, open Settings → Sharing &amp; access on the machine.</p>
            <label className="flex items-start gap-2">
              <input className="mt-1 size-4 shrink-0" name="confirm" required type="checkbox" value={label} />
              Remove Deputy’s saved access to {label}.
            </label>
            <Button name="action" type="submit" value="forget" variant="destructive">Forget machine</Button>
          </form>
        </DashboardDialog>
      </div>
    </div>
  );
}

export function T3Workspace({ data, notice }: Props) {
  if (!hasPublicUrl()) return <SetupOrigin />;
  const { machines } = data;
  const authorized = notice === "t3-authorized" ? "approval-required" : notice === "t3-authorized-full" ? "full-access" : undefined;
  const accountNotice = authorized || notice?.startsWith("t3-auth-");
  const manualNotice = !accountNotice && notice?.startsWith("t3-") ? notice : undefined;
  return (
    <T3Connect authorized={authorized} notice={accountNotice && <Notice code={notice} />}>
      <div className="flex flex-col gap-4 border-t pt-4">
        <Notice code={manualNotice} />
        {machines.length > 0 && <h2 className="font-medium">Manual connections</h2>}
        {machines.map((machine) => <Machine key={machine.label} machine={machine} />)}
        <DashboardDialog title="Advanced MCP access">
          <div className="flex flex-col gap-4">
            <p className={muted}>
              In T3 Code, open <strong>Settings → Sharing &amp; access</strong>. Turn on T3 Connect and copy the MCP URL.
              On a headless host, run <code>t3 mcp url</code>.{" "}
              <a className={link} href="https://t3.codes/docs/outside-agents" referrerPolicy="no-referrer">Setup guide</a>
            </p>
            <MachineForm />
            <p className={cn("text-xs", muted)}>
              Choose Supervised to let Deputy start coding tasks, or Read only for inspection. Approve within 10 minutes.
            </p>
          </div>
        </DashboardDialog>
      </div>
    </T3Connect>
  );
}

export function GoogleSource({ data: { google, now }, notice }: Props) {
  if (!hasPublicUrl()) return <SetupOrigin />;
  const { services, configured } = google;
  return (
    <div className="flex flex-col gap-5 leading-relaxed [overflow-wrap:anywhere]">
      {notice?.startsWith("google-") && <Notice code={notice} />}
      {notice === "google-revoke" && <a className={link} href="https://myaccount.google.com/connections" referrerPolicy="no-referrer">Manage Google account access</a>}
      {googleIssue(google, now) === "Reconnect" && <p className={warning}>Reconnect Google to resume imports.</p>}
      {!configured ? (
        <ol className={cn("ml-4 list-decimal space-y-2", muted)}>
          <li>Enable the APIs for the services you want in <a className={link} href="https://console.cloud.google.com/apis/credentials" referrerPolicy="no-referrer">Google Cloud</a>.</li>
          <li>Create a Web application OAuth client with this exact redirect URI.
            <code className="mt-1 block select-all text-foreground">{googleCallbackUrl()}</code>
          </li>
          <li>Set <code>GOOGLE_CLIENT_ID</code> and <code>GOOGLE_CLIENT_SECRET</code> in Railway. After redeployment, return here to grant read access.</li>
        </ol>
      ) : (
        <form action="/api/connectors/google" className="flex flex-col items-start gap-3" method="post">
          <input name="action" type="hidden" value="connect" />
          <fieldset className="space-y-3">
            <legend className={cn("mb-2", muted)}>Choose the services Deputy can read. Sync runs every 15 minutes.</legend>
            {(["calendar", "gmail"] as const).map((service) => {
              const connected = services.includes(service);
              const poll = google[service];
              return (
                <div key={service}>
                  {connected && <input name="services" type="hidden" value={service} />}
                  <label className="flex items-start gap-2">
                    <input className="mt-1 size-4 shrink-0" defaultChecked={connected} disabled={connected} name="services" type="checkbox" value={service} />
                    <span>
                      <strong>{service === "calendar" ? "Google Calendar" : "Gmail"}</strong>
                      <span className={cn("block", muted)}>{service === "calendar" ? "Check your primary calendar for meetings that have ended."
                        : <>Google grants mailbox read access. Deputy imports only mail with the custom label <strong>{google.gmailLabel}</strong>.{!connected && " Create it in Gmail before connecting."}</>}</span>
                    </span>
                  </label>
                  {connected && <p className={cn("ml-6 text-xs", poll.error ? warning : muted)}>
                    {poll.error ?? (poll.lastPolledAt ? `Last checked ${time(poll.lastPolledAt)}` : "Waiting for the first sync.")}
                  </p>}
                </div>
              );
            })}
          </fieldset>
          {google.refreshExpiresAt && Date.parse(google.refreshExpiresAt) > Date.parse(now) &&
            <p>Google access expires {time(google.refreshExpiresAt)}.</p>}
          <Button type="submit">{services.length ? "Reconnect Google" : "Continue to Google"}</Button>
        </form>
      )}
      {services.length > 0 && (
        <DashboardDialog title="Disconnect Google">
          <form action="/api/connectors/google" className="mt-2 space-y-3" method="post">
            <label className="flex items-start gap-2">
              <input className="mt-1 size-4 shrink-0" name="confirm" required type="checkbox" value="revoke" />
              Revoke this Google project’s grant for all connected services. Disconnect first to switch accounts or remove a service.
            </label>
            <Button name="action" type="submit" value="disconnect" variant="destructive">Disconnect Google</Button>
          </form>
        </DashboardDialog>
      )}
    </div>
  );
}

export function SlackSource({ data: { slack } }: Props) {
  if (!hasPublicUrl()) return <SetupOrigin />;
  const { inbound, outbound, health } = slack;
  return (
    <div className="flex flex-col gap-5 leading-relaxed [overflow-wrap:anywhere]">
      {health?.issue && <p className={warning}>Last {health.issue} delivery failed at {time(health.at)}. Check the app permissions and Railway settings.</p>}
      <p className={muted}>
        Use a <a className={link} href="https://api.slack.com/apps" referrerPolicy="no-referrer">Slack app</a> in one workspace.
        Set <code>SLACK_TEAM_ID</code> and <code>SLACK_OWNER_USER_ID</code> in Railway.
      </p>
      <div>
        <p className="font-medium">Your messages to Deputy ({inbound ? "configured" : "off"})</p>
        <p className={muted}>
          Set <code>SLACK_SIGNING_SECRET</code>, grant <code>im:history</code> and subscribe to the <code>message.im</code> bot event.
          Use this request URL for Event Subscriptions.
        </p>
        <code className="mt-1 block select-all">{publicBaseUrl()}/eve/v1/slack/events</code>
      </div>
      <div>
        <p className="font-medium">Private alerts and digest ({outbound ? "configured" : "off"})</p>
        <p className={muted}>Grant <code>chat:write</code> and set <code>SLACK_BOT_TOKEN</code> in Railway. Install or reinstall the app after changing permissions.</p>
      </div>
    </div>
  );
}

function SourceLink({ href, icon: Icon, label, detail, issue }: {
  href: string; icon: LucideIcon; label: string; detail: string; issue?: boolean;
}) {
  return (
    <a className="flex items-center gap-3 py-3 hover:bg-muted/40 focus-visible:outline-2 focus-visible:-outline-offset-2" href={href}>
      <Icon aria-hidden className="size-5 shrink-0" />
      <span className="min-w-0 grow font-medium">{label}</span>
      <span className={cn("max-w-1/2 text-right text-xs sm:text-sm", issue ? warning : muted)}>{detail}</span>
      <ChevronRight aria-hidden className="size-4 shrink-0" />
    </a>
  );
}

function MacSources({ hub }: { hub: NonNullable<Dashboard["hub"]> }) {
  const sources = [
    { name: "WhatsApp", detail: "Incoming DMs and groups", unit: "message", icon: MessagesSquare, ...hub.whatsapp },
    { name: "IMAP Inbox", detail: "Read-only", unit: "email", icon: Mail, ...hub.lrz },
  ];
  return (
    <>
      <div className="flex items-center justify-between gap-3 pb-3">
        <div>
          <h2 className="font-medium">Imports from your Mac</h2>
          <p className={cn("text-xs", muted)}>Last 30 days, Berlin time</p>
        </div>
        <a className={cn(link, "shrink-0 text-sm")} href="/hub">Open Hub</a>
      </div>
      {sources.map(({ name, detail, unit, icon: Icon, count, lastImportedAt }) => (
        <div className="flex min-w-0 items-center gap-2 py-3 sm:gap-3" key={name}>
          <Icon aria-hidden className="hidden size-5 shrink-0 min-[390px]:block" />
          <div className="min-w-0 grow">
            <p className="font-medium">{name}</p>
            <p className={cn("text-xs", muted)}>{detail}</p>
          </div>
          <div className="max-w-2/3 shrink-0 text-right">
            <p>{count.toLocaleString("en-GB")} {unit}{count !== 1 && "s"}</p>
            <p className={cn("text-xs", muted)}>{lastImportedAt ? "Last import " + time(lastImportedAt) :
              count ? "Import time unavailable" : "No recent imports"}</p>
          </div>
        </div>
      ))}
    </>
  );
}

export function Connections({ data: { hub, google, slack, now } }: Props) {
  const issue = googleIssue(google, now);
  const showGoogle = Boolean(issue || google.services.length);
  const showSlack = Boolean(slack.inbound || slack.outbound || slack.health?.issue);
  return (
    <div className="flex flex-col gap-5">
      <div className="divide-y">
        {hub && <MacSources hub={hub} />}
        {(!hub || hub.serverConfigured) && (
          <SourceLink href="/hub" icon={MessagesSquare} label={hub ? "Beeper on this server" : "Hub accounts"} detail="Manage in Hub" />
        )}
        {showGoogle && (
          <SourceLink href="#google" icon={google.services.includes("gmail") ? Mail : CalendarDays}
            label={google.services.length === 2 ? "Google Calendar and Gmail" : google.services.includes("gmail") ? "Gmail" : "Google Calendar"}
            detail={issue ?? "Connected"} issue={Boolean(issue)} />
        )}
        {showSlack && (
          <SourceLink href="#slack" icon={MessageSquare} label="Slack" issue={Boolean(slack.health?.issue)}
            detail={slack.health?.issue ? "Check delivery" : slack.inbound && slack.outbound ? "Inbox and alerts" : slack.inbound ? "Inbox" : "Alerts"} />
        )}
      </div>
      {(!showGoogle || !showSlack) && (
        <DashboardDialog title="Add connection" trigger={<><Plus aria-hidden />Add connection</>}>
          <div className="divide-y">
            {!showGoogle && <SourceLink href="#google" icon={CalendarDays} label="Google" detail="Choose services" />}
            {!showSlack && <SourceLink href="#slack" icon={MessageSquare} label="Slack" detail="Inbox and private alerts" />}
          </div>
        </DashboardDialog>
      )}
    </div>
  );
}
