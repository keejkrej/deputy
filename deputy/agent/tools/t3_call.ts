import { defineTool } from "eve/tools";
import { z } from "zod";

import { sha256 } from "../lib/crypto";
import { isOwnerChat } from "../lib/owner-approval";
import { getStore } from "../lib/store";
import { requestT3Approval, runApprovedT3Write, t3ApprovalResponse } from "../lib/t3/account-approval";
import { AccountError } from "../lib/t3/account-contract";
import { callAccountTool } from "../lib/t3/account-tools";
import { destination, sendInput } from "../lib/t3/action-input";
import { writeMachineThread } from "../lib/t3/client";
import { compactAny } from "../lib/t3/compact";
import { continueT3Run } from "../lib/t3/follow-up";
import { READ_ONLY_T3_TOOLS, SUPERVISED_MODE, T3_WRITE_DENIAL, writePrompt } from "../lib/t3/policy";
import { readForChat } from "../lib/t3/read-tools";
import { runIdentifier } from "../lib/t3/thread-state";

const callInput = z.strictObject({
  ...destination,
  tool: z.string().describe("An operation from t3_tools, e.g. t3_project_list"),
  args: z.record(z.string(), z.unknown()).optional(),
});

export default defineTool({
  description:
    "Read T3 projects, threads and status (see t3_tools). Only a signed-in owner chat can read message text. To propose one text follow-up to an idle thread, use tool t3_thread_send with args {threadId,message,runtimeMode}. Match the verified thread mode exactly, even on a Full Access machine. Pass environmentId at the top level for T3 Connect. Each send needs owner approval. Use thread_launch for starts. Handle private requests in T3 Code.",
  inputSchema: callInput,
  approval: {
    request: (ctx) => {
      const parsed = callInput.safeParse(ctx.toolInput);
      if (parsed.success && READ_ONLY_T3_TOOLS.has(parsed.data.tool)) return "not-applicable";
      const send = sendInput.safeParse(ctx.toolInput);
      return send.success ? requestT3Approval(ctx, send.data)
        : { type: "denied", reason: "Only listed reads and a text follow-up are supported. Use thread_launch for starts." };
    },
    response: t3ApprovalResponse,
    prompt: ({ input }) => writePrompt(sendInput.parse(input)),
  },
  async execute(raw, ctx) {
    const parsed = callInput.safeParse(raw);
    if (!parsed.success) throw new AccountError("invalid_request");
    const { machine, tool, args, environmentId } = parsed.data;
    const label = machine.toLowerCase();
    const store = getStore();
    if (tool === "t3_thread_send") {
      if (!isOwnerChat(ctx.session)) throw new Error(T3_WRITE_DENIAL);
      const send = sendInput.safeParse(raw);
      if (!send.success) throw new AccountError("invalid_request");
      const confirmed = await runApprovedT3Write(ctx, send.data, async (target) => {
        const { expected } = target;
        if (!expected) throw new AccountError("denied");
        const { threadId, message, runtimeMode = SUPERVISED_MODE } = send.data.args;
        const callKey = JSON.stringify([ctx.session.id, ctx.callId]);
        if (target.kind === "account") {
          const sent = await callAccountTool(store, label, tool, {
            threadId, message, runtimeMode, environmentId: target.environmentId,
          }, { sendId: callKey, grantId: target.grantId, expected });
          return { runId: "runId" in sent ? sent.runId : undefined, result: compactAny(sent) };
        }
        const clientRequestId = send.data.args.clientRequestId ?? `deputy-${sha256(callKey).slice(0, 32)}`;
        const result = await writeMachineThread(store, label, tool, {
          threadId, message, runtimeMode, clientRequestId, ...(environmentId ? { environmentId } : {}),
        }, target.connection, { expected });
        const receipt = z.object({
          threadId: z.literal(threadId), runId: runIdentifier,
          delivery: z.enum(["started", "queued"]),
        }).safeParse(result.result);
        if (result.isError || !receipt.success) throw new AccountError("uncertain");
        const itemId = await continueT3Run(store, {
          machine: label, environmentId: target.environmentId, threadId, runId: receipt.data.runId, runtimeMode, connection: target.connection,
        }, expected.latestRunId).catch(() => { throw new AccountError("uncertain"); });
        return { runId: receipt.data.runId, result: { ...receipt.data, itemId, link: `t3-thread://v2/${target.environmentId}/${threadId}` } };
      });
      return { isError: false, result: confirmed.result };
    }
    if (!READ_ONLY_T3_TOOLS.has(tool)) throw new AccountError("unsupported");
    if (args && Object.hasOwn(args, "environmentId")) throw new AccountError("invalid_request");
    const response = await readForChat(ctx.session, label, tool, { ...args, ...(environmentId ? { environmentId } : {}) });
    return { isError: response.isError, result: compactAny(response.result) };
  },
});
