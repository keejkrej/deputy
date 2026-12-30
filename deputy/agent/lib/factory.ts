import {
  appendFeedback, closeFeedback, getFeedback, linkFeedback, listFeedback, listFeedbackPage, type Feedback,
} from "./factory-board";
import { createItem, getItem, isLaunchedThread, trackedRuns, updateItem, type Item } from "./items";
import { getStore, mapLimit } from "./store";
import { cloudView, leaveCloud, type CloudView } from "./cloud-queue";

export type FactoryItem = Feedback & {
  stage: "open" | "proposed" | "working" | "attention" | "review" | "done" | "dismissed";
  links: string[];
  cloud?: CloudView;
};

// The ledger owns run state. A generic item_update link or a model's
// description of the result cannot stand in for a launch receipt.
function progress(item: Item): FactoryItem["stage"] {
  if (item.factoryLaunch) return "attention";
  const runs = trackedRuns(item);
  if (!runs.length) return item.threads.some(isLaunchedThread) ? "attention" : "proposed";
  if (runs.every((run) => run.state === "completed")) return "review";
  return runs.some((run) => run.state && run.state !== "running" && run.state !== "completed")
    ? "attention" : "working";
}

async function project(feedback: Feedback): Promise<FactoryItem> {
  const item = feedback.itemId ? await getItem(getStore(), feedback.itemId) : null;
  if (item && (item.trigger !== "factory" || item.id !== feedback.id)) throw new Error("Unrelated work item.");
  const links = item ? trackedRuns(item).map(({ environmentId, threadId }) =>
    `t3-thread://v2/${environmentId}/${threadId}`) : [];
  const stage = feedback.status !== "linked" ? feedback.status
    : !item || item.status === "done" || item.status === "dropped" ? "attention" : progress(item);
  const cloud = await cloudView(feedback.id);
  return { ...feedback, stage, links, ...(cloud && { cloud }) };
}

export async function listFactory(limit?: number) {
  return limit === undefined ? mapLimit(await listFeedback(), project) : (await listFactoryPage(limit)).items;
}

export async function listFactoryPage(limit: number, before?: string) {
  const { items, older } = await listFeedbackPage(limit, before);
  return { items: await mapLimit(items, project), older };
}

export async function getFactory(id: string) {
  const feedback = await getFeedback(id);
  return feedback && project(feedback);
}

async function requireFeedback(id: string) {
  const feedback = await getFeedback(id);
  if (!feedback) throw new Error("No such feedback.");
  return feedback;
}

// The same ID on both stores makes a retry after either write idempotent.
// This step creates no prompt, job, approval or device request.
export async function prepareFactory(id: string) {
  const feedback = await requireFeedback(id);
  if (feedback.status === "open" || feedback.status === "linked") await leaveCloud(id, "t3");
  const linked = feedback.status === "open" ? await linkFeedback(id, id) : feedback;
  if (linked.status !== "linked" || linked.itemId !== id) throw new Error("Feedback is closed.");
  await createItem(getStore(), {
    id, trigger: "factory", title: linked.title, eventIds: [], notify: "silent", status: "waiting_owner",
    note: "Deputy feedback. Review the proposed change in chat before starting work.",
  });
  return project(linked);
}

export async function resolveFactory(id: string, status: "done" | "dismissed", verification?: string) {
  const feedback = await requireFeedback(id);
  if (feedback.status === status) return project(feedback);
  if (feedback.status === "open" && status === "dismissed") {
    await leaveCloud(id, "dismiss");
    return project(await closeFeedback(id, status, "open"));
  }
  if (status === "done" && (await cloudView(id))?.stage === "draft") {
    if (!verification?.trim()) throw new Error("Verify the draft result before closing.");
    await appendFeedback(id, `Verified: ${verification}`);
    if (feedback.status === "open") await linkFeedback(id, id);
    return project(await closeFeedback(id, status, "linked"));
  }
  if (feedback.status !== "linked" || feedback.itemId !== id) throw new Error("No linked work to resolve.");
  const store = getStore();
  const target = status === "done" ? "done" : "dropped";
  const check = (item: Item) => {
    if (item.trigger !== "factory" || (item.status === "done" || item.status === "dropped") && item.status !== target)
      throw new Error("This work was already resolved differently.");
    if (status === "done" && (progress(item) !== "review" || !verification?.trim()))
      throw new Error("Review the completed T3 result and provide verification before closing.");
    if (item.factoryLaunch && item.factoryLaunch.until > Date.now())
      throw new Error("Wait for the pending feedback launch before resolving.");
    if (status === "dismissed" && trackedRuns(item).some((run) => run.nextCheckAt !== null))
      throw new Error("This run still needs monitoring. Dismissing feedback cannot stop T3 work.");
  };
  const item = await getItem(store, id);
  if (!item) throw new Error("Missing work item. Prepare the feedback again.");
  check(item);
  if (item.status !== target) {
    if (status === "done") await appendFeedback(id, `Verified: ${verification}`);
    await updateItem(store, id, { status: target, followUpAt: null, check });
  }
  return project(await closeFeedback(id, status, "linked"));
}
