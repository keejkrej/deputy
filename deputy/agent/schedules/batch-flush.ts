import { defineSchedule } from "eve/schedules";

import { flushBatches, runDeferredEnrichments } from "../lib/broker/broker";
import { recoverDigest, scheduleDeps } from "../lib/schedule-deps";

/**
 * Every 15 minutes: re-run deferred enrichers that are due (e.g. a meeting transcript that wasn't
 * ready yet) and deliver the events they complete, then deliver batched triggers whose window has
 * passed. No model call when nothing is due.
 */
export default defineSchedule({
  cron: "*/15 * * * *",
  async run(args) {
    const deps = scheduleDeps(args);
    await recoverDigest(deps.store).catch(() => console.warn("Digest recovery unavailable, retrying next run"));
    const deferred = await runDeferredEnrichments(deps);
    if (deferred.delivered.length + deferred.rescheduled.length > 0) console.log("deferred-enrichment", JSON.stringify({ delivered: deferred.delivered, rescheduled: deferred.rescheduled }));
    if (deferred.failed.length > 0) console.error("deferred-enrichment failed (retried next run)", JSON.stringify(deferred.failed));
    const { flushed, failed } = await flushBatches(deps);
    if (flushed.length > 0) console.log("batch-flush", JSON.stringify(flushed));
    if (failed.length > 0) console.error("batch-flush failed (retried next run)", JSON.stringify(failed));
  },
});
