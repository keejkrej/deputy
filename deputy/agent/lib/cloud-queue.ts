import { randomUUID } from "node:crypto";
import { randomToken, sha256 } from "./crypto";
import { maskReviewText } from "./deputy-model";
import { getFeedback, type Feedback } from "./factory-board";
import {
  claimReady, claimStep, ensureTasks, postProgress, readProgress, settleTask, stopTasks,
  type TaskClaim, type TaskStep,
} from "./factory-tasks";
import { configuredOwnerScope } from "./owner-scope";
import { getStore, updateRecord } from "./store";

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

// The ledger fences external actions. Only unsent messages live here. Older
// records have neither a sequence number nor a Board attempt yet.
type Job = CloudView & {
  id: string;
  seq?: number;
  attempt?: string;
  claim?: TaskClaim;
  handoff?: string;
  deferredOn?: string;
  lease?: string;
  until?: number;
  phase?: CloudPhase;
  summary?: string;
  paths?: string[];
  publishedBy?: string;
  closed?: boolean;
};

const stale = "Feedback has changed. Check the board before trying again.";
export const cloudEnabled = () => process.env.DEPUTY_CLOUD_FACTORY === "1" &&
  !!configuredOwnerScope("railway") && !!getStore().transaction;

// Pause only new work. Keep recovery, existing holders and receipt retries
// available while the master switch is on. Unknown modes fail closed.
export function cloudDispatchMode(): "active" | "triage" | "paused" | undefined {
  if (!cloudEnabled()) return undefined;
  const mode = process.env.DEPUTY_FACTORY_DISPATCH ?? "active";
  return mode === "active" || mode === "triage" ? mode : "paused";
}

function dispatchAllowed(runKey?: string) {
  const mode = cloudDispatchMode();
  return mode === "active" || (mode === "triage" && !runKey);
}

function prefix() {
  const owner = configuredOwnerScope();
  if (!owner) throw new Error("Missing feedback owner.");
  return "cloud-factory/" + owner + "/";
}

function jobKey(id: string) {
  if (!/^itm_[0-9a-f]{16}$/.test(id)) throw new Error(stale);
  return prefix() + "jobs/" + id;
}

export async function hasCloudRecord(id: string) {
  return !!await getStore().get(jobKey(id));
}

function message(job: Job, stage: Job["stage"], role: Message["role"], text: string, at = Date.now()): Job {
  const note = { role, text: maskReviewText(text).trim().slice(0, 1000), at: new Date(at).toISOString() };
  const seq = (job.seq ?? job.messages.length) + 1;
  return { ...job, stage, seq, messages: [...job.messages, note] };
}

// Expiration never authorizes a new attempt. A timed-out publication may have
// reached GitHub. Permit dismissal only in this case.
function expire(job: Job): Job {
  if (job.closed || !job.until || job.until > Date.now()) return job;
  const expired = { ...job, until: undefined, lease: undefined, handoff: undefined };
  return job.stage === "publishing"
    ? message(expired, "publishing", "Deputy", "Publication was not confirmed. Check GitHub for a draft before dismissing.", job.until)
    : message(expired, "attention", "Deputy", "Cloud work timed out. Review the updates before retrying.", job.until);
}

const taskForStage: Partial<Record<Job["stage"], TaskStep>> = {
  triage: "triage", coding: "implement", testing: "tests", review: "review", publishing: "publish",
};

