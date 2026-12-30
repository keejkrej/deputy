import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { z } from "zod";

import { AccountError, PROJECT_ID_PATTERN, THREAD_ID_PATTERN } from "./account-contract";

export const threadStatus = z.enum(["idle", "preparing", "queued", "starting", "running", "waiting", "completed",
  "failed", "cancelled", "interrupted", "rolled_back"]);
export const runIdentifier = z.string().regex(/^[a-zA-Z0-9._:%@+-]{1,512}$/);

// Keep this private. Approval records retain only a digest of these values.
export const followUpTarget = z.object({
  latestRunId: runIdentifier.nullable(), projectId: z.string().regex(PROJECT_ID_PATTERN),
  providerInstanceId: z.string().min(1).max(200), model: z.string().min(1).max(200),
});
export type FollowUpTarget = z.infer<typeof followUpTarget>;

export function waitingOnWorker(thread: { blockedOnThreadWait?: unknown; pendingBackgroundTasks?: unknown }) {
  return thread.blockedOnThreadWait === true || (Array.isArray(thread.pendingBackgroundTasks) &&
    thread.pendingBackgroundTasks.some((task) => task?.awaited === true || task?.kind === "subagent" || task?.kind === "background_task"));
}

// A send carries no runtimeMode in T3. Check the existing thread itself on
// the approved connection. A text follow-up must never act as a card answer.
export const followUpState = followUpTarget.extend({
  threadId: z.string().regex(THREAD_ID_PATTERN),
  status: threadStatus, runtimeMode: z.string(), interactionMode: z.string(),
  activeRunId: z.string().min(1).max(512).nullable(), pendingRequestCount: z.int().nonnegative(),
  archived: z.boolean(), readOnly: z.boolean().optional(), waitingForInput: z.boolean().optional(),
  pendingQuestionRequestIds: z.array(z.string()).optional(), blockedOnThreadWait: z.boolean().optional(),
  pendingBackgroundTasks: z.array(z.unknown()).optional(), relationshipToParent: z.string().nullish(),
  delegatedFrom: z.unknown().optional(), deletedAt: z.string().nullish(),
});

export function requireIdleThread(thread: z.infer<typeof followUpState>, threadId: string, runtimeMode: string) {
  if (thread.threadId !== threadId) throw new AccountError("not_found");
  if (thread.archived || thread.readOnly || thread.deletedAt || thread.runtimeMode !== runtimeMode ||
    thread.interactionMode !== "default" || thread.relationshipToParent === "subagent" || thread.delegatedFrom)
    throw new AccountError(runtimeMode === "approval-required" ? "supervision_required" : "mode_unavailable");
  if (thread.pendingRequestCount || thread.waitingForInput || thread.pendingQuestionRequestIds?.length ||
    thread.activeRunId || thread.blockedOnThreadWait || thread.pendingBackgroundTasks?.length ||
    ["preparing", "queued", "starting", "running", "waiting"].includes(thread.status))
    throw new AccountError("busy");
  return followUpTarget.parse(thread);
}

export function requireSameTarget(actual: FollowUpTarget, expected: FollowUpTarget) {
  if (actual.latestRunId !== expected.latestRunId || actual.projectId !== expected.projectId ||
      actual.providerInstanceId !== expected.providerInstanceId || actual.model !== expected.model)
    throw new AccountError("conflict");
}

/** A proposal needs only identity and readiness. No transcript or title is retained. */
export async function inspectFollowUp(client: Client, threadId: string, runtimeMode: string, signal: AbortSignal, peer?: string) {
  const page = await client.callTool({ name: "t3_thread_read", arguments: {
    ...(peer ? { environmentId: peer } : {}), threadId, view: "messages", runLimit: 1, limit: 1, maxCharsPerItem: 1,
  } }, undefined, { signal });
  const result = z.object({ thread: followUpState }).safeParse(page.structuredContent);
  if (page.isError || !result.success) throw new AccountError("unsupported");
  return requireIdleThread(result.data.thread, threadId, runtimeMode);
}
