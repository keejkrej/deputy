import { z } from "zod";

import { publicBaseUrl } from "../../../agent/lib/config";
import { safeEqual } from "../../../agent/lib/crypto";
import { claimPhone, disconnectPhone, issueAndroidCode, nativeHeaders, phoneOwner, revokeAndroidSession } from "../../../agent/lib/phone";
import { getStore, StoreConflictError } from "../../../agent/lib/store";
import { ANDROID_CALLBACK, ANDROID_CONTINUE, ANDROID_COOKIE, ANDROID_SECONDS, androidConfirmation, beginAndroidLogin } from "./android-login";
import { readSmallBody } from "./auth";
import { COOKIE_FLAGS, hasOwnerSession, isTrustedOrigin, ownerAuth } from "./owner";
import { startRailwayLogin } from "./railway-auth";

const headers = {
  "cache-control": "private, no-store",
  "cross-origin-resource-policy": "same-origin",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
};

function empty(status: number) {
  return new Response(null, { status, headers });
}

const exchange = z.strictObject({
  code: z.string().regex(/^[\w-]{43}$/),
  codeVerifier: z.string().regex(/^[A-Za-z0-9._~-]{43,128}$/),
});

async function authorize(request: Request, owner: string) {
  const h = request.headers;
  if (request.method === "GET") {
    const auth = ownerAuth();
    if (auth?.mode !== "railway" || request.url.length > 2048) return empty(400);
    const pending = await beginAndroidLogin(auth, new URL(request.url).searchParams, h);
    if (!pending) return empty(400);
    const result = hasOwnerSession(h)
      ? new Response(null, { status: 303, headers: { ...headers, location: ANDROID_CONTINUE } })
      : await startRailwayLogin(auth, null, pending);
    result.headers.append("set-cookie", `${ANDROID_COOKIE}=${pending}; Max-Age=${ANDROID_SECONDS}; ${COOKIE_FLAGS}`);
    return result;
  }

  if (!/^application\/x-www-form-urlencoded(?:\s*;\s*charset=utf-8)?$/i.test(h.get("content-type") ?? "")) return empty(415);
  const body = await readSmallBody(request, 128).catch(() => null);
  if (body === null) return empty(413);
  const params = new URLSearchParams(body);
  const intent = await androidConfirmation(h);
  if (phoneOwner() !== owner || !intent || params.size !== 1 || !safeEqual(params.get("csrf") ?? "", intent.csrf)) return empty(403);
  // Only an explicit first-party form submit claims this browser transaction.
  // Anonymous authorize navigations never allocate storage.
  await getStore().put("phone/consent/" + intent.transaction, true, { ifAbsent: true, ttlSeconds: ANDROID_SECONDS });
  const code = await issueAndroidCode(owner, intent.challenge);
  const callback = new URL(ANDROID_CALLBACK);
  callback.search = new URLSearchParams({ code, state: intent.state }).toString();
  return new Response(null, { status: 303, headers: {
    ...headers, location: callback.href, "set-cookie": `${ANDROID_COOKIE}=; Max-Age=0; ${COOKIE_FLAGS}`,
  } });
}

async function phoneRequest(request: Request, path: string): Promise<Response> {
  const start = request.method === "GET" && path === "/api/phone/authorize";
  if (!start && request.method !== "POST") return empty(405);
  const url = new URL(request.url);
  if (url.pathname !== path || (!start && url.search) || url.hash) return empty(400);
  const h = request.headers;
  const browser = path === "/api/phone/authorize" || path === "/api/phone/revoke";
  if (browser) {
    if (h.has("authorization") || (!start && (!isTrustedOrigin(request) || !hasOwnerSession(h) ||
      (h.has("sec-fetch-site") && h.get("sec-fetch-site") !== "same-origin")))) return empty(403);
  } else if (!nativeHeaders(h) || (path === "/api/phone/exchange" && h.has("authorization"))) return empty(403);

  try {
    const owner = phoneOwner();
    const host = new URL(publicBaseUrl()).host;
    // Railway terminates TLS. proxy.ts checks the original transport before
    // forwarding the configured host and protocol to the Next route.
    if (!owner || url.protocol !== "https:" || h.get("host") !== host ||
      h.get("x-forwarded-host") !== host || h.get("x-forwarded-proto") !== "https") return empty(403);
    if (h.has("content-encoding")) return empty(415);
    if (path === "/api/phone/authorize") return await authorize(request, owner);
    if (path === "/api/phone/sign-out" || path === "/api/phone/revoke") {
      if (request.body && await readSmallBody(request, 0) !== "") return empty(400);
      if (!browser) return empty(await disconnectPhone(h) ? 204 : 401);
      if (phoneOwner() !== owner || !hasOwnerSession(h)) return empty(403);
      await revokeAndroidSession(owner);
      return empty(204);
    }
    if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(h.get("content-type") ?? "")) return empty(415);
    if (!request.body || !/^\d+$/.test(h.get("content-length") ?? "0")) return empty(400);
    if (Number(h.get("content-length")) > 256) return empty(413);
    const raw = await readSmallBody(request, 256).catch(() => null);
    if (raw === null) return empty(413);
    if (phoneOwner() !== owner) return empty(403);
    let body: unknown;
    try { body = JSON.parse(raw); } catch { return empty(400); }
    const input = exchange.safeParse(body);
    if (!input.success) return empty(400);
    const result = await claimPhone(input.data.code, input.data.codeVerifier, owner);
    if (!result) return empty(401);
    if ("retryAfter" in result) return new Response(null, {
      status: 429, headers: { ...headers, "retry-after": String(result.retryAfter) },
    });
    return Response.json(result, { headers });
  } catch (error) {
    return empty(error instanceof StoreConflictError ? 409 : 503);
  }
}

export const authorizeAndroid = (request: Request) => phoneRequest(request, "/api/phone/authorize");
export const revokeAndroid = (request: Request) => phoneRequest(request, "/api/phone/revoke");
export const exchangePhone = (request: Request) => phoneRequest(request, "/api/phone/exchange");
export const signOutPhone = (request: Request) => phoneRequest(request, "/api/phone/sign-out");
