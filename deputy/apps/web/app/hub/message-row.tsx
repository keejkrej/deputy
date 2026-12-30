import { ChevronRight, Info, Mail } from "lucide-react";
import type { ReactNode } from "react";
import type { HubMessage, HubStatus } from "@/lib/hub-types";
import { cn } from "@/lib/utils";
import { time } from "../dashboard/time";
import { messageDay, messageTime, timelineDay } from "./dates";
import { areaNames, areaReason, intentName } from "./labels";
import { MessageText } from "./message-text";
import { canOrganize, Review, type MessageActions } from "./review";

export const sources: Record<string, string> = {
  whatsapp: "WhatsApp", beeper: "Beeper", gmail: "Gmail", slack: "Slack", calendar: "Calendar", manual: "Manual",
};
export const statuses: Record<HubStatus, string> = {
  local: "Local only", imported: "Imported", queued: "Queued", delivered: "Delivered", deferred: "Deferred", dropped: "Dropped", unknown: "Unknown",
};
const delivery = { local: "Local only", batch: "Batch", immediate: "Immediate", digest: "Daily digest", dropped: "Dropped", deferred: "Deferred" };
const methods = { rules: "Local rules", apple: "Apple Intelligence", owner: "Your choice", yaml: "Routing rule" };
const subtle = "text-xs font-normal text-foreground/65";
const bubble = "w-fit max-w-full rounded-[18px] rounded-tl-[5px] bg-[#eff1f4] px-3.5 py-2 text-[15px] leading-[1.45] whitespace-pre-wrap [overflow-wrap:anywhere] dark:bg-[#303136] sm:max-w-[66ch]";
const avatarColors = [
  "bg-indigo-100 text-indigo-900 dark:bg-indigo-950 dark:text-indigo-200",
  "bg-rose-100 text-rose-900 dark:bg-rose-950 dark:text-rose-200",
  "bg-sky-100 text-sky-900 dark:bg-sky-950 dark:text-sky-200",
  "bg-amber-100 text-amber-900 dark:bg-amber-950 dark:text-amber-200",
  "bg-violet-100 text-violet-900 dark:bg-violet-950 dark:text-violet-200",
  "bg-cyan-100 text-cyan-900 dark:bg-cyan-950 dark:text-cyan-200",
  "bg-orange-100 text-orange-900 dark:bg-orange-950 dark:text-orange-200",
  "bg-slate-200 text-slate-900 dark:bg-slate-700 dark:text-slate-100",
];

export function sourceName(source: string) {
  if (source === "lrz") return "IMAP Mail";
  return Object.hasOwn(sources, source) ? sources[source] : source;
}

function Avatar({ name }: { name: string }) {
  const words = name.split(/[\s@]+/).filter(Boolean);
  const initials = [words[0], words.length > 1 ? words.at(-1) : null]
    .map((word) => word && Array.from(word)[0]).join("").toUpperCase();
  const color = Array.from(name).reduce((sum, char) => (sum * 31 + char.codePointAt(0)!) % avatarColors.length, 0);
  return (
    <span aria-hidden className={cn("absolute left-0 top-0 grid size-8 place-items-center rounded-[11px] text-xs font-semibold sm:size-9 sm:text-[13px]", avatarColors[color])}>
      {initials || "?"}
    </span>
  );
}

type Fragment = Pick<HubMessage, "sender" | "occurredAt" | "text" | "truncated">;
type Props = { message: HubMessage; actions?: MessageActions };

function ReviewStatus({ message, details }: { message: HubMessage; details?: boolean }) {
  const review = message.liveReview;
  if (!review || message.status !== "imported" || message.source !== "whatsapp") return null;
  const label = {
    pending: "Awaiting review", reviewing: "Reviewing…", reviewed: "Reviewed", rate_limit: "Review delayed",
    auth: "Review paused", quota: "Review paused", model: "Review paused",
    uncertain: "Review unconfirmed", failed: "Review failed",
  }[review.state];
  if (!details) return <span>{label}</span>;
  return (
    <div className="space-y-1">
      <p className={subtle}>
        {review.state === "reviewed" ? "Deputy’s review" : label}{review.intent && " · " + intentName(review.intent)}
        {review.retryAt != null && " · Retrying " + time(new Date(review.retryAt).toISOString())}
        {["auth", "quota", "model"].includes(review.state) &&
          <> · <a className="underline underline-offset-4" href="/dashboard#models">Check Deputy’s model settings</a></>}
        {review.state === "uncertain" && ". Deputy won’t retry automatically."}
      </p>
      {review.summary && <p dir="auto">{review.summary}</p>}
    </div>
  );
}

