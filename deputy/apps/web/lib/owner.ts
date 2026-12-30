import { createHmac } from "node:crypto";

import { isLocalLoopback, publicBaseUrl } from "../../../agent/lib/config";
import { randomToken, safeEqual, sha256 } from "../../../agent/lib/crypto";

// Both Next and Eve verify the same session. Only the server sees these credentials.
const COOKIE = "__Host-deputy-session";
const MAX_AGE_SECONDS = 8 * 60 * 60;
export const COOKIE_FLAGS = "Path=/; HttpOnly; Secure; SameSite=Lax";

export interface RailwayAuth {
  readonly mode: "railway";
  readonly clientId: string;
  readonly clientSecret?: string;
  readonly ownerId: string;
  readonly key: string;
}
type OwnerAuth = RailwayAuth | { readonly mode: "token"; readonly key: string };

function strongKey(value: string | undefined): value is string {
  return !!value && /^[!-~]{32,256}$/.test(value);
}

/** Partial OAuth configuration must never silently downgrade to owner-token authentication. */
export function ownerAuth(): OwnerAuth | null {
  const {
    DEPUTY_RAILWAY_CLIENT_ID: clientId,
    DEPUTY_RAILWAY_CLIENT_SECRET: clientSecret,
    DEPUTY_OWNER_RAILWAY_USER_ID: ownerId,
    DEPUTY_SESSION_SECRET: key,
    DEPUTY_OWNER_TOKEN: token,
  } = process.env;
  if ([clientId, clientSecret, ownerId, key].some((value) => value !== undefined)) {
    if (!clientId?.trim() || !ownerId?.trim() || !strongKey(key)) return null;
    return { mode: "railway", clientId, clientSecret, ownerId, key };
  }
  return strongKey(token) ? { mode: "token", key: token } : null;
}

export function acceptsOwnerToken(value: unknown): boolean {
  const auth = ownerAuth();
  return auth?.mode === "token" && typeof value === "string" && safeEqual(value, auth.key);
}

function signature(payload: string, auth: OwnerAuth): string {
  // A change of owner, provider, client or signing secret invalidates previous sessions.
  const identity = auth.mode === "railway" ? [auth.mode, auth.clientId, auth.ownerId] : [auth.mode];
  return createHmac("sha256", auth.key).update(JSON.stringify(["deputy:owner:v1", identity, payload])).digest("base64url");
}

export function ownerCookie(auth: OwnerAuth): string {
  const expiresAt = Math.floor(Date.now() / 1000) + MAX_AGE_SECONDS;
  const payload = `${expiresAt}.${randomToken(16)}`;
  return `${COOKIE}=${payload}.${signature(payload, auth)}; Max-Age=${MAX_AGE_SECONDS}; ${COOKIE_FLAGS}`;
}

export const SIGN_OUT_COOKIE = `${COOKIE}=; Max-Age=0; ${COOKIE_FLAGS}`;

export function readCookie(headers: Headers, name: string): string | undefined {
  const cookie = headers.get("cookie")?.split(/;\s*/).find((pair) => pair.startsWith(`${name}=`));
  return cookie?.slice(name.length + 1);
}

export function hasOwnerSession(headers: Headers): boolean {
  const auth = ownerAuth();
  const value = readCookie(headers, COOKIE);
  if (!auth || !value) return false;
  const match = /^(\d{10})\.([\w-]{22})\.([\w-]{43})$/.exec(value);
  if (!match || Number(match[1]) <= Math.floor(Date.now() / 1000)) return false;
  return safeEqual(match[3], signature(`${match[1]}.${match[2]}`, auth));
}

/** Bind a short-lived OAuth transaction to the initiating browser without storing its cookie. */
export function ownerSessionBinding(headers: Headers): string | undefined {
  return hasOwnerSession(headers) ? sha256(readCookie(headers, COOKIE)!) : undefined;
}

/** Local Next development only. Eve applies its native localDev() checks separately. */
export function isLocalWebDev(headers: Headers): boolean {
  if (process.env.NODE_ENV !== "development") return false;
  const host = headers.get("host");
  const url = host && URL.parse(`http://${host}`);
  return !!url && url.host === host && isLocalLoopback(url);
}

export function isTrustedOrigin(request: Request): boolean {
  const origin = request.headers.get("origin");
  if (!origin) return false;
  try {
    return origin === publicBaseUrl();
  } catch {
    return false;
  }
}

/** State-changing dashboard requests need both a valid session and our exact origin. */
export function isOwnerRequest(request: Request): boolean {
  if (isLocalWebDev(request.headers)) {
    const origin = URL.parse(request.headers.get("origin") ?? "");
    return !!origin && isLocalLoopback(origin) && origin.host === request.headers.get("host");
  }
  return isTrustedOrigin(request) && hasOwnerSession(request.headers);
}
