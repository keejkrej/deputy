import { setTimeout as wait } from "node:timers/promises";

import type { BeeperMessageContext } from "../agent/lib/beeper/poll";
import { runBeeper } from "../agent/lib/beeper/runner";
import { pruneBeeperHistory, workerKey } from "../agent/lib/beeper/status";
import { ingest, route } from "../agent/lib/broker/broker";
import { catalog } from "../agent/lib/broker/catalog";
import { normalizeEvent, type IncomingEvent } from "../agent/lib/broker/envelope";
import type { Catalog } from "../agent/lib/broker/triggers";
import { isProduction } from "../agent/lib/config";
import { classifyPendingMessages, pruneLocalMessages, recordLocalMessage } from "../agent/lib/hub";
import { LocalClassifierUnavailable } from "../agent/lib/hub/classifier";
import { getStore, type Store } from "../agent/lib/store";

/** Local review has its own index and never creates events for Eve's scheduled batches. */
export function receiver(store: Store, { rules = catalog, localReview = false }: { rules?: Catalog; localReview?: boolean } = {}) {
  const unavailable = (): never => { throw new Error("The hub listener only queues messages."); };
  return async (
    source: "whatsapp" | "beeper", event: IncomingEvent,
    { historical, localHints }: BeeperMessageContext = { historical: false },
  ) => {
    if (localReview) return recordLocalMessage(store, rules, source, event, localHints);
    if (historical) throw new Error("Historical messages cannot be delivered to an agent.");
    const { trigger } = route(rules, normalizeEvent(source, event));
    if (!trigger || typeof trigger.deliver !== "object" || trigger.notify !== "silent" || trigger.enrich.length) {
      return unavailable();
    }
    return ingest(source, event, { store, catalog: rules, memory: unavailable, startSession: unavailable });
  };
}

// Keep mail independent of Beeper account selection. Scope health to this lease so a
// crash or laptop sleep cannot leave a replacement listener showing a stale connection.
export async function pollImapLocally(
  store: Store, signal: AbortSignal,
  sync: (store: Store, signal: AbortSignal) => Promise<{ complete: boolean; skipped: number }>,
  pause: (ms: number) => Promise<void> = (ms) => wait(ms, undefined, { signal }),
) {
  const worker = (await store.get<string>(workerKey))?.value;
  if (!worker || signal.aborted) return;
  const key = "lrz/status/" + worker;
  let checkedAt: string | null = null;
  let skipped = 0;
  let retry = 30_000;
  const status = (state: "syncing" | "connected" | "partial" | "error") =>
    store.put(key, { state, checkedAt, skipped }, { ttlSeconds: 360 }).catch(() => undefined);
  try {
    while (!signal.aborted) {
      let delay: number;
      try {
        if ((await store.get(workerKey))?.value !== worker) return;
        await status("syncing");
        if (signal.aborted) return;
        const result = await sync(store, signal);
        if (signal.aborted) return;
        checkedAt = new Date().toISOString();
        skipped = result.skipped;
        await status(result.complete ? "connected" : "partial");
        retry = 30_000;
        delay = result.complete ? 180_000 : 15_000;
      } catch {
        if (signal.aborted) return;
        await status("error");
        delay = retry;
        retry = Math.min(300_000, retry * 2);
      }
      if (!signal.aborted) await pause(delay);
    }
  } finally {
    await store.delete(key);
  }
}

// On-device inference runs under the same exclusive lease as the collector. The rules have
// already produced a usable row, so waiting for a model must never stall or restart intake.
export async function classifyLocally(
  store: Store, signal: AbortSignal, pause: (ms: number) => Promise<void> = (ms) => wait(ms, undefined, { signal }),
) {
  const { createAppleTriage } = await import("../agent/lib/hub/apple-triage");
  while (!signal.aborted) {
    let model: ReturnType<typeof createAppleTriage> = null;
    const close = () => model?.close();
    try {
      model = createAppleTriage();
      if (!model) return;
      signal.addEventListener("abort", close, { once: true });
      while (!signal.aborted) {
        const { attempted, updated } = await classifyPendingMessages(store, model.classify, { signal });
        if (!signal.aborted) await pause(updated ? 25 : attempted ? 250 : 1_000);
      }
    } catch (error) {
      if (signal.aborted) return;
      if (!(error instanceof LocalClassifierUnavailable)) throw error;
    } finally {
      signal.removeEventListener("abort", close);
      if (!signal.aborted) close();
    }
    // A refused message keeps its rule-based label. Only a failed helper needs a restart.
    if (!signal.aborted) await pause(30_000);
  }
}

// Run under the active listener lease, even with no selected accounts or open browser.
async function pruneLocally(store: Store, signal: AbortSignal) {
  while (!signal.aborted) {
    try {
      pruneLocalMessages(store);
      await pruneBeeperHistory(store);
    } catch {
      // A transient store conflict can be retried on the next pass.
    }
    await wait(60_000, undefined, { signal, ref: false });
  }
}

if (import.meta.main) {
  process.umask(0o077);
  const controller = new AbortController();
  for (const signal of ["SIGINT", "SIGTERM", "disconnect"] as const) {
    process.once(signal, () => controller.abort());
  }
  try {
    // The listener has no owner credentials, model keys or OAuth grants in its environment.
    let token = "";
    for await (const chunk of process.stdin) token += chunk;
    if (token) process.env.BEEPER_ACCESS_TOKEN = token;
    const store = getStore();
    const localReview = process.env.NODE_ENV === "development" && !isProduction() && process.env.DEPUTY_BEEPER_LOCAL === "1";
    const apple = localReview && process.platform === "darwin" && process.env.DEPUTY_APPLE_TRIAGE === "1";
    const lrz = localReview && process.platform === "darwin" && store.sqlite && process.env.DEPUTY_HUB_IMAP === "1";
    await runBeeper({
      store, onMessage: receiver(store, { localReview }), signal: controller.signal, allowRecent: localReview,
      onActive: localReview ? async (signal) => {
        await Promise.allSettled([
          pruneLocally(store, signal),
          apple && classifyLocally(store, signal),
          lrz && pollImapLocally(store, signal, async (store, signal) =>
            (await import("../agent/lib/imap")).syncImapMail(store, signal)),
        ]);
      } : undefined,
    });
  } finally {
    if (process.connected) process.disconnect?.();
  }
}
