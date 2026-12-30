import { z } from "zod";

import { parseIngestTokens } from "../../../agent/lib/broker/ingest-auth";
import { publicBaseUrl } from "../../../agent/lib/config";
import { safeEqual, sha256 } from "../../../agent/lib/crypto";
import { InvalidMirrorBatch, mirrorCounts, writeMirrorBatch } from "../../../agent/lib/hub/mirror";
import { MIRROR_MAX_BYTES } from "../../../agent/lib/hub/mirror-wire";
import { pinnedMirrorOwner } from "../../../agent/lib/owner-scope";
import { getStore } from "../../../agent/lib/store";
import { readSmallBody } from "./auth";

const verification = z.strictObject({
  version: z.literal(1), verify: z.literal(true), digest: z.string().regex(/^[a-f0-9]{64}$/).optional(),
});
const privateHeaders = {
  "cache-control": "private, no-store",
  "cross-origin-resource-policy": "same-origin",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
};

export { mirrorOwnerHash } from "../../../agent/lib/owner-scope";

function authorized(request: Request, url: URL) {
  const { headers } = request;
  if (["origin", "cookie", "referer", "sec-fetch-site", "sec-fetch-user", "sec-fetch-dest"]
    .some((name) => headers.has(name))) return false;
  const token = /^Bearer ([\w-]{43})$/.exec(headers.get("authorization") ?? "")?.[1];
  const digest = process.env.DEPUTY_HUB_SYNC_SHA256;
  if (!token || Buffer.from(token, "base64url").toString("base64url") !== token ||
      !digest || !/^[a-f0-9]{64}$/.test(digest) || !safeEqual(sha256(token), digest)) return false;
  try {
    // Next constructs an internal URL on the server's listening address. The original
    // Host must match our configured origin, even after proxy.ts pins forwarded headers.
    const origin = new URL(publicBaseUrl());
    if (origin.protocol !== "https:" || url.protocol !== "https:" || headers.get("host") !== origin.host ||
        headers.get("x-forwarded-host") !== origin.host || headers.get("x-forwarded-proto") !== "https") return false;
    const otherCredentials = [
      process.env.DEPUTY_SESSION_SECRET, process.env.DEPUTY_OWNER_TOKEN, process.env.DEPUTY_RAILWAY_CLIENT_SECRET,
      Buffer.from(process.env.DEPUTY_ENCRYPTION_KEY ?? "", "base64").toString("base64url"), ...parseIngestTokens().values(),
    ];
    return !otherCredentials.some((credential) => credential && safeEqual(token, credential));
  } catch {
    return false;
  }
}

function reject(status: number) {
  return Response.json({ error: "Hub sync request failed." }, { status, headers: privateHeaders });
}

/** The only machine-facing operation is a projection import or its aggregate verification. */
export async function hubSync(request: Request): Promise<Response> {
  if (request.method !== "POST") return reject(405);
  const url = new URL(request.url);
  if (!authorized(request, url)) return reject(403);
  const owner = pinnedMirrorOwner();
  if (!owner) return reject(403);
  if (url.pathname !== "/api/hub/sync" || url.search || url.hash || !request.body) return reject(400);
  const { headers } = request;
  if (headers.has("content-encoding") ||
      !/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(headers.get("content-type") ?? "")) return reject(415);
  const size = headers.get("content-length");
  if (size !== null && !/^\d+$/.test(size)) return reject(400);
  if (Number(size) > MIRROR_MAX_BYTES) return reject(413);
  const body = await readSmallBody(request, MIRROR_MAX_BYTES).catch(() => null);
  if (body === null) return reject(413);
  let input: unknown;
  try { input = JSON.parse(body); } catch { return reject(400); }
  try {
    const check = verification.safeParse(input);
    const counts = check.success
      ? mirrorCounts(getStore(), owner, check.data.digest)
      : writeMirrorBatch(getStore(), owner, input);
    return Response.json(counts, { headers: privateHeaders });
  } catch (error) {
    return reject(error instanceof InvalidMirrorBatch ? 400 : 503);
  }
}
