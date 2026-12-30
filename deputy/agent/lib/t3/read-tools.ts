import { isOwnerChat } from "../owner-approval";
import { getStore } from "../store";
import { isAccountMachine } from "./account";
import { AccountError } from "./account-contract";
import { callMachineTool } from "./client";
import { compactRead } from "./compact";
import { READ_ONLY_T3_TOOLS } from "./policy";

/** Shared by the dedicated thread tools and t3_call so neither path can
 * expose extra transcript, approval, secret card or provider output fields. */
export async function readForChat(session: Parameters<typeof isOwnerChat>[0], machine: string, tool: string, args: Record<string, unknown>) {
  if (!READ_ONLY_T3_TOOLS.has(tool)) throw new AccountError("unsupported");
  const owner = isOwnerChat(session);
  const accountProjects = tool === "t3_project_list" && isAccountMachine(machine.toLowerCase());
  const response = await callMachineTool(getStore(), machine.toLowerCase(), tool, args, accountProjects && owner);
  if (response.isError) return { isError: true, result: "T3 did not return this information. Check it in T3 Code." };
  return {
    isError: false,
    result: compactRead(tool, response.result, {
      owner, accountProjects, environmentId: response.environmentId,
      threadId: typeof args.threadId === "string" ? args.threadId : undefined,
    }),
  };
}
