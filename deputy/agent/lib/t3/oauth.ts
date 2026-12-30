import type { AuthorizationServerMetadata } from "@modelcontextprotocol/sdk/shared/auth.js";

import { isLocalLoopback } from "../config";
import { randomToken } from "../crypto";
import {
  allowedOriginsFetch,
  CallbackError,
  claimPendingState,
  forgetRegisteredClient,
  isInvalidClient,
  registeredClient,
  savePendingState,
} from "../oauth/common";
import { StoreConflictError, type Store } from "../store";
import { accessLevelFromScope, assertLabel, getMachineRecord, MachineUrlChangeError, saveMachine, sealToken, type Machine } from "./machines";

/**
 * MCP OAuth (authorization code + PKCE S256, public client, dynamic registration) against a T3
 * Code environment. On a T3 Connect host, the authorize URL sends the owner to the hosted
 * approval page (Google sign-in, pick an access level, Approve). Tokens last 30 days with no
 * refresh, so renewing means running this flow again.
 */

export const STATE_TTL_SECONDS = 10 * 60;

export interface T3Authorization {
  readonly mcpUrl: string;
  readonly authorizationServerUrl: string;
  readonly metadata: AuthorizationServerMetadata;
  readonly clientId: string;
  readonly codeVerifier: string;
  readonly redirectUri: string;
}

interface PendingConnect extends T3Authorization {
  readonly ownerSession?: string;
  readonly previousVersion: string | null;
  readonly label: string;
  readonly expiresAt: string;
  readonly consumed?: boolean;
  /** The owner asked to point an existing label at this (different) MCP URL. */
  readonly replace?: boolean;
}

export interface OAuthDeps {
  readonly store: Store;
  readonly ownerSession?: string;
  readonly redirectUri: string;
  readonly fetchFn?: typeof fetch;
  readonly now?: () => Date;
}

/** T3 Connect managed endpoints (`managedEndpointHostname` in T3's relay: `<stage>-<16 hex>.<zone>`, prod stage). */
export const T3_RELAY_HOST = /^prod-[0-9a-f]{16}\.t3coderelay\.com$/;

/**
 * Only a T3 Connect relay endpoint (`https://prod-<16 hex>.t3coderelay.com/mcp`), so a label can't
 * be pointed at an arbitrary host (SSRF) or at one that later resolves elsewhere. Loopback URLs
 * (http or https) are allowed only during explicit local development or testing.
 */
export function assertMcpUrl(value: string, env: NodeJS.ProcessEnv = process.env): URL {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`Not a URL: ${value}`);
  }
  if (!isLocalLoopback(url, env)) {
    if (url.protocol !== "https:" || !T3_RELAY_HOST.test(url.hostname) || url.port !== "") {
      throw new Error("The MCP URL must be https://prod-<16 hex>.t3coderelay.com/mcp (T3 Connect; run `t3 mcp url`)");
    }
  }
  if (url.username || url.password || url.search || url.hash) throw new Error("The MCP URL must not carry credentials, a query or a fragment");
  if (url.pathname !== "/mcp") throw new Error("The MCP URL must end in /mcp (run `t3 mcp url`)");
  return url;
}

/**
 * The authorization server, its issuer and every endpoint the deputy calls must live on the
 * MCP URL's own origin: a relay endpoint can't send the token exchange (or our PKCE verifier)
 * somewhere else.
 */
export function assertSameOrigin(mcpUrl: string, authorizationServerUrl: string, metadata: AuthorizationServerMetadata): void {
  const origin = new URL(mcpUrl).origin;
  const fields: [string, string | undefined][] = [
    ["authorization server", authorizationServerUrl],
    ["issuer", metadata.issuer],
    ["authorization_endpoint", metadata.authorization_endpoint],
    ["token_endpoint", metadata.token_endpoint],
    ["registration_endpoint", metadata.registration_endpoint],
  ];
  for (const [name, value] of fields) {
    let valueOrigin: string | undefined;
    try {
      valueOrigin = value === undefined ? undefined : new URL(value).origin;
    } catch {
      valueOrigin = undefined;
    }
    if (valueOrigin !== origin) throw new Error(`The ${name} (${value ?? "missing"}) is not on ${origin}; refusing to connect`);
  }
}

