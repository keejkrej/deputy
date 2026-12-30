import { randomUUID } from "node:crypto";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { z } from "zod";

import { t3CallbackUrl } from "../config";
import { decryptSecret, encryptSecret, randomToken, sha256 } from "../crypto";
import { claimPendingState, savePendingState, stateKey } from "../oauth/common";
import { getStore, mapLimit, StoreConflictError, updateRecord, type Store, type StoredRecord } from "../store";
import {
  AccountError, accountRuntimeMode, MANAGED_MCP_URL, type AccountDevice, type AccountGrantSelection,
  type AccountHost, type AccountRuntimeMode, type AccountTarget, type ResolvedMcpTarget,
} from "./account-contract";
import { resolveMcpTarget } from "./account-socket";
import { HOST_AUTHORIZATION_MS, HOST_RPC_MS } from "./account-timeouts";
import {
  CallbackError, exchangeT3Authorization, prepareT3Authorization, STATE_TTL_SECONDS, type OAuthDeps, type T3Authorization,
} from "./oauth";
import { isUnauthorized, withToken } from "./transport";

// Never address a directory grant by a human label or expose it via the manual machine tools.
const GRANTS = "t3-account-grants/";
const STATES = "t3-account-states";
const REVOCATION_MS = 6_000;
const unconfirmedKey = (accountId: string) => "t3-account-revocations/" + sha256(accountId);
const keyFor = ({ accountId, environmentId }: AccountTarget) => GRANTS + sha256(JSON.stringify([accountId, environmentId]));
const binding = ({ accountId, environmentId, linkedAt, mcpUrl }: ResolvedMcpTarget) =>
  JSON.stringify([accountId, environmentId, linkedAt, mcpUrl]);
const sameDevice = (a: AccountDevice, b: AccountDevice) =>
  a.accountId === b.accountId && a.environmentId === b.environmentId && a.linkedAt === b.linkedAt;

interface Grant {
  grantId: string;
  /** Existing grants predate the mode selector and always run supervised. */
  runtimeMode?: AccountRuntimeMode;
  expiresAt: string;
  tokenEnc: string;
}
interface DeviceRecord {
  target: ResolvedMcpTarget;
  grant?: Grant;
  pending?: { key: string; expiresAt: string };
  denied?: boolean;
}
interface PendingGrant {
  target: ResolvedMcpTarget;
  expiresAt: string;
  authorizationEnc: string;
  ownerSession?: string;
  runtimeMode?: AccountRuntimeMode;
  grantId?: string | null;
}
type GrantDeps = Partial<Omit<OAuthDeps, "now">> & {
  ownerSession?: string;
  /** Reports cleanup of a newly issued token when an approval cannot be completed. */
  onRevocation?: (confirmed: boolean) => void;
};
type StartGrantDeps = GrantDeps & Pick<PendingGrant, "runtimeMode" | "grantId">;

function requestedMode(value: unknown): AccountRuntimeMode {
  if (value === undefined) return "approval-required";
  const parsed = accountRuntimeMode.safeParse(value);
  if (!parsed.success) throw new AccountError("invalid_request");
  return parsed.data;
}

function modeError(mode: AccountRuntimeMode) {
  return new AccountError(mode === "full-access" ? "mode_unavailable" : "supervision_required");
}

/** T3 uses the same two orchestration scopes for Supervised and the two Auto modes.
 * The transport further narrows these to approval-required. Only Full includes both writes. */
function matchesScope(scope: string | undefined, runtimeMode: AccountRuntimeMode) {
  const expected = runtimeMode === "full-access"
    ? "orchestration:operate orchestration:read settings:write source-control:write"
    : "orchestration:operate orchestration:read";
  return scope?.split(" ").sort().join(" ") === expected;
}

function ttl(expiresAt: string) {
  return Math.max(1, Math.ceil((Date.parse(expiresAt) - Date.now()) / 1000));
}

