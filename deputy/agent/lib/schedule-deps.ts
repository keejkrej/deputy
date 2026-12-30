import type { ScheduleHandlerArgs } from "eve/schedules";
import { SessionNotActiveError } from "eve/sessions";

import events from "../channels/events";
import { recoverDigest as recover, type BrokerDeps } from "./broker/broker";
import { catalog } from "./broker/catalog";
import { memorySnapshot } from "./memory-snapshot";
import { getStore, type Store } from "./store";

/** Broker dependencies for a schedule: sessions start on the events channel as the app. */
export function scheduleDeps({ to, appAuth }: Pick<ScheduleHandlerArgs, "to" | "appAuth">): BrokerDeps {
  const store = getStore();
  return {
    store,
    catalog,
    memory: memorySnapshot,
    async startSession(address, message, options) {
      return to(events, { address }).send(message, { ...options, auth: appAuth });
    },
  };
}

export function recoverDigest(store: Store) {
  return recover(store, async function* (sessionId) {
    const { sessions } = await import("eve/server");
    try {
      for await (const event of sessions.attach(sessionId).stream({ follow: false, signal: AbortSignal.timeout(10_000) })) {
        if (event.type === "delivery.admitted" || event.type === "delivery.settled" ||
            event.type === "turn.settled" || event.type === "session.ended") yield event;
      }
    } catch (error) {
      // Eve 1.18's local world reports expired session history by this error name.
      // An interrupted or transient read leaves the reservation intact.
      if ((error instanceof Error && error.name === "WorkflowRunNotFoundError") ||
          (SessionNotActiveError.is(error) && !error.retryable)) yield { type: "session.ended" as const };
      else throw error;
    }
  });
}