/**
 * A fetch that refuses any request outside `origin`, so discovery never reaches another host.
 * Redirects are refused too (`redirect: "error"`): a same-origin endpoint answering 3xx can't
 * bounce the request (with our PKCE verifier or code) to another host.
 */
export function sameOriginFetch(origin: string, base: typeof fetch = fetch): typeof fetch {
  return allowedOriginsFetch([origin], base);
}

export { CallbackError };

/** OAuth states for machine connections. */
const STATE_NAMESPACE = "oauth-states";

/** Dynamic client registration, cached per authorization server and redirect URI. */
function clientFor(deps: OAuthDeps, authorizationServerUrl: string, metadata: AuthorizationServerMetadata) {
  return registeredClient(deps.store, {
    authorizationServerUrl,
    metadata,
    redirectUri: deps.redirectUri,
    grantTypes: ["authorization_code"],
    fetchFn: sameOriginFetch(new URL(metadata.issuer).origin, deps.fetchFn),
  });
}

/** Both direct connections and account devices use T3's public OAuth client and PKCE. */
export async function prepareT3Authorization(
  url: URL, state: string, deps: OAuthDeps,
): Promise<{ authorizeUrl: string; authorization: T3Authorization }> {
  const mcpUrl = url.toString();
  const { discoverOAuthServerInfo, startAuthorization } = await import("@modelcontextprotocol/sdk/client/auth.js");
  const info = await discoverOAuthServerInfo(mcpUrl, { fetchFn: sameOriginFetch(url.origin, deps.fetchFn) });
  const metadata = info.authorizationServerMetadata;
  if (!metadata) throw new Error(`${mcpUrl} has no OAuth authorization server metadata`);
  assertSameOrigin(mcpUrl, info.authorizationServerUrl, metadata);
  const client = await clientFor(deps, info.authorizationServerUrl, metadata);

  const { authorizationUrl, codeVerifier } = await startAuthorization(info.authorizationServerUrl, {
    metadata,
    clientInformation: client,
    redirectUrl: deps.redirectUri,
    state,
    resource: new URL(mcpUrl),
  });
  const authorization: T3Authorization = {
    mcpUrl,
    authorizationServerUrl: info.authorizationServerUrl,
    metadata,
    clientId: client.client_id,
    codeVerifier,
    redirectUri: deps.redirectUri,
  };
  return { authorizeUrl: authorizationUrl.toString(), authorization };
}

/** Discovery → registration → PKCE. Returns the link the owner opens to approve. */
export async function startMachineConnect(
  input: { mcpUrl: string; label: string; replace?: boolean; previousVersion?: string | null },
  deps: OAuthDeps,
): Promise<{ authorizeUrl: string; expiresAt: string }> {
  assertLabel(input.label);
  const url = assertMcpUrl(input.mcpUrl);
  const mcpUrl = url.toString();
  const previousVersion = await assertMayConnect(deps.store, input.label, mcpUrl, input.replace === true);
  if (input.previousVersion !== undefined && input.previousVersion !== previousVersion) {
    throw new CallbackError("The machine connection changed. Start again from the T3 dashboard.");
  }
  const state = randomToken(32);
  const { authorizeUrl, authorization } = await prepareT3Authorization(url, state, deps);
  const expiresAt = new Date((deps.now?.() ?? new Date()).getTime() + STATE_TTL_SECONDS * 1000).toISOString();
  const pending: PendingConnect = {
    label: input.label,
    previousVersion,
    ownerSession: deps.ownerSession,
    ...authorization,
    expiresAt,
    ...(input.replace ? { replace: true } : {}),
  };
  await savePendingState(deps.store, STATE_NAMESPACE, state, pending, STATE_TTL_SECONDS);
  return { authorizeUrl, expiresAt };
}

/** A label keeps its MCP URL unless the owner explicitly replaces it. */
async function assertMayConnect(store: Store, label: string, mcpUrl: string, replace: boolean) {
  const existing = await getMachineRecord(store, label);
  if (existing?.value && existing.value.mcpUrl !== mcpUrl && !replace) {
    throw new Error(
      `"${label}" is already connected. Confirm the replacement on the dashboard or use another label.`,
    );
  }
  return existing?.version ?? null;
}

