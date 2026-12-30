/** Schedules and digest dates use this timezone. */
export const TIMEZONE = "Europe/Berlin";

type Env = Readonly<Record<string, string | undefined>>;

/** Hosted instances must never opt in to local dev privileges. */
export function isProduction(env: Env = process.env): boolean {
  return Boolean(
    env.NODE_ENV === "production" || env.RAILWAY_ENVIRONMENT || env.RAILWAY_ENVIRONMENT_ID ||
    env.RAILWAY_PROJECT_ID || env.RAILWAY_SERVICE_ID || env.RAILWAY_PUBLIC_DOMAIN ||
    env.VERCEL_ENV === "production" || env.VERCEL_ENV === "preview",
  );
}

export function isLocalLoopback(url: URL, env: Env = process.env): boolean {
  return !isProduction(env) &&
    (env.NODE_ENV === "development" || env.NODE_ENV === "test" || env.EVE_DEV === "1") &&
    ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname) &&
    (url.protocol === "http:" || url.protocol === "https:");
}

/** Canonical origin for browser writes and OAuth redirects. Never trust a request's Host header here. */
export function publicBaseUrl(env: Env = process.env): string {
  const base = env.PUBLIC_BASE_URL?.trim() || (env.RAILWAY_PUBLIC_DOMAIN ? `https://${env.RAILWAY_PUBLIC_DOMAIN}` : "");
  const url = URL.parse(base);
  if (!url || url.username || url.password || url.pathname !== "/" || url.search || url.hash ||
    (url.protocol !== "https:" && !isLocalLoopback(url, env))) {
    throw new Error("Set PUBLIC_BASE_URL to an HTTPS origin or configure a Railway public domain");
  }
  return url.origin;
}

export function t3CallbackUrl(): string {
  return `${publicBaseUrl()}/eve/v1/t3/callback`;
}

export function googleCallbackUrl(): string {
  return `${publicBaseUrl()}/eve/v1/google/callback`;
}
