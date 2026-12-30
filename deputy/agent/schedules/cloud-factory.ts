import { defineSchedule } from "eve/schedules";
import { triageNext } from "../lib/cloud-queue";

export default defineSchedule({
  cron: "* * * * *",
  async run() {
    try {
      await triageNext();
    } catch {
      console.error("Cloud feedback sweep failed. Check private storage.");
    }
  },
});
