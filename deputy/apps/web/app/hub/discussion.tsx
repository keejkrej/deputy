import type { HubMessage } from "@/lib/hub-types";
import { cn } from "@/lib/utils";
import { messageDay } from "./dates";
import { MessageMenu } from "./message-menu";
import { MessageBubble } from "./message-row";
import type { SheetSelection } from "./message-sheet";
import type { MessageActions } from "./review";

type Props = { message: HubMessage; actions?: MessageActions };
type Fragment = Pick<HubMessage, "sender" | "occurredAt">;

function sameTurn(first: Fragment, next: Fragment) {
  const gap = Date.parse(next.occurredAt) - Date.parse(first.occurredAt);
  return Boolean(first.sender) && first.sender === next.sender && gap >= 0 && gap < 300_000 &&
    messageDay(first.occurredAt) === messageDay(next.occurredAt);
}

// Adjacent texts can have independent actions even when they share a sender line.
export function continuesTurn(previous: HubMessage | undefined, message: HubMessage) {
  return previous && message.conversationKey && previous.conversationKey === message.conversationKey &&
    (message.chatKind === "dm" || message.chatKind === "group") && previous.chatKind === message.chatKind &&
    previous.source === message.source && previous.area === message.area && previous.quiet === message.quiet &&
    previous.status === message.status && previous.liveReview?.state === message.liveReview?.state &&
    !previous.discussionMixedDelivery && !message.discussionMixedDelivery &&
    !message.discussionPreview && !previous.discussionPreview && Boolean(previous.senderId) && previous.senderId === message.senderId &&
    sameTurn(previous, message);
}

export function DiscussionRow({ message, actions, open, continued = false, showArea = true }: Props & {
  open: (selection: SheetSelection) => void; continued?: boolean; showArea?: boolean;
}) {
  const mail = message.chatKind === "email";
  const fragments = !mail && message.discussionPreview?.length ? message.discussionPreview : [message];
  const count = message.discussionCount ?? 1;
  const more = count > fragments.length || (!mail && fragments.some((row) => row.truncated));
  const select = (mode: SheetSelection["mode"], key: string) => (trigger: HTMLButtonElement) =>
    open({ message, mode, key, trigger });
  return (
    <article className={cn("min-w-0", continued ? "mt-1" : "mt-5")}>
      {fragments.map((fragment, index) => {
        const joins = index === 0 ? continued :
          Boolean(message.discussionPreview?.[index].sameSender) && sameTurn(fragments[index - 1], fragment);
        return (
          <div className={cn(index > 0 && (joins ? "mt-1" : "mt-3"))} key={fragment.key}>
            <MessageBubble continued={joins} fragment={fragment} message={message} showArea={showArea} showSource={index === 0}
              details={select("details", fragment.key)} read={select("exchange", fragment.key)}>
              {actions && <MessageMenu actions={actions} message={message} messageKey={fragment.key}
                view={select("conversation", fragment.key)} />}
            </MessageBubble>
          </div>
        );
      })}
      {more && (
        <button className="ml-[42px] cursor-pointer pt-1.5 text-foreground/70 hover:underline focus-visible:outline-2 sm:ml-12"
          aria-haspopup="dialog" onClick={(event) => select("exchange", message.key)(event.currentTarget)}>
          <span className="text-xs font-medium">{count === 1 ? "Read more" : "Show all " + count.toLocaleString("en-GB") + " messages"}</span>
        </button>
      )}
    </article>
  );
}
