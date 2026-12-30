import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import useSWR, { useSWRConfig } from "swr";
import type { HubPage, HubQuery } from "../../lib/hub-types";
import { expireIfUnauthorized } from "../../lib/owner-client";

type Endpoint = "messages" | "connectors" | "beeper" | "review" | "pin";

class HubReadError extends Error {
  constructor(readonly query: symbol, cause: unknown) {
    super(cause instanceof Error ? cause.message : "unavailable");
    if (cause instanceof Error) this.name = cause.name;
  }
}

export async function hubRequest<T>(path: Endpoint, body?: string, signal?: AbortSignal): Promise<T> {
  const timeout = AbortSignal.timeout(15_000);
  const response = await fetch(`/api/hub/${path}`, {
    cache: "no-store", redirect: "error", signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    method: body ? "POST" : "GET", body,
    headers: body ? { "Content-Type": "application/json" } : {},
  });
  if (!response.ok) {
    // A signed-in owner can still request an operation unavailable in this mode.
    if (response.status === 403 && (await response.json().catch(() => null))?.code === "unsupported") throw new Error("unavailable");
    throw new Error(expireIfUnauthorized(response) ? "auth" : "unavailable");
  }
  return response.json();
}

// Only reads may refresh automatically. Message filters travel in a POST body,
// never a URL. Keep the current timeline mounted while extending that same query.
export function useHub<T>(path: "messages" | "connectors", interval: number | null, body?: string, delay = 0,
  timeline?: { pages: number; read: (previous?: T) => Promise<T> }) {
  const [settled, setSettled] = useState<string>();
  useEffect(() => {
    if (!delay) return;
    const timer = window.setTimeout(() => setSettled(body), delay);
    return () => window.clearTimeout(timer);
  }, [body, delay]);

  const active = interval !== null && (!delay || body === settled);
  type Result = { body?: string; data: T };
  const prior = useRef<Result>(undefined);
  // There is one timeline, one message sheet and one connector panel per
  // owner page. Never retain all prior search strings or timeline prefixes.
  const key = timeline ? "hub:timeline" : "hub:" + path;
  const { isPaused } = useSWRConfig();
  // A newly opened sheet may briefly see the old slot's cached error. Match
  // only this mounted query without retaining the search text on the error.
  const query = useMemo(() => Symbol(), [key, body, timeline?.pages]);
  const revision = useRef(0);
  const { data: result, error, mutate } = useSWR<Result | undefined, HubReadError>(key, async () => {
    const request = ++revision.current;
    try {
      const data = timeline
        ? await timeline.read(prior.current?.body === body ? prior.current?.data : undefined)
        : await hubRequest<T>(path, body);
      if (request === revision.current) return { body, data };
    } catch (error) {
      // SWR discards superseded values. A superseded failure must also stay
      // out of the current query's error state.
      if (request === revision.current) throw new HubReadError(query, error);
    }
  }, {
    refreshInterval: active ? interval : 0,
    isPaused: () => !active || isPaused(),
    revalidateOnMount: false,
    onSuccess: result => { prior.current = result; },
  });
  useLayoutEffect(() => {
    // Mutating without data invalidates any pending fetch before starting
    // the new read. While paused this just cancels the previous result.
    void mutate();
    return () => { revision.current++; };
  }, [active, query, mutate]);

  return {
    ...(result && result.body === body && { data: result.data }),
    ...(error?.query === query && { error: error.message }),
    previous: result?.data,
    refresh: () => { void mutate(); },
    replace: (data: T) => { void mutate({ body, data }, { revalidate: false }); },
  };
}

export type Loaded = HubPage & { pages: number };
type Previous = { query: string; page: Loaded };

export function messageQuery(query: HubQuery) {
  return JSON.stringify({ ...query, excludeGmail: true });
}

// Extend from the current cursor on demand. On later refreshes replay the loaded
// range from the newest page so moved, expired or regrouped texts can't linger.
export async function loadTimeline(query: string, pages: number, previous?: Previous, canContinue = () => true): Promise<Loaded> {
  const extending = previous?.query === query && previous.page.pages + 1 === pages;
  const head = extending ? previous.page : await hubRequest<HubPage>("messages", query);
  const messages = new Map(head.messages.map((row) => [row.discussionKey ?? row.key, row]));
  let cursor = head.nextCursor;
  for (let i = extending ? previous.page.pages : 1; cursor && i < pages; i++) {
    if (!canContinue()) throw new DOMException("Timeline no longer visible", "AbortError");
    const older = await hubRequest<HubPage>("messages", messageQuery({ ...JSON.parse(query), cursor }));
    for (const row of older.messages) {
      const key = row.discussionKey ?? row.key;
      if (!messages.has(key)) messages.set(key, row);
    }
    cursor = older.nextCursor;
  }
  return { ...head, messages: [...messages.values()], nextCursor: cursor, pages };
}

export function useTimeline(query: string, pages: number, delay: number, paused = false) {
  // SWR controls when a read starts. A refresh spanning several pages must
  // also stop between requests if the tab hides or the owner leaves.
  const visible = useRef<string>(undefined);
  useLayoutEffect(() => {
    visible.current = paused ? undefined : query;
    return () => { visible.current = undefined; };
  }, [query, paused]);
  return useHub<Loaded>("messages", paused ? null : 15_000 * pages, query, delay, {
    pages, read: page => loadTimeline(query, pages, page && { query, page }, () => visible.current === query && !document.hidden),
  });
}
