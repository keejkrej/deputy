import { acceptsOwnerToken, isTrustedOrigin, ownerAuth, ownerCookie, SIGN_OUT_COOKIE } from "./owner";
import { startRailwayLogin } from "./railway-auth";

const MAX_FORM_BYTES = 1024;

function reply(status: number, cookie?: string): Response {
  const headers = new Headers({ "cache-control": "no-store" });
  if (cookie) headers.set("set-cookie", cookie);
  return new Response(null, { status, headers });
}

/** Bound the input even when a proxy forwards a chunked body without Content-Length. */
export async function readSmallBody(request: Request, maxBytes = MAX_FORM_BYTES): Promise<string | null> {
  const reader = request.body?.getReader();
  if (!reader) return null;
  const buffer = Buffer.alloc(maxBytes);
  let length = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (length + value.byteLength > maxBytes) {
      await reader.cancel();
      return null;
    }
    buffer.set(value, length);
    length += value.byteLength;
  }
  return buffer.toString("utf8", 0, length);
}

export async function signIn(request: Request): Promise<Response> {
  if (!isTrustedOrigin(request)) return reply(403);
  const auth = ownerAuth();
  if (!auth) return reply(503);
  const type = request.headers.get("content-type")?.split(";")[0].trim().toLowerCase();
  if (auth.mode === "railway") {
    if (type && type !== "application/x-www-form-urlencoded") return reply(415);
    const form = await readSmallBody(request).catch(() => null);
    return startRailwayLogin(auth, new URLSearchParams(form ?? "").get("next"));
  }
  if (type !== "application/json") return reply(415);
  const body = await readSmallBody(request).catch(() => null);
  try {
    if (body && acceptsOwnerToken(JSON.parse(body)?.token)) return reply(204, ownerCookie(auth));
  } catch {
    // Invalid login bodies must never be logged or echoed.
  }
  return reply(401);
}

export function signOut(request: Request): Response {
  return isTrustedOrigin(request) ? reply(204, SIGN_OUT_COOKIE) : reply(403);
}
