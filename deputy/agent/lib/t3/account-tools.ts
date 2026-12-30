import { z } from "zod";

import { sha256 } from "../crypto";
import type { Store } from "../store";
import { accountRequest, accountThreadLink, requireReachable, resolveAccountDevice } from "./account";
import { THREAD_ID_PATTERN, AccountError, accountMessage, accountRuntimeMode, PROJECT_ID_PATTERN, type AccountThread } from "./account-contract";
import { destination, sendArgs } from "./action-input";
import { continueT3Run } from "./follow-up";
import { accountDefaultMode, effectiveRuntimeMode, READ_ONLY_T3_TOOLS, SUPERVISED_MODE } from "./policy";
import { runIdentifier, type FollowUpTarget } from "./thread-state";

const threadId = z.string().regex(THREAD_ID_PATTERN);
const limit = z.number().int().min(1).max(50).optional();
const tools = {
  t3_project_list: {
    description: "List projects and check model and workspace readiness in the intended runtimeMode. readinessMode identifies the mode checked. Use machines_list for the current access level.",
    args: z.strictObject({ runtimeMode: accountRuntimeMode.optional() }),
  },
  t3_thread_list: {
    description: "List threads on this device. Omit projectId to list all projects.",
    args: z.strictObject({
      projectId: z.string().regex(PROJECT_ID_PATTERN).optional(),
      allProjects: z.boolean().optional(), statuses: z.array(z.string().max(48)).max(10).optional(),
      titleContains: z.string().max(256).optional(), settled: z.boolean().optional(),
      cursor: z.number().int().nonnegative().optional(), limit,
    }),
  },
  t3_thread_read: {
    description: "Read a thread's status and a page of messages.",
    args: z.strictObject({
      threadId, afterPosition: z.number().int().min(-1).optional(), limit,
      maxCharsPerItem: z.literal(2000).optional(), view: z.literal("messages").optional(),
    }),
  },
  t3_thread_wait: {
    description: "Wait for a thread to settle or request owner input, up to 45 seconds.",
    args: z.strictObject({ threadId, timeoutMs: z.number().int().min(1000).max(45_000).optional() }),
  },
  t3_thread_send: {
    description: "Propose a follow-up to an idle thread. Each send needs owner approval. Match the verified thread runtimeMode exactly. Pass the exact device environmentId at the top level of t3_call.",
    args: z.strictObject({ threadId, message: accountMessage, runtimeMode: accountRuntimeMode.optional() }),
  },
};

function toolKey(name: string): keyof typeof tools {
  if (!Object.hasOwn(tools, name)) throw new AccountError("unsupported");
  return name as keyof typeof tools;
}

export function accountToolDescription(name?: string) {
  if (name) {
    const { description, args } = tools[toolKey(name)];
    return { name, description, inputSchema: z.toJSONSchema(args) };
  }
  return { tools: Object.entries(tools).map(([name, { description }]) => ({ name, summary: description })) };
}

// MCP discovery can advertise many more operations, including alternate
// writes. Describe only Deputy's own bounded interface and never echo host
// instructions, even for an operation with a familiar name.
const manualTools = {
  ...tools,
  t3_project_list: {
    description: "List projects on this machine.",
    args: z.strictObject({ cursor: z.int().nonnegative().optional(), limit }),
  },
  t3_thread_read: {
    ...tools.t3_thread_read,
    args: tools.t3_thread_read.args.extend({
      itemId: z.string().min(1).max(512).optional(), textOffset: z.int().nonnegative().optional(),
      beforePosition: z.int().nonnegative().optional(), runLimit: limit, maxCharsPerItem: z.int().min(1).max(2_000).optional(),
    }),
  },
  t3_thread_wait: {
    ...tools.t3_thread_wait,
    args: tools.t3_thread_wait.args.extend({
      runId: z.string().min(1).max(512).optional(), untilDelegatedWorkSettled: z.boolean().optional(),
    }),
  },
  t3_environment_links: {
    description: "List linked environments. Address a peer with top-level environmentId.",
    args: z.strictObject({}),
  },
  t3_thread_send: {
    description: "Propose a text follow-up to an idle thread. Match its runtime mode. Each message needs owner approval.",
    args: sendArgs,
  },
};

export function manualToolDescription(available: ReadonlySet<string>, name?: string) {
  if (name) {
    if (!available.has(name) || !Object.hasOwn(manualTools, name)) throw new AccountError("unsupported");
    const { description, args } = manualTools[name as keyof typeof manualTools];
    return { name, description, inputSchema: z.toJSONSchema(args) };
  }
  return { tools: Object.entries(manualTools).filter(([key]) => available.has(key))
    .map(([name, { description }]) => ({ name, summary: description })) };
}

export function manualReadArgs(name: string, raw: Record<string, unknown>) {
  if (!READ_ONLY_T3_TOOLS.has(name) || !Object.hasOwn(manualTools, name)) throw new AccountError("denied");
  const { environmentId, ...args } = raw;
  const peer = destination.environmentId.safeParse(environmentId);
  const parsed = manualTools[name as keyof typeof manualTools].args.safeParse(args);
  if (!parsed.success || !peer.success) throw new AccountError("invalid_request");
  return { ...parsed.data, ...(peer.data ? { environmentId: peer.data } : {}) };
}