// Keep only an expiry, never a credential or address, for grants that disappeared
// without a confirmed revocation. A later sign-out must still warn the owner.
async function unconfirmed(store: Store, accountId: string, expiresAt: string) {
  const until = Date.parse(expiresAt);
  if (until <= Date.now()) return;
  await updateRecord<number>(store, unconfirmedKey(accountId), (current) => Math.max(current ?? 0, until), {
    ttlSeconds: (end) => Math.max(1, Math.ceil((end - Date.now()) / 1000)),
  });
}

function deadlineFetch(signal: AbortSignal, base = fetch): typeof fetch {
  return ((input, init) => {
    signal.throwIfAborted();
    return base(input, { ...init, signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal });
  }) as typeof fetch;
}

function oauthDeps(options: GrantDeps): OAuthDeps {
  const signal = AbortSignal.timeout(HOST_AUTHORIZATION_MS);
  const request = deadlineFetch(signal, options.fetchFn);
  return {
    store: options.store ?? getStore(),
    redirectUri: options.redirectUri ?? t3CallbackUrl(),
    fetchFn: async (input, init) => {
      const response = await request(input, init).catch(() => {
        throw new AccountError(signal.aborted ? "timeout" : "offline");
      });
      if (response.status === 429) throw new AccountError("rate_limited");
      if (response.status >= 500) throw new AccountError("offline");
      return response;
    },
  };
}

function pendingAad(key: string, pending: Omit<PendingGrant, "authorizationEnc">) {
  const legacy = key + binding(pending.target);
  if (pending.runtimeMode === undefined) return legacy;
  return legacy + JSON.stringify([pending.runtimeMode, pending.ownerSession, pending.grantId, pending.expiresAt]);
}

function tokenAad(target: ResolvedMcpTarget, grant: Pick<Grant, "grantId" | "expiresAt" | "runtimeMode">) {
  const legacy = `t3-account:${binding(target)}:${grant.grantId}:${grant.expiresAt}`;
  // The original encoding authorizes only supervised use. Editing or removing
  // a mode field can never turn a lower credential into one that decrypts for Full.
  return grant.runtimeMode === "full-access" ? legacy + ":full-access" : legacy;
}

async function currentTarget(target: AccountDevice) {
  const resolved = await resolveMcpTarget(target);
  if (!sameDevice(target, resolved) || !MANAGED_MCP_URL.test(resolved.mcpUrl)) throw new AccountError("account_changed");
  return resolved;
}

function assertAuthorization(target: ResolvedMcpTarget, auth: T3Authorization, redirectUri: string) {
  const { origin } = new URL(target.mcpUrl);
  const { metadata } = auth;
  if (auth.redirectUri !== redirectUri || auth.mcpUrl !== target.mcpUrl || metadata.issuer !== origin ||
    metadata.authorization_endpoint !== `${origin}/oauth/mcp/authorize` ||
    metadata.registration_endpoint !== `${origin}/oauth/mcp/register` ||
    metadata.token_endpoint !== `${origin}/oauth/mcp/token`) throw new AccountError("invalid_request");
}

export function isHostGrantState(value: string | null) {
  return value?.startsWith("host.") === true;
}

