import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { advanceCloud, claimCloud, cloudView, readCloudClaim, triageNext } from "../agent/lib/cloud-queue";
import { triageFeedback } from "../agent/lib/cloud-models";
import { getFactory, prepareFactory, resolveFactory } from "../agent/lib/factory";
import { createFeedback } from "../agent/lib/factory-board";
import * as stores from "../agent/lib/store";
import { POST } from "../apps/web/app/api/feedback/route";
import { ownerAuth, ownerCookie } from "../apps/web/lib/owner";

vi.mock("../agent/lib/cloud-models", () => ({ triageFeedback: vi.fn() }));
const triage = vi.mocked(triageFeedback);
const origin = "https://deputy.example";
const report = { title: "Keyboard covers chat", details: "Opening the keyboard hides the latest reply." };
let root: string;
let store: ReturnType<typeof stores.sqliteStore>;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "deputy-cloud-"));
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

afterEach(() => {
  store.close();
  rmSync(root, { force: true, recursive: true });
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

async function request(input: object, cookie = ownerCookie(ownerAuth()!).split(";")[0]) {
  const request = new Request(origin + "/api/feedback", {
    method: "POST", headers: { origin, cookie, "content-type": "application/json" }, body: JSON.stringify(input),
  });
  return POST(request);
}

async function submit(input: object, cookie?: string) {
  return (await request("title" in input ? { ...input, submitToCloud: true } : input, cookie)).status;
}

async function ready() {
  expect(await submit(report)).toBe(204);
  await triageNext();
  return (await createFeedback(report)).id;
}

it("only queues new owner reports or explicit requests, even on duplicate post and restart", async () => {
  const { id } = await createFeedback(report);
  const duplicate = await request({ ...report, submitToCloud: true });
  expect(duplicate.status).toBe(200);
  expect(await duplicate.json()).toEqual({ status: "unqueued", canQueue: true });
  expect(await cloudView(id)).toBeUndefined();
  expect((await request({ ...report, title: "Legacy form" })).status).toBe(204);
  expect(await submit({ action: "queue", id }, "")).toBe(403);
  vi.stubEnv("DEPUTY_CLOUD_FACTORY", undefined);
  const old = { ...report, title: "Before opt in" };
  expect(await submit(old)).toBe(412);
  expect((await request(old)).status).toBe(204);
  expect(await submit({ action: "queue", id })).toBe(409);
  vi.stubEnv("DEPUTY_CLOUD_FACTORY", "1");
  await submit(old);
  await triageNext();
  expect(triage).not.toHaveBeenCalled();
  expect(await submit({ action: "queue", id })).toBe(204);
  expect(await submit({ action: "queue", id })).toBe(409);
  store.close();
  store = stores.sqliteStore(root);
  vi.mocked(stores.getStore).mockReturnValue(store);
  vi.stubEnv("DEPUTY_OWNER_RAILWAY_USER_ID", "other-owner");
  await triageNext();
  expect(triage).not.toHaveBeenCalled();
  vi.stubEnv("DEPUTY_OWNER_RAILWAY_USER_ID", "test-owner");
  await Promise.all([triageNext(), triageNext()]);
  expect(triage).toHaveBeenCalledExactlyOnceWith(report);
  expect((await cloudView(id))?.stage).toBe("ready");
  expect(fetch).not.toHaveBeenCalled();
});

it("reserves a cloud job once and projects role messages and only a validated draft", async () => {
  const id = await ready();
  expect(await (await request({ ...report, submitToCloud: true })).json()).toEqual({ status: "unqueued", canQueue: false });
  await triageNext();
  expect(triage).toHaveBeenCalledTimes(1);
  const [a, b] = await Promise.all([claimCloud("run-a"), claimCloud("run-b")]);
  expect([a, b].filter(Boolean)).toHaveLength(1);
  const run = a ? "run-a" : "run-b";
  expect(await readCloudClaim(id, "wrong")).toBeNull();
  await expect(prepareFactory(id)).rejects.toThrow("cloud");
  await expect(resolveFactory(id, "dismissed")).rejects.toThrow("cloud");
  const plan = () => advanceCloud(id, run, "plan", { phase: "planning", role: "Coder", text: "Looking at chat." });
  const result = await Promise.allSettled([plan(), plan()]);
  expect(result.filter(r => r.status === "fulfilled")).toHaveLength(1);
  await advanceCloud(id, run, "planning", { phase: "implement", role: "Coder", text: "Check scroll layout.", paths: ["chat.ts"] });
  expect((await readCloudClaim(id, run))?.paths).toEqual(["chat.ts"]);
  await advanceCloud(id, run, "implement", { phase: "implementing", role: "Coder", text: "Adjusting layout." });
  await advanceCloud(id, run, "implementing", { phase: "review", role: "Coder", text: "Added a regression test." });
  await advanceCloud(id, run, "review", { phase: "reviewing", role: "Tests", text: "Passed." });
  await advanceCloud(id, run, "reviewing", { phase: "publish", role: "Reviewer", text: "Fix matches the report." });
  const publish = (draftUrl: string) => advanceCloud(id, run, "publish", { phase: "draft", role: "Publisher", text: "Draft ready.", draftUrl });
  await expect(publish("https://example.com")).rejects.toThrow();
  const url = "https://github.com/keejkrej/deputy/pull/42";
  await publish(url);
  const item = await getFactory(id);
  expect(item?.cloud).toMatchObject({ stage: "draft", draftUrl: url });
  expect(item?.cloud?.messages.at(-1)).toMatchObject({ role: "Publisher", text: "Draft ready." });
  expect(JSON.stringify(item)).not.toContain(run);
  expect(await readCloudClaim(id, run)).toBeNull();
  await expect(prepareFactory(id)).rejects.toThrow();
  await expect(resolveFactory(id, "done")).rejects.toThrow("Verify");
  expect((await resolveFactory(id, "done", "Fixed and tested."))?.status).toBe("done");
});

it("T3 preparation fences a late triage reply without launching, and dismissal blocks retries", async () => {
  let start!: () => void;
  let finish!: (result: { actionable: boolean; summary: string }) => void;
  const submitted = new Promise<void>(resolve => { start = resolve; });
  const pending = new Promise<{ actionable: boolean; summary: string }>(resolve => { finish = resolve; });
  triage.mockImplementationOnce(() => { start(); return pending; });
  await submit(report);
  const { id } = await createFeedback(report);
  const sweep = triageNext();
  await submitted;
  expect(await prepareFactory(id)).toMatchObject({ stage: "proposed", cloud: { stage: "t3" } });
  finish({ actionable: true, summary: "Ready." });
  await sweep;
  expect(await claimCloud("run")).toBeNull();
  expect(await store.list("owner-approvals/")).toEqual([]);
  await resolveFactory(id, "dismissed");
  expect(await submit({ action: "queue", id })).toBe(409);
  expect(fetch).not.toHaveBeenCalled();
});

it("limits paid attempts to five per day including explicit retries", async () => {
  triage.mockRejectedValue(new Error("private provider failure"));
  const id = await ready();
  for (let i = 0; i < 5; i++) {
    expect(await submit({ action: "queue", id })).toBe(204);
    await triageNext();
  }
  expect(triage).toHaveBeenCalledTimes(5);
  const job = await cloudView(id);
  expect(job?.stage).toBe("queued");
  expect(job?.messages.at(-1)?.text).toContain("Daily limit");
  expect(JSON.stringify(job)).not.toContain("private provider failure");
  vi.spyOn(Date, "now").mockReturnValue(Date.now() + 86_400_000);
  await triageNext();
  expect(triage).toHaveBeenCalledTimes(6);
});

it("limits delayed worker claims independently of new triage and leaves overflow queued", async () => {
  const day = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(day);
  for (let n = 0; n < 6; n++) {
    if (n === 5) clock.mockReturnValue(day + 86_400_000);
    await submit({ ...report, title: "Keyboard " + n });
    await triageNext();
  }
  for (let n = 0; n < 5; n++) {
    const run = "run-" + n;
    const job = await claimCloud(run);
    expect(job?.id).toBeTruthy();
    await advanceCloud(job!.id, run, "plan", { phase: "attention", role: "Coder", text: "Check." });
  }
  expect(await claimCloud("deferred")).toBeNull();
  clock.mockReturnValue(day + 2 * 86_400_000);
  expect((await claimCloud("next-day"))?.title).toBe("Keyboard 5");
});

it("expires stale leases without reusing a workflow identity", async () => {
  const id = await ready();
  await claimCloud("first");
  const now = Date.now();
  vi.spyOn(Date, "now").mockReturnValue(now + 31 * 60_000);
  await triageNext();
  expect((await cloudView(id))?.stage).toBe("attention");
  expect(await submit({ action: "queue", id })).toBe(204);
  await triageNext();
  expect(await claimCloud("first")).toBeNull();
  expect((await claimCloud("second"))?.id).toBe(id);
  await expect(advanceCloud(id, "first", "plan", { phase: "planning", role: "Coder", text: "Stale." })).rejects.toThrow();
});

it.each(["plan", "review", "reviewing", "publish"] as const)(
  "recovers expired %s work without re-enabling cloud processing", async (phase) => {
    const id = await ready();
    await claimCloud("in-flight");
    if (phase !== "plan") {
      await advanceCloud(id, "in-flight", "plan", { phase, role: "Coder", text: "Working." });
    }
    vi.stubEnv("DEPUTY_CLOUD_FACTORY", undefined);
    await expect(prepareFactory(id)).rejects.toThrow("cloud");
    await expect(resolveFactory(id, "dismissed")).rejects.toThrow("cloud");
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 31 * 60_000);
    if (phase === "publish") {
      await expect(prepareFactory(id)).rejects.toThrow("cloud");
      expect((await cloudView(id))?.messages.at(-1)?.text).toContain("not confirmed");
      expect((await resolveFactory(id, "dismissed")).status).toBe("dismissed");
    } else {
      expect((await cloudView(id))?.stage).toBe("attention");
      expect((await prepareFactory(id)).stage).toBe("proposed");
    }
    expect(triage).toHaveBeenCalledTimes(1);
    expect(fetch).not.toHaveBeenCalled();
  },
);

it("retries an expired claim immediately after the dashboard reports a timeout", async () => {
  const id = await ready();
  await claimCloud("in-flight");
  expect(await submit({ action: "queue", id })).toBe(409);
  vi.spyOn(Date, "now").mockReturnValue(Date.now() + 31 * 60_000);
  expect((await cloudView(id))?.stage).toBe("attention");
  expect(await submit({ action: "queue", id })).toBe(204);
  expect(await submit({ action: "queue", id })).toBe(409);
  const queued = await cloudView(id);
  expect(queued?.stage).toBe("queued");
  expect(queued?.messages.at(-2)?.text).toContain("timed out");
  expect(triage).toHaveBeenCalledTimes(1);
});
