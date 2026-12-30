import { defineSchedule } from "eve/schedules";
import { start } from "eve/workflow/api";

import { scheduleDeps } from "../lib/schedule-deps";
import { slackStatus } from "../lib/slack/config";
import { recordSlackHealth } from "../lib/slack/delivery";
import { drainSlackInbox } from "../lib/slack/inbox";
import { drainSlackOutbox, nextSlackNotice } from "../lib/slack/outbox";
import { deliverSlackNotice } from "../lib/slack/workflow";
import type { Store } from "../lib/store";

/** Only Eve starts runs. Each tick also recovers a missed start or abandoned lease. */
export async function wakeSlackOutbox(store: Store) {
  if (!store.sqlite || Number(process.env.WORKFLOW_SPEC_VERSION ?? 11) < 10) return drainSlackOutbox(store);
  const notice = await nextSlackNotice(store);
  if (!notice) return "skipped";
  await start(deliverSlackNotice, [notice]);
  return "queued";
}

export default defineSchedule({
  cron: "* * * * *",
  async run(args) {
    const { inbound, outbound } = slackStatus();
    if (!inbound && !outbound) return;
    const deps = scheduleDeps(args);
    const [inbox, outbox] = await Promise.all([
      drainSlackInbox(deps).catch(() => ({ sent: 0, failed: 1 })),
      wakeSlackOutbox(deps.store).catch(() => "failed" as const),
    ]);
    const inboundFailed = inbox.sent || inbox.failed ? inbox.failed > 0 : undefined;
    const outboundFailed = outbox === "skipped" || outbox === "queued" ? undefined : outbox !== "sent";
    if (inboundFailed === undefined && outboundFailed === undefined) return;
    await recordSlackHealth(deps.store, { inboundFailed, outboundFailed });
    if (inboundFailed || outboundFailed) console.warn("Slack delivery failed", { inbox, outbox });
  },
});
