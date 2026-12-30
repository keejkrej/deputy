// Only an opaque ID and a fixed intent cross into chat. The owner edits and sends the draft.
export function feedbackDraft(hash: string) {
  const match = /^#feedback-(propose|check)-(itm_[0-9a-f]{16})$/.exec(hash);
  if (!match) return;
  return match[1] === "propose"
    ? `Prepare a T3 Code task for Deputy feedback ${match[2]} and show me the approval request.`
    : `Check Deputy feedback ${match[2]} and verify the result.`;
}
