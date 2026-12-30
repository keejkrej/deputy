import {
  Activity as Pulse, ArrowUpRight, CircleAlert, CircleCheck, CircleDashed, Clock3, Inbox,
  Info, ListChecks, MessagesSquare, Monitor, PauseCircle, type LucideIcon,
} from "lucide-react";
import type { ReactNode } from "react";
import { Button } from "@/components/ui/button";
import type { Dashboard, DashboardHub } from "@/lib/dashboard";
import { cn } from "@/lib/utils";
import { WARN_DAYS } from "../../../../agent/lib/t3/health";
import { DashboardDialog } from "./dashboard-dialog";
import { googleIssue } from "./source-status";
import { time } from "./time";

type Props = { data: Dashboard };
type Reviews = DashboardHub["reviews"];
const session = (id: string) => "/s/" + encodeURIComponent(id);
const muted = "text-foreground/65";
const warning = "text-amber-800 dark:text-amber-300";
const link = "font-medium underline-offset-4 hover:underline focus-visible:outline-2";
const quantity = (n: number, unit: string) => n.toLocaleString("en-GB") + " " + unit + (n === 1 ? "" : "s");

function label(name: string) {
  switch (name) {
    case "agent": return "Deputy";
    case "factory": return "Deputy feedback";
    case "t3-connect": return "T3 Code";
    case "machine-health": return "T3 access";
    case "google-health": return "Google connection";
    case "gmail-labeled": case "gmail": return "Gmail";
    case "whatsapp": return "WhatsApp";
    case "review": return "Message review";
    default: return (name[0]?.toUpperCase() ?? "") + name.slice(1).replace(/[-_.]/g, " ");
  }
}

// Broker-generated titles repeat the rule slug already shown as a source below.
function taskTitle(item: Dashboard["items"][number]) {
  const prefix = item.trigger + ": ";
  return item.title.startsWith(prefix) ? item.title.slice(prefix.length).trim() || label(item.trigger) : item.title;
}

function reviewState({ modelState, alert }: Reviews) {
  if (alert === "quota") return "WhatsApp reviews paused. The model has reached its limit.";
  if (alert === "auth") return "WhatsApp reviews paused. Check your API key.";
  if (alert === "model") return "WhatsApp reviews paused. Choose an available model.";
  if (modelState === "unavailable") return "Deputy couldn’t check the model settings.";
  if (modelState === "disabled") return "Reviews of new WhatsApp messages are off.";
  return "Deputy reviews new WhatsApp messages after 15 minutes of quiet.";
}

function StatusRow({ icon: Icon, children, href, action, issue }: {
  icon: LucideIcon; children: ReactNode; href: string; action: string; issue?: boolean;
}) {
  return (
    <a className="group flex items-start gap-3 py-3 focus-visible:outline-2" href={href}>
      <Icon aria-hidden className={cn("mt-0.5 size-4 shrink-0", issue ? warning : muted)} />
      <span className="flex min-w-0 grow flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
        <span className={cn("min-w-0", issue ? warning : muted)}>{children}</span>
        <span className="text-sm font-medium underline-offset-4 group-hover:underline">{action}</span>
      </span>
    </a>
  );
}

function WorkStatus({ data }: Props) {
  const { hub, google, machines, slack, items } = data;
  const counts = hub && [
    hub.whatsapp.count && quantity(hub.whatsapp.count, "WhatsApp message"),
    hub.lrz.count && quantity(hub.lrz.count, "IMAP email"),
  ].filter(Boolean).join(" and ");
  const reviews = hub?.reviews;
  const disabled = reviews?.modelState !== "enabled";
  const machineIssue = machines.some((m) => m.status !== "active" || m.daysLeft < WARN_DAYS || m.lastProbe?.ok === false);
  return (
    <div className="divide-y border-t">
      {machineIssue && !items.some((item) => item.trigger === "machine-health") &&
        <StatusRow icon={CircleAlert} href="#t3" action="Review T3 access" issue>A machine needs attention.</StatusRow>}
      {googleIssue(google, data.now) && !items.some((item) => item.trigger === "google-health") &&
        <StatusRow icon={CircleAlert} href="#google" action="Check Google" issue>The Google connection needs attention.</StatusRow>}
      {slack.health?.issue &&
        <StatusRow icon={CircleAlert} href="#slack" action="Check Slack" issue>Slack delivery failed.</StatusRow>}
      <StatusRow icon={Inbox} href="/hub" action="Open Hub">
        {counts ? counts + " from the last 30 days." : hub ? "No messages imported in the last 30 days." : "Messages and project channels"}
      </StatusRow>
      {reviews && (
        <StatusRow icon={disabled ? PauseCircle : Pulse} href={disabled ? "#models" : "#inbox"}
          action={disabled ? (reviews.modelState === "disabled" ? "Set up a model" : "Check model settings") : "View activity"}
          issue={Boolean(reviews.alert) || reviews.modelState === "unavailable"}>
          {reviewState(reviews)}
        </StatusRow>
      )}
    </div>
  );
}

