import { defineSchedule } from "eve/schedules";

import { runFollowUps } from "../lib/broker/broker";
import { scheduleDeps } from "../lib/schedule-deps";

/**
 * Every 15 minutes: items with a due followUpAt, dispatched items untouched for 2 h, items the
 * agent never touched, and items whose first session never started go back to their session.
 * No model call when nothing is due.
 */
export default defineSchedule({
  cron: "7-59/15 * * * *",
  async run(args) {
    const { sent, failed } = await runFollowUps(scheduleDeps(args));
    if (sent.length > 0) console.log("follow-up", JSON.stringify(sent));
    if (failed.length > 0) console.error("follow-up failed (retried next run)", JSON.stringify(failed));
  },
});
