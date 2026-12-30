"use client";

import { ArrowUpRight, Cloud, Code2, GitPullRequest, ListChecks, MessageCircle, Plus, ScanSearch, Search, Sparkles } from "lucide-react";
import { useEffect, useRef, useState, useSyncExternalStore, type FormEvent } from "react";
import useSWR, { useSWRConfig } from "swr";
import type { FactoryItem } from "../../../../agent/lib/factory";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { expireIfUnauthorized } from "../../lib/owner-client";
import { time } from "./time";

type Snapshot = { items: FactoryItem[]; enabled: boolean; older?: string; dispatch?: "active" | "paused" | "triage" };
type Run = NonNullable<FactoryItem["cloud"]>;
const latest = "/api/feedback/status";

const stages = {
  open: "Open", proposed: "Proposed", working: "In progress", attention: "Needs your input",
  review: "Ready for review", done: "Done", dismissed: "Dismissed",
};
const cloudStages = {
  queued: "Queued for triage", triage: "Triaging", ready: "Waiting for GitHub runner", coding: "Coding",
  testing: "Testing", review: "Independent review", publishing: "Awaiting draft confirmation", draft: "Draft PR",
  attention: "Needs your input", t3: "T3 Code",
};
const roles = { Deputy: Sparkles, Triage: Search, Coder: Code2, Tests: ListChecks, Reviewer: ScanSearch, Publisher: GitPullRequest };

async function submitFeedback(body: object): Promise<{ status: number; canQueue?: boolean }> {
  try {
    const response = await fetch("/api/feedback", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), redirect: "error",
    });
    if (expireIfUnauthorized(response)) return { status: 403 };
    if (response.status === 200) {
      const result = await response.json();
      if (result.status !== "unqueued") return { status: 503 };
      return { status: 200, canQueue: result.canQueue === true };
    }
    return { status: response.status };
  } catch {
    return { status: 503 };
  }
}

function FeedbackForm({ enabled, onSaved, refresh }: {
  enabled: boolean; onSaved: (notice: string) => void; refresh: () => void;
}) {
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState<number>();
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (saving) return;
    const form = event.currentTarget;
    const data = new FormData(form);
    const submitter = (event.nativeEvent as SubmitEvent).submitter;
    const cloud = enabled && submitter?.getAttribute("value") === "cloud";
    setSaving(true);
    setStatus(undefined);
    const { status, canQueue } = await submitFeedback({
      title: data.get("title"), details: data.get("details"), ...(cloud && { submitToCloud: true }),
    });
    setSaving(false);
    if (status === 204 || status === 200) {
      form.reset();
      if (status === 200) onSaved(canQueue
        ? "Already on your board. Queue cloud work from the existing report."
        : "Already on your board. No new work was queued. Check the existing report for updates.");
      else onSaved(cloud ? "Queued for cloud triage." : "Saved to your board.");
    } else {
      setStatus(status);
      if (status === 412) refresh();
    }
  }
  return (
    <form method="post" onSubmit={submit} onChange={() => setStatus(undefined)} autoComplete="off">
      <fieldset disabled={saving} className="space-y-3">
        <legend className="mb-2 text-base font-semibold">What could Deputy do better?</legend>
        <label className="block space-y-1">
          <span className="font-medium">Title</span>
          <Input name="title" placeholder="Summarize the problem" maxLength={160} required />
        </label>
        <label className="block space-y-1">
          <span className="font-medium">Details</span>
          <Textarea name="details" placeholder="What happened? What would you like instead?" maxLength={2000}
            className="min-h-24 max-h-60" required />
        </label>
        <p className="text-xs text-foreground/70">
          {enabled && <strong>Proposed code and draft PRs will be public. </strong>}
          Leave out secrets, links, contact information and private messages.
        </p>
        <div className="flex flex-wrap items-center gap-3">
          <Button type="submit" value="save" variant={enabled ? "secondary" : "default"}>
            {saving ? "Saving…" : enabled ? "Save only" : "Save feedback"}
          </Button>
          {enabled && <Button type="submit" value="cloud">Submit to cloud</Button>}
          {status && <span role="alert" className="text-destructive">
            {status === 403 ? "Sign in again to save feedback."
              : status === 412 ? "Cloud work was turned off. Your draft is still here. Choose Save feedback to keep it on the board."
              : status === 409 ? "This feedback is already closed. Describe what changed to open a new item."
              : status === 400 ? "Check both fields and remove any sensitive details."
              : "Couldn’t confirm the save. Refresh before trying again."}
          </span>}
        </div>
      </fieldset>
    </form>
  );
}

