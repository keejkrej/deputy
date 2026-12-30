import { defineDynamic, defineTool } from "eve/tools";
import { z } from "zod";

import { sha256 } from "../lib/crypto";
import { createItem, updateItem } from "../lib/items";
import { isOwnerChat } from "../lib/owner-approval";
import { getStore } from "../lib/store";
import { isAccountMachine, requireReachable, resolveAccountDevice } from "../lib/t3/account";
import { requestT3Approval, runApprovedT3Write, t3ApprovalResponse } from "../lib/t3/account-approval";
import { launchInput } from "../lib/t3/action-input";
import { launchAccountTask } from "../lib/t3/account-dispatch";
import { AccountError, THREAD_ID_PATTERN } from "../lib/t3/account-contract";
import { writeMachineThread } from "../lib/t3/client";
import { withLaunchItem } from "../lib/t3/feedback-launch";
import { selectionSummary } from "../lib/t3/delegation";
import { requireMachine } from "../lib/t3/machines";
import { accountDefaultMode, manualDefaultMode, SUPERVISED_MODE, T3_WRITE_DENIAL, writePrompt } from "../lib/t3/policy";

export const threadLaunch = defineTool({
  description:
    "Propose one T3 Code thread per owner approval. Use separate calls for independent tasks. Check t3_models first and pass the same explicit runtimeMode and taskKind to both. Propose full-access by default where currently granted. Honor lower owner and safety limits. Use the exact machine from machines_list, its environmentId for T3 Connect, a projectId from t3_project_list or scratch: true, and optionally an existing itemId. Keep saved project choices.",
  availableInSubagents: false,
  inputSchema: launchInput,
  approval: {
    request: (ctx) => {
      const parsed = launchInput.safeParse(ctx.toolInput);
      return parsed.success ? requestT3Approval(ctx, parsed.data)
        : { type: "denied", reason: "Choose a single project or Scratch and a valid device and task." };
    },
    response: t3ApprovalResponse,
    prompt: ({ input }) => writePrompt(input),
  },
  async execute(raw, ctx) {
    if (!isOwnerChat(ctx.session)) throw new Error(T3_WRITE_DENIAL);
    const parsed = launchInput.safeParse(raw);
    if (!parsed.success) throw new AccountError("invalid_request");
    const input = parsed.data;
    return runApprovedT3Write(ctx, input, async (target) => {
      // Old cards with no mode were reviewed as supervised. Never derive a
      // new mode here, even if the device now has a wider grant.
      const runtimeMode = input.runtimeMode ?? SUPERVISED_MODE;
      const supervised = runtimeMode === SUPERVISED_MODE;
      const store = getStore();
      const machine = input.machine.toLowerCase();
      if (target.kind === "account") {
        return launchAccountTask(store, { ...input, machine, runtimeMode }, target.grantId);
      }
      const { environmentId, connection } = target;
      // Two selected projects may have identical briefs. Scope their receipts
      // to the actual destination and workspace, keeping legacy scratch keys.
      const request = input.projectId
        ? JSON.stringify(["project", machine, environmentId, input.environmentId ?? null, input.projectId, input.worktree === true,
          input.itemId ?? null, input.title, input.message])
        : [machine, input.environmentId ?? "", input.itemId ?? "", input.title, input.message].join("\n");
      const clientRequestId = `deputy-${sha256(request).slice(0, 32)}`;
      const { isError, result } = await withLaunchItem(store, input.itemId, clientRequestId, () => writeMachineThread(store, machine, "t3_thread_launch", {
        title: input.title,
        message: input.message,
        clientRequestId,
        ...(input.environmentId ? { environmentId: input.environmentId } : {}),
        ...(input.projectId ? { projectId: input.projectId } : { scratch: true }),
        runtimeMode,
        ...(input.worktree ? { workspaceStrategy: { type: "worktree" } } : {}),
        ...(input.modelSelection ? { modelSelection: input.modelSelection } : {}),
      }, connection, { taskKind: input.taskKind }));
      const receipt = z.object({
        threadId: z.string().regex(THREAD_ID_PATTERN), runId: z.string().min(1).max(512),
        status: z.enum(["preparing", "queued", "starting", "running", "waiting", "completed", "failed", "cancelled", "interrupted", "rolled_back"]),
        runtimeMode: z.literal(runtimeMode).optional(),
        selection: selectionSummary.optional(),
      }).safeParse(result);
      if (isError || !receipt.success) throw new AccountError("uncertain");
      const { threadId, runId, status } = receipt.data;
      const link = `t3-thread://v2/${environmentId}/${threadId}`;
      const itemId = input.itemId ?? `itm_${sha256(clientRequestId).slice(0, 16)}`;
      try {
        if (!input.itemId) await createItem(store, {
          id: itemId, title: input.title, trigger: "agent", eventIds: [], notify: "once", status: "dispatched",
        });
        await updateItem(store, itemId, {
          status: "dispatched",
          addThread: { machine, threadId, runtimeMode, supervised, environmentId, link },
          launch: { machine, threadId, runtimeMode, environmentId, runId, connection },
          note: supervised
            ? `supervised thread ${machine}/${threadId} (approval-required): the owner approves its commands and edits in T3`
            : `thread ${machine}/${threadId} runs in ${runtimeMode} mode (owner-approved)`,
        });
      } catch {
        throw new AccountError("uncertain");
      }
      return { itemId, threadId, link, status, runId, runtimeMode, supervised,
        ...(receipt.data.selection ? { selection: receipt.data.selection } : {}) };
    });
  },
});

// Eve persists validated input before the card is opened. Only fresh owner
// proposals resolve a default here. The approval policy and executor use the
// exact persisted input and independently recheck the grant.
const ownerProposal = z.strictObject(launchInput.shape).transform(async (input, ctx) => {
  if (input.runtimeMode !== undefined) return input;
  const machine = input.machine.toLowerCase();
  const store = getStore();
  try {
    let runtimeMode;
    if (isAccountMachine(machine)) {
      if (!input.environmentId) throw new AccountError("invalid_request");
      const { host } = await resolveAccountDevice(machine, input.environmentId, { store });
      requireReachable(host);
      runtimeMode = accountDefaultMode(host);
    } else {
      runtimeMode = manualDefaultMode(await requireMachine(store, machine), input.environmentId);
    }
    if (!runtimeMode) throw new AccountError("approval_required");
    return { ...input, runtimeMode };
  } catch (error) {
    ctx.addIssue({ code: "custom", message: error instanceof AccountError ? error.message : "Check the device in machines_list." });
    return z.NEVER;
  }
}).pipe(launchInput);

export function launchToolFor(session: Parameters<typeof isOwnerChat>[0]) {
  return isOwnerChat(session) ? defineTool({ ...threadLaunch, inputSchema: ownerProposal }) : threadLaunch;
}

export default defineDynamic(({ session }) => launchToolFor(session));
