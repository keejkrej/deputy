import { z } from "zod";
import { modelCatalog, selectionSummary, type Routing, type SelectionSummary, type TaskKind } from "./delegation";
import type { FollowUpTarget } from "./thread-state";

export const accountRuntimeMode = z.enum(["approval-required", "full-access"]);
export type AccountRuntimeMode = z.infer<typeof accountRuntimeMode>;

/** An owner request can bind the authorization it was shown. Never expose grant IDs to a model. */
export interface AccountGrantSelection {
  runtimeMode?: AccountRuntimeMode;
  grantId?: string;
}

/**
 * The local T3 client owns discovery only. Deputy combines directory entries
 * with the owner's per-device grants before showing the account to callers.
 */
export interface AccountHost extends AccountGrantSelection {
  id: string;
  name: string;
  linkedAt: string;
  /** Discovery does not probe the device. */
  online: boolean | null;
  access: "unknown" | "approved" | "pending" | "denied";
  grantExpiresAt?: string;
}

export type AccountState =
  | { state: "signedOut"; accountRevocationPending?: true; revocationPending?: true }
  | { state: "pending"; verificationUrl: string; userCode: string; expiresAt: string; pollAfterSeconds: number }
  | { state: "signedIn"; accountId: string; hosts: AccountHost[] };

export interface AccountTarget {
  accountId: string;
  environmentId: string;
}
export interface AccountDevice extends AccountTarget {
  linkedAt: string;
}
/** Private input to the per-device grant layer. Never forward this to the owner or to a model. */
export interface ResolvedMcpTarget extends AccountDevice {
  mcpUrl: string;
}

export const linkedAtSchema = z.iso.datetime({ offset: true }).max(128);
export const MANAGED_MCP_URL = /^https:\/\/prod-[0-9a-f]{16}\.t3coderelay\.com\/mcp$/;

export const SCRATCH_PROJECT_ID = "__deputy-scratch__";
export const ACCOUNT_HISTORY_RESET =
  "The previous position is outside T3's current history window. This page shows the latest messages. Earlier messages may be missing. Pass afterPosition -1 to restart from the earliest available message.";
export const PROJECT_ID_PATTERN = /^(?!\.{1,2}$)[A-Za-z0-9._:-]{1,160}$/;
export const THREAD_ID_PATTERN = /^(?!\.{1,2}$)[A-Za-z0-9._:-]{1,256}$/;
export const ACCOUNT_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
/** Validate the owner's text without changing its whitespace or line endings. */
export const accountMessage = z.string().max(16_000).refine((text) => Boolean(text.trim()) && !text.includes("\0"));

export interface AccountProject {
  id: string;
  name: string;
  ready: boolean;
  reason?: "workspace_unsupported" | "provider_unavailable";
}
export interface AccountThread {
  threadId: string;
  title: string;
  status: string;
  projectId: string;
  runtimeMode: string;
  updatedAt: string;
  waitingForInput: boolean;
  settled: boolean;
  latestRunId?: string | null;
}
export interface AccountLaunch {
  threadId: string;
  status: string;
  runId?: string | null;
  runtimeMode?: AccountRuntimeMode;
  selection?: SelectionSummary;
}

type Operation<Input, Output> = { input: Input; output: Output };
type NoInput = Record<string, never>;
interface DiscoveryOperations {
  status: Operation<NoInput, AccountState>;
  start: Operation<NoInput, AccountState>;
  poll: Operation<NoInput, AccountState>;
  cancel: Operation<NoInput, AccountState>;
  devices: Operation<NoInput, AccountState>;
  disconnect: Operation<{ accountId: string }, AccountState>;
  resolveMcpTarget: Operation<AccountTarget, { mcpUrl: string; linkedAt: string }>;
}
type RequestDevice = AccountDevice & AccountGrantSelection;
interface McpOperations {
  models: Operation<RequestDevice & { taskKind?: TaskKind; search?: string }, z.infer<typeof modelCatalog>>;
  projects: Operation<RequestDevice & { taskKind?: TaskKind }, { projects: AccountProject[]; scratch: boolean }>;
  launch: Operation<RequestDevice & Routing & {
    clientRequestId: string; projectId: string; title: string; message: string;
  }, AccountLaunch>;
  list: Operation<RequestDevice & {
    projectId?: string; statuses?: string[]; titleContains?: string; settled?: boolean;
    limit: number; cursor?: number;
  }, { threads: AccountThread[]; total: number; nextCursor: number | null }>;
  read: Operation<RequestDevice & {
    threadId: string; afterPosition?: number; limit: number;
  }, {
    thread: AccountThread;
    items: { position: number; type: string; text: string; runId?: string | null }[];
    nextPosition: number | null; hasMore: boolean;
    note?: typeof ACCOUNT_HISTORY_RESET;
  }>;
  send: Operation<RequestDevice & { threadId: string; message: string; clientRequestId: string; expected: FollowUpTarget }, AccountLaunch>;
}
export type AccountOperations = DiscoveryOperations & McpOperations & { refresh: DiscoveryOperations["devices"] };
export type AccountOp = keyof DiscoveryOperations;
export type AccountMcpOp = keyof McpOperations;
export type AccountAppOp = Exclude<keyof AccountOperations, "devices" | "resolveMcpTarget">;
export type AccountInput<K extends keyof AccountOperations> = AccountOperations[K]["input"];
export type AccountOutput<K extends keyof AccountOperations> = AccountOperations[K]["output"];
export type AccountRequest = <K extends AccountAppOp>(op: K, input: AccountInput<K>) => Promise<AccountOutput<K>>;
export type AccountHandlers = { [K in AccountOp]: (input: AccountInput<K>) => Promise<AccountOutput<K>> };
export type AccountMcpHandlers = { [K in AccountMcpOp]: (input: AccountInput<K>) => Promise<AccountOutput<K>> };