function AgentConversation({ run, expanded }: { run: Run; expanded: boolean }) {
  if (!run.messages.length) return <p className="text-foreground/65">Waiting for the first agent update.</p>;
  return (
    <details open={expanded} className="py-1">
      <summary className="cursor-pointer text-xs font-medium text-foreground/70">Agent conversation ({run.messages.length})</summary>
      <ol aria-label="Agent conversation" aria-live="polite" className="pt-3">
        {run.messages.map(({ role, text, at }, index) => {
          const Icon = roles[role];
          return (
            <li key={at + index} className="relative ml-3 border-l pb-4 pl-5 last:border-transparent last:pb-0">
              <span className="absolute -left-3 top-0 grid size-6 place-items-center rounded-full bg-card text-foreground/75">
                <Icon className="size-4" aria-hidden />
              </span>
              <div className="flex flex-wrap items-baseline gap-x-2">
                <span className="font-medium">{role === "Reviewer" ? "Independent reviewer" : role}</span>
                <time dateTime={at} className="text-xs text-foreground/60">{time(at)}</time>
              </div>
              <p className="whitespace-pre-wrap text-foreground/80" dir="auto">{text}</p>
            </li>
          );
        })}
      </ol>
    </details>
  );
}

function FeedbackRow({ item, enabled, limited, refresh }: {
  item: FactoryItem; enabled: boolean; limited: boolean; refresh: () => void;
}) {
  const { id, title, details, stage, links, createdAt, noteCount, notes, cloud } = item;
  const [queuing, setQueuing] = useState(false);
  const [error, setError] = useState("");
  const count = noteCount ?? notes.length;
  const closed = stage === "done" || stage === "dismissed";
  const label = !closed && cloud && cloud.stage !== "t3" ? cloudStages[cloud.stage] : stages[stage];
  const canQueue = enabled && stage === "open" && (!cloud || cloud.stage === "attention");
  const canPropose = stage === "open" && (!cloud || ["queued", "triage", "ready", "attention", "t3"].includes(cloud.stage));
  const draft = cloud?.draftUrl?.match(/^https:\/\/github\.com\/keejkrej\/deputy\/pull\/([1-9]\d*)$/);
  async function queue() {
    setQueuing(true);
    setError("");
    const { status } = await submitFeedback({ action: "queue", id });
    setQueuing(false);
    if (status !== 204) setError(status === 409 ? "This report can’t be queued right now. Check its status."
      : status === 403 ? "Sign in again to queue this report." : "Couldn’t confirm the request. Check the board before retrying.");
    if (status !== 403) refresh();
  }
  return (
    <li className="space-y-2 py-5">
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
        <h4 className="font-semibold"><bdi>{title}</bdi></h4>
        <span className="rounded-md bg-foreground/5 px-2 py-1 text-xs font-medium">{label}</span>
      </div>
      <time dateTime={createdAt} className="block text-xs text-foreground/65">{time(createdAt)}</time>
      <p className="whitespace-pre-wrap text-foreground/80" dir="auto">{details}</p>
      {count > 0 && <div className="space-y-1 border-l-2 pl-3">
        <p className="text-xs font-medium text-foreground/65">{count === 1 ? "Update" : `Latest of ${count} updates`}</p>
        <p dir="auto">{notes.at(-1)}</p>
      </div>}
      {cloud && <AgentConversation run={cloud} expanded={!closed} />}
      {canQueue && <p className="text-xs text-foreground/70">
        <strong>Cloud changes and draft PRs will be public.</strong> Only run this report if it contains no private details.
      </p>}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2 pt-1 empty:hidden">
        {draft && <Button asChild size="sm">
          <a href={draft[0]} referrerPolicy="no-referrer"><GitPullRequest aria-hidden />View PR #{draft[1]}</a>
        </Button>}
        {links.map((href, i) => <a href={href} key={href} referrerPolicy="no-referrer"
          className="inline-flex items-center gap-1 underline-offset-4 hover:underline">
          T3 thread{links.length > 1 ? " " + (i + 1) : ""}<ArrowUpRight aria-hidden className="size-3.5" />
        </a>)}
        {canQueue && <Button size="sm" variant="secondary" onClick={queue} disabled={queuing}>
          <Cloud aria-hidden />{queuing ? "Queuing…" : limited ? "Queue for cloud" : cloud ? "Retry in cloud" : "Run in cloud"}
        </Button>}
        {!closed && (canPropose || stage !== "open" || draft) && <Button asChild size="sm" variant="ghost">
          <a href={`/#feedback-${canPropose ? "propose" : "check"}-${id}`}>
            <MessageCircle aria-hidden />{canPropose ? "Ask T3 in chat" : "Check in chat"}
          </a>
        </Button>}
      </div>
      {error && <p role="alert" className="text-destructive">{error}</p>}
    </li>
  );
}

