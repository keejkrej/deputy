import { defineTool } from "eve/tools";
import { z } from "zod";

import { getItem, publicHistory, publicThreads, t3NeedsOwner, trackedRuns } from "../lib/items";
import { isOwnerChat } from "../lib/owner-approval";
import { getStore } from "../lib/store";
import { runIdentifier } from "../lib/t3/thread-state";
import { clip } from "../lib/text";

export default defineTool({
  description: "Get one item with its threads and history. In owner chat, match threads[].runId to a reply's runId in thread_read before reporting a result. Set includePrompt to see the original event prompt.",
  inputSchema: z.object({ id: z.string(), includePrompt: z.boolean().optional() }),
  async execute({ id, includePrompt }, ctx) {
    const item = await getItem(getStore(), id);
    if (!item) throw new Error(`No item ${id}`);
    const { prompt, ownerScope: _ownerScope, slack: _internalDelivery, ownerLaunch: _privateReceipt, t3Runs: _runs, factoryLaunch: _launch, ...rest } = item;
    const runs = ctx?.session && isOwnerChat(ctx.session) ? trackedRuns(item) : [];
    const threads = publicThreads(item).map((thread) => {
      if (thread.referenceOnly) return thread;
      const current = runs.find((run) => run.machine === thread.machine && run.threadId === thread.threadId &&
        run.environmentId === thread.environmentId && run.runtimeMode === thread.runtimeMode);
      if (!current || (current.state && t3NeedsOwner.has(current.state)) || !runIdentifier.safeParse(current.runId).success)
        return thread;
      return { ...thread, runId: current.runId };
    });
    return { ...rest, history: publicHistory(item), threads, ...(includePrompt && prompt ? { prompt: clip(prompt, 8_000) } : {}) };
  },
});