/** Called only by the owner form. The signed-in T3 directory supplies the address. */
export async function startHostGrant(device: AccountDevice, options: StartGrantDeps = {}) {
  const runtimeMode = requestedMode(options.runtimeMode);
  if (runtimeMode === "full-access" && (!options.ownerSession || options.grantId === undefined)) {
    throw new AccountError("denied");
  }
  const target = await currentTarget(device);
  const deps = oauthDeps(options);
  const key = keyFor(target);
  const previous = await deps.store.get<DeviceRecord>(key);
  const old = previous?.value;
  const grant = old && binding(old.target) === binding(target) && old.grant && Date.parse(old.grant.expiresAt) > Date.now()
    ? old.grant : undefined;
  if (options.grantId !== undefined && options.grantId !== (grant?.grantId ?? null)) throw new AccountError("conflict");
  const state = "host." + randomToken(32);
  const pendingKey = stateKey(STATES, state);
  const { authorizeUrl, authorization } = await prepareT3Authorization(new URL(target.mcpUrl), state, deps)
    .catch((error: unknown) => { throw error instanceof AccountError ? error : new AccountError("offline"); });
  assertAuthorization(target, authorization, deps.redirectUri);
  const expiresAt = new Date(Date.now() + STATE_TTL_SECONDS * 1000).toISOString();
  const selection = { target, expiresAt, ownerSession: options.ownerSession, runtimeMode, grantId: grant?.grantId ?? null };
  const authorizationEnc = encryptSecret(JSON.stringify(authorization), pendingAad(pendingKey, selection));
  const pending: PendingGrant = { ...selection, authorizationEnc };
  await savePendingState(deps.store, STATES, state, pending, STATE_TTL_SECONDS);
  try {
    await deps.store.put<DeviceRecord>(key, { target, grant, pending: { key: pendingKey, expiresAt } }, {
      ...(previous ? { ifVersion: previous.version } : { ifAbsent: true }),
      ttlSeconds: Math.max(STATE_TTL_SECONDS, grant ? ttl(grant.expiresAt) : 0),
    });
  } catch (error) {
    await deps.store.delete(pendingKey);
    if (error instanceof StoreConflictError) throw new AccountError("account_changed");
    throw error;
  }
  if (old?.pending) await deps.store.delete(old.pending.key);
  if (old?.grant && !grant) await unconfirmed(deps.store, target.accountId, old.grant.expiresAt);
  return { authorizeUrl, expiresAt };
}

/** A direct identity read has no peer argument and never enumerates the host's links. */
async function verifiedHost<T>(
  target: ResolvedMcpTarget, token: string, runtimeMode: AccountRuntimeMode,
  run: (client: Client, signal: AbortSignal) => Promise<T>,
  options: { signal?: AbortSignal; fetchFn?: typeof fetch; beforeRequest?: () => Promise<void> } = {},
) {
  const limit = (ms: number) => options.signal ? AbortSignal.any([options.signal, AbortSignal.timeout(ms)]) : AbortSignal.timeout(ms);
  let signal = limit(HOST_AUTHORIZATION_MS);
  const fetchFn: typeof fetch = async (input, init) => {
    if ((input instanceof Request ? input.url : input.toString()) !== target.mcpUrl) throw new AccountError("denied");
    signal.throwIfAborted();
    await options.beforeRequest?.();
    const headers = new Headers(init?.headers);
    headers.set("T3-Mode-Limit", `${runtimeMode}/default`);
    return deadlineFetch(signal, options.fetchFn)(input, { ...init, headers, redirect: "error" });
  };
  return withToken(target.mcpUrl, token, async (client) => {
    const reply = await client.callTool({ name: "t3_environment_read", arguments: {} }, undefined, { signal });
    signal.throwIfAborted();
    const identity = z.object({ environmentId: z.literal(target.environmentId) });
    if (reply.isError || !identity.safeParse(reply.structuredContent).success) {
      throw new AccountError("account_changed");
    }
    signal = limit(HOST_RPC_MS);
    signal.throwIfAborted();
    return run(client, signal);
  }, { fetchFn, signal });
}

/** RFC 7009 is a credential-bearing request. Require the exact enrollment even for cleanup. */
async function revoke(
  target: ResolvedMcpTarget, token: string, fetchFn = fetch, signal = AbortSignal.timeout(REVOCATION_MS),
): Promise<boolean> {
  if (!MANAGED_MCP_URL.test(target.mcpUrl) || signal.aborted) return false;
  try {
    const current = await resolveMcpTarget(target, signal);
    if (binding(current) !== binding(target) || signal.aborted) return false;
    const response = await fetchFn(new URL("/oauth/mcp/revoke", target.mcpUrl), {
      method: "POST", redirect: "error", signal,
      body: new URLSearchParams({ token, token_type_hint: "access_token" }),
    });
    return response.status === 200 && !response.redirected;
  } catch {
    return false;
  }
}

