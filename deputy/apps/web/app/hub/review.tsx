import { Pin, PinOff } from "lucide-react";
import { useState } from "react";
import { Button } from "@/components/ui/button";
import type { HubArea, HubMessage } from "@/lib/hub-types";
import { areaNames, intentName } from "./labels";
import { hubRequest } from "./use-hub";

type PinProps = { conversationKey: string; pinned: boolean; thread?: boolean; refresh: () => void; onAuthError: () => void };

export function PinButton({ conversationKey, pinned, thread, refresh, onAuthError }: PinProps) {
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  async function toggle() {
    setBusy(true);
    setFailed(false);
    try {
      await hubRequest("pin", JSON.stringify({ conversationKey, pinned: !pinned }));
      refresh();
    } catch (error) {
      if (error instanceof Error && error.message === "auth") onAuthError();
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }
  const Icon = pinned ? PinOff : Pin;
  return (
    <>
      <Button disabled={busy} onClick={toggle} size="sm" variant="ghost">
        <Icon aria-hidden />{pinned ? "Unpin" : "Pin"} {thread ? "thread" : "chat"}
      </Button>
      {failed && <span className="text-sm text-destructive" role="alert">Couldn’t update pins. Refresh and retry.</span>}
    </>
  );
}

export type MessageActions = {
  hosted?: boolean;
  channels: readonly string[];
  areas?: readonly HubArea[];
  pinned: ReadonlySet<string>;
  refresh: () => void;
  onAuthError: () => void;
};

type Props = { message: HubMessage; actions: MessageActions };
const select = "h-8 max-w-full rounded-md border bg-card px-2 focus-visible:outline-2";

// Broker receipts can also appear in a local timeline. Only organize them in the owner view.
export function canOrganize(message: HubMessage, actions: MessageActions) {
  return actions.hosted ? message.status !== "local" && message.key.startsWith("hosted-") : message.status === "local";
}

// Only imports support a source conversation beyond the current exchange.
export function sourceConversation(message: HubMessage, actions?: MessageActions) {
  const available = actions?.hosted ? message.status === "imported" && canOrganize(message, actions) : message.status === "local";
  return available ? message.conversationKey : null;
}

function AreaReview({ message, actions }: Props) {
  const [scope, setScope] = useState<"message" | "conversation">("message");
  const [area, setArea] = useState(message.area);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const group = !actions.hosted && message.chatKind === "group" && message.conversationKey;
  const previous = scope === "message" ? message.area : message.defaultArea;
  async function save() {
    setBusy(true);
    setFailed(false);
    try {
      await hubRequest("review", JSON.stringify({ key: message.key, scope, area }));
      actions.refresh();
    } catch (error) {
      if (error instanceof Error && error.message === "auth") actions.onAuthError();
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="flex flex-wrap items-center gap-2">
      {group ? (
        <select aria-label="Apply channel to" className={select} disabled={busy} value={scope} onChange={(event) => {
          const next = event.target.value === "conversation" ? "conversation" : "message";
          setScope(next);
          setArea(next === "conversation" ? message.defaultArea ?? message.area : message.area);
          setFailed(false);
        }}>
          <option value="message">Message channel</option>
          <option value="conversation">Group default</option>
        </select>
      ) : <span className="text-xs text-foreground/70">Message channel</span>}
      <select aria-label="Destination channel" className={select} disabled={busy} value={area}
        onChange={(e) => setArea(e.target.value as HubArea)}>
        {actions.areas?.map((name) => <option key={name} value={name}>{areaNames[name]}</option>)}
      </select>
      <Button disabled={busy || area === previous} onClick={save} size="sm" variant={area === previous ? "outline" : "default"}>
        {busy ? "Saving…" : scope === "conversation" ? "Save group default" : "Save channel"}
      </Button>
      {scope === "conversation" && <p className="basis-full text-xs text-foreground/70">Applies to this group. Individual corrections take priority.</p>}
      {failed && <span className="text-destructive" role="alert">Couldn’t save the channel. Refresh and retry.</span>}
    </div>
  );
}

export function Review({ message, actions }: Props) {
  const { channel, confirmed, area } = message;
  const [choice, setChoice] = useState(channel);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const changed = choice !== channel;
  const canEdit = (!actions.hosted || (message.status === "imported" && message.source === "whatsapp")) &&
    actions.channels.includes(channel) && message.chatKind !== "email";
  const canRoute = area && actions.areas?.includes(area);
  if (!canOrganize(message, actions)) return null;

  async function save() {
    setBusy(true);
    setFailed(false);
    try {
      await hubRequest<HubMessage>("review", JSON.stringify({ key: message.key, channel: choice }));
      actions.refresh();
    } catch (error) {
      if (error instanceof Error && error.message === "auth") actions.onAuthError();
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="flex flex-wrap items-center justify-between gap-2 border-t pt-3">
      {canRoute && <AreaReview key={area + "/" + message.defaultArea} message={message} actions={actions} />}
      {canEdit && (
        <div className="flex flex-wrap items-center gap-2">
          {canRoute && <span className="text-xs text-foreground/70">Intent</span>}
          <select aria-label={canRoute ? "Intent" : "Destination channel"} className={select}
            disabled={busy} onChange={(e) => setChoice(e.target.value)} value={choice}>
            {actions.channels.map((name) => <option key={name} value={name}>{canRoute ? intentName(name) : "#" + name}</option>)}
          </select>
          <Button disabled={busy || (!changed && confirmed)} onClick={save} size="sm" variant={changed ? "default" : "outline"}>
            {busy ? "Saving…" : changed ? (canRoute ? "Save intent" : "Save channel") :
              confirmed ? "Confirmed" : canRoute ? "Confirm intent" : "Confirm channel"}
          </Button>
          {failed && <span className="text-destructive" role="alert">Couldn’t save the {canRoute ? "intent" : "channel"}. Refresh and retry.</span>}
        </div>
      )}
    </div>
  );
}
