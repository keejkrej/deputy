import { rateLimit } from "eve/experimental/workflow";
import { createHook, sleep } from "eve/workflow";

import { getStore } from "../store";
import { recordSlackHealth } from "./delivery";
import { attemptSlackNotice, type NoticeRef } from "./outbox";

/** Neither credentials nor message contents are workflow inputs, results or hook data. */
export async function deliverSlackNotice(notice: NoticeRef) {
  "use workflow";
  const hook = createHook({ token: `deputy:slack:${notice.id}` });
  if (await hook.getConflict()) return;
  try {
    for (;;) {
      await rateLimit({ key: "deputy:slack:owner", limit: 1, period: 60_000 });
      const due = await attempt(notice);
      if (due === null) return;
      await sleep(new Date(due));
    }
  } finally {
    hook.dispose();
  }
}

async function attempt(notice: NoticeRef) {
  "use step";
  const store = getStore();
  const { state, retryAt } = await attemptSlackNotice(store, notice);
  if (state !== "skipped") {
    await recordSlackHealth(store, { outboundFailed: state !== "sent" });
    if (state !== "sent") console.warn("Slack delivery failed", { outbox: state });
  }
  return retryAt;
}
