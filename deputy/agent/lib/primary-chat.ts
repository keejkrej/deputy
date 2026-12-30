import type { SessionAuthContext } from "eve/context";

import { readSmallBody } from "../../apps/web/lib/auth";
import { sha256 } from "./crypto";
import { configuredOwnerScope } from "./owner-scope";
import { ownerOnlyAuth, ownerSessionAccess } from "./ownerAuth";
import { getStore, StoreConflictError } from "./store";

const headers = {
  "cache-control": "private, no-store",
  "cross-origin-resource-policy": "same-origin",
  "x-content-type-options": "nosniff",
};
const failure = (status: number) => new Response(null, { status, headers });

async function signedOwner(request: Request) {
  const auth = await ownerOnlyAuth()(request);
  const owner = configuredOwnerScope();
  if (owner && auth?.principalType === "user" && auth.attributes.deputyScope === owner &&
    ownerSessionAccess(auth)) return { owner, auth };
}

/** Eve owns the address and its lifetime. Only the digest of the active ID is
 * needed to restrict a paired device to the current owner conversation. */
export async function openPrimaryChat(
  request: Request,
  open: (address: string, auth: SessionAuthContext) => Promise<string>,
) {
  if (request.method !== "POST" || new URL(request.url).search) return failure(400);
  const site = request.headers.get("sec-fetch-site");
  if (site && site !== "same-origin") return failure(403);
  try {
    const identity = await signedOwner(request);
    if (!identity) return failure(403);
    // Some HTTP adapters supply an empty stream for a bodyless POST.
    if (request.body && await readSmallBody(request, 0) !== "") return failure(400);
    const { owner, auth } = identity;
    const key = "primary-chat/v1/" + owner;
    const store = getStore();
    for (let attempt = 0; attempt < 3; attempt++) {
      const current = await store.get<{ sessionHash: string }>(key);
      const sessionId = await open("primary:" + owner, auth);
      if (!/^[\w-]{1,200}$/.test(sessionId)) return failure(503);
      const sessionHash = sha256(sessionId);
      if (current?.value.sessionHash === sessionHash) {
        if ((await store.get(key))?.version !== current.version) continue;
      } else {
        if ((await signedOwner(request))?.owner !== owner) return failure(403);
        try {
          await store.put(key, { sessionHash }, current ? { ifVersion: current.version } : { ifAbsent: true });
        } catch (error) {
          // A concurrent rotation won. Resolve the address again instead of
          // writing a stale ID over the new device authorization.
          if (error instanceof StoreConflictError) continue;
          throw error;
        }
      }
      if ((await signedOwner(request))?.owner !== owner) return failure(403);
      return Response.json({ sessionId }, { headers });
    }
  } catch {
    // A stranded or unreachable chat must never fall back to a second chat.
  }
  return failure(503);
}
