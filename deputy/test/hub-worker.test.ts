import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";

import { readBeeperStatus, requestBeeperDiscovery, workerKey } from "../agent/lib/beeper/status";
import { readHub } from "../agent/lib/hub";
import * as apple from "../agent/lib/hub/apple-triage";
import { LocalClassifierUnavailable } from "../agent/lib/hub/classifier";
import { sqliteStore } from "../agent/lib/store";
import { classifyLocally, pollImapLocally, receiver } from "../scripts/hub-worker";
import { shippedCatalog } from "./helpers";

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "deputy-hub-worker-"));
  const store = sqliteStore(dir);
  onTestFinished(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, store };
}

it("queues both sources using the bundled catalog and refuses an unsafe trigger before writing", async () => {
  const { store } = setup();
  const event = { id: "one", type: "message.received", text: "Hello", data: { chat_kind: "dm" } };
  const rules = shippedCatalog();
  const unsafe = receiver(store, { rules: {
    ...rules, triggers: rules.triggers.map((trigger) => ({ ...trigger, deliver: "immediate" })),
  } });
  await expect(unsafe("whatsapp", event)).rejects.toThrow("only queues");
  await expect(receiver(store)("whatsapp", event, { historical: true })).rejects.toThrow("Historical");
  await expect(receiver(store)("beeper", { ...event, type: "other" })).rejects.toThrow("only queues");
  expect(await store.list("events/")).toEqual([]);
  await receiver(store)("whatsapp", event);
  await receiver(store)("beeper", event);
  const rows = (await readHub(store, { status: "queued" })).messages;
  expect(rows.map((message) => message.source).sort()).toEqual(["beeper", "whatsapp"]);
});

it("keeps local live and historical messages out of all agent events and queues", async () => {
  const { store } = setup();
  const local = receiver(store, { localReview: true });
  for (const historical of [true, false]) {
    await local("whatsapp", {
      id: historical ? "old" : "new", type: "message.received", occurredAt: new Date().toISOString(),
      text: "Can you pick up the tickets?", data: { account: "test", chat_kind: "group", chat_id: "room" },
    }, { historical });
  }
  const rows = (await readHub(store)).messages;
  expect(rows).toHaveLength(2);
  expect(rows.every((row) => row.status === "local" && row.delivery === "local")).toBe(true);
  for (const path of ["events/", "inbox/", "queue/", "items/"]) expect(await store.list(path)).toEqual([]);
});

it("keeps scanning after a refusal and replaces only a failed helper, without losing its row", async () => {
  const { store } = setup();
  const local = receiver(store, { localReview: true });
  const add = (id: string) => local("whatsapp", {
    id, type: "message.received", occurredAt: new Date().toISOString(),
    text: "The files are all there", data: { account: "test", chat_kind: "group", chat_id: "room" },
  });
  const first = {
    classify: vi.fn().mockResolvedValueOnce(null).mockRejectedValueOnce(new LocalClassifierUnavailable()),
    close: vi.fn(),
  };
  const second = { classify: vi.fn(async () => "updates" as const), close: vi.fn() };
  const create = vi.spyOn(apple, "createAppleTriage").mockReturnValueOnce(first).mockReturnValue(second);
  onTestFinished(() => { create.mockRestore(); });
  const controller = new AbortController();
  await add("refused");
  const pauses: number[] = [];
  await classifyLocally(store, controller.signal, async (ms) => {
    pauses.push(ms);
    if (pauses.length === 1) await add("retry");
    if (pauses.length === 2) {
      expect(first.close).toHaveBeenCalledTimes(1);
      expect(store.sqlite!.prepare("SELECT COUNT(*) AS n FROM hub_messages WHERE pending = 1").get()?.n).toBe(1);
    }
    if (pauses.length >= 4) controller.abort();
  });
  expect(pauses).toEqual([250, 30_000, 25, 1_000]);
  expect(create).toHaveBeenCalledTimes(2);
  expect(second.classify).toHaveBeenCalledTimes(1);
  expect(second.close).toHaveBeenCalledTimes(1);
  const { messages } = await readHub(store);
  expect(messages.map((row) => row.method).sort()).toEqual(["apple", "rules"]);
  expect(await store.list("events/")).toEqual([]);
});

it("cancels the retry timer on lease loss, even when starting the helper failed", async () => {
  const { store } = setup();
  const create = vi.spyOn(apple, "createAppleTriage").mockImplementation(() => {
    throw new LocalClassifierUnavailable();
  });
  const controller = new AbortController();
  onTestFinished(() => { controller.abort(); create.mockRestore(); });
  const active = Promise.allSettled([classifyLocally(store, controller.signal)]);
  await vi.waitFor(() => expect(create).toHaveBeenCalledTimes(1));
  controller.abort();
  const [result] = await active;
  expect(result).toMatchObject({ status: "rejected", reason: { name: "AbortError" } });
  expect(create).toHaveBeenCalledTimes(1);
});

