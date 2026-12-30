import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { advanceCloud, claimCloud, cloudView, enqueueCloud, readCloudClaim, reconcileCloud, triageNext } from "../agent/lib/cloud-queue";
import { triageFeedback } from "../agent/lib/cloud-models";
import { getFactory, listFactoryPage, prepareFactory, resolveFactory } from "../agent/lib/factory";
import { closeFeedbackBoard, createFeedback, withBoard } from "../agent/lib/factory-board";
import * as tasks from "../agent/lib/factory-tasks";
import { configuredOwnerScope } from "../agent/lib/owner-scope";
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
  vi.stubEnv("DEPUTY_FACTORY_DISPATCH", undefined);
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
  await restart();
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

async function usage(kind: "triage" | "runner") {
  const keys = await store.list("cloud-factory/");
  const day = new Date(Date.now()).toISOString().slice(0, 10);
  const key = keys.find(k => k.endsWith("/usage/" + kind + "/" + day));
  return key ? (await store.get<{ count: number }>(key))!.value.count : 0;
}

it("spends only one of two remaining slots when claimants race for the same report", async () => {
  vi.spyOn(Date, "now").mockReturnValue(Date.now());
  for (let n = 0; n < 3; n++) {
    await submit({ ...report, title: "Keyboard " + n });
    await triageNext();
    const job = await claimCloud("prior-" + n);
    await advanceCloud(job!.id, "prior-" + n, "plan", { phase: "attention", role: "Coder", text: "Check." });
  }
  await submit(report);
  await Promise.all([triageNext(), triageNext()]);
  const jobs = await Promise.all([claimCloud("run-a"), claimCloud("run-b")]);
  expect(jobs.filter(Boolean)).toHaveLength(1);
  expect(triage).toHaveBeenCalledTimes(4);
  expect([await usage("triage"), await usage("runner")]).toEqual([4, 4]);
  expect((await store.list("cloud-factory/")).filter(k => k.includes("/runs/"))).toHaveLength(4);
});

