import { feedbackStatus } from "../../../../lib/feedback-status";
import { hasOwnerSession } from "../../../../lib/owner";

const headers = { "cache-control": "private, no-store" };

export async function GET(request: Request) {
  const site = request.headers.get("sec-fetch-site");
  if (!hasOwnerSession(request.headers) || request.headers.has("authorization") ||
    (site !== null && site !== "same-origin")) return new Response(null, { status: 403, headers });
  try {
    return Response.json(await feedbackStatus(), { headers });
  } catch {
    return new Response(null, { status: 503, headers });
  }
}
