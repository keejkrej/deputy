import { defineSchedule } from "eve/schedules";

import { runLiveReviews } from "../lib/hub/live-review";
import { getStore } from "../lib/store";

// Keep expiry maintenance independent of key setup and of the broker's delivery sweep.
export default defineSchedule({
  cron: "* * * * *",
  async run() {
    try {
      await runLiveReviews(getStore());
    } catch {
      console.error("Live review sweep failed. Check private storage and model settings.");
    }
  },
});
