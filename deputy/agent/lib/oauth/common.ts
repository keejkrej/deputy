import type {
  AuthorizationServerMetadata,
  OAuthClientInformationFull,
} from "@modelcontextprotocol/sdk/shared/auth.js";

import { sha256 } from "../crypto";
import { StoreConflictError, type Store } from "../store";

/**
 * A fetch that refuses any request outside `origins`, so discovery, registration and token calls
 * never reach another host. Redirects are refused too (`redirect: "error"`): an allowed endpoint
 * answering 3xx can't bounce the request (with our PKCE verifier, code or refresh token) elsewhere.
 */
export function allowedOriginsFetch(origins: readonly string[], base: typeof fetch = fetch): typeof fetch {
  const allowed = new Set(origins);
  return ((input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    if (!allowed.has(url.origin)) {
      return Promise.reject(new Error(`Refusing to fetch ${url.origin}: not one of ${[...allowed].join(", ")}`));
    }
    return base(input, { ...init, redirect: "error" });
  }) as typeof fetch;
}

/** The OAuth error code of an SDK error (`InvalidGrantError` → `invalid_grant`), if any. */
export function oauthErrorCode(error: unknown): string | undefined {
  if (error === null || typeof error !== "object") return undefined;
  const ctor = (error as { constructor?: { errorCode?: unknown } }).constructor;
  const code = ctor?.errorCode ?? (error as { errorCode?: unknown }).errorCode;
  return typeof code === "string" ? code : undefined;
}

/** True for an OAuth `invalid_client` error (the server no longer knows our registration). */
export function isInvalidClient(error: unknown): boolean {
  return oauthErrorCode(error) === "invalid_client";
}

/** True for `invalid_grant`: the code or refresh token is expired, revoked or already used. */
export function isInvalidGrant(error: unknown): boolean {
  return oauthErrorCode(error) === "invalid_grant";
}

// ---------------------------------------------------------------------------
// One-time state

/** The OAuth callback could not complete; the message is safe to show the owner. */
export class CallbackError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CallbackError";
  }
}

export interface PendingState {
  readonly expiresAt: string;
  readonly consumed?: boolean;
  readonly ownerSession?: string;
}

/** Store key of an OAuth state, scoped to one provider. */
export const stateKey = (namespace: string, state: string) => `${namespace}/${sha256(state).slice(0, 40)}`;

export async function savePendingState<T extends PendingState>(
  store: Store,
  namespace: string,
  state: string,
  pending: T,
  ttlSeconds: number,
): Promise<void> {
  await store.put(stateKey(namespace, state), pending, { ttlSeconds });
}

/**
 * Claims a pending state exactly once (compare-and-set to `consumed`, then deleted). Unknown,
 * expired or reused states are rejected. Each provider accepts states issued for its own namespace.
 */
export async function claimPendingState<T extends PendingState>(
  store: Store,
  namespace: string,
  state: string,
  now: Date,
  browser?: { readonly ownerSession?: string },
): Promise<T> {
  const key = stateKey(namespace, state);
  const record = await store.get<T>(key);
  if (!record || record.value.consumed || Date.parse(record.value.expiresAt) <= now.getTime() ||
      (browser && record.value.ownerSession !== browser.ownerSession)) {
    throw new CallbackError("This approval link is unknown, expired or already used in this browser. Start again from the dashboard.");
  }
  try {
    await store.put(key, { ...record.value, consumed: true }, { ifVersion: record.version, ttlSeconds: 60 });
  } catch (error) {
    if (error instanceof StoreConflictError) throw new CallbackError("This approval link was already used.");
    throw error;
  }
  await store.delete(key);
  return record.value;
}

// ---------------------------------------------------------------------------
// Dynamic client registration

/** Cache key per authorization server and redirect URI (unchanged from the T3-only version). */
export const clientCacheKey = (authorizationServerUrl: string, redirectUri: string) =>
  `oauth-clients/${sha256(`${authorizationServerUrl}\n${redirectUri}`).slice(0, 32)}`;

/** A public client (PKCE, no secret), registered once per authorization server and redirect URI. */
export async function registeredClient(
  store: Store,
  input: {
    readonly authorizationServerUrl: string;
    readonly metadata: AuthorizationServerMetadata;
    readonly redirectUri: string;
    readonly grantTypes: readonly string[];
    readonly scope?: string;
    readonly fetchFn: typeof fetch;
  },
): Promise<OAuthClientInformationFull> {
  const cacheKey = clientCacheKey(input.authorizationServerUrl, input.redirectUri);
  const cached = await store.get<OAuthClientInformationFull>(cacheKey);
  if (cached) return cached.value;
  const { registerClient } = await import("@modelcontextprotocol/sdk/client/auth.js");
  const client = await registerClient(input.authorizationServerUrl, {
    metadata: input.metadata,
    clientMetadata: {
      client_name: "deputy",
      redirect_uris: [input.redirectUri],
      grant_types: [...input.grantTypes],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
      ...(input.scope ? { scope: input.scope } : {}),
    },
    fetchFn: input.fetchFn,
  });
  await store.put(cacheKey, client);
  return client;
}

export async function forgetRegisteredClient(store: Store, authorizationServerUrl: string, redirectUri: string): Promise<void> {
  await store.delete(clientCacheKey(authorizationServerUrl, redirectUri));
}
