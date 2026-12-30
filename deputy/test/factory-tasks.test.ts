import { randomBytes, randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { closeFeedbackBoard, createFeedback, listFeedback, withBoard } from "../agent/lib/factory-board";
import {
  claimReady, claimStep, ensureTasks, postProgress, readProgress, settleTask, stopTasks, type Attempt,
} from "../agent/lib/factory-tasks";

let dir: string;
let ref: Attempt;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "deputy-tasks-"));
  vi.stubEnv("DEPUTY_STORE_DIR", dir);
  vi.stubEnv("DEPUTY_OWNER_RAILWAY_USER_ID", "test-owner");
  vi.stubEnv("DEPUTY_RAILWAY_CLIENT_ID", "app");
  vi.stubEnv("DEPUTY_SESSION_SECRET", "s".repeat(32));
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("No external calls")));
  const { id } = await createFeedback({ title: "Keyboard", details: "Keep chat visible." });
  ref = { id, attempt: randomUUID() };
});

afterEach(async () => {
  await closeFeedbackBoard();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await rm(dir, { recursive: true, force: true });
});

function tasks() {
  return withBoard(async board => (await board.tasks.list({ channel: "deputy/factory", state: "all" }))
    .tasks.map(thread => thread.message));
}

it("atomically mirrors one plan across handles without starting work and gates review on both receipts", async () => {
  await Promise.all([ensureTasks(ref), ensureTasks(ref)]);
  const roots = await tasks();
  expect(roots).toHaveLength(5);
  expect(roots.every(row => row.noSync)).toBe(true);
  expect(roots.map(row => row.task!.state)).toEqual(["ready", "waiting", "waiting", "waiting", "waiting"]);
  expect(roots[3].task!.needs).toEqual([roots[1].id, roots[2].id]);
  expect(await listFeedback()).toHaveLength(1);
  expect(await claimReady("implement")).toBeNull();
  const triage = await claimReady("triage");
  await settleTask(triage!, "complete");
  await settleTask(triage!, "complete");
  await ensureTasks(ref);
  expect(await claimStep(ref, "triage")).toBeNull();
  const implementation = await claimReady("implement");
  await expect(claimStep(ref, "review")).rejects.toMatchObject({ code: "task_waiting" });
  await settleTask(implementation!, "complete");
  const token = randomBytes(32).toString("base64url");
  const checks = await claimStep(ref, "tests", token);
  expect(await claimStep(ref, "tests", token)).toEqual(checks);
  await expect(claimStep(ref, "tests")).rejects.toMatchObject({ code: "task_claimed" });
  await expect(claimStep(ref, "review")).rejects.toMatchObject({ code: "task_waiting" });
  await settleTask(checks!, "complete");
  const review = await claimStep(ref, "review");
  await expect(claimStep(ref, "publish")).rejects.toMatchObject({ code: "task_waiting" });
  await settleTask(review!, "complete");
  await settleTask((await claimStep(ref, "publish"))!, "complete");
  expect((await tasks()).every(row => row.task!.state === "completed")).toBe(true);
  expect(fetch).not.toHaveBeenCalled();
});

it("recovers an orphaned pre-ledger reservation without letting stale holders settle the replacement", async () => {
  await ensureTasks(ref);
  const [a, b] = await Promise.all([claimReady("triage"), claimReady("triage")]);
  expect([a, b].filter(Boolean)).toHaveLength(1);
  const orphan = (a ?? b)!;
  expect(await claimReady("triage")).toBeNull();
  vi.spyOn(Date, "now").mockReturnValue(Date.parse(orphan.until) + 1);
  const next = await claimReady("triage");
  expect(next).toMatchObject({ ...ref, taskId: orphan.taskId, epoch: orphan.epoch + 1 });
  await expect(settleTask(orphan, "complete")).rejects.toMatchObject({ code: "task_claimed" });
  await settleTask(orphan, "release");
  expect(await claimReady("triage")).toBeNull();
  await settleTask(next!, "release");
  expect(await claimReady("triage")).toMatchObject(ref);
});

it("replays a committed result after expiry, never a paid action, and isolates canceled generations", async () => {
  await ensureTasks(ref);
  const claim = (await claimReady("triage"))!;
  vi.spyOn(Date, "now").mockReturnValue(Date.parse(claim.until) + 1);
  await settleTask(claim, "complete");
  expect(await claimReady("triage")).toBeNull();
  const runner = (await claimReady("implement"))!;
  await stopTasks(ref);
  await stopTasks(ref);
  expect((await tasks()).map(row => row.task!.state)).toEqual(["completed", "canceled", "canceled", "canceled", "canceled"]);
  const retry = { ...ref, attempt: randomUUID() };
  await ensureTasks(retry);
  await expect(settleTask(runner, "complete")).rejects.toThrow();
  expect(await claimReady("implement")).toBeNull();
  expect(await claimReady("triage")).toMatchObject(retry);
});

it("stores only private, attributed progress and returns a bounded sequence across retries", async () => {
  const at = new Date().toISOString();
  const note = { role: "Coder" as const, text: "Preparing changes.", at };
  expect(await readProgress(ref.id)).toEqual([]);
  await Promise.all([postProgress(ref, 1, note), postProgress(ref, 1, note)]);
  expect(await readProgress(ref.id)).toEqual([note]);
  const reply = await withBoard(async board =>
    (await board.thread((await board.posted("progress-" + ref.id)).id)).replies[0]);
  expect(reply).toMatchObject({ noSync: true, author: { handle: "coder" } });
  for (let seq = 2; seq <= 40; seq++) await postProgress(ref, seq, { ...note, text: String(seq) });
  await postProgress({ ...ref, attempt: randomUUID() }, 41, { ...note, role: "Triage", text: "New attempt" });
  const progress = await readProgress(ref.id);
  expect(progress).toHaveLength(40);
  expect(progress[0].text).toBe("2");
  expect(progress.at(-1)).toEqual({ role: "Triage", text: "New attempt", at });
  expect((await readProgress(ref.id, 41)).at(-1)?.text).toBe("40");
  expect((await listFeedback())[0].noteCount).toBe(0);
  vi.stubEnv("DEPUTY_OWNER_RAILWAY_USER_ID", "different-owner");
  expect(await readProgress(ref.id)).toEqual([]);
  expect(await tasks()).toEqual([]);
});
