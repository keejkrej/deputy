import { defineTool } from "eve/tools";
import { z } from "zod";

import { isOwnerChat } from "../lib/owner-approval";
import { getStore } from "../lib/store";
import { accountRequest, isAccountMachine, requireReachable, resolveAccountDevice } from "../lib/t3/account";
import { ACCOUNT_ID_PATTERN, AccountError } from "../lib/t3/account-contract";
import { machineModels } from "../lib/t3/client";
import { taskKind } from "../lib/t3/delegation";
import { accountDefaultMode, effectiveRuntimeMode, manualDefaultMode, RUNTIME_MODES, SUPERVISED_MODE } from "../lib/t3/policy";

export default defineTool({
  description: "Check live models and thinking levels before each thread_launch. Set runtimeMode explicitly from machines_list.defaultRuntimeMode, normally full-access where granted. Honor lower owner and safety limits. Use this same mode and taskKind for launch. Search for an omitted ID. Explicit and saved project choices take precedence over the recommendation.",
  inputSchema: z.object({
    machine: z.string().describe("Exact label from machines_list"),
    environmentId: z.string().regex(ACCOUNT_ID_PATTERN).optional(),
    runtimeMode: z.enum(RUNTIME_MODES).optional(),
    taskKind: taskKind.optional(),
    search: z.string().trim().min(1).max(200).optional(),
  }),
  async execute(input, ctx) {
    const store = getStore();
    const label = input.machine.toLowerCase();
    const owner = isOwnerChat(ctx.session);
    const { environmentId, search, taskKind } = input;
    if (!isAccountMachine(label)) return machineModels(store, label,
      (host) => effectiveRuntimeMode(owner, input.runtimeMode, manualDefaultMode(host, environmentId)),
      environmentId, search, taskKind);
    const { target, host } = await resolveAccountDevice(label, environmentId, { store });
    requireReachable(host);
    const runtimeMode = effectiveRuntimeMode(owner, input.runtimeMode, accountDefaultMode(host));
    if (runtimeMode !== SUPERVISED_MODE && runtimeMode !== "full-access") throw new AccountError("invalid_request");
    const models = await accountRequest("models", { ...target, runtimeMode, grantId: host.grantId, search, taskKind }, { store });
    return { ...models, runtimeMode };
  },
});
