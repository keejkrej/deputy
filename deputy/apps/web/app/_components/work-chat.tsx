"use client";

import { Client, conversationOf, type SessionStreamEvent } from "eve/client";
import { position, session } from "eve/events";
import { useEffect, useState } from "react";
import { Message, MessageContent } from "@/components/ai-elements/message";
import { Button } from "@/components/ui/button";
import { committedCursor } from "./answer-delivery";

type Line = { id: string; role: "user" | "assistant"; text: string };
type History = Line[] | "unverified" | null;

/** A read-only snapshot of a Work link. Missing and unauthorized sessions
 * deliberately have the same presentation. No live agent or answer controls. */
export async function readWorkChat(id: string, signal: AbortSignal): Promise<History> {
  if (signal.aborted || !/^[\w-]{1,200}$/.test(id)) return null;
  try {
    const client = new Client({ baseUrl: "", credentials: "same-origin", redirect: "error" });
    const events: SessionStreamEvent[] = [];
    const read = client.sessions.attach(id).stream({
      follow: false, signal, reconnect: { maxAttempts: 1, retryableStatuses: [] },
    });
    for await (const event of read) events.push(event);
    // The iterator can finish normally on timeout after yielding a partial history.
    if (signal.aborted) return null;
    const { messages, view } = conversationOf(events);
    if (session(view).status !== "open") return null;
    // A clean EOF can also leave a partial transcript. Unlike the live chat,
    // this snapshot cannot catch up if the history changed during the read.
    const next = position(view);
    const cursor = await committedCursor(id, next, signal).catch(() => undefined);
    if (signal.aborted || cursor !== next) return "unverified";
    return messages.flatMap(({ id, role, parts }) => {
      const text = parts.flatMap((part) => part.type === "text" ? [part.text] : []).join("\n\n");
      return text.trim() ? [{ id, role, text }] : [];
    });
  } catch {
    return null;
  }
}

export function WorkChat({ sessionId }: { sessionId: string }) {
  const [lines, setLines] = useState<History>();
  useEffect(() => {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15_000);
    let active = true;
    void readWorkChat(sessionId, controller.signal).then((result) => {
      clearTimeout(timeout);
      if (active) setLines(result);
    });
    return () => {
      active = false;
      clearTimeout(timeout);
      controller.abort();
    };
  }, [sessionId]);

  return (
    <main className="mx-auto flex h-dvh w-full max-w-3xl flex-col px-4 text-sm sm:px-6">
      <header className="flex min-h-14 items-center justify-between gap-2 pl-12">
        <h1 className="font-medium">Work chat</h1>
        <Button asChild className="min-h-11" variant="outline"><a href="/">Open main chat</a></Button>
      </header>
      {lines === "unverified" ? (
        <div className="m-auto space-y-3 text-center">
          <p role="alert">Deputy couldn’t verify the full work chat.</p>
          <Button className="min-h-11" onClick={() => window.location.reload()} type="button" variant="outline">
            Reload work chat
          </Button>
        </div>
      ) : lines?.length ? (
        <section aria-label="Read-only conversation" className="min-h-0 flex-1 space-y-5 overflow-y-auto py-5">
          <p className="text-center text-foreground/70">Read only · Continue in your main chat.</p>
          {lines.map(({ id, role, text }) => (
            <Message key={id} from={role}>
              <MessageContent className="whitespace-pre-wrap [overflow-wrap:anywhere]">{text}</MessageContent>
            </Message>
          ))}
        </section>
      ) : (
        <p className="m-auto text-center" role={lines === null ? "alert" : "status"}>
          {lines === undefined ? "Opening work chat…" :
            lines === null ? "This work chat is unavailable. Open your main chat to continue." : "No messages to show."}
        </p>
      )}
    </main>
  );
}
