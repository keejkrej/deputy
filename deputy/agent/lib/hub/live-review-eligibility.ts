import { maskReviewText } from "../deputy-model";
import type { Store } from "../store";
import { classify } from "./classifier";
import type { HubMessage } from "./contracts";
import { groupExchanges, isAcknowledgement } from "./groups";
import { reviewContext } from "./hosted";
import { pendingReviewKeys } from "./live-review-status";

// Exclude likely credentials entirely, before the provider transport's independent masking.
const credential = /\b(?:sk-|gh[pousr]_|github_pat_|xox[baprs]-)[\w-]+|\bbearer\s+\S+|-----BEGIN [\w ]*PRIVATE KEY-----/iu;
const secret = /\b(?:password|passwort|passcode|api[ _-]?key|token|secret|otp|(?:verification|login|security|bestätigungs)[ -]?code)\b/iu;

export function substantive(row: HubMessage) {
  const text = maskReviewText(row.text.slice(0, 2_000)).replace(/\[(?:link|contact|secret)\]/giu, " ").trim();
  return row.source === "whatsapp" && row.type === "message.received" && row.status === "imported" &&
    (row.chatKind === "dm" || row.chatKind === "group") && row.conversationKey && row.senderId &&
    !(row.method === "owner" && row.channel === "social") &&
    !row.quiet && /[\p{L}\p{N}]/u.test(text) && !/^\[[^\]]+\]$/u.test(text) && !isAcknowledgement(text) &&
    !credential.test(row.text) && !secret.test(row.text) && !/^\d{4,8}$/u.test(text) &&
    classify(text, row.chatKind).channel !== "social";
}

/** Dashboard and dispatch resolve the same current conversation and owner choices.
 * Use older members only for grouping and archive boundaries. */
export async function reviewExchanges(
  store: Store, owner: string, pending: ReadonlyMap<string, unknown> | ReadonlySet<string>, enabledAt: number,
) {
  if (!pending.size) return [];
  const context = await reviewContext(store, owner, [...pending.keys()]);
  const groups = groupExchanges(context, (row) => pending.has(row.key) && Date.parse(row.occurredAt) > enabledAt);
  return groups.map((group) => ({
    ...group, eligible: group.members.filter((row) => row.key > group.archived && substantive(row)),
  }));
}

export async function countWaitingReviews(store: Store, owner: string, enabledAt: number) {
  const keys = pendingReviewKeys(store, owner, enabledAt);
  const groups = await reviewExchanges(store, owner, keys, enabledAt);
  return groups.reduce((count, group) => count + (group.quiet ? 0 : group.eligible.length), 0);
}