const id = z.string().regex(ACCOUNT_ID_PATTERN);
// Only the directory client can report account revocation. Deputy adds the
// separate per-device warning after it has finished clearing its own grants.
const signedOut = z.object({ state: z.literal("signedOut"), accountRevocationPending: z.literal(true).optional() });
const pending = z.object({
  state: z.literal("pending"), verificationUrl: z.string().max(2048), userCode: z.string().max(128),
  expiresAt: z.string(), pollAfterSeconds: z.number().int().positive(),
});
const host = z.object({
  id, name: z.string().max(256), linkedAt: linkedAtSchema, online: z.boolean().nullable(),
  access: z.enum(["unknown", "approved", "pending", "denied"]),
});
const signedIn = z.object({ state: z.literal("signedIn"), accountId: id, hosts: z.array(host) });
const directoryState = z.discriminatedUnion("state", [signedOut, pending, signedIn]);
const state = z.discriminatedUnion("state", [
  signedOut.extend({ revocationPending: z.literal(true).optional() }), pending,
  signedIn.extend({ hosts: z.array(host.extend({
    grantExpiresAt: linkedAtSchema.optional(), runtimeMode: accountRuntimeMode.optional(), grantId: z.uuid().optional(),
  })) }),
]);

const threadId = z.string().regex(THREAD_ID_PATTERN);
const thread = z.object({
  threadId, projectId: z.string(), title: z.string(), status: z.string(), runtimeMode: z.string(),
  updatedAt: z.string(), waitingForInput: z.boolean(), settled: z.boolean(), latestRunId: z.string().nullish(),
});
const launched = z.object({
  threadId, status: z.string(), runId: z.string().nullish(), runtimeMode: accountRuntimeMode.optional(),
  selection: selectionSummary.optional(),
});
export const socketOutputs = {
  status: directoryState, start: directoryState, poll: directoryState, cancel: directoryState,
  devices: directoryState, disconnect: signedOut,
  resolveMcpTarget: z.object({ mcpUrl: z.string().regex(MANAGED_MCP_URL), linkedAt: linkedAtSchema }),
} satisfies { [K in AccountOp]: z.ZodType<AccountOutput<K>> };

export const accountOutputs = {
  status: state, start: state, poll: state, cancel: state, refresh: state, disconnect: state,
  models: modelCatalog,
  projects: z.object({
    projects: z.array(z.object({
      id: z.string().regex(PROJECT_ID_PATTERN), name: z.string(), ready: z.boolean(),
      reason: z.enum(["workspace_unsupported", "provider_unavailable"]).optional(),
    })),
    scratch: z.boolean(),
  }),
  launch: launched, send: launched,
  list: z.object({ threads: z.array(thread), total: z.number(), nextCursor: z.number().nullable() }),
  read: z.object({
    thread,
    items: z.array(z.object({ position: z.number(), type: z.string(), text: z.string(), runId: z.string().nullish() })),
    nextPosition: z.number().nullable(), hasMore: z.boolean(),
    note: z.literal(ACCOUNT_HISTORY_RESET).optional(),
  }),
} satisfies { [K in AccountAppOp]: z.ZodType<AccountOutput<K>> };

export const accountErrors = {
  unavailable: "The T3 Connect client is currently unavailable.",
  timeout: "T3 did not respond in time. Keep the same request ID when retrying.",
  invalid_request: "Check the selected T3 device, project and request.",
  conflict: "The request, thread or device authorization changed. Recheck T3 and get a new approval before proceeding.",
  signed_out: "Sign in to T3 Connect from the dashboard.",
  expired: "The T3 sign-in expired. Start a new sign-in.",
  denied: "T3 denied this request. Check the device's access settings.",
  account_changed: "The T3 account changed. Select the device again.",
  offline: "The selected T3 device is offline.",
  not_found: "The selected device, project or thread is no longer available.",
  result_unavailable: "Deputy couldn’t verify the original run. Open the thread in T3 to check its reply.",
  approval_required: "Authorize this device in the Deputy dashboard before continuing.",
  busy: "The thread is running or waiting for the owner. Check its status in T3.",
  supervision_required: "This host cannot guarantee supervised follow-ups. Open the thread in T3 or start a new supervised thread.",
  mode_unavailable: "Full access is unavailable on this device. Choose Full access in T3 and check the host’s permission policy.",
  workspace_unsupported: "Choose a project that uses a local checkout, or choose No project without automatic setup scripts.",
  provider_unavailable: "Check the T3 models, thinking levels and permission mode. Ask the owner before changing a saved model or choosing another family.",
  unsupported: "The selected T3 device does not support this operation.",
  rate_limited: "T3 is busy. Wait before retrying.",
  uncertain: "T3 may have received this request. Retry with the same request ID.",
} as const;
export type AccountErrorCode = keyof typeof accountErrors;

/** Serialize only code and optional retry delay. Do not copy upstream messages to callers. */
export class AccountError extends Error {
  readonly code: AccountErrorCode;
  readonly retryAfterSeconds?: number;

  constructor(code: AccountErrorCode, retryAfterSeconds?: number) {
    super(accountErrors[code]);
    this.name = "AccountError";
    this.code = code;
    this.retryAfterSeconds = retryAfterSeconds;
  }
}
