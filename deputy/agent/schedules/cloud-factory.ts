import { defineSchedule } from "eve/schedules";
import { reconcileFeedback } from "../lib/cloud-intake";
import { triageNext } from "../lib/cloud-queue";

export default defineSchedule({
  cron: "* * * * *",
  async run() {
    try {
      await reconcileFeedback();
    } catch {
      console.error("Could not reconcile cloud feedback. Retrying next minute.");
    }
    try {
      await triageNext();
    } catch {
      console.error("Cloud feedback sweep failed. Check private storage.");
    }
  },
});
