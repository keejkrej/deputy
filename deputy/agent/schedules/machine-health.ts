import { defineSchedule } from "eve/schedules";

import { localDate, sweepExpiredEvents } from "../lib/broker/broker";
import { TIMEZONE } from "../lib/config";
import { getStore, type Store } from "../lib/store";
import { callMachineTool } from "../lib/t3/client";
import { checkMachineHealth, probeMachines } from "../lib/t3/health";

const DAILY_KEY = "machine-health/daily";
/** The daily token check runs on the first run at or after 07:30 owner time. */
const DAILY_AT_MINUTES = 7 * 60 + 30;

/** True once per local day, from 07:30 on (a late or skipped run still checks that day). */
export async function dailyCheckDue(store: Store, now: Date): Promise<boolean> {
  const [hour, minute] = new Intl.DateTimeFormat("en-GB", { timeZone: TIMEZONE, hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
    .format(now)
    .split(":")
    .map(Number);
  if ((hour ?? 0) * 60 + (minute ?? 0) < DAILY_AT_MINUTES) return false;
  return (await store.get<{ date: string }>(DAILY_KEY))?.value.date !== localDate(now, TIMEZONE);
}

/**
 * Every 15 minutes: a reachability probe per machine (dashboard). Daily from 07:30 owner time:
 * T3 tokens near expiry or rejected become items waiting on the owner,
 * and expired event records are deleted.
 */
export default defineSchedule({
  cron: "*/15 * * * *",
  timezone: TIMEZONE,
  async run() {
    const store = getStore();
    try {
      const probes = await probeMachines(store, callMachineTool);
      console.log("machine-probe", JSON.stringify(probes));
    } catch (error) {
      console.error("machine-probe failed", (error as Error).message); // must not skip the daily check
    }

    const now = new Date();
    if (!(await dailyCheckDue(store, now))) return;
    const results = await checkMachineHealth(store, now);
    console.log("machine-health", JSON.stringify(results));
    // Mark the day done before the sweep: a sweep killed by the function timeout must not make
    // every later run today repeat the token checks.
    await store.put(DAILY_KEY, { date: localDate(now, TIMEZONE), at: now.toISOString() });
    try {
      console.log("store-sweep", JSON.stringify(await sweepExpiredEvents(store)));
    } catch (error) {
      console.error("store-sweep failed", (error as Error).message);
    }
  },
});
