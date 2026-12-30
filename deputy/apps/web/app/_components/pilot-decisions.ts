import type { EveMessagePart, EveToolPart } from "eve/react";
import { z } from "zod";
import { hubExcerptInput } from "../../../../agent/lib/hub-excerpt-input";
import { launchInput, sendInput, type WriteInput } from "../../../../agent/lib/t3/action-input";

const preference = z.string().min(1).max(300).refine((value) =>
  value === value.trim() && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value));
const preferenceChange = z.strictObject({
  action: z.enum(["save", "replace", "forget"]), text: preference, previous: preference.optional(),
}).refine(({ action, previous }) => (action === "replace") === (previous !== undefined));

export type PreferenceChange = z.infer<typeof preferenceChange>;
export type HubExcerpt = z.infer<typeof hubExcerptInput>;
export type ExcerptRequest = { readonly id: string; readonly input: Omit<HubExcerpt, "candidate"> };
type Proposal = WriteInput | PreferenceChange | HubExcerpt;
export type Decision = {
  readonly interactionId: string;
  readonly optionId: "approve" | "deny";
  readonly text?: string;
};
export type T3Request = { readonly id: string; readonly input: WriteInput };

export function isPilotApproval(part: EveMessagePart): part is EveToolPart {
  return part.type === "tool" && part.interaction?.request.kind === "approval" &&
    (part.name === "thread_launch" || part.name === "t3_call" || part.name === "personal_memory__change" ||
      part.name === "hub_excerpt" || part.interaction.call?.name === "hub_excerpt");
}

// Hub discovery contains opaque candidate handles. The excerpt result contains
// private text. Neither belongs in a raw tool trace, even during streaming.
export function isHubTrace(part: EveMessagePart) {
  const hub = (name?: string) => name === "hub_recent" || name === "hub_excerpt";
  return part.type === "tool" ? hub(part.name) || hub(part.interaction?.call?.name) :
    part.type === "interaction" && hub(part.call?.name);
}

// Only the complete, validated tool input may describe a proposal. Neither the
// model's prose, streaming JSON nor a suggested default is an authorization.
export function readProposal(part: EveToolPart): Proposal | undefined {
  const request = part.interaction;
  if (!isPilotApproval(part) || !part.callId || !request?.interactionId || !request.call ||
    request.call.callId !== part.callId || request.call.name !== part.name ||
    part.parentCallId !== undefined ||
    !request.request.options?.some(({ id }) => id === "approve") ||
    !request.request.options.some(({ id }) => id === "deny")) return;
  if (part.name === "hub_excerpt" &&
    (request.request.options.length !== 2 || request.request.allowFreeform || request.request.signIn)) return;
  const schema = part.name === "thread_launch" ? launchInput :
    part.name === "t3_call" ? sendInput : part.name === "hub_excerpt" ? hubExcerptInput : preferenceChange;
  // Keep the browser's CSP and Hermes free of generated functions.
  const input = schema.safeParse(part.input, { jitless: true });
  if (!input.success) return;
  const bound = schema.safeParse(request.call.input, { jitless: true });
  if (bound.success && JSON.stringify(bound.data) === JSON.stringify(input.data)) return input.data;
}

// Keep IDs and the exact reviewed content together across streaming renders.
// This key is only used in React, never a URL, DOM attribute or storage key.
export function draftKey(requests: readonly T3Request[]) {
  return JSON.stringify(requests);
}

export const feedbackLimit = 200;

export function decisionsFor(
  requests: readonly T3Request[], selected: ReadonlySet<string>, feedback: string,
): Decision[] | undefined {
  const ids = new Set(requests.map(({ id }) => id));
  const note = feedback.trim();
  if (!ids.size || ids.size > 64 || ids.has("") || ids.size !== requests.length ||
    [...selected].some((id) => !ids.has(id)) || note.length > feedbackLimit) return;
  const answers: Decision[] = requests.map(({ id }) => selected.has(id)
    ? { interactionId: id, optionId: "approve" }
    : { interactionId: id, optionId: "deny", ...(note && { text: note }) });
  // Leave room for the Eve request envelope in the 64 KiB owner route.
  if (new TextEncoder().encode(JSON.stringify(answers)).length <= 60 * 1024) return answers;
}

export const preferenceLabels = { save: "Save preference", replace: "Replace preference", forget: "Forget preference" };

export function excerptSource({ source, area }: ExcerptRequest["input"]) {
  const name = { work: "Work", research: "Research", projects: "Projects", personal: "Personal" }[area];
  return source + " · " + name;
}

// Compare exactly the details shown by both clients. Opaque handles and
// sub-second differences cannot help a person distinguish two requests.
export function excerptKey(input: ExcerptRequest["input"]) {
  const { source, area, at, messageCount, characterCount, clipped, provider, model } = input;
  return JSON.stringify([source, area, Math.floor(Date.parse(at) / 1000), messageCount, characterCount, clipped, provider, model]);
}

export function modelRoute(input: WriteInput) {
  if ("args" in input) return "Existing thread model";
  const { taskKind = "normal", modelSelection, runtimeMode } = input;
  const { effort, reasoningEffort, ultracode } = modelSelection?.options ?? {};
  const level = taskKind === "routine" ? "Low" : taskKind === "normal" ? "High" : "Persistent on Astra or High on Opus";
  const model = modelSelection ? modelSelection.model + " on " + modelSelection.instanceId :
    input.scratch ? "Automatic" : "Project model or automatic";
  const ultra = ultracode !== undefined ? "Ultracode " + (ultracode ? "on" : "off") :
    taskKind === "complex" && runtimeMode === "full-access" ? "Opus may use Ultracode" : undefined;
  return [model, taskKind, effort, reasoningEffort, !effort && !reasoningEffort && level + " preferred", ultra]
    .filter(Boolean).join(" · ");
}

export function accessLabel(runtimeMode: z.infer<typeof launchInput>["runtimeMode"] = "approval-required") {
  return {
    "approval-required": "Supervised. Approve commands and edits in T3.",
    "auto-accept-edits": "Auto-accept edits. Changes need no further approval.",
    auto: "Auto. T3 decides which actions need approval.",
    "full-access": "Full access. Commands and edits can run without further approval.",
  }[runtimeMode];
}

export function proposalResult(part: EveToolPart) {
  const request = part.interaction!;
  if (request.status === "open" && request.answer) return "Submitted · waiting for remaining decisions";
  if (request.outcome === "declined") return "Skipped";
  if (request.outcome !== "accepted") return request.outcome ? "Request " + request.outcome : "Unavailable";
  if (part.state === "failed" || part.state === "cancelled" || part.state === "rejected") return "Couldn’t confirm";
  if (part.state !== "completed") return "Approved · waiting for confirmation";
  const output = part.output;
  if (!output || typeof output !== "object") return "Couldn’t confirm";
  if (part.name === "hub_excerpt") return "shared" in output && output.shared === true ? "Excerpt shared" : "Couldn’t confirm";
  if (part.name === "personal_memory__change") return "applied" in output ? "Updated" : "Couldn’t confirm";
  if (part.name === "thread_launch") return "threadId" in output ? "Thread started" : "Couldn’t confirm";
  return "isError" in output && output.isError === false ? "Follow-up sent" : "Couldn’t confirm";
}
