import { randomUUID } from "node:crypto";
import { sha256 } from "./crypto";
import { maskReviewText } from "./deputy-model";
import { getFeedback, type Feedback } from "./factory-board";
import { configuredOwnerScope } from "./owner-scope";
import { getStore, StoreConflictError, updateRecord } from "./store";

export type CloudPhase = "plan" | "planning" | "implement" | "implementing" | "review" | "reviewing" | "publish" | "draft" | "attention";
type Message = {
  role: "Deputy" | "Triage" | "Coder" | "Tests" | "Reviewer" | "Publisher";
  text: string;
  at: string;
};
export type CloudView = {
  stage: "queued" | "triage" | "ready" | "coding" | "testing" | "review" | "publishing" | "draft" | "attention" | "t3";
  messages: Message[];
  draftUrl?: string;
};
type Job = CloudView & {
  id: string;
  queuedAt: number;
  lease?: string;
  until?: number;
  phase?: CloudPhase;
  summary?: string;
  paths?: string[];
  closed?: boolean;
};

const minute = 60_000;
const stale = "Feedback has changed. Check the board before trying again.";
export const cloudEnabled = () => process.env.DEPUTY_CLOUD_FACTORY === "1" && !!configuredOwnerScope("railway");

function prefix() {
  const owner = configuredOwnerScope();
  if (!owner) throw new Error("Missing feedback owner.");
  return "cloud-factory/" + owner + "/";
}

function jobKey(id: string) {
  if (!/^itm_[0-9a-f]{16}$/.test(id)) throw new Error(stale);
  return prefix() + "jobs/" + id;
}

function message(job: Job, stage: Job["stage"], role: Message["role"], text: string, at = Date.now()): Job {
  const note = { role, text: maskReviewText(text).trim().slice(0, 1000), at: new Date(at).toISOString() };
  return { ...job, stage, messages: [...job.messages.slice(-39), note] };
}

// The paid sweeps stop when cloud work is disabled. The owner must still
// see and be able to resolve expired work without starting another sweep.
function expire(job: Job): Job {
  if (job.closed || !job.until || job.until > Date.now()) return job;
  const expired = { ...job, until: undefined, lease: undefined };
  // Publication may have reached GitHub. Permit dismissal only in this case.
  return job.stage === "publishing"
    ? message(expired, "publishing", "Deputy", "Publication was not confirmed. Check GitHub for a draft before dismissing.", job.until)
    : message(expired, "attention", "Deputy", "Cloud work timed out. Review the updates before retrying.", job.until);
}

// Store the execution route alongside the lease. A T3 reservation or dismissal
// fences late triage replies and cannot race a cloud worker to the same issue.
export async function leaveCloud(id: string, action: "t3" | "dismiss") {
  await updateRecord<Job>(getStore(), jobKey(id), (current) => {
    const job = current && expire(current);
    if (job?.closed) {
      if (action === "dismiss") return;
      throw new Error("Feedback is closed.");
    }
    if (job && !["queued", "triage", "ready", "attention", "t3"].includes(job.stage) &&
        !(action === "dismiss" && (job.stage === "draft" || (job.stage === "publishing" && !job.until)))) {
      throw new Error("Check the cloud work or draft before starting another task.");
    }
    // Board itself arbitrates an already reserved T3 link against dismissal.
    if (job?.stage === "t3") return;
    const base: Job = { id, stage: "t3", messages: [], queuedAt: Date.now() };
    if (!job) return { ...base, closed: action === "dismiss" };
    if (action === "dismiss") return { ...job, closed: true };
    return message({ ...base, messages: job.messages }, "t3", "Deputy", "Reserved for T3. Each launch requires your approval in chat.");
  });
}

export async function cloudView(id: string): Promise<CloudView | undefined> {
  const current = (await getStore().get<Job>(jobKey(id)))?.value;
  if (!current?.messages.length) return;
  const job = expire(current);
  return { stage: job.stage, messages: job.messages, ...(job.draftUrl && { draftUrl: job.draftUrl }) };
}

export async function enqueueCloud(feedback: Feedback, retry = false) {
  if (!cloudEnabled() || feedback.status !== "open") return false;
  const { id } = feedback;
  const attempt = randomUUID();
  const result = await updateRecord<Job>(getStore(), jobKey(id), (stored) => {
    const current = stored && expire(stored);
    if (current && (!retry || current.closed || current.stage !== "attention")) return;
    const job: Job = { id, stage: "queued", queuedAt: Date.now(), messages: current?.messages ?? [], lease: attempt };
    return message(job, "queued", "Deputy", "Queued for cloud triage.");
  });
  return result?.lease === attempt;
}

// Never scan Board for work. Reports predating opt-in and observations made
// by the chat agent stay private unless the owner explicitly queues them.
async function candidates(stage: "queued" | "ready") {
  const store = getStore();
  const jobs: Job[] = [];
  for (const key of await store.list(prefix() + "jobs/")) {
    const job = (await store.get<Job>(key))?.value;
    if (!job || job.closed) continue;
    if (job.until && job.until <= Date.now()) {
      await updateRecord<Job>(store, key, (current) => {
        if (!current || current.closed || current.lease !== job.lease || !current.until || current.until > Date.now()) return;
        return expire(current);
      });
    } else if (job.stage === stage) jobs.push(job);
  }
  return jobs.sort((a, b) => a.queuedAt - b.queuedAt);
}

