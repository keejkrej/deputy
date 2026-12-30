import { sha256 } from "../crypto";
import { CLOSED_ITEM_TTL_SECONDS } from "../items";
import { getStore, mapLimit, StoreConflictError, type Store } from "../store";
import {
  ACCOUNT_ID_PATTERN, AccountError, accountOutputs, THREAD_ID_PATTERN,
  type AccountAppOp, type AccountDevice, type AccountHost, type AccountInput, type AccountMcpOp,
  type AccountOutput, type AccountRuntimeMode, type AccountState, type AccountTarget,
} from "./account-contract";
import { forgetAccountGrants, hostAccess, pruneAccountGrants, withHost } from "./account-grant";
import { createAccountMcpOperations } from "./account-mcp";
import { resolveMcpTarget, socketRequest } from "./account-socket";
import { DEVICE_OPERATION_MS } from "./account-timeouts";
import { accountDefaultMode } from "./policy";

export { AccountError };

type Options = { store?: Store; timeoutMs?: number };
type Write = AccountInput<"launch" | "send">;

/** T3 scopes its command receipts to a particular OAuth client session. A new
 * approval cannot safely replay an unconfirmed write from an earlier grant. */
async function bindWrite(store: Store, input: Write, grantId: string, runtimeMode: AccountRuntimeMode) {
  const operation = "projectId" in input ? "launch" : "send";
  const key = `t3-commands/${sha256(JSON.stringify([operation, input.clientRequestId]))}`;
  const fingerprint = sha256(JSON.stringify([
    grantId, input.accountId, input.environmentId, input.linkedAt,
    "projectId" in input ? [input.projectId, input.title] : input.threadId, input.message,
    // Keep the fingerprint of pre-existing supervised commands.
    ...(runtimeMode === "full-access" ? [runtimeMode] : []),
    ...("projectId" in input && (input.taskKind || input.preferred) ? [input.taskKind, input.preferred] : []),
    ...("expected" in input ? [input.expected] : []),
  ]));
  try {
    await store.put(key, fingerprint, { ifAbsent: true, ttlSeconds: CLOSED_ITEM_TTL_SECONDS });
  } catch (error) {
    if (!(error instanceof StoreConflictError)) throw error;
    if ((await store.get<string>(key))?.value !== fingerprint) throw new AccountError("conflict");
  }
}

async function deviceRequest<K extends AccountMcpOp>(
  store: Store, op: K, input: AccountInput<K>, timeoutMs = DEVICE_OPERATION_MS,
): Promise<AccountOutput<K>> {
  const signal = AbortSignal.timeout(Math.min(timeoutMs, DEVICE_OPERATION_MS));
  const writing = op === "launch" || op === "send";
  let started = false;
  const operations = createAccountMcpOperations(async (target, run) => {
    const resolved = await resolveMcpTarget(target, signal);
    return withHost(store, resolved, async (client, grantId, runtimeMode) => {
      if (writing) await bindWrite(store, input as Write, grantId, runtimeMode);
      signal.throwIfAborted();
      started = true;
      return run(client, runtimeMode);
    }, signal, { runtimeMode: input.runtimeMode, grantId: input.grantId });
  });
  try {
    const result = await operations[op](input);
    return accountOutputs[op].parse(result) as AccountOutput<K>;
  } catch (error) {
    if (error instanceof AccountError) throw error;
    if (started && writing) throw new AccountError("uncertain");
    throw new AccountError(signal.aborted ? "timeout" : "unavailable");
  }
}

/** Show only local grant metadata for the exact directory enrollment. */
async function withAccess(store: Store, current: AccountState): Promise<AccountState> {
  if (current.state !== "signedIn") {
    if (current.state === "signedOut") await pruneAccountGrants(store, null);
    return current;
  }
  await pruneAccountGrants(store, current);
  const hosts = await mapLimit(current.hosts, async ({ id, name, linkedAt }) => {
    const { access, grantExpiresAt, grantId, runtimeMode } =
      await hostAccess(store, { accountId: current.accountId, environmentId: id, linkedAt });
    return { id, name, linkedAt, online: null, access, grantExpiresAt, grantId, runtimeMode };
  });
  return { ...current, hosts };
}

/** Dashboard and Eve use the same application API. The discovery socket has
 * no thread operations and its private endpoint resolver is never exposed. */
