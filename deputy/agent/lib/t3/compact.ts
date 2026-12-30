import { z } from "zod";

import { clip, compactJson } from "../text";
import { ACCOUNT_HISTORY_RESET, ACCOUNT_ID_PATTERN, AccountError, accountRuntimeMode, PROJECT_ID_PATTERN, THREAD_ID_PATTERN } from "./account-contract";
import { RUNTIME_MODES } from "./action-input";
import { runIdentifier, threadStatus, waitingOnWorker } from "./thread-state";

type Json = Record<string, unknown>;
const asObject = (value: unknown): Json => (value !== null && typeof value === "object" ? (value as Json) : {});
const index = z.int().nonnegative();
const id = z.string().regex(THREAD_ID_PATTERN);
const status = z.object({
  threadId: id, status: threadStatus, settled: z.boolean().optional(), waitingForInput: z.boolean().optional(),
  pendingRequestCount: index.optional(), blockedOnThreadWait: z.boolean().optional(), runtimeMode: z.enum(RUNTIME_MODES).optional(),
  itemCount: index.optional(), updatedAt: z.iso.datetime({ offset: true }).optional(),
});
const ownerInfo = z.object({
  title: z.string().optional(), model: z.string().optional(), branch: z.string().nullish(),
  projectId: z.string().regex(PROJECT_ID_PATTERN).optional(), latestRunId: runIdentifier.nullish(), runId: runIdentifier.nullish(),
});
const message = z.object({
  type: z.enum(["user", "assistant", "user_message", "assistant_message"]),
  sourceThreadId: id.optional(), position: index.optional(), itemId: z.string().max(512).optional(), runId: runIdentifier.nullish(),
  nextTextOffset: index.nullish(), textTruncated: z.boolean().optional(), text: z.string(),
});
interface Access {
  owner: boolean;
  accountProjects?: boolean;
  environmentId?: string;
  threadId?: string;
}

// A host can supply arbitrary links. Build a handoff only from the resolved
// environment and the same thread we requested.
function identity(thread: Json, access: Access) {
  const { threadId } = thread;
  if (typeof threadId !== "string" || !THREAD_ID_PATTERN.test(threadId) ||
      (access.threadId !== undefined && threadId !== access.threadId)) throw new AccountError("not_found");
  const env = access.environmentId;
  return { threadId, ...(env && ACCOUNT_ID_PATTERN.test(env) ? { link: `t3-thread://v2/${env}/${threadId}` } : {}) };
}

/** A status lookup while a run is paused must not pull the question or an answer into chat. */
export function pendingInputNotice(result: unknown, access?: Access) {
  const body = asObject(result);
  const thread = asObject(body.thread ?? body);
  const pendingCard = Array.isArray(body.items) && body.items.some((raw) => {
    const item = asObject(raw);
    return ["secret_request", "user_input_request", "approval_request"].includes(String(item.type)) &&
      ["pending", "running", "waiting"].includes(String(item.status));
  });
  if (!pendingCard && (thread.status !== "waiting" || waitingOnWorker(thread)) && !thread.waitingForInput && !thread.pendingRequestCount &&
      !(Array.isArray(thread.pendingQuestionRequestIds) && thread.pendingQuestionRequestIds.length)) return;
  return {
    thread: { status: "waiting", waitingForInput: true, ...(access ? identity(thread, access) : {}) },
    items: [], nextPosition: null, hasMore: false,
    note: "Open the thread in T3 Code. Use only its native request_secret card for credentials. Never paste them in chat.",
  };
}

function compactThread(thread: Json, access: Access) {
  const fields = status.safeParse(thread);
  if (!fields.success) throw new AccountError("unsupported");
  const details = access.owner ? ownerInfo.safeParse(thread).data : undefined;
  return { ...fields.data, ...details, ...identity(thread, access) };
}

/** Only an interactive owner receives private message text. Wait results can
 * contain arbitrary structured output. Obtain the actual reply via a read. */
