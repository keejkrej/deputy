import { ownerAuth } from "../../apps/web/lib/owner";
import { safeEqual, sha256 } from "./crypto";

/** Persistent owner namespace, independent of browser sessions. A token-only installation has no separate user ID. */
export function configuredOwnerScope(requiredProvider?: "railway"): string | undefined {
  const auth = ownerAuth();
  if (!auth || (requiredProvider && auth.mode !== requiredProvider)) return undefined;
  return sha256(JSON.stringify(["deputy:owner:v1", auth.mode, auth.mode === "railway" ? auth.ownerId : auth.key]));
}

/** Call only after authenticating the reader. Rotating a session key preserves the owner's history. */
export function mirrorOwnerHash() {
  const { RAILWAY_SERVICE_ID, RAILWAY_ENVIRONMENT_NAME, RAILWAY_ENVIRONMENT } = process.env;
  if (process.env.NODE_ENV !== "production" || !RAILWAY_SERVICE_ID ||
      (RAILWAY_ENVIRONMENT_NAME ?? RAILWAY_ENVIRONMENT) !== "production") return;
  return configuredOwnerScope("railway");
}

/** Both ingress and paid work must match the identity provisioned alongside the bearer digest. */
export function pinnedMirrorOwner() {
  const owner = mirrorOwnerHash();
  const pin = process.env.DEPUTY_HUB_SYNC_OWNER_SHA256;
  return owner && pin && safeEqual(owner, pin) ? owner : undefined;
}