export async function exchangeT3Authorization(params: URLSearchParams, pending: T3Authorization, deps: OAuthDeps) {
  const error = params.get("error");
  if (error === "invalid_client") await forgetRegisteredClient(deps.store, pending.authorizationServerUrl, pending.redirectUri);
  if (error) throw new CallbackError(error === "access_denied" ? "Approval was not granted (access_denied)." : "Approval was not granted.");
  const issuer = params.get("iss");
  if (issuer && issuer !== pending.metadata.issuer) throw new CallbackError("Issuer mismatch.");
  const code = params.get("code");
  if (!code) throw new CallbackError("Missing authorization code.");

  // Checked when the link was made; checked again so a stored state can't send the code elsewhere.
  assertMcpUrl(pending.mcpUrl);
  assertSameOrigin(pending.mcpUrl, pending.authorizationServerUrl, pending.metadata);
  const { exchangeAuthorization } = await import("@modelcontextprotocol/sdk/client/auth.js");
  try {
    return await exchangeAuthorization(pending.authorizationServerUrl, {
      metadata: pending.metadata,
      clientInformation: { client_id: pending.clientId },
      authorizationCode: code,
      codeVerifier: pending.codeVerifier,
      redirectUri: pending.redirectUri,
      resource: new URL(pending.mcpUrl),
      fetchFn: sameOriginFetch(new URL(pending.mcpUrl).origin, deps.fetchFn),
    });
  } catch (exchangeError) {
    if (!isInvalidClient(exchangeError)) throw exchangeError;
    // The server dropped our dynamic registration: forget it so the next connect registers again.
    await forgetRegisteredClient(deps.store, pending.authorizationServerUrl, pending.redirectUri);
    throw new CallbackError("T3 no longer recognizes this client registration. Start again from the T3 dashboard.");
  }
}

/** Handles the OAuth redirect: state check → code exchange → sealed token stored. */
export async function completeMachineConnect(
  params: URLSearchParams,
  deps: OAuthDeps & { readonly resolveEnvironmentId: (mcpUrl: string, token: string) => Promise<string> },
): Promise<{ machine: Machine; environmentError?: string }> {
  const now = deps.now?.() ?? new Date();
  const state = params.get("state");
  if (!state) throw new CallbackError("Missing state.");
  const pending = await claimPendingState<PendingConnect>(deps.store, STATE_NAMESPACE, state, now, deps);
  const changed = "The machine connection changed. Start again from the T3 dashboard.";
  if (pending.previousVersion !== ((await getMachineRecord(deps.store, pending.label))?.version ?? null)) {
    throw new CallbackError(changed);
  }

  const tokens = await exchangeT3Authorization(params, pending, deps);
  const scope = tokens.scope ?? "";
  let environmentId: string | undefined;
  let environmentError: string | undefined;
  try {
    environmentId = await deps.resolveEnvironmentId(pending.mcpUrl, tokens.access_token);
  } catch (cause) {
    environmentError = (cause as Error).message;
  }
  const machine: Machine = {
    label: pending.label,
    mcpUrl: pending.mcpUrl,
    ...(environmentId ? { environmentId } : {}),
    tokenEnc: sealToken(pending.label, tokens.access_token),
    expiresAt: new Date(now.getTime() + (tokens.expires_in ?? 30 * 86_400) * 1000).toISOString(),
    scope,
    accessLevel: accessLevelFromScope(scope),
    status: "active",
    connectedAt: now.toISOString(),
    ...(environmentError ? { lastError: `environment id: ${environmentError}` } : {}),
  };
  try {
    await saveMachine(deps.store, machine, { replace: pending.replace === true, previousVersion: pending.previousVersion });
  } catch (saveError) {
    if (saveError instanceof MachineUrlChangeError || saveError instanceof StoreConflictError) throw new CallbackError(changed);
    throw saveError;
  }
  return { machine, ...(environmentError ? { environmentError } : {}) };
}
