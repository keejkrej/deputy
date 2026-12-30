import { defineTool } from "eve/tools";
import { z } from "zod";

import { ITEM_STATUSES, listItems, OPEN_STATUSES, summarizeItem } from "../lib/items";
import { getStore } from "../lib/store";

export default defineTool({
  description: "List items in the work ledger. Without status: every open item (received, dispatched, waiting_owner, stuck).",
  inputSchema: z.object({ status: z.enum(ITEM_STATUSES).optional() }),
  async execute({ status }) {
    const items = await listItems(getStore(), status ? [status] : OPEN_STATUSES);
    return { items: items.map(summarizeItem) };
  },
});