async function revokeStored(target: ResolvedMcpTarget, grant: Grant, fetchFn?: typeof fetch, signal?: AbortSignal) {
  try {
    return await revoke(target, decryptSecret(grant.tokenEnc, tokenAad(target, grant)), fetchFn, signal);
  } catch {
    return false;
  }
}

/** Only expiration of the directory session invalidates all grants for the enrollment.
 * The replacement's own deadline leaves an unexpired prior authorization intact. */
class ReplacementExpired extends AccountError {
  constructor() { super("expired"); }
}

/** A renew, disconnect or second callback wins by changing this exact record's version. */
export async function completeHostGrant(params: URLSearchParams, options: GrantDeps = {}) {
  const state = params.get("state");
  if (!state || !isHostGrantState(state) || params.getAll("state").length !== 1) throw new AccountError("invalid_request");
  const store = options.store ?? getStore();
  const pending = await claimPendingState<PendingGrant>(store, STATES, state, new Date()).catch((error: unknown) => {
    if (error instanceof CallbackError) throw new AccountError("expired");
    throw error;
  });
  const { target } = pending;
  const key = keyFor(target);
  const record = await store.get<DeviceRecord>(key);
  const pendingKey = stateKey(STATES, state);
  if (record?.value.pending?.key !== pendingKey || binding(record.value.target) !== binding(target)) {
    throw new AccountError("account_changed");
  }
  const old = record.value.grant;
  let received: string | undefined;
  let verified = false;
  let expiry = new Date(Date.now() + 30 * 86_400_000).toISOString();
  try {
    const runtimeMode = requestedMode(pending.runtimeMode);
    if (pending.ownerSession !== options.ownerSession ||
        (runtimeMode === "full-access" && (!pending.ownerSession || pending.grantId === undefined))) {
      throw new AccountError("denied");
    }
    if (pending.grantId !== undefined && pending.grantId !== (old?.grantId ?? null)) throw new AccountError("conflict");
    if (params.getAll("iss").length !== 1 || params.get("iss") !== new URL(target.mcpUrl).origin ||
        params.getAll("code").length + params.getAll("error").length !== 1) throw new AccountError("invalid_request");
    if (params.get("error") === "access_denied") throw new AccountError("denied");
    if (binding(await currentTarget(target)) !== binding(target)) throw new AccountError("account_changed");
    const deps = oauthDeps(options);
    const auth: T3Authorization = JSON.parse(decryptSecret(pending.authorizationEnc, pendingAad(pendingKey, pending)));
    assertAuthorization(target, auth, deps.redirectUri);
    const issued = Date.now();
    const tokens = await exchangeT3Authorization(params, auth, deps);
    received = tokens.access_token;
    if (!received || tokens.token_type.toLowerCase() !== "bearer" || !tokens.expires_in ||
      !Number.isSafeInteger(tokens.expires_in) || tokens.expires_in <= 0) throw new ReplacementExpired();
    const expiresAt = new Date(issued + tokens.expires_in * 1000).toISOString();
    expiry = expiresAt;
    if ((await store.get<DeviceRecord>(key))?.version !== record.version ||
        binding(await currentTarget(target)) !== binding(target)) throw new AccountError("account_changed");
    const allowed = matchesScope(tokens.scope, runtimeMode);
    await verifiedHost(target, received, allowed ? runtimeMode : "approval-required", async (client, signal) => {
      verified = true;
      if (!allowed) throw modeError(runtimeMode);
      // The OAuth scopes alone cannot prove the effective ceiling under managed policy.
      const reply = await client.callTool({ name: "orchestrator_capabilities", arguments: {} }, undefined, { signal });
      const required = z.object({
        parentThreadId: z.null(), runtimeMode: z.literal(runtimeMode), interactionMode: z.literal("default"),
      });
      if (reply.isError || !required.safeParse(reply.structuredContent).success) throw modeError(runtimeMode);
    }, options);
    if (binding(await currentTarget(target)) !== binding(target)) throw new AccountError("account_changed");
    if (Date.parse(expiresAt) <= Date.now() || Date.parse(pending.expiresAt) <= Date.now()) throw new ReplacementExpired();
    const id = { grantId: randomUUID(), expiresAt, runtimeMode };
    const grant = { ...id, tokenEnc: encryptSecret(received, tokenAad(target, id)) };
    await store.put<DeviceRecord>(key, { target, grant }, {
      ifVersion: record.version, ttlSeconds: ttl(expiresAt),
    });
    if (old && !await revokeStored(target, old, options.fetchFn)) {
      await unconfirmed(store, target.accountId, old.expiresAt).catch(() => undefined);
    }
    return { expiresAt, runtimeMode };
  } catch (error) {
    const changed = error instanceof AccountError && !(error instanceof ReplacementExpired)
      && ["account_changed", "not_found", "signed_out", "expired"].includes(error.code);
    if (received) {
      const confirmed = verified && !changed && await revoke(target, received, options.fetchFn);
      options.onRevocation?.(confirmed);
      if (!confirmed) await unconfirmed(store, target.accountId, expiry);
    }
    const grant = !changed && old && Date.parse(old.expiresAt) > Date.now() ? old : undefined;
    if (old && !grant) await unconfirmed(store, target.accountId, old.expiresAt);
    await store.put<DeviceRecord>(key, { target, grant, denied: true }, {
      ifVersion: record.version, ttlSeconds: grant ? ttl(grant.expiresAt) : STATE_TTL_SECONDS,
    }).catch(() => undefined);
    if (error instanceof StoreConflictError) throw new AccountError("account_changed");
    if (error instanceof AccountError) throw error;
    throw new AccountError("unavailable");
  }
}

