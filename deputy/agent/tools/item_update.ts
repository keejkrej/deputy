import { defineTool } from "eve/tools";
import { z } from "zod";

import { ITEM_STATUSES, summarizeItem, updateItem } from "../lib/items";
import { getStore } from "../lib/store";

export default defineTool({
  description:
    "Update an item's status, history, followUpAt or thread links. Adding a link is for reference only. Deputy automatically follows confirmed thread_launch runs. Always leave a note when you change something.",
  inputSchema: z.object({
    id: z.string(),
    status: z.enum(ITEM_STATUSES).optional(),
    note: z.string().max(2_000).optional(),
    followUpAt: z.iso.datetime({ offset: true }).nullable().optional().describe("ISO time to check again, or null to clear"),
    addThread: z
      .object({ machine: z.string(), threadId: z.string(), environmentId: z.string().optional(), link: z.string().optional() })
      .optional(),
  }),
  async execute({ id, status, note, followUpAt, addThread }) {
    const item = await updateItem(getStore(), id, {
      check(current) {
        if (current.trigger === "factory") throw new Error("Use factory_feedback in owner chat for Deputy feedback.");
      },
      ...(status ? { status } : {}),
      ...(note ? { note } : {}),
      ...(followUpAt === undefined ? {} : { followUpAt }),
      ...(addThread ? { addThread: { ...addThread, machine: addThread.machine.toLowerCase(), referenceOnly: true } } : {}),
    });
    return summarizeItem(item);
  },
});