// A transition and its outgoing Board updates are one ledger write. Replay
// after a crash uses the same message IDs, task plan and successor token.
// Never infer completion of external work from a lost Board lease.
async function flush(job: Job) {
  if (!job.messages.length && !job.handoff) return;
  const { id, attempt, stage, handoff } = job;
  const ref = { id, attempt: attempt ?? "legacy" };
  const seq = job.seq ?? job.messages.length;
  for (const [index, note] of job.messages.entries()) {
    await postProgress(ref, seq - job.messages.length + index + 1, note);
  }
  let claim = job.claim;
  if (attempt) {
    if (job.closed || stage === "attention" || stage === "t3") {
      await stopTasks(ref);
      claim = undefined;
    } else if (stage === "queued") {
      await ensureTasks(ref);
    } else if (stage === "ready" && handoff) {
      // A pre-Board job that already finished paid triage.
      const prior = await claimStep(ref, "triage", handoff);
      if (prior) await settleTask(prior, "complete");
    } else if (claim && (stage === "ready" || stage === "draft" || handoff)) {
      await settleTask(claim, "complete");
      claim = undefined;
      if (handoff) {
        const step = taskForStage[stage];
        if (!step) throw new Error(stale);
        const successor = await claimStep(ref, step, handoff);
        if (!successor) throw new Error(stale);
        claim = successor;
      }
    }
  }
  await updateRecord<Job>(getStore(), jobKey(id), current => {
    if (!current || current.seq !== job.seq || current.attempt !== attempt ||
        current.handoff !== handoff || current.messages.length !== job.messages.length) return;
    return { ...current, seq, claim, handoff: undefined, messages: [] };
  });
}

// Only prior queued/ready ledger records can seed plans. In-flight legacy
// workers finish under their existing lease. Other records contribute history.
async function reconcileJob(key: string) {
  const store = getStore();
  const prior = await store.get<Job>(key);
  if (!prior) return;
  const job = prior.value;
  if (key !== jobKey(job.id)) throw new Error(stale);
  if (job.seq === undefined && job.until && job.until > Date.now()) return;
  if (job.seq !== undefined && expire(job) === job) return flush(job);
  const migrate = job.seq === undefined && !job.closed && (job.stage === "queued" || job.stage === "ready");
  const open = migrate && (await getFeedback(job.id))?.status === "open";
  const handoff = open && job.stage === "ready" ? randomToken() : undefined;
  const updated = await updateRecord<Job>(store, key, current => {
    if (!current || current.id !== job.id || current.stage !== job.stage) return;
    if (current.seq !== undefined) {
      const expired = expire(current);
      return expired === current ? undefined : expired;
    }
    const copy = { ...current, seq: current.messages.length };
    if (!current.closed && (current.stage === "queued" || current.stage === "ready")) {
      if (!migrate || !open) return message(copy, "attention", "Deputy", "Check the original feedback before retrying.");
      const attempt = sha256("legacy:" + current.id).slice(0, 32);
      const plan = { ...copy, attempt, handoff, lease: undefined };
      return copy.messages.length || handoff ? plan : message(plan, "queued", "Deputy", "Queued for cloud triage.");
    }
    return expire(copy);
  });
  if (updated) await flush(updated);
}

// Bound repair independently of the size of the ledger. Only Board can select
// work to run. This cursor repairs interrupted writes, never dispatches them.
export async function reconcileCloud() {
  const store = getStore();
  if (!cloudEnabled() || !store.listPage) return;
  const cursor = prefix() + "repair";
  const before = (await store.get<string>(cursor))?.value;
  const keys = await store.listPage(prefix() + "jobs/", before, 25);
  for (const key of keys) {
    try {
      await reconcileJob(key);
    } catch {
      console.error("Could not reconcile a cloud job. Retrying on the next pass.");
    }
  }
  const next = keys.length === 25 ? keys.at(-1)! : "";
  if (next !== (before ?? "")) {
    await updateRecord<string>(store, cursor, current => (current ?? "") === (before ?? "") ? next : undefined);
  }
}

// Store the execution route alongside the lease. A T3 reservation or dismissal
// fences late triage replies and cannot race a cloud worker to the same issue.
export async function leaveCloud(id: string, action: "t3" | "dismiss") {
  const result = await updateRecord<Job>(getStore(), jobKey(id), current => {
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
    if (!job) return { id, stage: "t3", messages: [], seq: 0, closed: action === "dismiss" };
    const stopped = { ...job, lease: undefined, until: undefined, handoff: undefined };
    if (action === "dismiss") return message({ ...stopped, closed: true }, job.stage, "Deputy", "Feedback dismissed.");
    return message(stopped, "t3", "Deputy", "Reserved for T3. Each launch requires your approval in chat.");
  });
  if (result) await flush(result);
}

