"use client";

import { useCallback, useLayoutEffect, useState, type ReactNode } from "react";
import { SWRConfig, useSWRConfig } from "swr";
import { expireOwnerSession, ownerExpired } from "../../lib/owner-client";

function signOutChannel() {
  try { return new BroadcastChannel(ownerExpired); }
  catch { return undefined; } // Some browsers restrict cross-tab messaging.
}

export function notifySignOut() {
  expireOwnerSession();
  const channel = signOutChannel();
  channel?.postMessage(null);
  channel?.close();
}

// Each signed-in page owns its in-memory queries. On logout discard the entire
// subtree, including server fallbacks and any open Hub message or private draft.
export function OwnerReads({ children }: { children: ReactNode }) {
  return (
    <SWRConfig value={{
      provider: () => new Map(),
      focusThrottleInterval: 0,
      isPaused: () => typeof document !== "undefined" && document.hidden,
      shouldRetryOnError: error => error.message !== "auth" && error.name !== "AbortError",
    }}>
      <OwnerSession>{children}</OwnerSession>
    </SWRConfig>
  );
}

function OwnerSession({ children }: { children: ReactNode }) {
  const { unload } = useSWRConfig();
  const [expired, setExpired] = useState(false);
  const expire = useCallback(() => {
    unload({ revalidate: false });
    setExpired(true);
  }, [unload]);
  useLayoutEffect(() => {
    const channel = signOutChannel();
    if (channel) channel.onmessage = expire;
    function restored(event: PageTransitionEvent) {
      if (event.persisted) window.location.reload();
    }
    window.addEventListener(ownerExpired, expire);
    window.addEventListener("pageshow", restored);
    return () => {
      channel?.close();
      window.removeEventListener(ownerExpired, expire);
      window.removeEventListener("pageshow", restored);
    };
  }, [expire]);

  if (expired) return (
    <p role="alert" className="p-4">Your session ended. <a className="underline" href="/">Sign in again</a></p>
  );
  return (
    <SWRConfig value={{ onError: error => { if (error.message === "auth") expire(); } }}>
      {children}
    </SWRConfig>
  );
}
