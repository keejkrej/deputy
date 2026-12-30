import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";

import { publicBaseUrl } from "../../agent/lib/config";

// Railway terminates TLS. Only the configured public origin is authoritative for callbacks
// and browser writes. Never pass a caller's forwarding headers to the agent.
export function proxy(request: NextRequest) {
  if (process.env.NODE_ENV === "development") return NextResponse.next();
  // Verify original transport before the rewrite below would make even a
  // plaintext request carrying a machine or phone credential appear secure.
  const path = request.nextUrl.pathname;
  const token = request.headers.get("authorization")?.startsWith("Bearer dpm1_");
  const phone = token || path === "/api/phone" || path.startsWith("/api/phone/");
  const chat = path === "/eve/v1/chat/primary" || /^\/eve\/v1\/session\/[\w-]{1,200}(?:\/stream)?$/.test(path);
  const origin = new URL(publicBaseUrl());
  const machine = phone || path === "/api/cloud-factory";
  if (((machine || path === "/api/hub/sync") && request.headers.get("x-forwarded-proto") !== "https") ||
      (machine && request.headers.get("host") !== origin.host) ||
      (token && !chat && path !== "/api/phone/sign-out")) {
    return new NextResponse(null, { status: 403, headers: { "cache-control": "private, no-store" } });
  }
  const headers = new Headers(request.headers);
  for (const key of [...headers.keys()]) {
    if (key === "forwarded" || key.startsWith("x-forwarded-")) headers.delete(key);
  }
  headers.set("x-forwarded-host", origin.host);
  headers.set("x-forwarded-proto", "https");
  return NextResponse.next({ request: { headers } });
}

export const config = { matcher: ["/eve/:path*", "/api/:path*"] };
