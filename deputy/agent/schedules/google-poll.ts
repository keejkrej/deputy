import { defineSchedule } from "eve/schedules";

import { runGooglePoll } from "../lib/google/poll";
import { scheduleDeps } from "../lib/schedule-deps";

/** Both Google services use the broker directly. No model or external webhook is needed to poll. */
export default defineSchedule({
  cron: "3-59/15 * * * *",
  async run(args) {
    const result = await runGooglePoll(scheduleDeps(args));
    if (!result.skipped) console.log("google-poll", JSON.stringify(result));
  },
});
