"use client";

import { LoaderCircleIcon } from "lucide-react";
import { useEffect, useState } from "react";
import { Button } from "@/components/ui/button";
import { AgentChat } from "./agent-chat";

type State = "opening" | "signed-out" | "unavailable" | { sessionId: string };

export async function resolvePrimaryChat(signal: AbortSignal): Promise<State> {
  try {
    const response = await fetch("/eve/v1/chat/primary", {
      method: "POST", cache: "no-store", redirect: "error", signal,
    });
    if (response.status === 401 || response.status === 403) return "signed-out";
    if (!response.ok) return "unavailable";
    const data = await response.json();
    if (typeof data?.sessionId === "string" && /^[\w-]{1,200}$/.test(data.sessionId)) {
      return { sessionId: data.sessionId };
    }
  } catch {
    // Keep network errors and any unexpected response details out of the page.
  }
  return "unavailable";
}

export function PrimaryChat({ textOnly }: { readonly textOnly: boolean }) {
  const [state, setState] = useState<State>("opening");
  useEffect(() => {
    const controller = new AbortController();
    const timeout = window.setTimeout(() => controller.abort(), 20_000);
    let active = true;
    void resolvePrimaryChat(controller.signal).then((next) => {
      window.clearTimeout(timeout);
      if (active) setState(next);
    });
    return () => {
      active = false;
      window.clearTimeout(timeout);
      controller.abort();
    };
  }, []);

  // Never mount an unbound Eve client while the owner chat is resolving.
  if (typeof state === "object") return <AgentChat sessionId={state.sessionId} textOnly={textOnly} />;
  return (
    <main className="flex min-h-dvh flex-col items-center justify-center gap-4 px-6 text-center text-sm">
      {state === "opening" ? (
        <p className="flex items-center gap-2 text-foreground/70" role="status">
          <LoaderCircleIcon aria-hidden className="size-4 motion-safe:animate-spin" /> Opening Deputy…
        </p>
      ) : (
        <>
          <p role="alert">{state === "signed-out" ? "Sign in again to continue." : "Deputy couldn’t open your conversation."}</p>
          <Button asChild className="min-h-11">
            <a href="/">{state === "signed-out" ? "Sign in" : "Try again"}</a>
          </Button>
        </>
      )}
    </main>
  );
}