it("retries IMAP privately under the listener lease and catches up without Beeper", async () => {
  const { store } = setup();
  const controller = new AbortController();
  const key = "lrz/status/test-worker";
  await store.put(workerKey, "test-worker");
  const sync = vi.fn(async () => {
    expect((await store.get(key))?.value).toMatchObject({ state: "syncing" });
    const pass = sync.mock.calls.length;
    if (pass <= 6 || pass === 9) throw new Error("private provider details");
    return { complete: pass !== 7, skipped: 3 };
  });
  const pauses: number[] = [];
  const states: unknown[] = [];
  await pollImapLocally(store, controller.signal, sync, async (ms) => {
    pauses.push(ms);
    states.push((await store.get(key))?.value);
    if (pauses.length === 9) controller.abort();
  });
  expect(pauses).toEqual([30_000, 60_000, 120_000, 240_000, 300_000, 300_000, 15_000, 180_000, 30_000]);
  expect(states[0]).toEqual({ state: "error", checkedAt: null, skipped: 0 });
  expect(states[6]).toEqual({ state: "partial", checkedAt: expect.any(String), skipped: 3 });
  expect(states[7]).toEqual({ state: "connected", checkedAt: expect.any(String), skipped: 3 });
  expect(states[8]).toEqual({ ...states[7]!, state: "error" });
  expect(JSON.stringify(states)).not.toContain("private provider details");
  expect(await store.get(key)).toBeNull();
});

it("does not start IMAP without a lease or continue under a replacement worker", async () => {
  const { store } = setup();
  const controller = new AbortController();
  const sync = vi.fn(async () => ({ complete: true, skipped: 0 }));
  await pollImapLocally(store, controller.signal, sync);
  expect(sync).not.toHaveBeenCalled();
  await store.put(workerKey, "first");
  await pollImapLocally(store, controller.signal, sync, async () => {
    await store.put(workerKey, "replacement");
    await store.put("lrz/status/replacement", { state: "syncing" });
  });
  expect(sync).toHaveBeenCalledTimes(1);
  expect(await store.get("lrz/status/first")).toBeNull();
  expect((await store.get("lrz/status/replacement"))?.value).toEqual({ state: "syncing" });
});

it("aborts the IMAP retry timer immediately on shutdown", async () => {
  const { store } = setup();
  await store.put(workerKey, "test-worker");
  const controller = new AbortController();
  onTestFinished(() => controller.abort());
  const sync = vi.fn(async () => { throw new Error("offline"); });
  const active = Promise.allSettled([pollImapLocally(store, controller.signal, sync)]);
  await vi.waitFor(async () => {
    expect((await store.get("lrz/status/test-worker"))?.value).toMatchObject({ state: "error" });
  });
  controller.abort();
  const [result] = await active;
  expect(result).toMatchObject({ status: "rejected", reason: { name: "AbortError" } });
  expect(sync).toHaveBeenCalledTimes(1);
  expect(await store.get("lrz/status/test-worker")).toBeNull();
});

it("prunes expired local review rows without an open dashboard, connected account or classifier", async () => {
  const { dir, store } = setup();
  await receiver(store, { localReview: true })("whatsapp", {
    id: "expired", type: "message.received", occurredAt: new Date().toISOString(),
    text: "Hello", data: { account: "test", chat_kind: "dm", chat_id: "room" },
  });
  expect(store.sqlite!.prepare("UPDATE hub_messages SET expires = 1").run().changes).toBe(1);
  const worker = spawn(process.execPath, ["generated/hub-worker.mjs"], {
    env: { NODE_ENV: "development", DEPUTY_BEEPER_LOCAL: "1", DEPUTY_STORE: "sqlite", DEPUTY_STORE_DIR: dir },
    stdio: ["ignore", "ignore", "ignore", "ipc"],
  });
  const exited = once(worker, "exit");
  onTestFinished(async () => {
    if (worker.exitCode === null && worker.signalCode === null) worker.kill("SIGKILL");
    await exited;
  });
  await vi.waitFor(() => {
    expect(store.sqlite!.prepare("SELECT 1 FROM hub_messages").get()).toBeUndefined();
  }, { timeout: 5000 });
  worker.kill("SIGTERM");
  expect(await exited).toEqual([0, null]);
  expect(await store.get(workerKey)).toBeNull();
}, 10_000);

it("starts the packaged listener offline, discovers only on request, and releases its lease on parent exit", async () => {
  const { dir, store } = setup();
  const token = randomBytes(32).toString("base64url");
  const calls: string[] = [];
  const server = createServer((request, response) => {
    calls.push(request.url ?? "");
    response.writeHead(request.headers.authorization === "Bearer " + token ? 200 : 403);
    response.end("[]");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing mock address");
  const worker = spawn(process.execPath, ["generated/hub-worker.mjs"], {
    env: {
      NODE_ENV: "production", DEPUTY_STORE: "sqlite", DEPUTY_STORE_DIR: dir,
      BEEPER_BASE_URL: "http://127.0.0.1:" + address.port,
    },
    stdio: ["pipe", "pipe", "pipe", "ipc"],
  });
  // Node can emit only "exit" after the parent explicitly disconnects the IPC channel.
  const exited = once(worker, "exit");
  onTestFinished(async () => {
    if (worker.exitCode === null && worker.signalCode === null) worker.kill("SIGKILL");
    await exited;
    server.close();
  });
  let output = "";
  worker.stdout!.on("data", (chunk) => { output += chunk; });
  worker.stderr!.on("data", (chunk) => { output += chunk; });
  worker.stdin!.end(token);
  const state = async () => (await readBeeperStatus(store)).state;
  await vi.waitFor(async () => expect(await state()).toBe("disconnected"), { timeout: 5000 });
  expect(calls).toEqual([]);
  await requestBeeperDiscovery(store);
  await vi.waitFor(async () => expect(await state()).toBe("ready"), { timeout: 5000 });
  expect(calls).toEqual(["/v1/accounts"]);
  worker.disconnect();
  expect(await exited).toEqual([0, null]);
  expect(await store.get(workerKey)).toBeNull();
  expect(output.includes(token)).toBe(false);
}, 15_000);
