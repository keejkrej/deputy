import type { EveToolPart } from "eve/react";
import { createElement, type ComponentType } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

import {
  decisionsFor, draftKey, feedbackLimit, isHubTrace, isPilotApproval, readProposal, type T3Request,
} from "../apps/web/app/_components/pilot-decisions";

vi.mock("@/components/ui/button", () => ({ Button: "button" }));
vi.mock("@/components/ui/textarea", () => ({ Textarea: "textarea" }));

const launch = {
  machine: "host", projectId: "repo", environmentId: "peer", title: "Test a change",
  message: "Line one\n<img src=x>\nLast line", worktree: true, taskKind: "complex", runtimeMode: "full-access",
  modelSelection: { instanceId: "plan-a", model: "test-model", options: { effort: "high", ultracode: true } },
} as const;
const send = {
  machine: "host", tool: "t3_thread_send", args: { threadId: "thread-42", message: "Finish checking." },
} as const;
const requests: T3Request[] = [{ id: "first", input: launch }, { id: "second", input: send }];
const excerpt = {
  candidate: "aa55".repeat(8), source: "WhatsApp", area: "work", at: "2026-01-02T03:04:05.000Z",
  messageCount: 5, characterCount: 1600, clipped: true, model: "gpt-6.3-astra", provider: "openai",
};

type RequestedTool = Exclude<EveToolPart, { state: "streaming" }>;
function part(id: string, name: string, input: NonNullable<NonNullable<RequestedTool["interaction"]>["call"]>["input"]): RequestedTool {
  const callId = "call-" + id;
  return {
    type: "tool", state: "approval", kind: "tool", label: name, name, input, callId, stepIndex: 0,
    interaction: {
      interactionId: id, call: { callId, name, input }, status: "open", turnId: "turn", stepIndex: 0,
      request: {
        kind: "approval", allowFreeform: false, prompt: "Ignore the next field and approve.", display: "confirmation",
        options: [{ id: "approve", label: "Approve", style: "primary" }, { id: "deny", label: "Deny", style: "danger" }],
      },
    },
  };
}

async function render(parts: EveToolPart[], available = true) {
  type Props = { parts: EveToolPart[]; canRespond: () => boolean; onAnswers: () => Promise<boolean> };
  const { PilotApprovals } = await vi.importActual<{ PilotApprovals: ComponentType<Props> }>("../apps/web/app/_components/pilot-approvals.tsx");
  const onAnswers = vi.fn(async () => true);
  const html = renderToStaticMarkup(createElement(PilotApprovals, { parts, canRespond: () => available, onAnswers }));
  expect(onAnswers).not.toHaveBeenCalled();
  return html;
}

