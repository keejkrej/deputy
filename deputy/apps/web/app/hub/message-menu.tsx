import { ArrowLeft, ArrowUpFromLine, Archive, Check, ChevronRight, Ellipsis, Hash, MessagesSquare } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import type { HubArea, HubMessage } from "@/lib/hub-types";
import { areaNames } from "./labels";
import { canOrganize, sourceConversation, type MessageActions } from "./review";
import { hubRequest } from "./use-hub";

export function messageOptions(message: HubMessage, key: string, actions: MessageActions) {
  const allowed = canOrganize(message, actions);
  const emailThread = message.chatKind === "email" && (message.discussionCount ?? 1) > 1;
  const channel = allowed && !emailThread && (!actions.hosted || key.startsWith("hosted-")) &&
    message.area && actions.areas?.includes(message.area);
  const latest = message.discussionLatestKey ?? message.key;
  return {
    conversation: sourceConversation(message, actions) ? message.chatKind === "email" ? "View thread" : "View conversation" : null,
    channels: channel ? actions.areas : undefined,
    setChannel: (area: HubArea) => ({ key, scope: "message", area }),
    move: allowed && message.discussionKey ? {
      label: message.quiet ? "Restore" : "Archive",
      command: { discussionKey: message.discussionKey, key: latest, quiet: !message.quiet },
    } : null,
  };
}

const item = "min-h-9 cursor-pointer gap-2.5 rounded-md px-2.5 pointer-coarse:min-h-11";

export function MessageMenu({ message, messageKey, actions, view }: {
  message: HubMessage; messageKey: string; actions: MessageActions; view: (trigger: HTMLButtonElement) => void;
}) {
  const options = messageOptions(message, messageKey, actions);
  // Polling replaces otherwise identical row objects. Only a change to the
  // selected text's available actions or the archive scope dismisses the menu.
  const identity = JSON.stringify([messageKey, message.conversationKey, message.area, options.channels, options.conversation, options.move]);
  const [active, setActive] = useState<string | null>(null);
  const [choosing, setChoosing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const trigger = useRef<HTMLButtonElement>(null);
  const first = useRef<HTMLDivElement>(null);
  const skipFocus = useRef(false);
  const open = active === identity;

  useLayoutEffect(() => {
    if (!open) {
      if (active) setActive(null);
      return;
    }
    const history = trigger.current?.closest("[role=region]");
    function dismiss() {
      skipFocus.current = true;
      setActive(null);
    }
    history?.addEventListener("scroll", dismiss);
    return () => history?.removeEventListener("scroll", dismiss);
  }, [active, open]);

  async function save(command: object) {
    // The trigger is disabled while saving and an archive removes it entirely.
    // Move focus now, leaving it alone if the reader moves on during the write.
    skipFocus.current = true;
    trigger.current?.closest<HTMLElement>("[role=region]")?.focus({ preventScroll: true });
    setBusy(true);
    setError("");
    try {
      await hubRequest("review", JSON.stringify(command));
      actions.refresh();
    } catch (error) {
      if (error instanceof Error && error.message === "auth") actions.onAuthError();
      setError("Couldn’t save. Refresh and retry.");
    } finally {
      setBusy(false);
    }
  }

  if (!options.conversation && !options.channels && !options.move) return null;
  function switchMenu(next: boolean) {
    setChoosing(next);
    requestAnimationFrame(() => first.current?.focus({ preventScroll: true }));
  }
  return (
    <DropdownMenu modal={false} open={open} onOpenChange={(next) => {
      if (next) {
        skipFocus.current = false;
        setChoosing(false);
        setError("");
      }
      setActive(next ? identity : null);
    }}>
      <DropdownMenuTrigger asChild>
        <Button ref={trigger} aria-label="Message actions" aria-busy={busy} disabled={busy}
          className="shrink-0 rounded-full text-foreground/60 hover:text-foreground pointer-fine:opacity-0 group-hover/bubble:opacity-100 focus-visible:opacity-100 data-[state=open]:bg-muted data-[state=open]:opacity-100 pointer-coarse:size-10"
          size="icon-sm" title="Message actions" variant="ghost">
          <Ellipsis aria-hidden />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" collisionPadding={8} className="min-w-52 rounded-xl p-1.5"
        onCloseAutoFocus={(event) => {
          if (skipFocus.current) event.preventDefault();
        }}
        onKeyDown={(event) => {
          if (choosing && event.key === "ArrowLeft") {
            event.preventDefault();
            switchMenu(false);
          }
        }}>
        {choosing ? (
          <>
            <DropdownMenuItem className={item} onSelect={(event) => { event.preventDefault(); switchMenu(false); }}>
              <ArrowLeft aria-hidden />This message
            </DropdownMenuItem>
            {options.channels?.map((area, index) => (
              <DropdownMenuItem className={item} key={area} ref={index === 0 ? first : undefined}
                onSelect={() => void save(options.setChannel(area))}>
                <Hash aria-hidden />{areaNames[area]}
                {(message.discussionCount ?? 1) === 1 && message.area === area && <Check aria-label="Current" className="ml-auto" />}
              </DropdownMenuItem>
            ))}
          </>
        ) : (
          <>
            {options.conversation && (
              <DropdownMenuItem className={item} onSelect={() => {
                skipFocus.current = true;
                view(trigger.current!);
              }}>
                <MessagesSquare aria-hidden />{options.conversation}
              </DropdownMenuItem>
            )}
            {options.channels && (
              <DropdownMenuItem className={item} ref={first}
                onKeyDown={(event) => {
                  if (event.key === "ArrowRight") { event.preventDefault(); switchMenu(true); }
                }}
                onSelect={(event) => { event.preventDefault(); switchMenu(true); }}>
                <Hash aria-hidden />Change channel <ChevronRight className="ml-auto size-3.5" aria-hidden />
              </DropdownMenuItem>
            )}
            {options.move && (
              <DropdownMenuItem className={item} onSelect={() => void save(options.move!.command)}
                title={message.quiet ? "Restore this exchange" : "Archive this exchange"}>
                {message.quiet ? <ArrowUpFromLine aria-hidden /> : <Archive aria-hidden />}{options.move.label}
              </DropdownMenuItem>
            )}
          </>
        )}
      </DropdownMenuContent>
      {error && (
        <div className="fixed inset-x-3 bottom-4 z-50 mx-auto flex w-fit max-w-[calc(100vw-1.5rem)] items-center gap-3 rounded-xl border bg-card px-3 py-2 text-sm shadow-md" role="alert">
          {error}
          <button className="cursor-pointer font-medium underline" onClick={() => setError("")}>Dismiss</button>
        </div>
      )}
    </DropdownMenu>
  );
}
