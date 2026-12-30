import type { ScheduleHandlerArgs } from "eve/schedules";

import events from "../channels/events";
import { confirmedSessionId, type BrokerDeps } from "./broker/broker";
import { catalog } from "./broker/catalog";
import { memorySnapshot } from "./memory-snapshot";
import { getStore } from "./store";

/** Broker dependencies for a schedule: sessions start on the events channel as the app. */
export function scheduleDeps({ to, appAuth }: Pick<ScheduleHandlerArgs, "to" | "appAuth">): BrokerDeps {
  const store = getStore();
  return {
    store,
    catalog,
    memory: memorySnapshot,
    async startSession(address, message, options) {
      const { confirm: _confirm, awaitTurnMs: _awaitTurnMs, ...sendOptions } = options;
      const delivery = await to(events, { address }).send(message, { ...sendOptions, auth: appAuth });
      return confirmedSessionId(delivery, options);
    },
  };
}
