import { defineTool } from "eve/tools";
import { z } from "zod";

import { sha256 } from "../lib/crypto";
import { createOpenItem, summarizeItem } from "../lib/items";
import { getStore } from "../lib/store";

export default defineTool({
  description:
    "Create an item for work that did not arrive through a trigger (a digest event that needs action, or something the owner asked for). The same title and events return the existing open item (a done or dropped one is not reused: you get a new item).",
  inputSchema: z.object({
    title: z.string().min(1).max(200),
    eventIds: z.array(z.string()).optional().describe("`source:id` of the events this covers"),
    notify: z.enum(["silent", "digest", "once", "interrupt"]).optional(),
    note: z.string().optional(),
    followUpAt: z.iso.datetime({ offset: true }).optional(),
  }),
  async execute({ title, eventIds, notify, note, followUpAt }) {
    const id = `itm_${sha256(`agent\n${title}\n${(eventIds ?? []).join("\n")}`).slice(0, 16)}`;
    const { created, item } = await createOpenItem(getStore(), {
      id,
      title,
      trigger: "agent",
      eventIds: eventIds ?? [],
      notify: notify ?? "once",
      ...(followUpAt ? { followUpAt } : {}),
      ...(note ? { note } : {}),
    });
    return { created, item: summarizeItem(item) };
  },
});
