import { feedbackStatus } from "../../../../lib/feedback-status";
import { hasOwnerSession } from "../../../../lib/owner";

const headers = { "cache-control": "private, no-store" };

export async function GET(request: Request) {
  const site = request.headers.get("sec-fetch-site");
  if (!hasOwnerSession(request.headers) || request.headers.has("authorization") ||
    (site !== null && site !== "same-origin")) return new Response(null, { status: 403, headers });
  const params = new URL(request.url).searchParams;
  const before = params.get("before");
  if (params.size && (params.size !== 1 || !before || !/^\d{1,20}\.\d{1,20}$/.test(before))) {
    return new Response(null, { status: 400, headers });
  }
  try {
    return Response.json(await feedbackStatus(before ?? undefined), { headers });
  } catch {
    return new Response(null, { status: 503, headers });
  }
}
