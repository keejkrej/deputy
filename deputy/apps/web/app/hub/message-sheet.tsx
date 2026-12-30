import { ArrowLeft, ChevronDown, ChevronUp, X } from "lucide-react";
import { Dialog } from "radix-ui";
import { useLayoutEffect, useRef, useState } from "react";
import { Button } from "@/components/ui/button";
import type { HubMessage, HubPage } from "@/lib/hub-types";
import { chatReadingOrder } from "../../../../agent/lib/hub/order";
import { AnchoredMessages } from "./history";
import { OriginalMessage, sourceName, summaryNames } from "./message-row";
import { PinButton, sourceConversation, type MessageActions } from "./review";
import { messageQuery, useHub } from "./use-hub";

export type SheetSelection = {
  message: HubMessage;
  mode: "details" | "exchange" | "conversation";
  key: string;
  trigger: HTMLButtonElement;
};
type Props = { actions?: MessageActions; selection: SheetSelection; close: () => void };
type Page = { anchorKey: string; direction?: "older" | "newer" };

function label({ message, mode }: SheetSelection) {
  if (mode === "details") return "Message details";
  if (message.chatKind === "email") return "Email thread";
  return mode === "conversation" ? "Conversation" : "Messages";
}

export function MessageSheet({ actions, selection, close }: Props) {
  const { trigger } = selection;
  return (
    <Dialog.Root open onOpenChange={(open) => { if (!open) close(); }}>
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 bg-black/20 dark:bg-black/35" />
        <Dialog.Content aria-describedby={undefined}
          className="fixed inset-y-0 right-0 z-50 flex h-dvh w-full flex-col overflow-hidden border-l bg-card text-sm text-foreground shadow-xl outline-none sm:max-w-[min(34rem,65vw)]"
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            document.querySelector<HTMLElement>('[data-sheet-close]')?.focus({ preventScroll: true });
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            const history = document.querySelector<HTMLElement>('[aria-label="Message history"]');
            (trigger.isConnected ? trigger : history)?.focus({ preventScroll: true });
          }}>
          <Dialog.Title className="sr-only">{label(selection)}</Dialog.Title>
          <DiscussionDetails actions={actions} selection={selection} close={close} />
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