export function summaryNames({ source, chatKind, chatName, senderId, chatId }: HubMessage, sender: string | null, preview = false) {
  // Beeper can fall back to a bounded actor ID for both sender and DM title,
  // or to the room ID for a group title. Preview members already omit bare IDs.
  const isId = (value: string | null) => value === senderId || value === senderId?.slice(0, 256) || value === chatId;
  const chat = chatKind === "dm" || chatKind === "group";
  const title = chat && isId(chatName) ? null : chatName;
  const display = chat && !preview && isId(sender) ? null : sender;
  // Slack's DM title names the recipient ("Deputy").
  const contact = chatKind === "dm" && (source === "beeper" || source === "whatsapp");
  const name = display || ((contact || chatKind === "event") && title) || "Unknown sender";
  return { name, title };
}

export function MessageBubble({ message, fragment, continued, showSource, showArea, details, read, children }: {
  message: HubMessage; fragment: Fragment; continued: boolean; showSource: boolean; showArea: boolean;
  details: (trigger: HTMLButtonElement) => void; read: (trigger: HTMLButtonElement) => void; children?: ReactNode;
}) {
  const { chatKind, chatName, source, area, status } = message;
  const { sender, occurredAt, text, truncated } = fragment;
  const service = source === "beeper" && message.network ? message.network : sourceName(source);
  const { name, title } = summaryNames(message, sender, Boolean(message.discussionPreview?.length));
  const mail = chatKind === "email";
  const day = messageDay(occurredAt);
  const acrossDays = day !== timelineDay(message);
  const timestamp = (
    <button aria-haspopup="dialog" aria-label={"Message details, " + time(occurredAt)} title={"Message details · " + time(occurredAt)}
      className={cn("cursor-pointer rounded-sm tabular-nums hover:text-foreground hover:underline focus-visible:outline-2",
        continued && "absolute left-0 top-0 grid size-8 place-items-center text-[11px] text-foreground/55 pointer-fine:opacity-0 group-hover/bubble:opacity-100 focus-visible:opacity-100")}
      onClick={(event) => details(event.currentTarget)}>
      {continued && <Info aria-hidden className="hidden size-3.5 pointer-coarse:block" />}
      <time className={continued ? "pointer-coarse:sr-only" : undefined} dateTime={occurredAt}>
        {!continued && acrossDays && day + " "}{messageTime(occurredAt)}
      </time>
    </button>
  );
  return (
    <div className="group/bubble relative w-fit max-w-full pl-[42px] sm:pl-12">
      {!continued && <Avatar name={name.split("<")[0].trim()} />}
      {continued ? timestamp :
      <header className={cn("mb-1 flex flex-wrap items-baseline gap-x-2 gap-y-0.5 [overflow-wrap:anywhere]", subtle)}>
        <span className="min-w-0 text-sm text-foreground">
          <bdi className="font-semibold">{name}</bdi>
          {chatKind === "group" && <span className="text-foreground/70"> in <bdi>{title || "Unnamed group"}</bdi></span>}
        </span>
        {timestamp}
        {showSource && <>
          <span>{service}</span>
          {showArea && area && <span>#{areaNames[area]}</span>}
          {status !== "local" && status !== "imported" && <span>{message.discussionMixedDelivery ? "Mixed delivery" : statuses[status]}</span>}
          <ReviewStatus message={message} />
        </>}
      </header>}
      <div className="relative flex min-w-0 items-start gap-1">
        {mail ? (
          <button className={cn(bubble, "flex min-w-0 cursor-pointer items-start gap-2 text-left font-medium hover:bg-muted focus-visible:outline-2")}
            aria-haspopup="dialog" data-bubble="" onClick={(event) => read(event.currentTarget)}>
            <Mail aria-hidden className="mt-1 size-4 shrink-0" />
            <bdi className="min-w-0">{chatName || "No subject"}</bdi>
            <ChevronRight aria-hidden className="mt-1 size-4 shrink-0 text-foreground/65" />
          </button>
        ) : (
          <p className={cn(bubble, "min-w-0")} data-bubble="" dir="auto">
            <MessageText chatKind={chatKind} text={text} truncated={truncated} />{truncated && "…"}
          </p>
        )}
        {children}
      </div>
    </div>
  );
}

export function MessageBody({ message }: { message: HubMessage }) {
  const mail = message.chatKind === "email";
  return (
    <>
      {mail && message.source !== "lrz" && <p className={subtle}>Email preview</p>}
      <p className={mail ? "max-w-prose whitespace-pre-wrap [overflow-wrap:anywhere]" : bubble} dir="auto">
        <MessageText chatKind={message.chatKind} text={message.text} truncated={message.truncated} />
      </p>
      {message.truncated && <p className={subtle}>This message was truncated during import.</p>}
    </>
  );
}

export function OriginalMessage({ message, actions, onDetails, selected }: Props & {
  onDetails?: () => void; selected?: boolean;
}) {
  const { account, channel, chatId, chatKind, sender, senderId, sessionId, status, area, chatName } = message;
  const { name } = summaryNames(message, sender);
  const imported = status === "imported";
  const receipt = !imported && status !== "local";
  const method = imported && message.method === "rules" ? "Rules" : message.method && methods[message.method];
  const editable = actions && canOrganize(message, actions);
  const service = message.source === "beeper" && message.network ? message.network : sourceName(message.source);
  const via = message.source === "whatsapp" || (message.source === "beeper" && service !== "Beeper") ? " via Beeper" : "";
  const kind = chatKind === "group" ? " group" : chatKind === "dm" ? " DM" : "";
  return (
    <article className={cn("relative min-w-0 space-y-1.5 [overflow-wrap:anywhere]",
      selected && "before:absolute before:inset-y-0.5 before:-left-2.5 before:w-0.5 before:rounded-full before:bg-sky-500/70 sm:before:-left-3.5 sm:before:w-[3px]")}
      data-original="" aria-current={selected || undefined}>
      <header className="flex flex-wrap items-center gap-x-2">
        <bdi className="font-medium">{name}</bdi>
        {onDetails ? (
          <button title="Message details" aria-label={"Message details, " + time(message.occurredAt)}
            className={cn(subtle, "inline-flex cursor-pointer items-center gap-1.5 rounded-sm hover:text-foreground hover:underline focus-visible:outline-2")}
            onClick={onDetails}>
            <time dateTime={message.occurredAt}>{time(message.occurredAt)}</time><Info aria-hidden className="size-3.5" />
          </button>
        ) : <time className={subtle} dateTime={message.occurredAt}>{time(message.occurredAt)}</time>}
      </header>
      {chatKind === "email" && <h4 className="font-medium"><bdi>{chatName}</bdi></h4>}
      <MessageBody message={message} />
      {!onDetails && <>
        <div className={cn(subtle, "flex flex-wrap items-baseline gap-x-3 gap-y-1")}>
          {area && <span>#{areaNames[area]}</span>}
          {!imported && <span>{statuses[status]}</span>}
          {receipt && message.delivery !== "imported" && <><span>{delivery[message.delivery]}</span><span>#{channel}</span></>}
          {receipt && sessionId && <a className="underline underline-offset-4" href={`/s/${encodeURIComponent(sessionId)}`}>Open agent session</a>}
        </div>
        <div className="mt-4 space-y-4 border-t pt-4">
          <ReviewStatus details message={message} />
          <dl className="flex flex-wrap gap-x-5 gap-y-2 text-xs">
            {[
              ["Source", service + kind + via], ["Account", account], [receipt ? "Received" : "Imported", time(message.receivedAt)],
              ["Chat", chatKind !== "email" && chatName !== sender ? chatName : null],
              ["Channel based on", areaReason(message)], ["Group default", status === "local" && chatKind === "group" && message.defaultArea ? areaNames[message.defaultArea] : null],
              [area && !receipt ? "Intent classified by" : "Classified by", method],
              [area ? "Original intent" : "Original channel", message.confirmed && message.predictedChannel ?
                area ? intentName(message.predictedChannel) : `#${message.predictedChannel}` : null],
              ["Intent", !receipt && chatKind !== "email" && area ? intentName(channel) : null],
              ["Channel", status === "local" && !area ? "#" + channel : null],
              ["Review", status === "local" && message.needsReview ? "Needs review" : null],
              ["Intent check", imported && message.needsReview && !message.confirmed ? "Awaiting your confirmation" : null],
              [chatKind === "email" ? "Thread ID" : "Chat ID", !imported && message.source !== "lrz" ? chatId : null],
              ["Sender ID", !imported && message.source !== "lrz" ? senderId : null], ["Event", message.type],
            ].map(([label, value]) => value && (
              <div className="min-w-0" key={label}>
                <dt className="text-foreground/70">{label}</dt>
                <dd className="select-all"><bdi>{value}</bdi></dd>
              </div>
            ))}
          </dl>
          {message.reason && chatKind !== "email" && <p className={subtle}>{message.reason}</p>}
          {editable && <Review actions={actions} key={channel} message={message} />}
        </div>
      </>}
    </article>
  );
}