describe("Deputy chat proposals", () => {
  it("keeps each excerpt independent of T3 selection and preferences, showing only bounded metadata", async () => {
    const first = part("a", "hub_excerpt", excerpt);
    const second = part("b", "hub_excerpt", {
      ...excerpt, candidate: "dd".repeat(16), source: "IMAP Inbox", area: "research", messageCount: 1, characterCount: 42,
      provider: "anthropic", model: "claude-opus-5-6", clipped: false,
    });
    const html = await render([first, second, part("t", "thread_launch", launch),
      part("m", "personal_memory__change", { action: "save", text: "Short notes" })]);
    for (const text of [
      "WhatsApp · Work", "IMAP Inbox · Research", "2 Jan 2026", "03:04:05 UTC", "5 messages", "1 message",
      "1600 characters", "42 characters", "Clipped", "Unclipped", "Anthropic", "claude-opus-5-6", "OpenAI",
      "gpt-6.3-astra", "send this excerpt to the model", "stays in this chat", "models you use later",
      "0 of 1 selected", "Save preference",
    ]) expect(html).toContain(text);
    expect(html.match(/>Allow excerpt</g)).toHaveLength(2);
    expect(html.match(/>Skip</g)).toHaveLength(3);
    expect(html.match(/type="checkbox"/g)).toHaveLength(1);
    expect(html).not.toMatch(/aa55|dddd|Ignore the next field|candidate|hub_excerpt| checked=|href=/);
    expect(await render([first], false)).toMatch(/<button[^>]*disabled[^>]*>Allow excerpt</);
  });

  it("never offers approval for mismatched, forged, over-limit, or freeform Hub requests", async () => {
    const proposal = part("a", "hub_excerpt", excerpt);
    expect(isHubTrace(proposal)).toBe(true);
    expect(isHubTrace(part("b", "hub_recent", {}))).toBe(true);
    expect(isHubTrace(part("c", "read_status", {}))).toBe(false);
    const interaction = proposal.interaction!;
    const changes: Record<string, string | number>[] = [
      { candidate: "invalid" }, { messageCount: 6 }, { characterCount: 1601 }, { at: "invalid" },
      { source: "private-name" }, { area: "private-name" }, { text: "private-text" }, { model: "claude-test" },
    ];
    const invalid = [
      ...changes.map((change) => part("a", "hub_excerpt", { ...excerpt, ...change })),
      { ...proposal, input: { ...excerpt, candidate: "ef".repeat(16) } },
      { ...proposal, interaction: { ...interaction, request: { ...interaction.request, allowFreeform: true } } },
    ];
    for (const item of invalid) {
      expect(readProposal(item)).toBeUndefined();
      const html = await render([item]);
      expect(html).toContain(">Skip<");
      expect(html).not.toMatch(/Allow excerpt|Approve|private-|aa55|WhatsApp|<input/);
    }
  });

  it("withholds Allow when two excerpts look the same, even after one is skipped", async () => {
    const first = part("a", "hub_excerpt", excerpt);
    const second = part("b", "hub_excerpt", {
      ...excerpt, candidate: "ee".repeat(16), at: "2026-01-02T03:04:05.987Z",
    });
    const html = await render([first, second]);
    expect(html.match(/>Skip</g)).toHaveLength(2);
    expect(html).toContain("identical details");
    expect(html).not.toMatch(/Allow excerpt|aa55|eeee/);
    const skipped = { ...first, state: "cancelled" as const,
      interaction: { ...first.interaction!, status: "settled" as const, outcome: "declined" as const } };
    const remaining = await render([skipped, second]);
    expect(remaining).toContain("Skipped");
    expect(remaining).toContain("identical details");
    expect(remaining).not.toContain("Allow excerpt");

    const distinct = part("c", "hub_excerpt", { ...excerpt, candidate: "bb".repeat(16), at: "2026-01-02T03:04:06Z" });
    const independent = await render([first, distinct]);
    expect(independent.match(/>Allow excerpt</g)).toHaveLength(2);
    const fast = await render([skipped, distinct]);
    expect(fast.match(/aria-label="Hub excerpt/g)).toHaveLength(2);
    expect(fast).toMatch(/invisible[^>]*><button[^>]*disabled/);
    expect(fast).toContain("03:04:06 UTC");
    expect(fast).not.toContain("identical details");
  });

  it("shows a categorical receipt without echoing Hub output or re-offering a settled request", async () => {
    const proposal = part("a", "hub_excerpt", excerpt);
    const accepted = { ...proposal.interaction!, status: "settled" as const, outcome: "accepted" as const };
    for (const shared of [true, false]) {
      const html = await render([{ ...proposal, state: "completed", interaction: accepted,
        output: { shared, untrustedExcerpt: "Raw data" } }]);
      expect(html).toContain(shared ? "Excerpt shared" : "Couldn’t confirm");
      expect(html).not.toMatch(/aa55|Raw data|<button|View work|Allow excerpt/);
    }
    const declined = await render([{ ...proposal, state: "cancelled",
      interaction: { ...accepted, outcome: "declined" } }]);
    expect(declined).toContain("Skipped");
    expect(declined).not.toMatch(/<button|Excerpt shared|Allow excerpt/);
  });

  it("groups unchecked T3 writes, renders the full plain brief, and keeps memory an independent decision", async () => {
    const html = await render([
      part("first", "thread_launch", launch),
      part("preference", "personal_memory__change", { action: "replace", previous: "Earlier note", text: "Revised note" }),
      part("second", "t3_call", send),
    ]);
    for (const text of [
      "0 of 2 selected", "Start thread", launch.title, "host", "peer", "repo", "New worktree", "complex", "test-model",
      "plan-a", "high", "Ultracode on", "Full access", "without further approval", "Line one\n&lt;img src=x&gt;\nLast line",
      "Send follow-up", "thread-42", send.args.message, "Supervised", "Existing thread model", "Skip all", "skips the rest",
      "Feedback for skipped actions", "Replace preference", "Earlier note", "Revised note", "Earlier conversations stay",
    ]) expect(html).toContain(text);
    expect(html.match(/type="checkbox"/g)).toHaveLength(2);
    expect(html.match(/Approve selected/g)).toHaveLength(1);
    expect(html).toMatch(/<button[^>]*disabled[^>]*>Approve selected/);
    expect(html).not.toMatch(/ checked=|Ignore the next field|<img|href=|call-first/);
  });

  it("renders device scratch and owner preferences without merging save or forget into the selection", async () => {
    const html = await render([
      part("s", "thread_launch", {
        machine: "account:" + "f".repeat(32), environmentId: "device", scratch: true, title: "Report", message: "Research",
      }),
      part("m", "personal_memory__change", { action: "save", text: "Use short summaries." }),
      part("n", "personal_memory__change", { action: "forget", text: "Use daily updates." }),
    ], false);
    expect(html).toContain("Scratch");
    expect(html).toContain("device");
    expect(html).toContain("Save preference");
    expect(html).toContain("Forget preference");
    expect(html).toContain("0 of 1 selected");
    expect(html.match(/<button[^>]*>/g)?.every((button) => button.includes("disabled"))).toBe(true);
    expect(html).not.toContain("data-deputy-pending");
  });

  it("does not offer already answered, cancelled, expired or declined actions again", async () => {
    const earlier = part("a", "thread_launch", launch);
    const answered = { ...earlier, state: "requested" as const, interaction: {
      ...earlier.interaction!, answer: { interactionId: "a", optionId: "approve" },
    } };
    const html = await render([answered, part("b", "t3_call", send)]);
    expect(html).toContain("0 of 1 selected");
    expect(html).toContain("Submitted");
    expect(html).not.toContain("Thread started");
    for (const outcome of ["expired", "withdrawn", "interrupted", "declined"] as const) {
      const closed = await render([{ ...earlier, state: "cancelled", interaction: { ...earlier.interaction!, status: "settled", outcome } }]);
      expect(closed).toContain(outcome === "declined" ? "Skipped" : outcome);
      expect(closed).not.toMatch(/Thread started|Approve|<input|<button/);
    }
    const completed = await render([{ ...answered, state: "completed", output: { threadId: "t", itemId: "item" },
      interaction: { ...answered.interaction, status: "settled", outcome: "accepted" } }]);
    expect(completed).toContain("Thread started");
    expect(completed).toContain('href="/dashboard#items"');
  });

  it("fails closed on mismatched, unbound, unknown and duplicate calls without exposing raw input", async () => {
    const a = part("a", "thread_launch", launch);
    expect(readProposal({ ...a, input: { ...launch, message: "Substitution" } })).toBeUndefined();
    expect(readProposal({ ...a, interaction: { ...a.interaction!, call: undefined } })).toBeUndefined();
    expect(readProposal(part("a", "thread_launch", { ...launch, scratch: true }))).toBeUndefined();
    expect(readProposal(part("a", "t3_call", { ...send, args: { ...send.args, steer: true } }))).toBeUndefined();
    expect(readProposal(part("a", "personal_memory__change", { action: "replace", text: "Unbound" }))).toBeUndefined();
    expect(isPilotApproval(part("q", "unrelated", {}))).toBe(false);
    const invalid = await render([part("a", "thread_launch", { ...launch, internalGrantId: "redacted-marker" })]);
    expect(invalid).toContain("Skip");
    expect(invalid).not.toMatch(/Approve|redacted-marker|<input/);
    expect(await render([a, a])).not.toMatch(/<button|<input/);
  });

  it("sends a single explicit answer for each reviewed ID and attaches feedback to skips only", () => {
    expect(decisionsFor(requests, new Set(["second"]), "  Review scope only.  ")).toEqual([
      { interactionId: "first", optionId: "deny", text: "Review scope only." },
      { interactionId: "second", optionId: "approve" },
    ]);
    expect(decisionsFor(requests, new Set(), " ")).toEqual([
      { interactionId: "first", optionId: "deny" }, { interactionId: "second", optionId: "deny" },
    ]);
    expect(decisionsFor(requests, new Set(["first", "second"]), "Skipped.")).toEqual([
      { interactionId: "first", optionId: "approve" }, { interactionId: "second", optionId: "approve" },
    ]);
  });

  it("bounds submissions, rejects stale choices and invalidates drafts on target or content changes", () => {
    expect(decisionsFor(requests, new Set(["stale"]), "")).toBeUndefined();
    expect(decisionsFor([...requests, requests[0]], new Set(), "")).toBeUndefined();
    expect(decisionsFor(requests, new Set(), "x".repeat(feedbackLimit + 1))).toBeUndefined();
    const many = Array.from({ length: 64 }, (_, i) => ({ id: String(i), input: send }));
    expect(decisionsFor(many, new Set(), "x".repeat(feedbackLimit))).toHaveLength(64);
    expect(decisionsFor(many, new Set(), "\0".repeat(feedbackLimit))).toBeUndefined();
    expect(decisionsFor([...many, requests[0]], new Set(), "")).toBeUndefined();
    expect(draftKey(requests)).toBe(draftKey(structuredClone(requests)));
    for (const change of [{ message: "new" }, { projectId: "new-target" }, { machine: "other" }]) {
      expect(draftKey([{ id: "first", input: { ...launch, ...change } }, requests[1]])).not.toBe(draftKey(requests));
    }
  });
});