export function DiscussionDetails({ actions, selection, close }: Props) {
  const { message, mode, key } = selection;
  const [page, setPage] = useState<Page>({ anchorKey: key });
  const [inspecting, setInspecting] = useState<string>();
  const conversation = sourceConversation(message, actions);
  const receipt = actions?.hosted && message.status !== "imported";
  const scope = mode === "conversation" && conversation ? { conversationKey: conversation } :
    message.discussionKey ? { discussionKey: message.discussionKey } : undefined;
  const body = messageQuery({ ...scope, ...page, ...(mode === "details" && { limit: 1 }) });
  const result = useHub<HubPage>("messages", scope ? 30_000 : null, body);
  const data = scope ? result.data : { messages: [message], nextCursor: null };
  const ready = Boolean(data || result.error);
  const rows = data && (message.chatKind === "dm" || message.chatKind === "group" ?
    chatReadingOrder(data.messages) : data.messages.slice().reverse());
  const details = mode === "details" || Boolean(inspecting);
  const original = details && rows?.find((row) => row.key === (inspecting ?? key));
  const service = message.source === "beeper" && message.network || sourceName(message.source);
  const fragment = message.discussionPreview?.find((row) => row.key === key);
  const { name, title } = summaryNames(message, fragment ? fragment.sender : message.sender, Boolean(fragment));
  const thread = message.chatKind === "email";
  const heading = details ? "Message details" : thread ? "Email thread" :
    message.chatKind === "group" ? title || "Unnamed group" : name;
  const [pinned, setPinned] = useState(Boolean(conversation && actions?.pinned.has(conversation)));
  const view = useRef<HTMLDivElement>(null);
  const back = useRef<{ key: string; top: number }>(null);

  useLayoutEffect(() => {
    if (result.error === "auth") actions?.onAuthError();
  }, [actions, result.error]);

  // Limit scrolling to the sheet. Reveal the selected text once, then leave
  // the reader in control, even as the open page is refreshed.
  useLayoutEffect(() => {
    const region = view.current!;
    if (!ready) return;
    if (back.current && !inspecting) {
      region.scrollTop = back.current.top;
      const index = rows?.findIndex((row) => row.key === back.current!.key) ?? -1;
      region.querySelectorAll("[data-original]")[index]?.querySelector("button")?.focus({ preventScroll: true });
      back.current = null;
      return;
    }
    const target = region.querySelector<HTMLElement>("[aria-current=true]");
    if (target && !details && !page.direction) {
      const offset = target.getBoundingClientRect().top - region.getBoundingClientRect().top;
      region.scrollTop += offset - Math.max(12, (region.clientHeight - target.offsetHeight) / 2);
    } else {
      region.scrollTop = 0;
    }
  }, [body, ready, inspecting, details, page.direction]);

  function navigate(next: Page) {
    view.current?.focus({ preventScroll: true });
    setPage(next);
  }

  return (
    <>
      <header className="flex shrink-0 items-center gap-2 border-b px-4 py-3 sm:px-5 sm:py-4">
        {inspecting && <Button aria-label="Back to messages" size="icon" variant="ghost" onClick={() => setInspecting(undefined)}>
          <ArrowLeft aria-hidden />
        </Button>}
        <div className="min-w-0 flex-1">
          <h2 className="truncate text-base font-semibold" title={heading}><bdi>{heading}</bdi></h2>
          <p className="truncate text-xs text-foreground/65">{service}{!details && !thread && " · " + label(selection)}</p>
        </div>
        {conversation && actions && !actions.hosted && !details &&
          <PinButton onAuthError={actions.onAuthError} conversationKey={conversation} pinned={pinned} refresh={() => { setPinned(!pinned); actions.refresh(); }} thread={thread} />}
        <Button data-sheet-close="" aria-label="Close" size="icon" variant="ghost" className="rounded-full" onClick={close}>
          <X aria-hidden />
        </Button>
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-4 py-5 [overflow-anchor:none] focus-visible:outline-2 focus-visible:-outline-offset-2 sm:px-6"
        ref={view} role="region" aria-label="Original messages" tabIndex={0}>
        <AnchoredMessages>
          {result.error ? (
            <p role="alert">Couldn’t load the original. <button className="cursor-pointer underline" onClick={result.refresh}>Try again</button></p>
          ) : !data ? <p className="text-foreground/70" role="status">Loading…</p> : !rows?.length || (details && !original) ? (
            <div className="space-y-3">
              <p className="text-foreground/70" role="status">This message is no longer available here.</p>
              {page.direction && !details && <Button size="sm" variant="outline" onClick={() => navigate({ anchorKey: key })}>Return to selected message</Button>}
            </div>
          ) : original ? (
            <OriginalMessage actions={actions && { ...actions, refresh: () => { result.refresh(); actions.refresh(); } }} message={original} />
          ) : (
            <>
              {data.nextCursor && <Button className="mx-auto flex" onClick={() => navigate({ anchorKey: data.nextCursor!, direction: "older" })}
                size="sm" variant="ghost"><ChevronUp aria-hidden />{receipt ? "Received earlier" : "Older messages"}</Button>}
              {rows.map((row) => <OriginalMessage key={row.key} message={row} selected={rows.length > 1 && row.key === key}
                onDetails={() => {
                  back.current = { key: row.key, top: view.current!.scrollTop };
                  view.current!.focus({ preventScroll: true });
                  setInspecting(row.key);
                }} />)}
              {data.newerCursor && <Button className="mx-auto flex" onClick={() => navigate({ anchorKey: data.newerCursor!, direction: "newer" })}
                size="sm" variant="ghost"><ChevronDown aria-hidden />{receipt ? "Received later" : "Newer messages"}</Button>}
            </>
          )}
        </AnchoredMessages>
      </div>
    </>
  );
}
