import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { sha256 } from "../agent/lib/crypto";
import { getFactory, listFactory, prepareFactory, resolveFactory, type FactoryItem } from "../agent/lib/factory";
import { createFeedback, getFeedback, linkFeedback } from "../agent/lib/factory-board";
import { getItem, listItems, updateItem } from "../agent/lib/items";
import { configuredOwnerScope } from "../agent/lib/owner-scope";
import * as stores from "../agent/lib/store";
import { AccountError } from "../agent/lib/t3/account-contract";
import { withLaunchItem } from "../agent/lib/t3/feedback-launch";
import { continueT3Run } from "../agent/lib/t3/follow-up";
import feedback from "../agent/tools/factory_feedback";
import itemUpdate from "../agent/tools/item_update";
import { pilotCall } from "./pilot-helpers";

const observation = { title: "Keyboard covers chat", details: "On Android reopening chat hides the latest response." };
const execute = feedback.execute as unknown as (input: object, ctx: unknown) => Promise<FactoryItem>;
const call = () => pilotCall("factory_feedback", {});
const run = { machine: "mac", environmentId: "example", threadId: "thread", runtimeMode: "full-access", runId: "private-run", grantId: "private-grant" };
let root: string;
let store: ReturnType<typeof stores.sqliteStore>;

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "deputy-factory-"));
  vi.stubEnv("DEPUTY_STORE_DIR", root);
  vi.stubEnv("PUBLIC_BASE_URL", "https://deputy.example");
  vi.stubEnv("DEPUTY_RAILWAY_CLIENT_ID", "test-client");
  vi.stubEnv("DEPUTY_OWNER_RAILWAY_USER_ID", "test-owner");
  vi.stubEnv("DEPUTY_SESSION_SECRET", "s".repeat(32));
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("Unexpected request")));
  store = stores.sqliteStore(root);
  vi.spyOn(stores, "getStore").mockReturnValue(store);
  await store.put("primary-chat/v1/" + configuredOwnerScope(), { sessionHash: sha256(call().session.id) });
});

