import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildSync } from "esbuild";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { admitFeedback, reconcileFeedback } from "../agent/lib/cloud-intake";
import { triageFeedback } from "../agent/lib/cloud-models";
import { cloudView, enqueueCloud, hasCloudRecord, leaveCloud } from "../agent/lib/cloud-queue";
import { sha256 } from "../agent/lib/crypto";
import {
  appendFeedback, closeFeedback, closeFeedbackBoard, createFeedback, feedbackChannel, linkFeedback, listFeedbackPage,
  postFeedback, withBoard,
} from "../agent/lib/factory-board";
import * as stores from "../agent/lib/store";
import schedule from "../agent/schedules/cloud-factory";
import { POST } from "../apps/web/app/api/feedback/route";
import { ownerAuth, ownerCookie } from "../apps/web/lib/owner";

vi.mock("../agent/lib/cloud-models", () => ({ triageFeedback: vi.fn() }));
const tick = () => (schedule as unknown as { run(): Promise<void> }).run();
const report = { title: "Keep chat position", details: "Opening the keyboard hides the latest reply." };
const triage = vi.mocked(triageFeedback);
const origin = "https://deputy.example";
let root: string;
let store: ReturnType<typeof stores.sqliteStore>;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "deputy-intake-"));
  vi.stubEnv("DEPUTY_STORE_DIR", root);
  vi.stubEnv("PUBLIC_BASE_URL", origin);
  vi.stubEnv("DEPUTY_RAILWAY_CLIENT_ID", "test-client");
  vi.stubEnv("DEPUTY_OWNER_RAILWAY_USER_ID", "test-owner");
  vi.stubEnv("DEPUTY_SESSION_SECRET", "s".repeat(32));
  vi.stubEnv("DEPUTY_CLOUD_FACTORY", "1");
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("Unexpected request")));
  store = stores.sqliteStore(root);
  vi.spyOn(stores, "getStore").mockReturnValue(store);
  triage.mockReset().mockResolvedValue({ actionable: true, summary: "Verify keyboard positioning." });
});