export async function accountRequest<K extends AccountAppOp>(
  op: K, input: AccountInput<K>, { store = getStore(), timeoutMs }: Options = {},
): Promise<AccountOutput<K>> {
  try {
    switch (op) {
      case "models": case "projects": case "launch": case "list": case "read": case "send":
        return await deviceRequest(store, op, input as AccountInput<AccountMcpOp>, timeoutMs) as AccountOutput<K>;
      case "disconnect": {
        const { accountId } = input as AccountInput<"disconnect">;
        // Verify each device while the directory is still signed in. If the
        // directory is offline, forget locally and still request account logout.
        const current = await socketRequest("status", {}, Math.min(timeoutMs ?? 4_000, 4_000)).catch(() => null);
        if (current?.state === "signedIn" && current.accountId !== accountId) throw new AccountError("account_changed");
        const cleanup = await forgetAccountGrants(store, accountId, current?.state !== "signedIn")
          .catch(() => ({ revocationPending: true }));
        let pending = cleanup.revocationPending;
        let signedOut: Extract<AccountState, { state: "signedOut" }>;
        try {
          const state = await socketRequest("disconnect", { accountId }, timeoutMs).catch((error: unknown) => {
            if (error instanceof AccountError && error.code === "signed_out") return { state: "signedOut" as const };
            throw error;
          });
          if (state.state !== "signedOut") throw new AccountError("unavailable");
          signedOut = state;
        } finally {
          // Also catch a callback racing logout, including when the socket reply was lost.
          const late = await forgetAccountGrants(store, accountId, true).catch(() => ({ revocationPending: true }));
          pending ||= late.revocationPending;
        }
        return (pending ? { ...signedOut, revocationPending: true } : signedOut) as AccountOutput<K>;
      }
      case "status": case "start": case "poll": case "cancel": case "refresh": {
        const action: "status" | "start" | "poll" | "cancel" | "devices" = op === "refresh" ? "devices" : op;
        const current = await socketRequest(action, {}, timeoutMs);
        return await withAccess(store, current) as AccountOutput<K>;
      }
      default: throw new AccountError("invalid_request");
    }
  } catch (error) {
    if (error instanceof AccountError) {
      if (op !== "disconnect" && (error.code === "signed_out" || error.code === "expired")) await pruneAccountGrants(store, null);
      throw error;
    }
    throw new AccountError("unavailable");
  }
}

export function isAccountMachine(label: string): boolean {
  return label.startsWith("account:");
}

/** A reused display name or re-enrolled environment cannot inherit an old task. */
export function accountLabel({ accountId, environmentId, linkedAt }: AccountDevice): string {
  return `account:${sha256(JSON.stringify([accountId, environmentId, linkedAt])).slice(0, 32)}`;
}

export function accountThreadLink(target: AccountTarget, threadId: string): string {
  if (!ACCOUNT_ID_PATTERN.test(target.environmentId) || !THREAD_ID_PATTERN.test(threadId)) {
    throw new AccountError("invalid_request");
  }
  return `t3-thread://v2/${target.environmentId}/${threadId}`;
}

export async function resolveAccountDevice(machine: string, environmentId?: unknown, options?: Options) {
  const state = await accountRequest("status", {}, options);
  if (state.state !== "signedIn") throw new AccountError("signed_out");
  const accountId = state.accountId;
  const host = state.hosts.find(({ id, linkedAt }) => accountLabel({ accountId, environmentId: id, linkedAt }) === machine);
  if (!host) throw new AccountError("not_found");
  if (environmentId !== undefined && host.id !== environmentId) throw new AccountError("invalid_request");
  return { target: { accountId, environmentId: host.id, linkedAt: host.linkedAt }, host };
}

export function requireReachable(host: AccountHost) {
  if (host.online === false) throw new AccountError("offline");
  if (host.access === "denied") throw new AccountError("denied");
  if (host.access !== "approved") throw new AccountError("approval_required");
}

/** The model may see host names and launch policy, never URLs, credentials or one-time codes. */
export function accountSummaries(state: AccountState, owner = false) {
  if (state.state !== "signedIn") return [];
  return state.hosts.map((host) => {
    const defaultRuntimeMode = accountDefaultMode(host);
    return {
      label: accountLabel({ accountId: state.accountId, environmentId: host.id, linkedAt: host.linkedAt }),
      name: host.name,
      environmentId: host.id,
      connection: "T3 Connect",
      status: host.online === false ? "offline" : defaultRuntimeMode ? "approved" : "approval_required",
      accessLevel: defaultRuntimeMode === "full-access" ? "full-access" : defaultRuntimeMode ? "supervised" : "unknown",
      ...(owner && defaultRuntimeMode ? { defaultRuntimeMode } : {}),
    };
  });
}