export async function hostAccess(
  store: Store, device: AccountDevice,
): Promise<Pick<AccountHost, "access" | "grantExpiresAt" | "runtimeMode" | "grantId">> {
  const current = (await store.get<DeviceRecord>(keyFor(device)))?.value;
  if (!current || !sameDevice(current.target, device)) return { access: "unknown" };
  if (current.grant && Date.parse(current.grant.expiresAt) > Date.now()) {
    return {
      access: "approved", grantExpiresAt: current.grant.expiresAt,
      runtimeMode: requestedMode(current.grant.runtimeMode), grantId: current.grant.grantId,
    };
  }
  if (current.pending && Date.parse(current.pending.expiresAt) > Date.now()) return { access: "pending" };
  return { access: current.denied ? "denied" : "unknown" };
}

/** Drop the exact credential we checked, without erasing a concurrent renewal. */
async function clearGrant(store: Store, record: StoredRecord<DeviceRecord>, all: boolean) {
  const { target, pending } = record.value;
  try {
    await store.put<DeviceRecord>(keyFor(target), all ? { target } : { target, pending, denied: true }, {
      ifVersion: record.version, ttlSeconds: all ? 1 : STATE_TTL_SECONDS,
    });
  } catch (error) {
    if (error instanceof StoreConflictError) return false;
    throw error;
  }
  if (all && pending) await store.delete(pending.key);
  return true;
}

/** The caller must pass a fresh, exact directory resolution for this operation. */
export async function requireHostGrant(store: Store, target: ResolvedMcpTarget): Promise<Grant> {
  const record = await store.get<DeviceRecord>(keyFor(target));
  const grant = record?.value.grant;
  if (!record || !grant || !MANAGED_MCP_URL.test(target.mcpUrl)) throw new AccountError("approval_required");
  if (binding(record.value.target) !== binding(target) || !(Date.parse(grant.expiresAt) > Date.now())) {
    if (await clearGrant(store, record, true)) await unconfirmed(store, target.accountId, grant.expiresAt);
    throw new AccountError("approval_required");
  }
  return grant;
}

