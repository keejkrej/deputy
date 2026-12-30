"use client";

import type { EveToolPart } from "eve/react";
import { useId, useState, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import {
  accessLabel, decisionsFor, draftKey, excerptKey, excerptSource, feedbackLimit, modelRoute, preferenceLabels, proposalResult, readProposal,
  type Decision, type HubExcerpt, type PreferenceChange, type T3Request,
} from "./pilot-decisions";

type Write = T3Request["input"];
type Controls = {
  canRespond: (id: string) => boolean;
  onAnswers: (answers: readonly Decision[]) => Promise<boolean>;
};

const panel = "min-w-0 scroll-mt-20 rounded-xl border bg-card text-sm [overflow-wrap:anywhere]";
const muted = "text-foreground/65";
const action = "h-auto min-h-11 whitespace-normal px-3";
function Details({ input }: { input: Write }) {
  const followUp = "args" in input;
  const { message, runtimeMode = "approval-required" } = followUp ? input.args : input;
  return (
    <div className="space-y-2 pb-3">
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-[13px] leading-5">
        <dt className={muted}>Host</dt>
        <dd>{input.machine}{input.environmentId && " · " + input.environmentId}</dd>
        {!followUp && <>
          <dt className={muted}>Project</dt>
          <dd>{input.scratch ? "Scratch" : <>{input.projectId} · {input.worktree ? "New worktree from default branch" : "Project workspace setting"}</>}</dd>
          {input.itemId && <><dt className={muted}>Work item</dt><dd>{input.itemId}</dd></>}
        </>}
        {followUp && input.args.clientRequestId && <>
          <dt className={muted}>Request</dt><dd>{input.args.clientRequestId}</dd>
        </>}
        <dt className={muted}>Model</dt><dd>{modelRoute(input)}</dd>
        <dt className={muted}>Access</dt>
        <dd className={runtimeMode === "approval-required" ? undefined : "font-medium text-amber-800 dark:text-amber-300"}>{accessLabel(runtimeMode)}</dd>
      </dl>
      <p className="whitespace-pre-wrap rounded-lg bg-muted px-3 py-2 leading-6" dir="auto">{message}</p>
    </div>
  );
}

function T3Approvals({ requests, ready, canRespond, onAnswers }: Controls & {
  requests: T3Request[]; ready: Set<string>;
}) {
  const [selected, setSelected] = useState<Set<string>>(() => new Set());
  const [feedback, setFeedback] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const pending = requests.filter(({ id }) => ready.has(id));
  if (!pending.length) return null;
  const choices = new Set([...selected].filter((id) => ready.has(id)));
  const disabled = submitting || pending.some(({ id }) => !canRespond(id));
  const all = choices.size === pending.length;
  const approve = decisionsFor(pending, choices, all ? "" : feedback);
  const skip = decisionsFor(pending, new Set(), feedback);
  async function submit(answers?: Decision[]) {
    if (disabled || !answers) return;
    setSubmitting(true);
    // Admission isn't approval. The parent locks these IDs through delivery
    // settlement. Keep the draft until the reviewed request actually changes.
    await onAnswers(answers);
    setSubmitting(false);
  }

  return (
    <section aria-label="Proposed T3 actions" className={panel} data-deputy-pending={disabled ? undefined : ""} tabIndex={-1}>
      <div className="flex flex-wrap items-center justify-between gap-1 border-b px-3 py-2.5 sm:px-4">
        <h3 className="font-semibold">T3 Code</h3>
        <span aria-live="polite" className="text-xs tabular-nums text-foreground/70">
          {choices.size} of {pending.length} selected
        </span>
      </div>
      <ul className="divide-y">
        {pending.map(({ id, input }) => (
          <li key={id} className="px-3 has-checked:bg-accent/40 sm:px-4">
            <label className="flex min-h-12 cursor-pointer items-center gap-2.5 py-2 font-medium">
              <input
                autoComplete="off" checked={choices.has(id)}
                className="size-5 shrink-0 accent-foreground focus-visible:outline-2 focus-visible:outline-offset-2"
                disabled={disabled}
                onChange={(event) => {
                  const next = new Set(choices);
                  if (event.currentTarget.checked) next.add(id);
                  else next.delete(id);
                  setSelected(next);
                }}
                type="checkbox"
              />
              <span className="min-w-0">
                {"args" in input ? <>Send follow-up · Thread {input.args.threadId}</> :
                  <>Start thread · <bdi className="whitespace-pre-wrap">{input.title}</bdi></>}
              </span>
            </label>
            <Details input={input} />
          </li>
        ))}
      </ul>
      <div className="space-y-2.5 border-t p-3 sm:p-4">
        <p className="text-[13px] leading-5 text-foreground/75">
          Approving sends the selected actions and skips the rest.
        </p>
        <Textarea
          aria-label="Feedback for skipped actions" autoComplete="off" className="min-h-11 max-h-[25dvh] resize-none"
          disabled={disabled} maxLength={feedbackLimit} onChange={(event) => setFeedback(event.currentTarget.value)}
          placeholder="Feedback on skips (optional)" rows={1} value={feedback}
        />
        {all && feedback.trim() && <p className={muted}>Feedback goes to Deputy only if you skip actions.</p>}
        {(!approve || !skip) && <p role="alert">This response is too large or out of date. Shorten the feedback or reload the chat.</p>}
        <div className="flex flex-wrap justify-end gap-2">
          <Button className={action} disabled={disabled || !skip} onClick={() => void submit(skip)} type="button" variant="outline">Skip all</Button>
          <Button className={action} disabled={disabled || !choices.size || !approve} onClick={() => void submit(approve)} type="button">
            {submitting ? "Sending…" : "Approve selected"}
          </Button>
        </div>
      </div>
    </section>
  );
}

function ExcerptDetails({ input, description }: { input: HubExcerpt; description: string }) {
  const date = new Date(input.at).toLocaleString("en-GB", {
    day: "numeric", month: "short", year: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit", timeZone: "UTC",
  });
  return <>
    <h3 className="font-semibold">Allow one Hub excerpt?</h3>
    <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-[13px] leading-5" id={description}>
      <dt className={muted}>Source</dt><dd>{excerptSource(input)}</dd>
      <dt className={muted}>Date</dt><dd><time dateTime={input.at}>{date} UTC</time></dd>
      <dt className={muted}>Size</dt>
      <dd>
        {input.messageCount === 1 ? "1 message" : input.messageCount + " messages"} ·{" "}
        {input.characterCount === 1 ? "1 character" : input.characterCount + " characters"}
        {input.clipped ? " · Clipped" : " · Unclipped"}
      </dd>
      <dt className={muted}>Model</dt><dd>{input.provider === "openai" ? "OpenAI" : "Anthropic"} · {input.model}</dd>
    </dl>
    <p className="text-[13px] leading-5 text-foreground/75">
      Deputy will send this excerpt to the model above. It stays in this chat and may be sent to models you use later.
    </p>
  </>;
}

function SingleApproval({ id, input, ambiguous, receipt, canRespond, onAnswers }: Controls & {
  id: string; input?: PreferenceChange | HubExcerpt; ambiguous?: boolean; receipt?: string;
}) {
  const description = useId();
  const excerpt = input && "candidate" in input;
  const [busy, setBusy] = useState(false);
  const disabled = !!receipt || busy || !canRespond(id);
  async function respond(optionId: Decision["optionId"]) {
    if (disabled || (optionId === "approve" && (!input || ambiguous))) return;
    setBusy(true);
    await onAnswers([{ interactionId: id, optionId }]);
    setBusy(false);
  }
  return (
    <section aria-label={excerpt ? "Hub excerpt · " + excerptSource(input) : undefined}
      className={panel + " space-y-3 p-3 sm:p-4"} data-deputy-pending={disabled ? undefined : ""} tabIndex={-1}>
      {excerpt ? <ExcerptDetails input={input} description={description} /> : input ? <>
        <h3 className="font-semibold">{preferenceLabels[input.action]}</h3>
        {input.previous && <div><p className={muted}>Current</p><p className="whitespace-pre-wrap" dir="auto">{input.previous}</p></div>}
        <div>
          {input.previous && <p className={muted}>Proposed</p>}
          <p className="whitespace-pre-wrap" dir="auto">{input.text}</p>
        </div>
        <p className="text-[13px] text-foreground/70">Saved only in Deputy. Earlier conversations stay in your chat history.</p>
      </> : <p>Deputy couldn’t verify this proposal. Skip it and ask for a new one.</p>}
      {ambiguous && <p>These excerpts have identical details. Skip them and ask for one exchange at a time.</p>}
      <div className="relative">
        <div className={"flex flex-wrap justify-end gap-2" + (receipt ? " invisible" : "")}>
          <Button aria-describedby={excerpt ? description : undefined} className={action}
            disabled={disabled} onClick={() => void respond("deny")} type="button" variant="outline">Skip</Button>
          {input && !ambiguous && <Button aria-describedby={excerpt ? description : undefined} className={action}
            disabled={disabled} onClick={() => void respond("approve")} type="button"
            variant={!excerpt && input.action === "forget" ? "destructive" : "default"}>
            {excerpt ? "Allow excerpt" : preferenceLabels[input.action]}
          </Button>}
        </div>
        {receipt && <p className="absolute inset-0 flex items-center justify-end text-right text-[13px]" role="status">{receipt}</p>}
      </div>
    </section>
  );
}

export function PilotApprovals({ parts, ...controls }: Controls & { parts: EveToolPart[] }) {
  const requests: T3Request[] = [];
  const ready = new Set<string>();
  const other: ReactNode[] = [];
  let showWork = false;
  const ids = parts.map((part) => part.interaction!.interactionId);
  if (new Set(ids).size !== ids.length) return <p role="alert">Duplicate requests. Reload the chat before deciding.</p>;
  // Count already answered siblings too. Skipping one matching request must
  // never turn a second, indistinguishable request into an approvable one.
  const counts = new Map<string, number>();
  const proposals = parts.map((part) => {
    const input = readProposal(part);
    if (input && "candidate" in input) {
      const signature = excerptKey(input);
      counts.set(signature, (counts.get(signature) ?? 0) + 1);
    }
    return { part, input };
  });
  const pendingSibling = parts.some((part) =>
    part.state === "approval" && part.interaction!.status === "open" && !part.interaction!.answer);
  for (const { part, input } of proposals) {
    const { interactionId: id, status, answer, outcome, request } = part.interaction!;
    const open = status === "open" && (part.state === "approval" || (part.state === "requested" && answer));
    const work = input && "machine" in input;
    const ambiguous = !!input && "candidate" in input && counts.get(excerptKey(input))! > 1;
    if (open && work) requests.push({ id, input });
    if (open && !answer && request.options?.some((option) => option.id === "deny")) {
      if (!work) other.push(<SingleApproval {...controls} ambiguous={ambiguous} id={id} input={input} key={id} />);
      else ready.add(id);
      continue;
    }
    // Keep an answered excerpt's footprint until the rest are answered. A
    // second tap must never land on a different excerpt after a fast receipt.
    if (pendingSibling && part.name === "hub_excerpt" && !work) {
      other.push(<SingleApproval {...controls} ambiguous={ambiguous} id={id} input={input} key={id} receipt={proposalResult(part)} />);
      continue;
    }
    const label = !input ? "Proposal" : "candidate" in input ? excerptSource(input) : "action" in input ? preferenceLabels[input.action] :
      "args" in input ? "Thread " + input.args.threadId : input.title;
    if (work && outcome === "accepted") showWork = true;
    other.push(<p className="text-sm text-foreground/70 [overflow-wrap:anywhere]" key={id}>
      <span className="font-medium text-foreground">{proposalResult(part)}</span> · <bdi>{label}</bdi>
    </p>);
  }
  return <>
    {requests.length > 0 && <T3Approvals {...controls} requests={requests} ready={ready} key={draftKey(requests)} />}
    {other}
    {showWork && <a className="inline-flex min-h-11 w-fit items-center font-medium underline underline-offset-4" href="/dashboard#items">View work</a>}
  </>;
}
