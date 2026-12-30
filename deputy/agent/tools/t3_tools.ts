import { defineTool } from "eve/tools";
import { z } from "zod";

import { getStore } from "../lib/store";
import { isAccountMachine } from "../lib/t3/account";
import { accountToolDescription, manualToolDescription } from "../lib/t3/account-tools";
import { withMachine } from "../lib/t3/client";

export default defineTool({
  description:
    "List the T3 operations available via t3_call on an account device or an MCP machine. Pass name to see a single operation's full description and input schema.",
  inputSchema: z.object({
    machine: z.string().describe("Machine label from machines_list"),
    name: z.string().optional().describe("One tool's name, for its full schema"),
  }),
  async execute({ machine, name }) {
    if (isAccountMachine(machine.toLowerCase())) return accountToolDescription(name);
    return withMachine(getStore(), machine.toLowerCase(), async (client) => {
      const { tools } = await client.listTools();
      return manualToolDescription(new Set(tools.map((tool) => tool.name)), name);
    });
  },
});