export async function withHost<T>(
  store: Store, target: ResolvedMcpTarget,
  run: (client: Client, grantId: string, runtimeMode: AccountRuntimeMode) => Promise<T>,
  signal?: AbortSignal, selection: AccountGrantSelection = {},
) {
  const grant = await requireHostGrant(store, target);
  const runtimeMode = requestedMode(selection.runtimeMode);
  if (selection.grantId !== undefined && selection.grantId !== grant.grantId) throw new AccountError("conflict");
  if (runtimeMode === "full-access") {
    if (!selection.grantId) throw new AccountError("approval_required");
    if (grant.runtimeMode !== runtimeMode) throw modeError(runtimeMode);
  }
  let active = false;
  try {
    let token: string;
    try {
      token = decryptSecret(grant.tokenEnc, tokenAad(target, grant));
    } catch {
      throw new AccountError("approval_required");
    }
    return await verifiedHost(target, token, runtimeMode, async (client) => {
      active = true;
      return run(client, grant.grantId, runtimeMode);
    }, {
      signal,
      beforeRequest: async () => {
        const activeGrant = (await store.get<DeviceRecord>(keyFor(target)))?.value;
        if (activeGrant?.grant?.grantId !== grant.grantId || activeGrant.grant.runtimeMode !== grant.runtimeMode ||
          activeGrant.grant.tokenEnc !== grant.tokenEnc || binding(activeGrant.target) !== binding(target) ||
          Date.parse(grant.expiresAt) <= Date.now()) throw new AccountError("approval_required");
      },
    });
  } catch (error) {
    if (isUnauthorized(error) || (error instanceof AccountError && error.code === "account_changed")) {
      const current = await store.get<DeviceRecord>(keyFor(target));
      if (current?.value.grant?.grantId === grant.grantId && await clearGrant(store, current, false)) {
        await unconfirmed(store, target.accountId, grant.expiresAt);
      }
      throw new AccountError("approval_required");
    }
    if (error instanceof AccountError) throw error;
    if (signal?.aborted || (error instanceof Error && error.name === "TimeoutError")) throw new AccountError("timeout");
    throw new AccountError(active ? "unavailable" : "offline");
  }
}

type Directory = { accountId: string; hosts: { id: string; linkedAt: string }[] };

// A callback may commit just as we start clearing the record. Retry against the new version
// and check its owner again before discarding it.
async function detach(store: Store, key: string, remove: (target: ResolvedMcpTarget) => boolean) {
  for (let attempt = 0; attempt < 8; attempt++) {
    const current = await store.get<DeviceRecord>(key);
    if (!current || !(current.value.grant || current.value.pending) || !remove(current.value.target)) return;
    if (await clearGrant(store, current, true)) return current.value;
  }
  throw new AccountError("unavailable");
}

/** A sign-out, account switch or re-enrollment must never bring old grants back. */
export async function pruneAccountGrants(store: Store, account: Directory | null) {
  await mapLimit(await store.list(GRANTS), async (key) => {
    const removed = await detach(store, key, (target) =>
      !account || target.accountId !== account.accountId ||
      !account.hosts.some((host) => target.environmentId === host.id && target.linkedAt === host.linkedAt),
    );
    if (removed?.grant) await unconfirmed(store, removed.target.accountId, removed.grant.expiresAt);
  });
}

export async function forgetAccountGrants(store: Store, accountId: string, localOnly = false) {
  // One deadline for the whole account. Local cleanup continues even when remote requests time out.
  const signal = AbortSignal.timeout(REVOCATION_MS);
  const results = await mapLimit(await store.list(GRANTS), async (key) => {
    const record = await detach(store, key, (target) => target.accountId === accountId);
    if (!record?.grant) return;
    const confirmed = !localOnly && await revokeStored(record.target, record.grant, undefined, signal);
    if (!confirmed) await unconfirmed(store, accountId, record.grant.expiresAt);
    return confirmed;
  });
  const revokedCount = results.filter(Boolean).length;
  const revocationPending = results.includes(false) || ((await store.get<number>(unconfirmedKey(accountId)))?.value ?? 0) > Date.now();
  return { revoked: revokedCount > 0 && !revocationPending, revokedCount, revocationPending };
}
