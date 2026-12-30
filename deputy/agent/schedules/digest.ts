import { defineSchedule } from "eve/schedules";

import { composeDigest } from "../lib/broker/broker";
import { TIMEZONE } from "../lib/config";
import { recoverDigest, scheduleDeps } from "../lib/schedule-deps";

/** Daily 08:00 owner time: one session over the events collected since the last digest and the open items. */
export default defineSchedule({
  cron: "0 8 * * *",
  timezone: TIMEZONE,
  async run(args) {
    const deps = scheduleDeps(args);
    await recoverDigest(deps.store);
    console.log("digest", JSON.stringify(await composeDigest(deps, TIMEZONE)));
  },
});
