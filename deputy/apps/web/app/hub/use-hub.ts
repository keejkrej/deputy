import { useCallback, useEffect, useReducer, useRef, useState } from "react";
import type { HubPage, HubQuery } from "../../lib/hub-types";

type Endpoint = "messages" | "connectors" | "beeper" | "review" | "pin";

export async function hubRequest<T>(path: Endpoint, body?: string, signal?: AbortSignal): Promise<T> {
  const timeout = AbortSignal.timeout(15_000);
  const response = await fetch(`/api/hub/${path}`, {
    cache: "no-store", redirect: "error", signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    method: body ? "POST" : "GET", body,
    headers: body ? { "Content-Type": "application/json" } : {},
  });
  if (!response.ok) throw new Error(response.status === 401 || response.status === 403 ? "auth" : "unavailable");
  return response.json();
}

// Keep private searches out of URLs. Never show a previous query's result while a new one is loading.
export function useHub<T>(path: Endpoint, interval: number | null, body?: string, delay = 0,
  read?: (signal: AbortSignal) => Promise<T>) {
  const [result, setResult] = useState<{ body?: string; data?: T; error?: string }>();
  const [revision, refresh] = useReducer((value: number) => value + 1, 0);

  useEffect(() => {
    if (interval === null) return;
    const period = interval;
    const controller = new AbortController();
    const { signal } = controller;
    let timer: number;
    let loading = false;
    async function load() {
      if (loading || document.hidden) return;
      loading = true;
      try {
        const data = read ? await read(signal) : await hubRequest<T>(path, body, signal);
        if (!signal.aborted && !document.hidden) setResult({ body, data });
      } catch (error) {
        if (!signal.aborted) setResult({ body, error: error instanceof Error ? error.message : "unavailable" });
      } finally {
        loading = false;
        if (!signal.aborted && !document.hidden) timer = window.setTimeout(load, period);
      }
    }
    function visibility() {
      window.clearTimeout(timer);
      if (!document.hidden) void load();
    }
    document.addEventListener("visibilitychange", visibility);
    timer = window.setTimeout(load, delay);
    return () => {
      controller.abort();
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", visibility);
    };
  }, [path, interval, body, delay, revision, read]);

  return {
    ...(result?.body === body ? result : undefined), previous: result?.data, refresh,
    replace: (data: T) => setResult({ body, data }),
  };
}

export type Loaded = HubPage & { pages: number };
type Previous = { query: string; page: Loaded };

export function messageQuery(query: HubQuery) {
  return JSON.stringify({ ...query, excludeGmail: true });
}

// Extend from the current cursor on demand. On later refreshes replay the loaded
// range from the newest page so moved, expired or regrouped texts can't linger.
export async function loadTimeline(query: string, pages: number, previous?: Previous, signal?: AbortSignal): Promise<Loaded> {
  const extending = previous?.query === query && previous.page.pages + 1 === pages;
  const head = extending ? previous.page : await hubRequest<HubPage>("messages", query, signal);
  const messages = new Map(head.messages.map((row) => [row.discussionKey ?? row.key, row]));
  let cursor = head.nextCursor;
  for (let i = extending ? previous.page.pages : 1; cursor && i < pages; i++) {
    const older = await hubRequest<HubPage>("messages", messageQuery({ ...JSON.parse(query), cursor }), signal);
    for (const row of older.messages) {
      const key = row.discussionKey ?? row.key;
      if (!messages.has(key)) messages.set(key, row);
    }
    cursor = older.nextCursor;
  }
  return { ...head, messages: [...messages.values()], nextCursor: cursor, pages };
}

export function useTimeline(query: string, pages: number, delay: number, paused = false) {
  const prior = useRef<Previous>(undefined);
  const read = useCallback(async (signal: AbortSignal) => {
    const page = await loadTimeline(query, pages, prior.current, signal);
    if (!signal.aborted) prior.current = { query, page };
    return page;
  }, [pages, query]);
  return useHub<Loaded>("messages", paused ? null : 15_000 * pages, query, delay, read);
}
