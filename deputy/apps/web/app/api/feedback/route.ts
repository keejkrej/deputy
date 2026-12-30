import { z } from "zod";
import { getFeedback, postFeedback, FeedbackInputError } from "../../../../../agent/lib/factory-board";
import { cloudEnabled, cloudView, enqueueCloud } from "../../../../../agent/lib/cloud-queue";
import { admitFeedback } from "../../../../../agent/lib/cloud-intake";
import { readSmallBody } from "../../../lib/auth";
import { hasOwnerSession, isTrustedOrigin } from "../../../lib/owner";

const feedback = z.union([
  z.strictObject({ title: z.string(), details: z.string(), submitToCloud: z.literal(true).optional() }),
  z.strictObject({ action: z.literal("queue"), id: z.string().regex(/^itm_[0-9a-f]{16}$/) }),
]);
const reply = (status: number) => new Response(null, { status, headers: { "cache-control": "private, no-store" } });

// Only an authenticated owner submission may enter cloud triage. No T3 approvals here.
export async function POST(request: Request) {
  const site = request.headers.get("sec-fetch-site");
  if (!hasOwnerSession(request.headers) || !isTrustedOrigin(request) || request.headers.has("authorization") ||
    (site !== null && site !== "same-origin")) return reply(403);
  if (request.headers.get("content-type") !== "application/json") return reply(415);
  const body = await readSmallBody(request, 12_288).catch(() => null);
  if (body === null) return reply(413);
  let input;
  try {
    input = feedback.parse(JSON.parse(body));
  } catch {
    return reply(400);
  }
  try {
    if ("action" in input) {
      const report = await getFeedback(input.id);
      return reply(report && await enqueueCloud(report, true) ? 204 : 409);
    }
    // A cached save-only form must never opt into paid processing.
    if (input.submitToCloud && !cloudEnabled()) return reply(412);
    const { feedback: saved, queue } = await postFeedback(input, !!input.submitToCloud);
    if (saved.status === "done" || saved.status === "dismissed") return reply(409);
    if (input.submitToCloud && !(queue && await admitFeedback(saved.id))) {
      const current = await cloudView(saved.id);
      return Response.json({
        status: "unqueued", canQueue: saved.status === "open" && (!current || current.stage === "attention"),
      }, { headers: { "cache-control": "private, no-store" } });
    }
    return reply(204);
  } catch (error) {
    return reply(error instanceof FeedbackInputError ? 400 : 503);
  }
}
