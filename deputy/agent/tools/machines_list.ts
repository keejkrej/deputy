import { defineTool } from "eve/tools";
import { z } from "zod";

import { isOwnerChat } from "../lib/owner-approval";
import { getStore } from "../lib/store";
import { accountRequest, accountSummaries } from "../lib/t3/account";
import { listMachines, machineSummary } from "../lib/t3/machines";
import { manualDefaultMode } from "../lib/t3/policy";

export default defineTool({
  description:
    "List T3 Connect and individual MCP machines. Use the exact label and current defaultRuntimeMode for new starts, normally full-access where granted. Respect lower owner and safety limits. A missing default means no proposed start. Only the owner can manage access at /dashboard#t3.",
  inputSchema: z.object({}),
  async execute(_input, ctx) {
    const store = getStore();
    const owner = isOwnerChat(ctx.session);
    const machines = await listMachines(store);
    const saved = machines.map((machine) => {
      const { mcpUrl: _address, lastError: _upstream, ...status } = machineSummary(machine);
      const defaultRuntimeMode = owner && manualDefaultMode(machine);
      return defaultRuntimeMode ? { ...status, defaultRuntimeMode } : status;
    });
    if (!process.env.DEPUTY_T3_SOCKET) return { machines: saved };
    // Keep independently authorized machines visible during a Connect outage.
    const account = await accountRequest("refresh", {}, { store }).catch(() => null);
    return {
      machines: [...(account ? accountSummaries(account, owner) : []), ...saved],
      account: account?.state ?? "unavailable",
    };
  },
});
