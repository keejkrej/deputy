import { createHash } from "node:crypto";
import { z } from "zod";

import { googleCallbackUrl } from "../config";
import { decryptSecret, encryptSecret, randomToken, sha256 } from "../crypto";
import { createItem, getItem, updateItem } from "../items";
import { CallbackError, claimPendingState, savePendingState } from "../oauth/common";
import { type Store, StoreConflictError, updateRecord } from "../store";

export const GOOGLE_SERVICES = ["calendar", "gmail"] as const;
export type GoogleService = (typeof GOOGLE_SERVICES)[number];
const SCOPES = {
  calendar: "https://www.googleapis.com/auth/calendar.events.owned.readonly",
  gmail: "https://www.googleapis.com/auth/gmail.readonly",
};
const OAUTH = "https://oauth2.googleapis.com";
const STATE_NAMESPACE = "google-states";
const STATE_TTL = 600;
const CONNECTION = "google/connection";
const TIMEOUT_MS = 10_000;

export interface GoogleDeps {
  readonly store: Store;
  readonly ownerSession?: string;
  readonly fetchFn?: typeof fetch;
  readonly now?: () => Date;
}

export interface GoogleGrant {
  readonly id: string;
  readonly account: string;
  readonly services: GoogleService[];
  readonly status: "active" | "needs_reauth";
  readonly accessEnc: string;
  readonly expiresAt: string;
  readonly refreshEnc: string;
  readonly refreshExpiresAt: string | null;
}

// Keep a generation after disconnect to invalidate pending approvals and in-flight refreshes.
type Connection = GoogleGrant | { id: string; status: "disconnected" };

interface PendingConnect {
  readonly ownerSession?: string;
  readonly previousId: string | null;
  readonly clientId: string;
  readonly services: GoogleService[];
  readonly verifierEnc: string;
  readonly redirectUri: string;
  readonly expiresAt: string;
}

const nowOf = (deps: GoogleDeps) => deps.now?.() ?? new Date();
const expires = (deps: GoogleDeps, seconds: number) => new Date(+nowOf(deps) + seconds * 1000).toISOString();
const healthId = (grant: GoogleGrant) => `itm_google_${sha256(grant.id).slice(0, 16)}`;

export function googleConfigured() {
  return Boolean(process.env.GOOGLE_CLIENT_ID?.trim() && process.env.GOOGLE_CLIENT_SECRET?.trim());
}

function client() {
  if (!googleConfigured()) throw new CallbackError("Set GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET on the server first.");
  return { client_id: process.env.GOOGLE_CLIENT_ID!.trim(), client_secret: process.env.GOOGLE_CLIENT_SECRET!.trim() };
}

export async function getGoogleGrant(store: Store): Promise<GoogleGrant | null> {
  const grant = (await store.get<Connection>(CONNECTION))?.value;
  return grant && grant.status !== "disconnected" ? grant : null;
}

export async function startGoogleConnect(input: { services: readonly GoogleService[] }, deps: GoogleDeps) {
  const { client_id } = client();
  const previous = (await deps.store.get<Connection>(CONNECTION))?.value;
  const services = GOOGLE_SERVICES.filter((service) => input.services.includes(service) ||
    (previous && previous.status !== "disconnected" && previous.services.includes(service)));
  if (!input.services.length || !services.length) throw new CallbackError("Select Calendar or Gmail first.");
  const redirectUri = googleCallbackUrl();
  const state = randomToken();
  const verifier = randomToken();
  const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  url.search = new URLSearchParams({
    client_id, redirect_uri: redirectUri, response_type: "code", state,
    code_challenge: createHash("sha256").update(verifier).digest("base64url"), code_challenge_method: "S256",
    scope: ["openid", ...services.map((service) => SCOPES[service])].join(" "),
    access_type: "offline", prompt: "consent select_account",
  }).toString();
  const expiresAt = expires(deps, STATE_TTL);
  await savePendingState<PendingConnect>(deps.store, STATE_NAMESPACE, state, {
    ownerSession: deps.ownerSession,
    previousId: previous?.id ?? null,
    clientId: client_id, services, redirectUri, expiresAt,
    verifierEnc: encryptSecret(verifier, `google:pkce:${state}`),
  }, STATE_TTL);
  return { authorizeUrl: url.href, expiresAt };
}