async function reserveBudget(limit: "triage" | "runner") {
  const date = new Date(Date.now()).toISOString().slice(0, 10);
  const token = randomUUID();
  const usage = await updateRecord<{ count: number; token: string }>(getStore(), prefix() + "usage/" + limit + "/" + date, (day) =>
    (day?.count ?? 0) < 5 ? { count: (day?.count ?? 0) + 1, token } : undefined, { ttlSeconds: 2 * 86400 });
  return usage?.token === token;
}

async function defer(job: Job) {
  const note = "Daily limit reached. Still queued for the next available slot after midnight UTC.";
  await updateRecord<Job>(getStore(), jobKey(job.id), (current) => {
    if (!current || current.closed || current.stage !== job.stage || current.messages.at(-1)?.text === note) return;
    return message(current, current.stage, "Deputy", note);
  });
}

export async function triageNext() {
  if (!cloudEnabled()) return;
  const [next] = await candidates("queued");
  if (!next) return;
  if (!await reserveBudget("triage")) return defer(next);
  const key = jobKey(next.id);
  const lease = randomUUID();
  const job = await updateRecord<Job>(getStore(), key, (current) => {
    if (current?.stage === "queued" && !current.closed)
      return message({ ...current, lease, until: Date.now() + 5 * minute }, "triage", "Triage", "Checking the report for a concrete Deputy change.");
  });
  if (job?.lease !== lease) return;
  let actionable = false;
  let summary: string;
  try {
    const feedback = await getFeedback(job.id);
    if (feedback?.status !== "open") summary = "This report is no longer available for cloud work.";
    else {
      const { triageFeedback } = await import("./cloud-models");
      const result = await triageFeedback({ title: feedback.title, details: feedback.details });
      summary = maskReviewText(result.summary).trim().slice(0, 1000);
      actionable = result.actionable;
    }
  } catch {
    summary = "Triage unavailable. Check Deputy models in Settings, then retry or ask for T3 in chat.";
  }
  await updateRecord<Job>(getStore(), key, (current) => {
    if (!current || current.closed || current.lease !== lease || !current.until || current.until <= Date.now()) return;
    return message({ ...current, lease: undefined, until: undefined, summary }, actionable ? "ready" : "attention", "Triage", summary);
  });
}

const stages: Record<CloudPhase, Job["stage"]> = {
  plan: "coding", planning: "coding", implement: "coding", implementing: "coding",
  review: "testing", reviewing: "review", publish: "publishing", draft: "draft", attention: "attention",
};

function owns(job: Job | null, runKey: string): job is Job & { phase: CloudPhase } {
  return !!job && !job.closed && !!job.phase && job.lease === runKey && !!job.until && job.until > Date.now();
}

export async function readCloudClaim(id: string, runKey: string) {
  if (!cloudEnabled()) return null;
  const job = (await getStore().get<Job>(jobKey(id)))?.value ?? null;
  if (!owns(job, runKey)) return null;
  const feedback = await getFeedback(id);
  if (feedback?.status !== "open") return null;
  return { id, title: feedback.title, details: feedback.details, summary: job.summary!, phase: job.phase, paths: job.paths };
}

export async function claimCloud(runKey: string) {
  if (!runKey || !cloudEnabled()) return null;
  const store = getStore();
  const [next] = await candidates("ready");
  if (!next) return null;
  try {
    await store.put(prefix() + "runs/" + sha256(runKey), next.id, { ifAbsent: true, ttlSeconds: 7 * 86400 });
  } catch (error) {
    if (error instanceof StoreConflictError) return null;
    throw error;
  }
  if (!await reserveBudget("runner")) {
    await defer(next);
    return null;
  }
  const claimed = await updateRecord<Job>(store, jobKey(next.id), (current) => {
    if (current?.stage !== "ready" || current.closed) return;
    return message({ ...current, lease: runKey, until: Date.now() + 30 * minute, phase: "plan" },
      "coding", "Coder", "Claimed the report on a hosted runner.");
  });
  return owns(claimed, runKey) ? readCloudClaim(next.id, runKey) : null;
}

type Update = Pick<Message, "role" | "text"> & { phase: CloudPhase; draftUrl?: string; paths?: string[]; staleBase?: boolean };
export async function advanceCloud(id: string, runKey: string, expected: CloudPhase, update: Update) {
  const { phase, role, text, draftUrl } = update;
  if (!cloudEnabled() || (phase === "draft" && !/^https:\/\/github\.com\/keejkrej\/deputy\/pull\/[1-9]\d*$/.test(draftUrl ?? "")))
    throw new Error(stale);
  await updateRecord<Job>(getStore(), jobKey(id), (job) => {
    if (!owns(job, runKey) || job.phase !== expected ||
        (expected === "publish" && !["draft", "publish"].includes(phase) && !(phase === "attention" && update.staleBase)))
      throw new Error(stale);
    const finished = phase === "attention" || phase === "draft";
    return message({
      ...job, phase, paths: update.paths ?? job.paths,
      ...(finished && { lease: undefined, until: undefined }),
      ...(phase === "draft" && { draftUrl }),
    }, stages[phase], role, text);
  });
}
