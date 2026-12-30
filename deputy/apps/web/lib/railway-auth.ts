import { createHash, createHmac } from "node:crypto";
import { createRemoteJWKSet, EncryptJWT, jwtDecrypt, jwtVerify } from "jose";

import { publicBaseUrl } from "../../../agent/lib/config";
import { randomToken, safeEqual, sha256 } from "../../../agent/lib/crypto";
import { ANDROID_CONTINUE, ANDROID_COOKIE } from "./android-login";
import { loginDestination } from "./login-destination";
import { COOKIE_FLAGS, ownerAuth, ownerCookie, readCookie, type RailwayAuth } from "./owner";

// Pin Railway's discovery metadata. Its issuer has no /oauth suffix.
// https://backboard.railway.com/oauth/.well-known/openid-configuration
const ISSUER = "https://backboard.railway.com";
const JWKS = createRemoteJWKSet(new URL("/oauth/jwks", ISSUER));
const LOGIN_COOKIE = "__Host-deputy-railway";
const LOGIN_SECONDS = 10 * 60;

function callbackUrl(): string {
  return `${publicBaseUrl()}/api/auth/callback/railway`;
}

function loginKey(auth: RailwayAuth) {
  return createHmac("sha256", auth.key).update("deputy:railway-login:v1").digest();
}

function redirect(location: string, login = "", session?: string): Response {
  const headers = new Headers({ location, "cache-control": "no-store", "referrer-policy": "no-referrer" });
  headers.append("set-cookie", `${LOGIN_COOKIE}=${login}; Max-Age=${login ? LOGIN_SECONDS : 0}; ${COOKIE_FLAGS}`);
  if (session) headers.append("set-cookie", session);
  return new Response(null, { status: 303, headers });
}

/** Bind an OAuth transaction to the initiating browser without persisting anonymous login attempts. */
export async function startRailwayLogin(auth: RailwayAuth, next: string | null, androidLogin?: string): Promise<Response> {
  const state = randomToken();
  const nonce = randomToken();
  const verifier = randomToken();
  const transaction = await new EncryptJWT({
    state, nonce, verifier, next: loginDestination(next),
    ...(androidLogin ? { android: sha256(androidLogin) } : {}),
  })
    .setProtectedHeader({ alg: "dir", enc: "A256GCM" })
    .setIssuer(publicBaseUrl())
    .setAudience(auth.clientId)
    .setSubject(auth.ownerId)
    .setIssuedAt()
    .setExpirationTime(`${LOGIN_SECONDS}s`)
    .encrypt(loginKey(auth));

  const url = new URL("/oauth/auth", ISSUER);
  url.search = new URLSearchParams({
    response_type: "code",
    client_id: auth.clientId,
    redirect_uri: callbackUrl(),
    scope: "openid",
    state,
    nonce,
    code_challenge_method: "S256",
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
  }).toString();
  return redirect(url.href, transaction);
}

// RFC 6749 §2.3.1 requires form-encoding both Basic credentials before concatenating them.
const encodeCredential = (value: string) => new URLSearchParams({ v: value }).toString().slice(2);

async function exchangeCode(auth: RailwayAuth, code: string, verifier: string, nonce: string): Promise<boolean> {
  const headers = new Headers({ accept: "application/json" });
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    redirect_uri: callbackUrl(),
    code_verifier: verifier,
  });
  if (auth.clientSecret) {
    const credentials = `${encodeCredential(auth.clientId)}:${encodeCredential(auth.clientSecret)}`;
    headers.set("authorization", `Basic ${Buffer.from(credentials).toString("base64")}`);
  } else {
    body.set("client_id", auth.clientId);
  }
  const response = await fetch(`${ISSUER}/oauth/token`, {
    method: "POST", headers, body, redirect: "error", cache: "no-store", signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok) return false;
  const tokens: unknown = await response.json();
  if (!tokens || typeof tokens !== "object" || !("id_token" in tokens) || typeof tokens.id_token !== "string") return false;

  // Access and refresh tokens never leave this function. Only a verified ID token establishes ownership.
  const { payload } = await jwtVerify(tokens.id_token, JWKS, {
    algorithms: ["ES256"],
    issuer: ISSUER,
    audience: auth.clientId,
    subject: auth.ownerId,
    requiredClaims: ["iat", "exp", "nonce"],
    maxTokenAge: LOGIN_SECONDS,
    clockTolerance: 5,
  });
  const multiAudience = Array.isArray(payload.aud) && payload.aud.length > 1;
  if ((multiAudience || payload.azp !== undefined) && payload.azp !== auth.clientId) return false;
  return typeof payload.nonce === "string" && safeEqual(payload.nonce, nonce);
}

export async function finishRailwayLogin(request: Request): Promise<Response> {
  const failure = () => redirect("/?login=failed");
  const auth = ownerAuth();
  const login = readCookie(request.headers, LOGIN_COOKIE);
  const params = new URL(request.url).searchParams;
  const code = params.get("code");
  const state = params.get("state");
  if (auth?.mode !== "railway" || !login || !code || !state || params.has("error") ||
      params.get("iss") !== ISSUER || ["code", "state", "iss"].some((key) => params.getAll(key).length !== 1)) {
    return failure();
  }
  try {
    const { payload } = await jwtDecrypt(login, loginKey(auth), {
      keyManagementAlgorithms: ["dir"],
      contentEncryptionAlgorithms: ["A256GCM"],
      issuer: publicBaseUrl(),
      audience: auth.clientId,
      subject: auth.ownerId,
      requiredClaims: ["exp", "iat", "nonce", "state", "verifier"],
    });
    if (typeof payload.state !== "string" || !safeEqual(payload.state, state) ||
        typeof payload.nonce !== "string" || typeof payload.verifier !== "string") return failure();
    let destination = loginDestination(payload.next);
    if (payload.android !== undefined) {
      // Only a server-started Android flow can continue to the app confirmation.
      const pending = readCookie(request.headers, ANDROID_COOKIE);
      if (!pending || typeof payload.android !== "string" || !safeEqual(payload.android, sha256(pending))) return failure();
      destination = ANDROID_CONTINUE;
    }
    if (!(await exchangeCode(auth, code, payload.verifier, payload.nonce))) return failure();
    return redirect(destination, "", ownerCookie(auth));
  } catch {
    // Drop the login cookie and scrub callback parameters. Never echo provider errors or token data.
    return failure();
  }
}
