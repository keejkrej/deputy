import { defineSchedule } from "eve/schedules";

import { scheduleDeps } from "../lib/schedule-deps";
import { slackStatus } from "../lib/slack/config";
import { drainSlackInbox } from "../lib/slack/inbox";
import { drainSlackOutbox } from "../lib/slack/outbox";

export default defineSchedule({
  cron: "* * * * *",
  async run(args) {
    const { inbound, outbound } = slackStatus();
    if (!inbound && !outbound) return;
    const deps = scheduleDeps(args);
    const [inbox, outbox] = await Promise.all([
      drainSlackInbox(deps).catch(() => ({ sent: 0, failed: 1 })),
      drainSlackOutbox(deps.store).catch(() => "failed" as const),
    ]);
    if (!inbox.sent && !inbox.failed && outbox === "skipped") return;
    const issue = inbox.failed ? "inbound" : outbox === "retry" || outbox === "failed" ? "outbound" : null;
    await deps.store.put("slack/health", { at: new Date().toISOString(), issue });
    if (issue) console.warn("Slack delivery failed", { inbox, outbox });
  },
});
