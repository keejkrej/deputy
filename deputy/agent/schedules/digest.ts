import { defineSchedule } from "eve/schedules";

import { composeDigest } from "../lib/broker/broker";
import { TIMEZONE } from "../lib/config";
import { scheduleDeps } from "../lib/schedule-deps";

/** Daily 08:00 owner time: one session over the events collected since the last digest and the open items. */
export default defineSchedule({
  cron: "0 8 * * *",
  timezone: TIMEZONE,
  async run(args) {
    console.log("digest", JSON.stringify(await composeDigest(scheduleDeps(args), TIMEZONE)));
  },
});