function watchPane(update: () => void) {
  window.addEventListener("hashchange", update);
  return () => window.removeEventListener("hashchange", update);
}

async function readFeedback(url: string): Promise<Snapshot> {
  const response = await fetch(url, { cache: "no-store", redirect: "error", signal: AbortSignal.timeout(15_000) });
  if (!response.ok) throw new Error(expireIfUnauthorized(response) ? "auth" : "unavailable");
  return response.json();
}

export function Feedback(initial: Snapshot) {
  // Dashboard panes stay mounted to keep their drafts. Only revalidate the visible page.
  const active = useSyncExternalStore(watchPane, () => location.hash === "#feedback", () => false);
  const [cursors, setCursors] = useState<string[]>([]);
  const before = cursors.at(-1);
  const url = latest + (before ? "?before=" + encodeURIComponent(before) : "");
  const { mutate: update } = useSWRConfig();
  const { data: board, error, mutate } = useSWR(active ? url : null, readFeedback, {
    refreshInterval: active ? 10_000 : 0, fallbackData: before ? undefined : initial,
  });
  const [composing, setComposing] = useState(initial.items.length === 0);
  const [notice, setNotice] = useState("");
  const heading = useRef<HTMLHeadingElement>(null);
  const { enabled, dispatch } = board ?? initial;
  const limited = dispatch === "paused" || dispatch === "triage";
  const refresh = () => { void mutate(); };
  const older = board?.older;
  const lastInitial = useRef(initial.items);
  useEffect(() => {
    // The dashboard refresh button reloads server props. Also refresh the selected page.
    if (lastInitial.current !== initial.items) void mutate();
    lastInitial.current = initial.items;
  }, [initial.items, mutate]);

  function navigate(next: string[]) {
    setCursors(next);
    heading.current?.focus();
    heading.current?.scrollIntoView({ block: "start" });
  }

  return (
    <section className="mx-auto max-w-2xl">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 ref={heading} tabIndex={-1} className="text-base font-semibold">Feedback board</h3>
        <Button size="sm" variant={composing ? "ghost" : "default"} aria-expanded={composing} aria-controls="new-feedback"
          onClick={() => { setComposing(!composing); setNotice(""); }}>
          {composing ? "Hide form" : <><Plus aria-hidden />New feedback</>}
        </Button>
      </div>
      <p className="mt-2 text-foreground/70">{!enabled ? "Cloud work is off. New reports stay on the board."
        : dispatch === "paused" ? <>New cloud work is paused. Cloud submissions stay queued until triage resumes with your{" "}
            <a href="#models" className="underline underline-offset-2">paid model</a>. Existing jobs can finish.</>
        : <>Deputy checks for cloud submissions every minute using your <a href="#models" className="underline underline-offset-2">paid model</a>.{" "}
            {dispatch === "triage" ? "Only triage is active. New coding jobs wait in the queue until GitHub runners resume."
              : "GitHub runners check for fixes every 10 minutes, sometimes later."}</>}</p>
      <p className="mt-1 text-foreground/70">For T3, send the draft in chat and approve each action.</p>
      <div id="new-feedback" hidden={!composing} className="mt-4 border-y py-4">
        <FeedbackForm enabled={enabled} refresh={refresh}
          onSaved={message => {
            setComposing(false);
            setNotice(message);
            void update(latest);
            if (before) navigate([]);
          }} />
      </div>
      {notice && <p role="status" className="mt-3 font-medium">{notice}</p>}
      {error && <p role="status" className="mt-2 text-destructive">
        Live updates interrupted. <button className="underline" onClick={refresh}>Try again</button>
      </p>}
      {!board && !error && <p role="status" className="pt-5 text-foreground/65">Loading feedback…</p>}
      {board?.items.length === 0 && <p className="pt-5 text-foreground/65">
        {before ? "No older feedback on this page." : "Your feedback and agent conversations will appear here."}
      </p>}
      <ul className="mt-2 divide-y">
        {board?.items.map(item => <FeedbackRow key={item.id} item={item} enabled={enabled} limited={limited} refresh={refresh} />)}
      </ul>
      {(before || older) && <nav aria-label="Feedback pages" className="flex flex-wrap items-center justify-between gap-2 border-t py-3">
        {before && <Button variant="outline" size="sm" onClick={() => navigate(cursors.slice(0, -1))}>Newer feedback</Button>}
        {older && <Button className="ml-auto" variant="outline" size="sm" onClick={() => navigate([...cursors, older])}>Older feedback</Button>}
      </nav>}
    </section>
  );
}