afterEach(() => {
  store.close();
  rmSync(root, { force: true, recursive: true });
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

it("only accepts primary owner chat and keeps board intake independent of launch and approval", async () => {
  const { session } = call();
  for (const other of [{ ...session, schedule: {} }, { ...session, parent: {} }, { ...session, id: "another" }]) {
    await expect(execute({ action: "record", ...observation }, { session: other })).rejects.toThrow("owner chat");
  }
  expect(await listFactory()).toEqual([]);
  const { id } = await execute({ action: "record", ...observation }, call());
  expect(await execute({ action: "append", id, details: "Also on web." }, call())).toMatchObject({ notes: ["Also on web."] });
  expect(await execute({ action: "list", search: "keyboard" }, call())).toEqual({
    total: 1, items: [{ id, title: observation.title, stage: "open" }],
  });
  expect(await listItems(store)).toEqual([]);
  expect(await execute({ action: "dismiss", id }, call())).toMatchObject({ stage: "dismissed" });
  await expect(prepareFactory(id)).rejects.toThrow("closed");
  expect(fetch).not.toHaveBeenCalled();
});

it("recovers interrupted preparation, never issues approval and blocks stale starts after dismissal", async () => {
  const { id } = await createFeedback(observation);
  await linkFeedback(id, id);
  expect(await getFactory(id)).toMatchObject({ stage: "attention" });
  await Promise.all([prepareFactory(id), prepareFactory(id)]);
  expect(await listItems(store)).toMatchObject([{ id, status: "waiting_owner", notify: "silent", threads: [], trigger: "factory" }]);
  expect(await store.list("owner-approvals/")).toEqual([]);
  expect(await getFactory(id)).toMatchObject({ stage: "proposed", itemId: id });
  const update = itemUpdate.execute as unknown as (input: object) => Promise<unknown>;
  await expect(update({ id, status: "done" })).rejects.toThrow("factory_feedback");
  await expect(resolveFactory(id, "done", "No receipt")).rejects.toThrow("completed");
  await resolveFactory(id, "dismissed");
  expect((await getItem(store, id))?.status).toBe("dropped");
  await expect(withLaunchItem(store, id, "another", async () => {})).rejects.toThrow("existing feedback");
  expect(fetch).not.toHaveBeenCalled();
});

it("follows only confirmed runs, including resumed work, and requires review and evidence to close", async () => {
  const { id } = await createFeedback(observation);
  await prepareFactory(id);
  await updateItem(store, id, { addThread: { machine: "other", threadId: "fake", link: "private-fake", referenceOnly: true } });
  expect(await getFactory(id)).toMatchObject({ stage: "proposed", links: [] });
  await updateItem(store, id, {
    status: "dispatched", addThread: { ...run, supervised: false }, launch: run,
  });
  expect(await getFactory(id)).toMatchObject({ stage: "working", links: ["t3-thread://v2/example/thread"] });
  await expect(resolveFactory(id, "dismissed")).rejects.toThrow("monitoring");
  const item = (await getItem(store, id))!;
  await store.put("items/" + id, { ...item, t3Runs: [{ ...run, state: "failed", nextCheckAt: null }] });
  expect(await getFactory(id)).toMatchObject({ stage: "attention" });
  await expect(resolveFactory(id, "done", "No fix")).rejects.toThrow("completed");
  const next = { ...run, runId: "fresh-run" };
  expect(await continueT3Run(store, next, run.runId)).toBe(id);
  expect(await getFactory(id)).toMatchObject({ stage: "working" });
  await store.put("items/" + id, { ...item, status: "waiting_owner", t3Runs: [{ ...next, state: "completed", nextCheckAt: null }] });
  await expect(withLaunchItem(store, id, "another", async () => {})).rejects.toThrow("existing feedback");
  expect(await listFactory()).toMatchObject([{ stage: "review", status: "linked" }]);
  expect(JSON.stringify(await listFactory())).not.toContain("private-");
  await expect(resolveFactory(id, "done")).rejects.toThrow("verification");
  const details = "Android regression test now passes.";
  const resolved = await execute({ action: "done", id, details }, call());
  expect(resolved).toMatchObject({ stage: "done", notes: ["Verified: " + details] });
  expect(await resolveFactory(id, "done", details)).toEqual(resolved);
  expect((await getItem(store, id))?.status).toBe("done");
  expect((await getFeedback(id))?.status).toBe("done");
  expect(fetch).not.toHaveBeenCalled();
});

it("serializes approved launches with dismissal and binds uncertain recovery to the same command", async () => {
  const { id } = await createFeedback(observation);
  await prepareFactory(id);
  await expect(withLaunchItem(store, id, "preflight", async () => {
    throw new AccountError("provider_unavailable");
  })).rejects.toThrow(AccountError);
  let start!: () => void;
  let fail!: (reason: Error) => void;
  const started = new Promise<void>((resolve) => { start = resolve; });
  const pending = new Promise<void>((_, reject) => { fail = reject; });
  const attempt = withLaunchItem(store, id, "first", () => {
    start();
    return pending;
  });
  await started;
  const another = vi.fn(async () => {});
  await expect(withLaunchItem(store, id, "different", another)).rejects.toThrow("existing feedback");
  await expect(resolveFactory(id, "dismissed")).rejects.toThrow("pending");
  fail(new AccountError("uncertain"));
  await expect(attempt).rejects.toThrow(AccountError);
  expect(await getFactory(id)).toMatchObject({ stage: "attention" });
  const until = (await getItem(store, id))!.factoryLaunch!.until;
  vi.spyOn(Date, "now").mockReturnValue(until + 1);
  await expect(withLaunchItem(store, id, "different", another)).rejects.toThrow("existing feedback");
  expect(another).not.toHaveBeenCalled();
  await withLaunchItem(store, id, "first", async () => {
    await updateItem(store, id, { status: "dispatched", addThread: { ...run, supervised: false }, launch: run });
  });
  expect((await getItem(store, id))?.factoryLaunch).toBeUndefined();
  expect(await getFactory(id)).toMatchObject({ stage: "working" });
});