export function compactRead(tool: string, result: unknown, access: Access) {
  const body = asObject(result);
  switch (tool) {
    case "t3_thread_read":
    case "t3_thread_wait": {
      const notice = pendingInputNotice(result, access);
      if (notice) return notice;
      const thread = compactThread(asObject(body.thread ?? body), access);
      if (tool === "t3_thread_wait") return { thread, timedOut: body.timedOut === true };
      if (!access.owner) return { thread, items: [], nextPosition: null, hasMore: false };
      const items = Array.isArray(body.items) ? body.items : [];
      return {
        thread,
        items: items.slice(0, 50).flatMap((raw) => {
          const parsed = message.safeParse(raw);
          if (!parsed.success) return [];
          const { sourceThreadId, text, ...row } = parsed.data;
          if (sourceThreadId !== undefined && sourceThreadId !== thread.threadId) return [];
          return [{ ...row, text: clip(text, 2_000) }];
        }),
        nextPosition: index.safeParse(body.nextPosition).data ?? null,
        hasMore: body.hasMore === true,
        ...(body.note === ACCOUNT_HISTORY_RESET ? { note: ACCOUNT_HISTORY_RESET } : {}),
      };
    }
    case "t3_thread_list": {
      const threads = Array.isArray(body.threads) ? body.threads : [];
      return {
        total: index.safeParse(body.total).data ?? threads.length,
        nextCursor: index.safeParse(body.nextCursor).data ?? null,
        threads: threads.slice(0, 50).map((raw) => {
          const thread = asObject(raw);
          return pendingInputNotice(thread, access)?.thread ?? compactThread(thread, access);
        }),
      };
    }
    case "t3_project_list": {
      const projects = Array.isArray(body.projects) ? body.projects : [];
      // Only Deputy's Connect adapter knows the mode it verified. An MCP
      // project's response cannot nominate its own permission level.
      const readinessMode = access.accountProjects && accountRuntimeMode.safeParse(body.readinessMode).data;
      const defaultRuntimeMode = access.accountProjects && access.owner && accountRuntimeMode.safeParse(body.defaultRuntimeMode).data;
      return {
        projects: projects.map((raw) => {
          const project = asObject(raw);
          const projectId = project.projectId ?? project.id;
          return {
            ...(typeof projectId === "string" && PROJECT_ID_PATTERN.test(projectId) ? { projectId } : {}),
            ...(access.owner && typeof project.title === "string" ? { title: clip(project.title, 256) } : {}),
            ...(typeof project.ready === "boolean" ? { ready: project.ready } : {}),
            ...(project.reason === "workspace_unsupported" || project.reason === "provider_unavailable" ? { reason: project.reason } : {}),
          };
        }),
        ...(typeof body.scratch === "boolean" ? { scratch: body.scratch } : {}),
        ...(readinessMode ? { readinessMode } : {}),
        ...(defaultRuntimeMode ? { defaultRuntimeMode } : {}),
        nextCursor: index.safeParse(body.nextCursor).data ?? null,
      };
    }
    case "t3_environment_links": {
      const link = z.object({
        environmentId: z.string().regex(ACCOUNT_ID_PATTERN), status: z.enum(["reachable", "unreachable", "expired"]),
        access: z.string().max(32).optional(), ...(access.owner ? { label: z.string().max(128).optional() } : {}),
      });
      const links = Array.isArray(body.links) ? body.links : [];
      return { environmentId: access.environmentId, links: links.flatMap((raw) => {
        const parsed = link.safeParse(raw);
        return parsed.success ? [parsed.data] : [];
      }) };
    }
    default: throw new AccountError("unsupported");
  }
}

export function compactAny(result: unknown) {
  const compact = compactJson(result, 8_000);
  const source = asObject(result);
  if (!Array.isArray(source.projects) || asObject(compact).truncated !== true) return compact;
  // Keep the trusted Connect probe outside the clipped project list.
  const { readinessMode, defaultRuntimeMode } = source;
  return { ...asObject(compact), ...(readinessMode ? { readinessMode } : {}), ...(defaultRuntimeMode ? { defaultRuntimeMode } : {}) };
}
