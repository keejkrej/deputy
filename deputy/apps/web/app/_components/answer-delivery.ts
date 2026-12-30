import { delivery, interaction, position, type SessionView } from "eve/events";

/** The POST receipt only identifies an answer delivery. Its outcome arrives
 * on the existing Eve stream, including when a policy refuses a response. */
export type AnswerReceipt = { deliveryId: string; ids: readonly string[] };

export function canAnswer(view: SessionView, id: string, receipts: readonly AnswerReceipt[]) {
  const request = interaction(view, id);
  return request?.status === "open" && !request.answer &&
    !receipts.some((receipt) => receipt.ids.includes(id));
}

// Eve v27 can skip a malformed final record. Request only the unread suffix
// and discard the body immediately. The committed tail is in the headers.
export async function committedCursor(sessionId: string, start: number, signal: AbortSignal) {
  if (signal.aborted || !/^[\w-]{1,200}$/.test(sessionId)) return;
  const response = await fetch(`/eve/v1/session/${sessionId}/stream?includeTailIndex=1&follow=false&startIndex=${start}`, {
    cache: "no-store", credentials: "same-origin", redirect: "error", signal,
  });
  void response.body?.cancel().catch(() => {});
  const end = response.headers.get("x-eve-stream-tail-index");
  if (response.status !== 200 || response.redirected || response.headers.get("x-eve-stream-version") !== "27" ||
    !end || !/^\d{1,15}$/.test(end)) return;
  return Number(end) + 1;
}

export async function currentReview(
  sessionId: string, ids: ReadonlySet<string>, reviewed: SessionView, latest: () => SessionView | null,
) {
  const start = position(reviewed);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5_000);
  try {
    const cursor = await committedCursor(sessionId, start, controller.signal);
    if (cursor === undefined) return false;
    const view = latest();
    return !!view && start <= cursor && cursor <= position(view) && [...ids].every((id) =>
      canAnswer(view, id, []) && interaction(view, id)?.call?.callId === interaction(reviewed, id)?.call?.callId);
  } catch {
    return false;
  } finally {
    clearTimeout(timeout);
  }
}

export function answerOutcome(view: SessionView, receipt: AnswerReceipt) {
  const post = delivery(view, receipt.deliveryId);
  if (post?.status !== "settled") return "pending";
  if (post.outcome === "failed" || post.outcome === "refused" || post.outcome === "ignored") return "refused";
  // A batched delivery can still leave individual requests unanswered. Only
  // open, unanswered interactions become actionable again in the chat.
  return receipt.ids.some((id) => {
    const current = interaction(view, id);
    return current?.status === "open" && !current.answer;
  }) ? "refused" : "applied";
}