export async function cloudView(id: string): Promise<CloudView | undefined> {
  const current = (await getStore().get<Job>(jobKey(id)))?.value;
  if (!current || !(current.seq || current.messages.length)) return;
  const job = expire(current);
  const saved = (job.seq ?? 0) - job.messages.length;
  const sent = saved > 0 ? await readProgress(id, saved + 1) : [];
  const messages = [...sent, ...job.messages].slice(-40);
  return { stage: job.stage, messages, ...(job.draftUrl && { draftUrl: job.draftUrl }) };
}

export async function enqueueCloud(feedback: Feedback, retry = false) {
  if (!cloudEnabled() || feedback.status !== "open") return false;
  const { id } = feedback;
  if (retry) await reconcileJob(jobKey(id));
  const attempt = randomUUID();
  const result = await updateRecord<Job>(getStore(), jobKey(id), current => {
    if (current && (!retry || current.closed || current.stage !== "attention" || current.messages.length)) return;
    const job: Job = { id, stage: "queued", seq: current?.seq ?? 0, messages: [], attempt };
    return message(job, "queued", "Deputy", "Queued for cloud triage.");
  });
  if (result?.attempt !== attempt) return false;
  await flush(result);
  return true;
}

// Board and the ledger have separate SQLite files. Only this transaction can
// authorize an external action. A lost race never spends a slot or binds a run.
function reserve(claim: TaskClaim, runKey?: string) {
  const store = getStore();
  if (!store.transaction) throw new Error("Cloud work requires the shared SQLite ledger.");
  const key = jobKey(claim.id);
  const run = runKey && prefix() + "runs/" + sha256(runKey);
  return store.transaction(records => {
    const now = Date.now();
    const job = records.get<Job>(key)?.value;
    if (!job || job.closed || job.attempt !== claim.attempt || job.stage === "attention" || job.stage === "t3") return "retired";
    if (!dispatchAllowed(runKey) || !(Date.parse(claim.until) > now) || (run && records.get(run))) return null;
    if (job.stage !== (run ? "ready" : "queued")) return "repair";
    const day = new Date(now).toISOString().slice(0, 10);
    const usage = prefix() + "usage/" + (run ? "runner" : "triage") + "/" + day;
    const count = records.get<{ count: number }>(usage)?.value.count ?? 0;
    if (count >= 5) {
      const note = "Daily limit reached. Still queued for the next available slot after midnight UTC.";
      if (job.deferredOn !== day) records.put(key, message({ ...job, deferredOn: day }, job.stage, "Deputy", note, now));
      return null;
    }
    if (run) records.put(run, claim.id, { ttlSeconds: 7 * 86400 });
    records.put(usage, { count: count + 1 }, { ttlSeconds: 2 * 86400 });
    const base = { ...job, claim, handoff: undefined, deferredOn: undefined, until: Date.parse(claim.until) };
    const claimed = run
      ? message({ ...base, lease: runKey, phase: "plan" }, "coding", "Coder", "Claimed the report on a hosted runner.", now)
      : message({ ...base, lease: randomUUID() }, "triage", "Triage", "Checking the report for a concrete Deputy change.", now);
    records.put(key, claimed);
    return claimed;
  });
}

async function startNext(runKey?: string) {
  // Skip abandoned plans without letting a stale root block newer feedback.
  for (let i = 0; i < 5 && dispatchAllowed(runKey); i++) {
    const claim = await claimReady(runKey ? "implement" : "triage");
    if (!claim) break;
    let result: ReturnType<typeof reserve> = null;
    try {
      result = reserve(claim, runKey);
    } finally {
      if (!result || typeof result === "string") await settleTask(claim, "release");
    }
    if (result === "retired") {
      await stopTasks(claim);
    } else if (!result || result === "repair") {
      await reconcileJob(jobKey(claim.id));
      if (!result) break;
    } else {
      await flush(result);
      return result;
    }
  }
  return null;
}

