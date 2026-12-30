import { createHash } from "node:crypto";
import type { SessionAuthContext } from "eve/context";

import { ownerAuth } from "../../apps/web/lib/owner";
import { publicBaseUrl } from "./config";
import { randomToken, safeEqual, sha256 } from "./crypto";
import { configuredOwnerScope } from "./owner-scope";
import { getStore, updateRecord } from "./store";

export const PHONE_AUTH = "deputy-phone";
const key = "phone/v1/chat";
const grantSeconds = 30 * 86_400;
const codeSeconds = 90;
const ttl = { ttlSeconds: grantSeconds };

interface Credential {
  digest: string;
  expires: number;
}
interface Phone {
  owner: string;
  authorization?: Credential;
  grant?: Credential & { id: string };
  attempts?: { count: number; reset: number };
}

// Reuse the web sign-in authority. Rotating the cookie key or changing the
// Railway account, client or deployment also invalidates pending Android sign-ins.
export function phoneOwner() {
  const auth = ownerAuth();
  if (auth?.mode !== "railway") return;
  const origin = publicBaseUrl();
  if (!origin.startsWith("https://")) return;
  return sha256(JSON.stringify(["phone:v1", origin, auth.ownerId, auth.clientId, auth.key]));
}

function active<T extends Credential>(credential?: T) {
  return credential && credential.expires > Date.now() ? credential : undefined;
}

export async function revokeAndroidSession(owner: string) {
  // Clear the active grant and any pending authorization code together.
  await getStore().put(key, { owner }, ttl);
}

const codeDigest = (code: string, challenge: string) => sha256(JSON.stringify([code, challenge]));

/** Keep the current app session until the new Android client proves it holds
 * the verifier. A browser navigation alone never replaces a signed-in app. */
export async function issueAndroidCode(owner: string, challenge: string) {
  const code = randomToken();
  const authorization = { digest: codeDigest(code, challenge), expires: Date.now() + codeSeconds * 1000 };
  await updateRecord<Phone>(getStore(), key, (old) => ({
    owner, authorization, grant: old?.owner === owner ? active(old.grant) : undefined,
  }), ttl);
  return code;
}

/** One conditional write consumes the PKCE authorization code and updates
 * the app session. Concurrent exchanges cannot mint duplicate credentials. */
export async function claimPhone(code: string, verifier: string, owner: string) {
  const token = "dpm1_" + randomToken();
  const id = randomToken(16);
  const challenge = createHash("sha256").update(verifier, "ascii").digest("base64url");
  const digest = codeDigest(code, challenge);
  const now = Date.now();
  const state = await updateRecord<Phone>(getStore(), key, (current) => {
    const attempts = current?.attempts;
    const window = attempts && attempts.reset > now ? attempts : { count: 0, reset: now + 60_000 };
    if (window.count >= 12) return;
    const authorization = active(current?.authorization);
    if (safeEqual(digest, authorization?.digest ?? "") && authorization && current?.owner === owner) {
      return { owner, grant: { digest: sha256(token), id, expires: now + grantSeconds * 1000 } };
    }
    return { ...current, owner: current?.owner ?? owner, attempts: { ...window, count: window.count + 1 } };
  }, ttl);
  if (state?.grant?.id === id) return { token, expiresAt: new Date(state.grant.expires).toISOString() };
  if (state?.attempts && state.attempts.count >= 12)
    return { retryAfter: Math.max(1, Math.ceil((state.attempts.reset - now) / 1000)) };
}

export function nativeHeaders(headers: Headers) {
  return !["origin", "cookie", "referer"].some((key) => headers.has(key)) &&
    ![...headers.keys()].some((key) => key.startsWith("sec-fetch-"));
}

async function currentGrant() {
  const owner = phoneOwner();
  if (!owner) return;
  const saved = await getStore().get<Phone>(key);
  const grant = active(saved?.value.grant);
  if (saved && grant && saved.value.owner === owner) return { owner, grant };
}

export async function hasAndroidSession() {
  return !!await currentGrant();
}

export async function phoneGrant(headers: Headers) {
  const token = /^Bearer (dpm1_[\w-]{43})$/.exec(headers.get("authorization") ?? "")?.[1];
  if (!token || !nativeHeaders(headers)) return;
  const record = await currentGrant();
  if (record && safeEqual(sha256(token), record.grant.digest)) return record;
}

export async function disconnectPhone(headers: Headers) {
  const record = await phoneGrant(headers);
  if (!record) return false;
  // Retry a collision with a rate-limit update, but never let a stale sign-out
  // revoke a replacement that just finished signing in.
  const revoked = { owner: record.owner };
  const saved = await updateRecord<Phone>(getStore(), key, (old) =>
    old?.owner === record.owner && old.grant?.id === record.grant.id ? revoked : undefined, ttl);
  return saved?.owner === record.owner && !saved.grant;
}

export async function isPrimarySession(sessionId: string) {
  const owner = configuredOwnerScope();
  if (!owner) return false;
  const saved = await getStore().get<{ sessionHash: string }>("primary-chat/v1/" + owner);
  return saved?.value.sessionHash === sha256(sessionId);
}

export async function isCurrentAndroidGrant(id: unknown) {
  const record = await currentGrant();
  return !!record && record.grant.id === id;
}

// A persisted Eve principal is provenance, never an enduring device grant.
// Recheck the live grant independently at proposal, decision and execution.
export async function phoneStillLinked(principal: SessionAuthContext | null | undefined, sessionId: string) {
  if (principal?.authenticator !== PHONE_AUTH) return true;
  return await isCurrentAndroidGrant(principal.attributes.deputyPhone) && await isPrimarySession(sessionId);
}