const finished = new Set(["completed", "failed", "cancelled", "interrupted", "rolled_back", "idle"]);

async function waitForThread(store: Store, machine: string, environmentId: unknown, { threadId, timeoutMs = 30_000 }: { threadId: string; timeoutMs?: number }) {
  const deadline = Date.now() + timeoutMs;
  const { target, host } = await resolveAccountDevice(machine, environmentId, { store, timeoutMs });
  requireReachable(host);
  let thread: AccountThread | undefined;
  let timedOut = true;
  while (Date.now() < deadline) {
    try {
      const page = await accountRequest("read", { ...target, threadId, limit: 1 }, { store, timeoutMs: Math.max(1, deadline - Date.now()) });
      if (page.thread.threadId !== threadId) throw new AccountError("not_found");
      thread = page.thread;
    } catch (error) {
      // A final slow poll shouldn't discard the most recent confirmed state.
      if (thread && error instanceof AccountError && error.code === "timeout") break;
      throw error;
    }
    if (thread.waitingForInput || thread.settled || finished.has(thread.status)) {
      timedOut = false;
      break;
    }
    const remaining = deadline - Date.now();
    if (remaining > 0) await new Promise((resolve) => setTimeout(resolve, Math.min(2000, remaining)));
  }
  if (!thread) throw new AccountError("timeout");
  return { environmentId: target.environmentId, thread: { ...thread, link: accountThreadLink(target, threadId) }, timedOut };
}

/** Adapt the small subset shared with the existing T3 tools. No generic RPC passthrough. */
export async function callAccountTool(store: Store, machine: string, name: string, raw: Record<string, unknown>,
  approval?: { sendId: string; grantId: string; expected: FollowUpTarget }, ownerProjects = false) {
  const operation = toolKey(name);
  if (operation === "t3_thread_send" && (!approval?.sendId || !approval.grantId || !approval.expected)) throw new AccountError("denied");
  const { environmentId, ...args } = raw;
  const parse = <T>(schema: z.ZodType<T>): T => {
    const parsed = schema.safeParse(args);
    if (!parsed.success) throw new AccountError("invalid_request");
    return parsed.data;
  };
  if (operation === "t3_thread_wait") return waitForThread(store, machine, environmentId, parse(tools[operation].args));
  const { target, host } = await resolveAccountDevice(machine, environmentId, { store });
  requireReachable(host);
  const link = (threadId: string) => accountThreadLink(target, threadId);
  switch (operation) {
    case "t3_project_list": {
      const { runtimeMode } = parse(tools[operation].args);
      const defaultRuntimeMode = accountDefaultMode(host);
      const readinessMode = effectiveRuntimeMode(ownerProjects, runtimeMode, defaultRuntimeMode);
      const probe = ownerProjects ? { ...target, runtimeMode: readinessMode, grantId: host.grantId } : target;
      const { projects, scratch } = await accountRequest("projects", probe, { store });
      return { projects: projects.map(({ id, name, ready, reason }) => ({
        projectId: id, title: name, ready, ...(reason ? { reason } : {}),
      })), scratch, readinessMode, ...(ownerProjects ? { defaultRuntimeMode } : {}) };
    }
    case "t3_thread_list": {
      const { allProjects, limit, ...filters } = parse(tools[operation].args);
      if ((allProjects && filters.projectId) || (allProjects === false && !filters.projectId)) throw new AccountError("invalid_request");
      const page = await accountRequest("list", { ...target, ...filters, limit: limit ?? 20 }, { store });
      return { ...page, environmentId: target.environmentId, threads: page.threads.map((thread) => ({ ...thread, link: link(thread.threadId) })) };
    }
    case "t3_thread_read": {
      const { threadId, afterPosition, limit } = parse(tools[operation].args);
      const page = await accountRequest("read", { ...target, threadId, afterPosition, limit: limit ?? 15 }, { store });
      if (page.thread.threadId !== threadId) throw new AccountError("not_found");
      return { ...page, environmentId: target.environmentId, thread: { ...page.thread, link: link(threadId) } };
    }
    case "t3_thread_send": {
      const { threadId, message, runtimeMode = SUPERVISED_MODE } = parse(tools[operation].args);
      if (!approval || host.grantId !== approval.grantId) throw new AccountError("conflict");
      const { sendId, grantId, expected } = approval;
      const key = sha256(JSON.stringify([machine, threadId, sendId, message]));
      const result = await accountRequest("send", {
        ...target, threadId, message, runtimeMode, grantId, expected, clientRequestId: `deputy-${key.slice(0, 32)}`,
      }, { store });
      const runId = runIdentifier.safeParse(result.runId);
      if (!runId.success || result.threadId !== threadId || (result.runtimeMode ?? SUPERVISED_MODE) !== runtimeMode)
        throw new AccountError("uncertain");
      const itemId = await continueT3Run(store, {
        machine, environmentId: target.environmentId, threadId, runId: runId.data, runtimeMode, grantId,
      }, expected.latestRunId).catch(() => { throw new AccountError("uncertain"); });
      return { ...result, itemId, link: link(threadId) };
    }
  }
}
