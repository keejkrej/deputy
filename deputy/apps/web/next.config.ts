import { withEve } from "eve/next";
import type { NextConfig } from "next";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const eveRoot = fileURLToPath(new URL("../..", import.meta.url));
if (process.env.NODE_ENV === "development") {
  process.env.DEPUTY_STORE_DIR ??= join(eveRoot, ".eve", "deputy-store");
}

const nextConfig: NextConfig = {
  turbopack: { root: eveRoot },
  poweredByHeader: false,
  experimental: { proxyTimeout: 360_000 },
  async headers() {
    return [{
      source: "/:path*",
      headers: [
        { key: "Content-Security-Policy", value: "frame-ancestors 'none'" },
        { key: "X-Frame-Options", value: "DENY" },
        { key: "X-Content-Type-Options", value: "nosniff" },
        { key: "Referrer-Policy", value: "strict-origin" },
        { key: "X-Robots-Tag", value: "noindex, nofollow" },
      ],
    }, {
      // Next's global header also applies to the Railway sign-in redirect.
      source: "/api/auth/sign-in",
      headers: [{ key: "Referrer-Policy", value: "no-referrer" }],
    }, {
      // Avoid propagating a provider code or native authorization parameters.
      source: "/api/auth/callback/railway",
      headers: [{ key: "Referrer-Policy", value: "no-referrer" }],
    }, {
      source: "/api/phone/:path*",
      headers: [{ key: "Referrer-Policy", value: "no-referrer" }],
    }, {
      // The confirmation form needs a same-origin Origin header on Android.
      source: "/auth/android",
      headers: [{ key: "Referrer-Policy", value: "same-origin" }],
    }];
  },
};

if (process.env.NODE_ENV === "development" && process.env.DEPUTY_BEEPER_LOCAL === "1") {
  nextConfig.devIndicators = false;
}

// Use Eve's dev server locally. In production the launcher supervises both processes so
// Railway can restart the service if either exits. Queue callbacks stay on loopback.
export default process.env.NODE_ENV === "development"
  ? withEve(nextConfig, { eveRoot })
  : {
      ...nextConfig,
      async rewrites() {
        return [{ source: "/eve/v1/:path+", destination: "http://127.0.0.1:4274/eve/v1/:path+" }];
      },
    };
