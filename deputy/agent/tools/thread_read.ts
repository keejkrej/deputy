import { defineTool } from "eve/tools";
import { z } from "zod";

import { destination } from "../lib/t3/action-input";
import { readForChat } from "../lib/t3/read-tools";

export default defineTool({
  description:
    "Read a T3 thread's status and recent messages in a signed-in owner chat. Other sessions receive status only. Pass nextPosition unchanged as afterPosition to continue, or -1 for the earliest available message. On T3 Connect, long replies arrive in chunks. Follow the cursor while hasMore is true. A reset note means T3 now shows the latest page and some history may be missing. On MCP connections, use t3_call t3_thread_read with itemId/textOffset for clipped items.",
  inputSchema: z.strictObject({
    ...destination,
    threadId: z.string(),
    afterPosition: z.number().int().min(-1).optional(),
    limit: z.number().int().min(1).max(50).optional(),
  }),
  async execute({ machine, threadId, environmentId, afterPosition, limit }, ctx) {
    const response = await readForChat(ctx.session, machine, "t3_thread_read", {
      threadId,
      ...(environmentId ? { environmentId } : {}),
      ...(afterPosition === undefined ? {} : { afterPosition }),
      limit: limit ?? 15,
      maxCharsPerItem: 2_000,
      view: "messages",
    });
    return response.isError ? response : response.result;
  },
});