/** Only fixed Google endpoints receive credentials. Never forward a redirect or expose a response body in errors. */
function post(deps: GoogleDeps, path: "/token" | "/revoke", body: Record<string, string>) {
  return (deps.fetchFn ?? fetch)(OAUTH + path, {
    method: "POST", body: new URLSearchParams(body), redirect: "error", signal: AbortSignal.timeout(TIMEOUT_MS),
  });
}

const Token = z.object({
  access_token: z.string().min(1),
  expires_in: z.number().positive(),
  refresh_token: z.string().min(1).optional(),
  refresh_token_expires_in: z.number().positive().optional(),
  scope: z.string().optional(),
});

async function exchange(deps: GoogleDeps, body: Record<string, string>) {
  const response = await post(deps, "/token", { ...client(), ...body });
  const result = await response.json().catch(() => null);
  if (!response.ok && result?.error === "invalid_grant") return null;
  const parsed = Token.safeParse(result);
  if (!response.ok || !parsed.success) throw new GoogleError("Google token request failed. Check the OAuth client settings.");
  return parsed.data;
}

function allGranted(scope: string | undefined, services: GoogleService[]) {
  const granted = new Set(scope?.split(/\s+/));
  return services.every((service) => granted.has(SCOPES[service]));
}

async function clearWarning(store: Store, previous: Connection | undefined) {
  if (!previous || previous.status !== "needs_reauth") return;
  const id = healthId(previous);
  if ((await getItem(store, id))?.status === "waiting_owner") {
    await updateItem(store, id, { status: "done", note: "The Google connection changed.", system: true });
  }
}