it("rolls back both the daily slot and the run identity if committing the claim fails", async () => {
  const id = await ready();
  store.sqlite!.exec(`CREATE TRIGGER reject_claim BEFORE UPDATE ON records
    WHEN json_extract(NEW.value, '$.stage') = 'coding'
    BEGIN SELECT RAISE(ABORT, 'claim failed'); END;`);
  await expect(claimCloud("retry")).rejects.toThrow("claim failed");
  store.sqlite!.exec("DROP TRIGGER reject_claim");
  expect(await usage("runner")).toBe(0);
  expect((await claimCloud("retry"))?.id).toBe(id);
  expect(await usage("runner")).toBe(1);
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
    const steps = ["plan", "planning", "implement", "implementing", "review", "reviewing", "publish"] as const;
    for (let i = 0; i < steps.indexOf(phase); i++) {
      await advanceCloud(id, "in-flight", steps[i], { phase: steps[i + 1], role: "Coder", text: "Working." });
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

async function restart() {
  await closeFeedbackBoard();
  store.close();
  store = stores.sqliteStore(root);
  vi.mocked(stores.getStore).mockReturnValue(store);
}

function ledger(id: string) {
  return "cloud-factory/" + configuredOwnerScope() + "/jobs/" + id;
}

function taskRows() {
  return withBoard(async board => (await board.tasks.list({ channel: "deputy/factory", state: "all" }))
    .tasks.map(({ message }) => [message.labels.feedback, message.labels.step, message.task!.state]));
}

it("replays an interrupted Board write exactly once on restart, never on dashboard reads", async () => {
  const post = tasks.postProgress;
  vi.spyOn(tasks, "postProgress").mockImplementationOnce(async (...args) => {
    await post(...args);
    throw new Error("Lost response after Board persisted its copy.");
  });
  const saved = await createFeedback(report);
  await expect(enqueueCloud(saved)).rejects.toThrow("Lost response");
  await restart();
  const prior = await store.get(ledger(saved.id));
  const { items } = await listFactoryPage(50);
  expect(items[0].cloud?.messages).toHaveLength(1);
  expect(Object.keys(items[0].cloud!).sort()).toEqual(["messages", "stage"]);
  expect(await store.get(ledger(saved.id))).toEqual(prior);
  expect(await taskRows()).toHaveLength(0);
  expect(await claimCloud("runner")).toBeNull();
  expect(triage).not.toHaveBeenCalled();
  await Promise.all([reconcileCloud(), reconcileCloud()]);
  expect(await taskRows()).toHaveLength(5);
  expect((await tasks.readProgress(saved.id)).length).toBe(1);
  expect((await store.get(ledger(saved.id)))?.value).toMatchObject({ messages: [], seq: 1 });
  await triageNext();
  expect(triage).toHaveBeenCalledExactlyOnceWith(report);
  expect(await usage("triage")).toBe(1);
});

it("resumes a claimed successor after losing its acknowledgement without rerunning the preceding work", async () => {
  const id = await ready();
  const run = "runner";
  await claimCloud(run);
  await expect(advanceCloud(id, run, "plan", { phase: "publish", role: "Coder", text: "Skip." })).rejects.toThrow();
  for (const [from, phase] of [["plan", "planning"], ["planning", "implement"], ["implement", "implementing"]] as const)
    await advanceCloud(id, run, from, { phase, role: "Coder", text: phase });
  const claim = tasks.claimStep;
  vi.spyOn(tasks, "claimStep").mockImplementationOnce(async (...args) => {
    await claim(...args);
    throw new Error("Lost claim response.");
  });
  const implemented = () => advanceCloud(id, run, "implementing", { phase: "review", role: "Coder", text: "Changes prepared." });
  await expect(implemented()).rejects.toThrow("Lost claim");
  expect(await readCloudClaim(id, run)).toBeNull();
  await restart();
  await reconcileCloud();
  await reconcileCloud();
  expect((await readCloudClaim(id, run))?.phase).toBe("review");
  await expect(implemented()).rejects.toThrow();
  expect((await cloudView(id))?.messages.filter(m => m.text === "Changes prepared.")).toHaveLength(1);
  expect((await taskRows()).map(row => row[2])).toEqual(["completed", "completed", "claimed", "waiting", "waiting"]);
  expect([await usage("triage"), await usage("runner")]).toEqual([1, 1]);
});

it("repairs only eligible legacy plans, drains existing holders and preserves uncertain publication on restart", async () => {
  const note = { role: "Triage", text: "Previous result.", at: new Date().toISOString() };
  const existing = async (stage: string, extra?: object) => {
    const { id } = await createFeedback({ ...report, title: stage });
    await store.put(ledger(id), { id, stage, queuedAt: Date.now(), messages: [note], ...extra });
    return id;
  };
  const queued = await existing("queued");
  const ready = await existing("ready", { summary: "Previous result." });
  const uncertain = await existing("publishing", { lease: "legacy", phase: "publish", until: Date.now() - 10 });
  const inflight = await existing("coding", { lease: "active", phase: "plan", until: Date.now() + 60_000 });
  await existing("attention");
  await existing("t3");
  await restart();
  await reconcileCloud();
  await restart();
  await reconcileCloud();
  const rows = await taskRows();
  expect(rows).toHaveLength(10);
  expect(rows.filter(row => row[2] === "ready")).toEqual(expect.arrayContaining([
    [queued, "triage", "ready"], [ready, "implement", "ready"],
  ]));
  expect(await cloudView(ready)).toEqual({ stage: "ready", messages: [note] });
  expect((await readCloudClaim(inflight, "active"))?.phase).toBe("plan");
  expect((await cloudView(uncertain))?.messages.at(-1)?.text).toContain("not confirmed");
  await expect(prepareFactory(uncertain)).rejects.toThrow("cloud");
  expect(await submit({ action: "queue", id: uncertain })).toBe(409);
  expect([await usage("triage"), await usage("runner")]).toEqual([0, 0]);
  expect((await claimCloud("new"))?.id).toBe(ready);
  await triageNext();
  expect(triage).toHaveBeenCalledExactlyOnceWith({ ...report, title: "queued" });
  expect((await claimCloud("another"))?.id).toBe(queued);
  expect([await usage("triage"), await usage("runner")]).toEqual([1, 2]);
});

it("repairs one bounded page per tick without starving valid work behind an orphaned plan", async () => {
  const id = "itm_0000000000000000";
  for (let i = 0; i < 26; i++) {
    const key = "itm_" + i.toString(16).padStart(16, "0");
    await store.put(ledger(key), { id: key, stage: "attention", messages: [] });
  }
  const pages = vi.spyOn(store, "listPage" as const);
  const scans = vi.spyOn(store, "list");
  await reconcileCloud();
  expect((await store.get(ledger(id)))?.value).not.toHaveProperty("seq");
  await reconcileCloud();
  expect((await store.get(ledger(id)))?.value).toHaveProperty("seq", 0);
  expect(pages).toHaveBeenCalledTimes(2);
  expect(scans).not.toHaveBeenCalled();
  await tasks.ensureTasks({ id: "itm_1111111111111111", attempt: "orphan" });
  await submit(report);
  await triageNext();
  expect(triage).toHaveBeenCalledExactlyOnceWith(report);
  expect(await usage("triage")).toBe(1);
  expect(await tasks.claimReady("triage")).toBeNull();
});

it("reconciles while paused, allows triage alone and keeps existing runner receipts valid across pauses", async () => {
  vi.stubEnv("DEPUTY_FACTORY_DISPATCH", "paused");
  await submit(report);
  await triageNext();
  expect(await claimCloud("runner")).toBeNull();
  vi.stubEnv("DEPUTY_FACTORY_DISPATCH", "unexpected");
  await triageNext();
  expect(triage).not.toHaveBeenCalled();
  expect([await usage("triage"), await usage("runner")]).toEqual([0, 0]);
  vi.stubEnv("DEPUTY_FACTORY_DISPATCH", "triage");
  await triageNext();
  expect(await claimCloud("runner")).toBeNull();
  expect([await usage("triage"), await usage("runner")]).toEqual([1, 0]);
  vi.stubEnv("DEPUTY_FACTORY_DISPATCH", "active");
  const { id } = (await claimCloud("runner"))!;
  vi.stubEnv("DEPUTY_FACTORY_DISPATCH", "paused");
  expect((await readCloudClaim(id, "runner"))?.phase).toBe("plan");
  await advanceCloud(id, "runner", "plan", { phase: "attention", role: "Coder", text: "Stopped." });
  expect((await cloudView(id))?.stage).toBe("attention");
  expect([await usage("triage"), await usage("runner")]).toEqual([1, 1]);
  expect(await store.list("owner-approvals/")).toEqual([]);
  expect(fetch).not.toHaveBeenCalled();
});

it("binds a workflow identity once across concurrent claims on different SQLite connections", async () => {
  await ready();
  await submit({ ...report, title: "Keyboard overlaps input" });
  await triageNext();
  const peer = stores.sqliteStore(root);
  try {
    const local = store.transaction!;
    let calls = 0;
    vi.spyOn(store, "transaction").mockImplementation(fn => (++calls % 2 ? peer.transaction! : local)(fn));
    const claims = await Promise.all([claimCloud("same-run"), claimCloud("same-run")]);
    expect(calls).toBe(2);
    expect(claims.filter(Boolean)).toHaveLength(1);
    expect(await usage("runner")).toBe(1);
    const second = await claimCloud("next-run");
    expect(second?.id).toBeTruthy();
    expect(second?.id).not.toBe(claims.find(Boolean)?.id);
    expect(await usage("runner")).toBe(2);
  } finally {
    peer.close();
  }
});