export async function triageNext() {
  if (!cloudEnabled()) return;
  await reconcileCloud();
  const job = await startNext();
  if (!job) return;
  const key = jobKey(job.id);
  let actionable = false;
  let summary: string;
  try {
    const feedback = await getFeedback(job.id);
    if (feedback?.status !== "open") summary = "This report is no longer available for cloud work.";
    else {
      const { triageFeedback } = await import("./cloud-models");
      const current = (await getStore().get<Job>(key))?.value;
      if (!current || current.lease !== job.lease || !current.until || current.until <= Date.now()) return;
      const result = await triageFeedback({ title: feedback.title, details: feedback.details });
      summary = maskReviewText(result.summary).trim().slice(0, 1000);
      actionable = result.actionable;
    }
  } catch {
    summary = "Triage unavailable. Check Deputy models in Settings, then retry or ask for T3 in chat.";
  }
  const result = await updateRecord<Job>(getStore(), key, current => {
    if (!current || current.closed || current.lease !== job.lease || !current.until || current.until <= Date.now()) return;
    return message({ ...current, lease: undefined, until: undefined, summary }, actionable ? "ready" : "attention", "Triage", summary);
  });
  if (result) await flush(result);
}

const stages: Record<CloudPhase, Job["stage"]> = {
  plan: "coding", planning: "coding", implement: "coding", implementing: "coding",
  review: "testing", reviewing: "review", publish: "publishing", draft: "draft", attention: "attention",
};

function owns(job: Job | null, runKey: string): job is Job & { phase: CloudPhase } {
  return !!job && !job.closed && !!job.phase && job.lease === runKey && !!job.until && job.until > Date.now() &&
    (!job.attempt || (!job.handoff && job.claim?.step === taskForStage[job.stage]));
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
  const job = await startNext(runKey);
  return job ? readCloudClaim(job.id, runKey) : null;
}

const successor: Partial<Record<CloudPhase, CloudPhase>> = {
  plan: "planning", planning: "implement", implement: "implementing", implementing: "review", review: "reviewing",
  reviewing: "publish", publish: "draft",
};

type Update = Pick<Message, "role" | "text"> & { phase: CloudPhase; draftUrl?: string; paths?: string[]; staleBase?: boolean };
export async function advanceCloud(id: string, runKey: string, expected: CloudPhase, update: Update) {
  const { phase, role, text, draftUrl } = update;
  if (!cloudEnabled() || (phase === "draft" && (expected !== "publish" ||
      !/^https:\/\/github\.com\/keejkrej\/deputy\/pull\/[1-9]\d*$/.test(draftUrl ?? "")))) throw new Error(stale);
  const nextToken = randomToken();
  const result = await updateRecord<Job>(getStore(), jobKey(id), job => {
    // The same authenticated workflow may lose the response after we commit.
    // Replaying the exact receipt never grants a new lease or emits a new note.
    if (phase === "draft" && job?.phase === "draft" && job.publishedBy === runKey && job.draftUrl === draftUrl) return;
    if (!owns(job, runKey) || job.phase !== expected) throw new Error(stale);
    if (phase !== successor[expected] && !(phase === "attention" && (expected !== "publish" || update.staleBase)) &&
        !(expected === "publish" && phase === "publish")) throw new Error(stale);
    const finished = phase === "attention" || phase === "draft";
    const handoff = job.attempt && !finished && job.stage !== stages[phase] ? nextToken : undefined;
    return message({
      ...job, phase, handoff, paths: update.paths ?? job.paths,
      ...(finished && { lease: undefined, until: undefined }),
      ...(phase === "draft" && { draftUrl, publishedBy: runKey }),
    }, stages[phase], role, text);
  });
  if (!result) throw new Error(stale);
  if (phase === "draft") {
    // The durable receipt is authoritative even when Board is unavailable.
    // Leave the pending note and settlement for the next reconciliation.
    await flush(result).catch(() => undefined);
  } else {
    await flush(result);
  }
}
