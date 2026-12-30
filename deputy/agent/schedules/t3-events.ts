import { defineSchedule } from "eve/schedules";

import { scheduleDeps } from "../lib/schedule-deps";
import { syncT3Events } from "../lib/t3/event-sync";

/** Maintain leases and check Deputy launches under appAuth, even on hosts without events. */
export default defineSchedule({
  cron: "* * * * *",
  async run(args) {
    const counts = await syncT3Events(scheduleDeps(args));
    if (counts.failed || counts.sent) console.log("t3-events", JSON.stringify(counts));
  },
});