afterEach(async () => {
  await closeFeedbackBoard();
  store.close();
  rmSync(root, { force: true, recursive: true });
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

function submit({ title, details }: typeof report) {
  const cookie = ownerCookie(ownerAuth()!).split(";")[0];
  return POST(new Request(origin + "/api/feedback", {
    method: "POST", headers: { origin, cookie, "content-type": "application/json" },
    body: JSON.stringify({ title, details, submitToCloud: true }),
  }));
}

it("checks the original event once when the owner submits directly to cloud", async () => {
  await withBoard(async board => {
    const poll = vi.spyOn(board, "poll");
    expect((await submit(report)).status).toBe(204);
    expect(poll).toHaveBeenCalledTimes(1);
  });
});

it("recovers a committed opt-in once after the web process dies before enqueue", async () => {
  // Keep the schedule's own SQLite handle open across the separate web write.
  expect((await listFeedbackPage(1)).items).toEqual([]);
  const script = buildSync({
    stdin: {
      resolveDir: process.cwd(),
      contents: `import { postFeedback } from "./agent/lib/factory-board";
        await postFeedback(${JSON.stringify(report)}, true);
        process.kill(process.pid, "SIGKILL");`,
    },
    write: false, platform: "node", format: "esm", bundle: true, packages: "external",
  }).outputFiles[0].text;
  const child = spawnSync(process.execPath, ["--input-type=module", "-"], { input: script, encoding: "utf8" });
  expect(child.signal, child.stderr).toBe("SIGKILL");
  const [{ id }] = (await listFeedbackPage(1)).items;
  expect(await cloudView(id)).toBeUndefined();
  await tick();
  await tick();
  expect(triage).toHaveBeenCalledExactlyOnceWith(report);
  expect((await cloudView(id))?.stage).toBe("ready");
});

it("admits once across web and sweep races, including a lost reply after enqueue", async () => {
  const { feedback: item } = await postFeedback(report, true);
  const root = await withBoard(board => board.posted(item.id));
  expect(root).toMatchObject({ noSync: true, task: { state: "ready" }, labels: { cloud: "yes" } });
  await Promise.all([admitFeedback(item.id), admitFeedback(item.id), reconcileFeedback()]);
  expect((await cloudView(item.id))?.messages).toHaveLength(1);
  expect(await withBoard(async board => (await board.posted(item.id)).task?.state)).toBe("completed");

  const { feedback: other } = await postFeedback({ ...report, title: "Retry" }, true);
  await enqueueCloud(other);
  await reconcileFeedback();
  expect((await cloudView(other.id))?.messages).toHaveLength(1);
  expect(await withBoard(async board => (await board.posted(other.id)).task?.state)).toBe("completed");
  expect(triage).not.toHaveBeenCalled();
});

it("never infers consent from a duplicate, a late label, a linked or dismissed report, or a T3 reservation", async () => {
  const saved = await createFeedback(report);
  expect((await postFeedback(report, true)).queue).toBe(false);
  const relabeled = await createFeedback({ ...report, title: "No original consent" });
  await withBoard(async board => {
    const root = await board.posted(relabeled.id);
    await board.label(root.id, { set: { cloud: "yes" } });
    expect(await admitFeedback(relabeled.id)).toBe(false);
    await board.tasks.create({ re: root.id });
  });
  expect(await (await submit(relabeled)).json()).toEqual({ status: "unqueued", canQueue: true });
  expect(await admitFeedback(relabeled.id)).toBe(false);
  const { feedback: linked } = await postFeedback({ ...report, title: "Linked" }, true);
  await linkFeedback(linked.id, linked.id);
  const { feedback: dismissed } = await postFeedback({ ...report, title: "Dismissed" }, true);
  await closeFeedback(dismissed.id, "dismissed");
  const { feedback: reserved } = await postFeedback({ ...report, title: "Reserved" }, true);
  await leaveCloud(reserved.id, "t3");
  await tick();
  await tick();
  expect(await admitFeedback(relabeled.id)).toBe(false);
  for (const input of [saved, relabeled, linked, dismissed]) expect(await hasCloudRecord(input.id)).toBe(false);
  expect(await admitFeedback(reserved.id)).toBe(false);
  expect(triage).not.toHaveBeenCalled();
});

it("preserves original cloud consent across an interrupted claim and release", async () => {
  const { feedback: item } = await postFeedback(report, true);
  await withBoard(async board => {
    const root = await board.posted(item.id);
    const claim = await board.tasks.claim(root.id, { lease: 30 });
    await claim.release();
  });
  await closeFeedbackBoard();
  await tick();
  await tick();
  expect(triage).toHaveBeenCalledExactlyOnceWith(report);
  expect((await cloudView(item.id))?.stage).toBe("ready");
});

// Older submit handlers persisted this exact label only after an authenticated
// owner opted in. Plain saved and ambient reports never carried it.
async function legacy(title: string) {
  return withBoard(async (board, owner) => {
    const text = title + "\n" + report.details;
    const id = "itm_" + sha256(JSON.stringify([feedbackChannel, owner, text])).slice(0, 16);
    await board.post(feedbackChannel, { id, text, noSync: true, labels: { feedback: id, state: "open", cloud: "yes" } });
    return id;
  });
}

it("adopts stranded explicit legacy posts, respects pause and never retries prior attempts", async () => {
  const first = await legacy(report.title);
  const second = await legacy("Reserved for T3");
  await leaveCloud(second, "t3");
  vi.stubEnv("DEPUTY_CLOUD_FACTORY", "");
  await tick();
  expect(await hasCloudRecord(first)).toBe(false);
  vi.stubEnv("DEPUTY_CLOUD_FACTORY", "1");
  triage.mockResolvedValue({ actionable: false, summary: "More detail needed." });
  await tick();
  expect((await cloudView(first))?.stage).toBe("attention");
  expect(await withBoard(async board => (await board.posted(second)).task)).toBeUndefined();
  expect(await admitFeedback(first)).toBe(false);
  await tick();
  expect(triage).toHaveBeenCalledExactlyOnceWith(report);
});

it("persists the feed cursor, resumes a bounded backfill and recovers a missed ready event", async () => {
  for (let i = 0; i < 25; i++) await legacy("More " + i);
  const last = await legacy("Last");
  await createFeedback(report);
  await reconcileFeedback();
  expect(await hasCloudRecord(last)).toBe(false);
  await appendFeedback(last, "A new observation moves this thread to the newest page.");
  await closeFeedbackBoard();
  store.close();
  store = stores.sqliteStore(root);
  vi.mocked(stores.getStore).mockReturnValue(store);
  await reconcileFeedback();
  expect(await hasCloudRecord(last)).toBe(true);

  const late = await legacy("Arrived after the backfill");
  await reconcileFeedback();
  expect(await hasCloudRecord(late)).toBe(true);
  const { feedback: missed } = await postFeedback({ ...report, title: "Missed" }, true);
  const [key] = (await store.list("cloud-factory/")).filter(k => k.endsWith("/intake"));
  const head = await withBoard(board => board.poll({ channel: feedbackChannel, wait: 0 }));
  await store.put(key, head.cursor);
  await reconcileFeedback();
  expect(await hasCloudRecord(missed.id)).toBe(true);
  await store.put(key, "bad-cursor");
  await reconcileFeedback();
  expect((await store.get<string>(key))?.value).not.toBe("bad-cursor");
  expect(triage).not.toHaveBeenCalled();
}, 20_000);
