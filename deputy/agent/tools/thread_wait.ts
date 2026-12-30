import { defineTool } from "eve/tools";
import { z } from "zod";

import { destination } from "../lib/t3/action-input";
import { readForChat } from "../lib/t3/read-tools";

export default defineTool({
  description:
    "Wait up to 45 s for a T3 thread's current run to finish. For longer work, don't wait: set the item's followUpAt and end the turn.",
  inputSchema: z.strictObject({
    ...destination,
    threadId: z.string(),
    timeoutMs: z.number().int().min(1_000).max(45_000).optional(),
  }),
  async execute({ machine, threadId, environmentId, timeoutMs }, ctx) {
    const response = await readForChat(ctx.session, machine, "t3_thread_wait", {
      threadId,
      ...(environmentId ? { environmentId } : {}),
      timeoutMs: timeoutMs ?? 30_000,
    });
    return response;
  },
});
