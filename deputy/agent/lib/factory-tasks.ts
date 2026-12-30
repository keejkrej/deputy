import type { Board, ClaimedTask, TaskInBatch } from "@vercel/board";
import type { CloudView } from "./cloud-queue";
import { withBoard } from "./factory-board";

// Keep task and progress roots out of the feedback channel. An explicit retry
// gets a fresh plan, never a reopened task from an uncertain previous run.
const channel = "deputy/factory";
const steps = ["triage", "implement", "tests", "review", "publish"] as const;
export type TaskStep = typeof steps[number];
export type Attempt = { id: string; attempt: string };
export type TaskClaim = Attempt & {
  step: TaskStep;
  taskId: string;
  epoch: number;
  token: string;
  until: string;
};
type Note = CloudView["messages"][number];

function plan(board: Board, { id, attempt }: Attempt) {
  function task(step: TaskStep, ...needs: TaskStep[]): TaskInBatch {
    return {
      key: step, text: `${step} ${id}`, labels: { feedback: id, attempt, step },
      noSync: true, needs: needs.map(key => ({ key })),
    };
  }
  // createMany resolves batch keys to actual Board IDs atomically. Replaying
  // this same plan returns the current roots, including their latest states.
  return board.tasks.createMany(channel, [
    task("triage"), task("implement", "triage"), task("tests", "implement"),
    task("review", "implement", "tests"), task("publish", "review"),
  ], { id: `tasks-${id}-${attempt}` });
}

export async function ensureTasks(ref: Attempt) {
  await withBoard(board => plan(board, ref));
}

function receipt({ task, epoch, token, until }: ClaimedTask, step: TaskStep): TaskClaim {
  const { feedback: id, attempt } = task.labels;
  if (task.channel !== channel || !task.noSync || task.labels.step !== step || !attempt || !/^itm_[a-f0-9]{16}$/.test(id))
    throw new Error("Invalid factory task.");
  return { id, attempt, step, taskId: task.id, epoch, token, until };
}

// This only reserves a Board task. The caller must commit its own receipt
// and budget before starting paid work. An abandoned reservation expires.
export function claimReady(step: "triage" | "implement") {
  return withBoard(async board => {
    const claim = await board.tasks.claim({ channel, label: { step }, lease: step === "triage" ? 300 : 1800 });
    return claim && receipt(claim, step);
  });
}

export function claimStep(ref: Attempt, step: TaskStep, token?: string) {
  return withBoard(async board => {
    const task = (await plan(board, ref))[steps.indexOf(step)];
    if (task.task?.state === "completed") return null;
    return receipt(await board.tasks.claim(task.id, { lease: 1800, token }), step);
  });
}

// Only a committed ledger result may request completion. A lost response is
// replayable, and a delayed result can reacquire an expired claim. Board
// rejects attempts to settle a lease that another worker currently holds.
export function settleTask(claim: TaskClaim, result: "complete" | "release") {
  return withBoard(async board => {
    const held = board.tasks.held(claim.taskId, { epoch: claim.epoch, token: claim.token });
    try {
      await held[result]();
    } catch (error) {
      const { BoardError } = await import("@vercel/board");
      if (!(error instanceof BoardError && error.code === "claim_lost")) throw error;
      if (result === "release") return;
      const { message } = await board.thread(claim.taskId, { limit: 1 });
      if (message.channel !== channel || message.labels.feedback !== claim.id ||
          message.labels.attempt !== claim.attempt || message.labels.step !== claim.step) throw error;
      if (message.task?.state === "completed") return;
      if (Date.now() < Date.parse(claim.until)) throw error;
      await (await board.tasks.claim(claim.taskId)).complete();
    }
  });
}

export function stopTasks(ref: Attempt) {
  return withBoard(async board => {
    for (const root of await plan(board, ref)) {
      if (root.task && ["completed", "failed", "canceled"].includes(root.task.state)) continue;
      try {
        await board.tasks.cancel(root.id, "Cloud work stopped.");
      } catch (error) {
        const { BoardError } = await import("@vercel/board");
        if (!(error instanceof BoardError && error.code === "task_finished")) throw error;
      }
    }
  });
}

// A single private thread holds attributed progress across all attempts.
// The ledger assigns a monotonic sequence before dispatching each note.
export function postProgress({ id, attempt }: Attempt, seq: number, note: Note) {
  return withBoard(async board => {
    const root = await board.post(channel, { id: "progress-" + id, text: "Progress for " + id, noSync: true });
    await board.as(note.role.toLowerCase()).reply(root.id, {
      id: `note-${id}-${seq}`, text: note.text, noSync: true,
      labels: { attempt, seq: String(seq), at: note.at, role: note.role },
    });
  });
}

export function readProgress(id: string, beforeSeq = Infinity): Promise<Note[]> {
  return withBoard(async board => {
    const { BoardError } = await import("@vercel/board");
    const root = await board.posted("progress-" + id).catch(error => {
      if (error instanceof BoardError && error.code === "post_not_found") return null;
      throw error;
    });
    if (!root) return [];
    const { replies } = await board.thread(root.id, { limit: 40 });
    return replies.filter(reply => Number(reply.labels.seq) < beforeSeq)
      .sort((a, b) => Number(a.labels.seq) - Number(b.labels.seq))
      .map(({ text, labels }) => ({ role: labels.role as Note["role"], text, at: labels.at }));
  });
}
