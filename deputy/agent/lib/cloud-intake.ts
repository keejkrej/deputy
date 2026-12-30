import type { Board, MessageView } from "@vercel/board";
import { cloudEnabled, enqueueCloud, hasCloudRecord } from "./cloud-queue";
import { cloudCandidate, cloudReport, feedbackChannel as channel, withBoard } from "./factory-board";
import { getStore, StoreConflictError } from "./store";

// The report task only hands an authorized submission to the ledger. It cannot
// claim triage, retry an attempt, launch T3 or reserve a paid slot.
async function admit(board: Board, owner: string, id: string) {
  const { BoardError } = await import("@vercel/board");
  const root = await board.posted(id).catch(error => {
    if (error instanceof BoardError && error.code === "post_not_found") return null;
    throw error;
  });
  if (!root) return false;
  const report = await cloudReport(board, root, owner);
  if (!report || report.id !== id || !cloudEnabled()) return false;
  if (!root.task) {
    // Older versions saved the explicit cloud=yes label before enqueueing.
    // Adopt only a stranded owner submission, never an existing route.
    if (report.status !== "open" || report.itemId || await hasCloudRecord(id)) return false;
    try {
      await board.tasks.create({ re: root.id });
    } catch (error) {
      if (!(error instanceof BoardError && error.code === "already_a_task")) throw error;
    }
  } else if (root.task.state !== "ready" && root.task.state !== "claimed") return false;

  let claim;
  try {
    claim = await board.tasks.claim(root.id, { lease: 30 });
  } catch (error) {
    if (error instanceof BoardError && ["task_claimed", "task_finished"].includes(error.code)) return false;
    throw error;
  }

  // Read the current root from the claim. A competing T3 handoff/dismissal
  // also reserves the same ledger key, so enqueueCloud's insert can only lose.
  const current = cloudCandidate(claim.task, owner);
  const open = current?.id === id && current.status === "open" && !current.itemId;
  const queued = open && await enqueueCloud(current);
  if (open && !queued && !await hasCloudRecord(id)) {
    await claim.release();
  } else {
    await claim.complete(queued ? "Queued." : "Already routed or closed.");
  }
  return queued;
}

export function admitFeedback(id: string) {
  return withBoard((board, owner) => admit(board, owner, id));
}

// Start at the local Board's first event. Unlike a thread's latest activity,
// the original opt-in cannot move between pages when someone adds a note.
const limit = 25;

async function recover(board: Board, owner: string, after = "0") {
  const page = await board.poll({ channel, after, wait: 0, label: { cloud: "yes" } });
  const pending = new Set<string>();
  const collect = (message?: MessageView | null) => {
    const report = message && cloudCandidate(message, owner);
    if (report) pending.add(report.id);
  };
  let next = page.cursor;
  for (const event of page.events) {
    if (event.type === "message.posted") collect(event.message);
    if (pending.size === limit) {
      next = event.cursor;
      break;
    }
  }
  // Recover missed events and leases abandoned between the two store writes.
  const ready = await board.tasks.list({ channel, label: { cloud: "yes" }, state: "ready", limit });
  for (const { message } of ready.tasks) collect(message);
  for (const id of pending) await admit(board, owner, id);
  return next;
}

export async function reconcileFeedback() {
  if (!cloudEnabled()) return;
  await withBoard(async (board, owner) => {
    const store = getStore();
    const key = `cloud-factory/${owner}/intake`;
    const previous = await store.get<string>(key);
    const next = await recover(board, owner, previous?.value).catch(async (error) => {
      const { BoardError } = await import("@vercel/board");
      if (!(error instanceof BoardError && error.code === "invalid_cursor")) throw error;
      return recover(board, owner);
    });
    if (previous?.value === next) return;
    try {
      await store.put(key, next, previous ? { ifVersion: previous.version } : { ifAbsent: true });
    } catch (error) {
      if (!(error instanceof StoreConflictError)) throw error;
    }
  });
}
