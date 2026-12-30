import { CONNECT_OAUTH_SCOPES } from "@t3tools/shared/connectAuth";
import { clerkFrontendApiUrlFromPublishableKey } from "@t3tools/shared/relayAuth";
import { z } from "zod";

import { sha256 } from "../agent/lib/crypto.ts";
import { AccountError } from "../agent/lib/t3/account-contract.ts";

const issuer = "https://clerk.t3.codes";
const verificationOrigins = new Set([issuer, "https://accounts.t3.codes", "https://app.t3.codes"]);
const seconds = z.number().int().positive().max(31_536_000);
const deviceReply = z.object({
  device_code: z.string().min(1),
  user_code: z.string().regex(/^[A-Za-z0-9-]{4,24}$/),
  verification_uri: z.string().url().max(2048),
  expires_in: seconds,
  interval: seconds.optional(),
});
const tokenReply = z.object({
  access_token: z.string().min(1),
  refresh_token: z.string().min(1).optional(),
  token_type: z.string().regex(/^bearer$/i),
  expires_in: seconds,
});

export const grantSchema = z.object({
  accessToken: z.string().min(1),
  refreshToken: z.string().min(1).optional(),
  expiresAt: z.number().int().positive(),
});
export type Grant = z.infer<typeof grantSchema>;
export interface Challenge {
  deviceCode: string;
  userCode: string;
  verificationUrl: string;
  expiresAt: number;
  interval: number;
  nextPoll: number;
}

// RFC 8628 with T3's published source-build configuration. No loopback callback,
// browser session, T3 installation, or access to the owner's credential store.
export function createOAuth(config: {
  clerkPublishableKey: string;
  cliOAuthClientId: string;
  fetchFn: typeof fetch;
  now: () => number;
}) {
  const { cliOAuthClientId: client_id, now } = config;
  if (!client_id || clerkFrontendApiUrlFromPublishableKey(config.clerkPublishableKey) !== issuer) {
    throw new AccountError("unavailable");
  }

  async function request(path: string, init: RequestInit) {
    const response = await config.fetchFn(issuer + "/oauth/" + path, {
      ...init, credentials: "omit", redirect: "error", cache: "no-store",
      signal: AbortSignal.timeout(8_000),
    }).catch(() => { throw new AccountError("unavailable"); });
    if (response.status >= 500) throw new AccountError("unavailable");
    if (response.status === 429) throw new AccountError("rate_limited", 30);
    return response;
  }

  function post(path: string, fields: Record<string, string>) {
    return request(path, { method: "POST", body: new URLSearchParams({ client_id, ...fields }) });
  }

  async function begin(): Promise<Challenge> {
    const response = await post("device_authorization", { scope: CONNECT_OAUTH_SCOPES.join(" ") });
    const data = deviceReply.safeParse(await response.json().catch(() => null));
    if (!response.ok || !data.success) throw new AccountError("unavailable");
    // Omit verification_uri_complete. The owner submits the short code directly to T3.
    const url = new URL(data.data.verification_uri);
    if (!verificationOrigins.has(url.origin) || url.username || url.password || url.search || url.hash) {
      throw new AccountError("denied");
    }
    const interval = Math.max(5, data.data.interval ?? 5);
    return {
      deviceCode: data.data.device_code, userCode: data.data.user_code, verificationUrl: url.href,
      expiresAt: now() + data.data.expires_in * 1000, interval, nextPoll: now() + interval * 1000,
    };
  }

  async function exchange(fields: Record<string, string>, challenge?: Challenge): Promise<Grant | null> {
    const response = await post("token", fields);
    const body = await response.json().catch(() => null);
    if (!response.ok) {
      const error = z.object({ error: z.string() }).safeParse(body).data?.error;
      if (challenge && error === "authorization_pending") return null;
      if (challenge && error === "slow_down") {
        challenge.interval += 5;
        return null;
      }
      if (error === "expired_token" || error === "invalid_grant") throw new AccountError("expired");
      if (error === "access_denied" || error === "unauthorized_client") throw new AccountError("denied");
      throw new AccountError("unavailable");
    }
    const token = tokenReply.safeParse(body);
    if (!token.success) throw new AccountError("unavailable");
    return {
      accessToken: token.data.access_token,
      refreshToken: token.data.refresh_token ?? fields.refresh_token,
      expiresAt: now() + token.data.expires_in * 1000,
    };
  }

  async function poll(challenge: Challenge): Promise<Grant | null> {
    if (now() >= challenge.expiresAt) throw new AccountError("expired");
    if (now() < challenge.nextPoll) return null;
    try {
      return await exchange({
        grant_type: "urn:ietf:params:oauth:grant-type:device_code", device_code: challenge.deviceCode,
      }, challenge);
    } catch (error) {
      if (!(error instanceof AccountError && ["unavailable", "rate_limited"].includes(error.code))) throw error;
      challenge.interval = Math.max(challenge.interval + 5, error.retryAfterSeconds ?? 0);
      return null;
    } finally {
      challenge.nextPoll = now() + challenge.interval * 1000;
    }
  }

  async function refresh(grant: Grant): Promise<Grant> {
    if (!grant.refreshToken) throw new AccountError("expired");
    const result = await exchange({ grant_type: "refresh_token", refresh_token: grant.refreshToken });
    if (!result) throw new AccountError("expired");
    return result;
  }

  async function accountId(grant: Grant): Promise<string> {
    const response = await request("userinfo", { headers: { authorization: "Bearer " + grant.accessToken } });
    if (response.status === 401 || response.status === 403) throw new AccountError("expired");
    const info = z.object({ sub: z.string().min(1).max(512) }).safeParse(await response.json().catch(() => null));
    if (!response.ok || !info.success) throw new AccountError("unavailable");
    return sha256(issuer + "\0" + info.data.sub);
  }

  // This grant alone is ours. Never call an account-wide or host logout API.
  async function revoke(grant: Grant) {
    const response = await post("token/revoke", {
      token: grant.refreshToken ?? grant.accessToken,
      token_type_hint: grant.refreshToken ? "refresh_token" : "access_token",
    });
    // RFC 7009 confirms revocation with 200. A 202 leaves the request pending.
    if (response.status !== 200 || response.redirected) throw new AccountError("unavailable");
  }

  return { begin, poll, refresh, accountId, revoke };
}