export async function completeGoogleConnect(params: URLSearchParams, deps: GoogleDeps) {
  const state = params.get("state");
  if (!state) throw new CallbackError("Missing state.");
  const pending = await claimPendingState<PendingConnect>(deps.store, STATE_NAMESPACE, state, nowOf(deps), deps);
  const code = params.get("code");
  if (params.has("error") || !code) throw new CallbackError("Google approval was not granted.");
  const prior = await deps.store.get<Connection>(CONNECTION);
  if (pending.redirectUri !== googleCallbackUrl() || pending.clientId !== client().client_id ||
      pending.previousId !== (prior?.value.id ?? null)) {
    throw new CallbackError("The Google connection changed. Start again from the dashboard.");
  }
  const token = await exchange(deps, {
    grant_type: "authorization_code", code, redirect_uri: pending.redirectUri,
    code_verifier: decryptSecret(pending.verifierEnc, `google:pkce:${state}`),
  });
  if (!token?.refresh_token) throw new CallbackError("No offline access granted. Reconnect Google and approve offline access.");
  if (!allGranted(token.scope, pending.services)) {
    throw new CallbackError("Some permissions were declined. Start again and select just the services you want.");
  }
  // Pin the account using Google's own UserInfo response, never a browser-provided email or subject.
  const info = await (deps.fetchFn ?? fetch)("https://openidconnect.googleapis.com/v1/userinfo", {
    headers: { authorization: `Bearer ${token.access_token}` }, redirect: "error", signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const sub = info.ok && (await info.json())?.sub;
  if (!sub || typeof sub !== "string") throw new CallbackError("Google account verification failed.");
  const account = sha256(sub);
  if (prior && prior.value.status !== "disconnected" && prior.value.account !== account) {
    throw new CallbackError("Different Google account. Disconnect the current account before switching.");
  }
  const id = randomToken();
  const grant: GoogleGrant = {
    id, account, services: pending.services, status: "active",
    accessEnc: encryptSecret(token.access_token, `google:access:${id}`),
    expiresAt: expires(deps, token.expires_in),
    refreshEnc: encryptSecret(token.refresh_token, `google:refresh:${id}`),
    refreshExpiresAt: token.refresh_token_expires_in ? expires(deps, token.refresh_token_expires_in) : null,
  };
  try {
    await deps.store.put(CONNECTION, grant, prior ? { ifVersion: prior.version } : { ifAbsent: true });
  } catch (error) {
    if (error instanceof StoreConflictError) throw new CallbackError("Another connection changed first. Please try again.");
    throw error;
  }
  await clearWarning(deps.store, prior?.value);
}

/** Disconnect locally even if Google is unreachable. The caller must report any unconfirmed revocation. */
export async function disconnectGoogle(deps: GoogleDeps) {
  const prior = await deps.store.get<Connection>(CONNECTION);
  if (!prior || prior.value.status === "disconnected") return { disconnected: false, revoked: false };
  const grant = prior.value;
  await deps.store.put<Connection>(CONNECTION, { id: randomToken(), status: "disconnected" }, { ifVersion: prior.version });
  let revoked = false;
  try {
    const token = decryptSecret(grant.refreshEnc, `google:refresh:${grant.id}`);
    revoked = (await post(deps, "/revoke", { token })).ok;
  } catch {
    // The local credentials are gone. The owner can also revoke access in Google Account settings.
  }
  await clearWarning(deps.store, grant);
  return { disconnected: true, revoked };
}

/** Messages passed to this error are safe to display. Never include a provider response or request URL. */
export class GoogleError extends Error {
  constructor(message: string, readonly status?: number) { super(message); }
}

async function needsReauth(deps: GoogleDeps, grant: GoogleGrant): Promise<never> {
  const changed = await updateRecord<Connection>(deps.store, CONNECTION, (current) =>
    current && current.status === "active" && current.accessEnc === grant.accessEnc
      ? { ...current, status: "needs_reauth" } : undefined);
  if (changed?.id === grant.id && changed.status === "needs_reauth") {
    await createItem(deps.store, {
      id: healthId(grant), title: "Reconnect Google", trigger: "google-health",
      eventIds: [], status: "waiting_owner", notify: "interrupt", now: nowOf(deps),
      note: "Google needs fresh approval. Reconnect the affected services in the Deputy dashboard.",
    });
  }
  throw new GoogleError("Google authorization expired. Reconnect on the dashboard.");
}

async function refresh(deps: GoogleDeps, grant: GoogleGrant) {
  const token = await exchange(deps, {
    grant_type: "refresh_token", refresh_token: decryptSecret(grant.refreshEnc, `google:refresh:${grant.id}`),
  });
  if (!token || (token.scope !== undefined && !allGranted(token.scope, grant.services))) return needsReauth(deps, grant);
  const updated: GoogleGrant = {
    ...grant,
    accessEnc: encryptSecret(token.access_token, `google:access:${grant.id}`),
    expiresAt: expires(deps, token.expires_in),
    refreshEnc: token.refresh_token ? encryptSecret(token.refresh_token, `google:refresh:${grant.id}`) : grant.refreshEnc,
    refreshExpiresAt: token.refresh_token_expires_in ? expires(deps, token.refresh_token_expires_in) : grant.refreshExpiresAt,
  };
  // Disconnect, a later consent or another completed refresh wins over this request.
  const current = await updateRecord<Connection>(deps.store, CONNECTION, (record) =>
    record && record.status === "active" && record.accessEnc === grant.accessEnc ? updated : undefined);
  if (current?.status !== "active" || current.id !== grant.id) throw new GoogleError("Google connection changed.");
  return current;
}

export type GoogleRead = (url: URL) => Promise<unknown>;

/** Used only by the scheduled read-only poller. No model-facing arbitrary URLs or Google API calls. */
export function googleReader(deps: GoogleDeps, grant: GoogleGrant): GoogleRead {
  return async (url) => {
    const allowed = (grant.services.includes("calendar") && url.origin === "https://www.googleapis.com" &&
      url.pathname === "/calendar/v3/calendars/primary/events") ||
      (grant.services.includes("gmail") && url.origin === "https://gmail.googleapis.com" &&
        /^\/gmail\/v1\/users\/me\/(labels|profile|history|messages(\/[a-zA-Z0-9_-]+)?)$/.test(url.pathname));
    if (!allowed) throw new GoogleError("Google service is not enabled.");
    let current = await getGoogleGrant(deps.store);
    if (current?.status !== "active" || current.id !== grant.id) throw new GoogleError("Google connection changed.");
    if (current.refreshExpiresAt && Date.parse(current.refreshExpiresAt) <= +nowOf(deps)) return needsReauth(deps, current);
    if (Date.parse(current.expiresAt) - +nowOf(deps) <= 120_000) current = await refresh(deps, current);
    const get = (active: GoogleGrant) => (deps.fetchFn ?? fetch)(url, {
      headers: { authorization: `Bearer ${decryptSecret(active.accessEnc, `google:access:${active.id}`)}` },
      redirect: "error", signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    let response = await get(current);
    if (response.status === 401) {
      current = await refresh(deps, current);
      response = await get(current);
      if (response.status === 401) return needsReauth(deps, current);
    }
    if (!response.ok) throw new GoogleError(response.status === 403
      ? "Google denied access (403). Check API enablement and the approved scopes."
      : `Google API returned HTTP ${response.status}.`, response.status);
    return response.json();
  };
}