function TaskGroup({ title, items, icon: Icon, attention }: {
  title: string; items: Dashboard["items"]; icon: LucideIcon; attention?: boolean;
}) {
  if (!items.length) return null;
  return (
    <section>
      <h3 className="mb-1 text-sm font-semibold">{title} <span className="ml-1 font-normal text-foreground/60">{items.length}</span></h3>
      <ul className="divide-y">
        {items.map((item) => (
          <li key={item.id} id={item.id} tabIndex={-1}
            className="-mx-3 flex scroll-my-3 items-start gap-3 rounded-lg px-3 py-3 outline-none target:bg-foreground/5 focus-visible:ring-2 focus-visible:ring-inset">
            <Icon aria-hidden className={cn("mt-0.5 size-4 shrink-0", attention ? warning : muted)} />
            <div className="min-w-0 grow space-y-1">
              <h4 className="font-medium">
                {item.sessionId
                  ? <a href={session(item.sessionId)} className={link}><bdi>{taskTitle(item)}</bdi> <ArrowUpRight aria-hidden className="inline size-3.5" /></a>
                  : <bdi>{taskTitle(item)}</bdi>}
              </h4>
              {item.note && <p className="max-w-prose whitespace-pre-wrap text-foreground/80">{item.note}</p>}
              <div className="flex flex-wrap gap-x-3 gap-y-1 text-xs text-foreground/65">
                {item.status === "stuck" && <span className={warning}>Blocked</span>}
                {item.status === "received" && <span>Received</span>}
                <span>{label(item.trigger)}</span>
                <span>Updated {time(item.updatedAt)}</span>
                {item.followUpAt && <span>Follow-up {time(item.followUpAt)}</span>}
              </div>
              <div className="flex flex-wrap items-center gap-x-4 gap-y-1 empty:hidden">
                {item.trigger === "factory" && <a className={link} href="#feedback">Open feedback</a>}
                {item.trigger === "machine-health" && <a className={link} href="#t3">Review T3 access</a>}
                {item.trigger === "google-health" && <a className={link} href="#google">Reconnect Google</a>}
                {item.threads.map((thread) => {
                  const name = (thread.link && thread.label || thread.machine) + (thread.supervised === false ? " (unsupervised)" : "");
                  const key = thread.machine + "/" + thread.threadId;
                  return thread.link ? (
                    <a className={cn(link, "inline-flex items-center gap-1")} href={thread.link} key={key} referrerPolicy="no-referrer">
                      {name}<ArrowUpRight aria-hidden className="size-3.5 shrink-0" />
                    </a>
                  ) : <span className={muted} key={key}>{name}</span>;
                })}
              </div>
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}

export function Work({ data }: Props) {
  const { items, hub } = data;
  const needsInput = items.filter((item) => item.status === "stuck" || (item.status === "waiting_owner" && item.statusLabel !== "Ready for review"));
  const ready = items.filter((item) => item.statusLabel === "Ready for review");
  const underway = items.filter((item) => item.status === "dispatched" || item.status === "received");
  return (
    <div className={cn("mx-auto flex flex-col gap-6", items.length ? "max-w-3xl" : "max-w-2xl")}>
      {items.length ? (
        <>
          <TaskGroup title="Needs your input" items={needsInput} icon={CircleAlert} attention />
          <TaskGroup title="Ready for review" items={ready} icon={CircleCheck} />
          <TaskGroup title="In progress" items={underway} icon={CircleDashed} />
        </>
      ) : (
        <div className="flex min-h-[min(34dvh,17rem)] flex-col items-center justify-center gap-2 py-5 text-center">
          <ListChecks aria-hidden className="mb-1 size-7 text-foreground/55" strokeWidth={1.6} />
          <h3 className="text-base font-semibold">No open work</h3>
          <p className="max-w-sm text-foreground/65">Tasks, requests for your input and results from T3 Code will appear here.</p>
          <div className="mt-2 flex flex-wrap justify-center gap-2">
            {(!hub || hub.reviews.modelState === "enabled") &&
              <Button asChild size="sm"><a href="/"><MessagesSquare aria-hidden />Ask Deputy</a></Button>}
            <Button asChild variant="outline" size="sm"><a href="#t3"><Monitor aria-hidden />Start a task in T3</a></Button>
          </div>
        </div>
      )}
      <WorkStatus data={data} />
    </div>
  );
}

function ReviewActivity({ reviews }: { reviews: Reviews }) {
  const { reviewed, reviewing, waiting, failed, uncertain, modelState } = reviews;
  return (
    <section className="space-y-2">
      <h3 className="font-semibold">WhatsApp reviews</h3>
      <p className={muted}>{reviewState(reviews)}{" "}
        {modelState !== "enabled" && <a className={cn(link, "text-foreground")} href="#models">Model settings</a>}
      </p>
      {(waiting > 0 || reviewing > 0) && (
        <p>{[waiting && quantity(waiting, "message") + " waiting", reviewing && quantity(reviewing, "review") + " in progress"].filter(Boolean).join(", ")}.</p>
      )}
      {(reviewed > 0 || failed > 0 || uncertain > 0) && (
        <p>{[
          reviewed && quantity(reviewed, "completed review"),
          failed && quantity(failed, "failed review"),
          uncertain && quantity(uncertain, "unconfirmed review"),
        ].filter(Boolean).join(", ")} for messages from the last 30 days.</p>
      )}
      <a className={cn(link, "inline-block")} href="/hub">View messages in Hub</a>
    </section>
  );
}

function Digest({ data }: Props) {
  const { latest, queued } = data.digest;
  return (
    <section className="space-y-2 outline-none" tabIndex={-1} id="digest">
      <h3 className="font-semibold">Daily digest</h3>
      {latest && <p>
        <a className={link} href={session(latest.sessionId)}>Open {latest.date} digest</a>{" "}
        ({quantity(latest.events, "event")}, {quantity(latest.openItems, "open item")})
      </p>}
      <p className={muted}>{queued > 0 && quantity(queued, "event") + " queued. "}Deputy checks for updates at 08:00 Berlin time.</p>
    </section>
  );
}

function EventDetails({ title, children }: { title: string; children: ReactNode }) {
  return (
    <DashboardDialog title="Event details" trigger={<Info aria-hidden />} iconLabel={"Details for " + title}>
      <div className="space-y-2 whitespace-pre-wrap text-foreground/75 [overflow-wrap:anywhere]">{children}</div>
    </DashboardDialog>
  );
}

const delivery = { immediate: "Immediate", batch: "Batched", deferred: "Waiting", digest: "Digest", dropped: "Skipped" };

export function Activity({ data }: Props) {
  const openIds = new Set(data.items.map((item) => item.id));
  return (
    <div className="mx-auto max-w-3xl space-y-6 divide-y [&>section:not(:last-child)]:pb-6">
      {data.hub && <ReviewActivity reviews={data.hub.reviews} />}
      <Digest data={data} />
      {data.deferred.length > 0 && (
        <section>
          <h3 className="font-semibold">Waiting for more context</h3>
          <ul className="divide-y">
            {data.deferred.map((entry, index) => (
              <li key={index} className="flex items-start gap-3 py-3">
                <Clock3 aria-hidden className="mt-0.5 size-4 shrink-0 text-foreground/60" />
                <div className="min-w-0 grow">
                  <p>{entry.subject || label(entry.trigger)}</p>
                  <p className="text-xs text-foreground/65">Next try {time(entry.dueAt)}{entry.failures > 0 && " after " + quantity(entry.failures, "failure")}</p>
                </div>
                <EventDetails title={entry.subject || label(entry.trigger)}>
                  <p>Event ID {entry.id}</p><p>Trigger {entry.trigger}</p><p>Enrichers {entry.enrichers.join(", ")}</p>
                </EventDetails>
              </li>
            ))}
          </ul>
        </section>
      )}
      <section>
        <h3 className="font-semibold">Recent events</h3>
        {data.inbox.length === 0 ? (
          <p className="mt-2 text-foreground/65">No recent events from tasks or connected services.</p>
        ) : (
          <ul className="divide-y">
            {data.inbox.map((entry, index) => {
              const href = entry.itemId && openIds.has(entry.itemId) ? "#" + entry.itemId : entry.sessionId ? session(entry.sessionId) : undefined;
              const title = entry.subject || label(entry.trigger || entry.type);
              return (
                <li className="flex items-start gap-3 py-3" key={index}>
                  <div className="min-w-0 grow">
                    {href ? <a className={link} href={href}>{title}</a> : <p>{title}</p>}
                    <p className="mt-1 flex flex-wrap gap-x-3 text-xs text-foreground/65">
                      <span>{label(entry.source)}</span><span>{delivery[entry.delivery]}</span><span>{time(entry.at)}</span>
                    </p>
                  </div>
                  <EventDetails title={title}>
                    <p>Event ID {entry.id}</p><p>Source {entry.source}</p><p>Type {entry.type}</p>
                    {entry.trigger && <p>Trigger {entry.trigger}</p>}
                    {entry.itemId && <p>Item ID {entry.itemId}</p>}
                  </EventDetails>
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </div>
  );
}
