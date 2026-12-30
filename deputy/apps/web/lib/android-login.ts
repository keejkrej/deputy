import { createHmac } from "node:crypto";
import { EncryptJWT, jwtDecrypt } from "jose";
import { z } from "zod";

import { publicBaseUrl } from "../../../agent/lib/config";
import { sha256 } from "../../../agent/lib/crypto";
import { ownerAuth, ownerSessionBinding, readCookie, type RailwayAuth } from "./owner";

export const ANDROID_COOKIE = "__Host-deputy-android";
export const ANDROID_CONTINUE = "/auth/android";
export const ANDROID_CALLBACK = "dev.deputy.chat://oauth/callback";
export const ANDROID_SECONDS = 600;

const client = z.strictObject({
  response_type: z.literal("code"),
  client_id: z.literal("deputy-android"),
  redirect_uri: z.literal(ANDROID_CALLBACK),
  code_challenge_method: z.literal("S256"),
  code_challenge: z.string().regex(/^[\w-]{43}$/)
    .refine((value) => Buffer.from(value, "base64url").toString("base64url") === value),
  state: z.string().regex(/^[0-9a-f]{32}$/),
});

function loginKey(auth: RailwayAuth) {
  return createHmac("sha256", auth.key).update("deputy:android-login:v1").digest();
}

/** The app's PKCE verifier never passes through the system browser. Keep its
 * challenge and state in an encrypted transaction, separate from Railway's. */
export async function beginAndroidLogin(auth: RailwayAuth, params: URLSearchParams, headers: Headers) {
  if (params.size !== 6) return;
  const parsed = client.safeParse(Object.fromEntries(params));
  if (!parsed.success) return;
  const binding = ownerSessionBinding(headers);
  return new EncryptJWT({ request: parsed.data, binding })
    .setProtectedHeader({ alg: "dir", enc: "A256GCM" })
    .setIssuer(publicBaseUrl()).setAudience(auth.clientId).setSubject(auth.ownerId)
    .setIssuedAt().setExpirationTime(ANDROID_SECONDS + "s").encrypt(loginKey(auth));
}

/** Read on the server for both the confirmation page and its same-origin POST.
 * Only the CSRF field goes into HTML. It binds the login and browser session. */
export async function androidConfirmation(headers: Headers) {
  const auth = ownerAuth();
  const cookie = readCookie(headers, ANDROID_COOKIE);
  if (auth?.mode !== "railway" || !cookie || headers.has("authorization")) return;
  try {
    const { payload } = await jwtDecrypt(cookie, loginKey(auth), {
      keyManagementAlgorithms: ["dir"], contentEncryptionAlgorithms: ["A256GCM"],
      issuer: publicBaseUrl(), audience: auth.clientId, subject: auth.ownerId, requiredClaims: ["iat", "exp", "request"],
    });
    const binding = ownerSessionBinding(headers);
    if (!binding || (payload.binding !== undefined && payload.binding !== binding)) return;
    const request = client.parse(payload.request);
    const transaction = sha256(cookie);
    const csrf = createHmac("sha256", loginKey(auth)).update(JSON.stringify([transaction, binding])).digest("base64url");
    return { csrf, transaction, state: request.state, challenge: request.code_challenge };
  } catch {
    return;
  }
}
