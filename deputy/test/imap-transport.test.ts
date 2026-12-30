import { spawn } from "node:child_process";
import { EventEmitter } from "node:events";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { pinLocalConversation, pruneLocalMessages, readHub, reviewLocalMessage } from "../agent/lib/hub";
import { localImapId } from "../agent/lib/hub/imap";
import { syncImapMail } from "../agent/lib/imap";
import { sqliteStore } from "../agent/lib/store";

vi.mock("node:os", async (load) => ({
  ...await load<typeof import("node:os")>(), userInfo: () => ({ homedir: dir }),
}));
vi.mock("node:child_process", () => ({ spawn: vi.fn() }));
const now = Date.parse("2026-12-10T12:00:00Z");
const cutoff = now - 30 * 86_400_000;
const profile = { sshHost: "reader.example.org", host: "imap.example.org", profile: "sample", file: "mail.json" };
const settings = (cutoff: number) => ({ host: profile.host, directory: profile.profile, file: profile.file, legacy: false, cutoff });
let dir: string;
let config: string;
let store: ReturnType<typeof sqliteStore>;
let controller: AbortController;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now });
  vi.stubEnv("NODE_ENV", "development");
  vi.stubEnv("DEPUTY_BEEPER_LOCAL", "1");
  vi.stubEnv("DEPUTY_HUB_IMAP", "1");
  vi.stubEnv("RAILWAY_SERVICE_ID", undefined);
  dir = mkdtempSync(join(tmpdir(), "deputy-mail-"));
  const folder = join(dir, ".config", "deputy");
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  config = join(folder, "imap.json");
  writeFileSync(config, JSON.stringify(profile), { mode: 0o600 });
  store = sqliteStore(dir);
  controller = new AbortController();
});
afterEach(() => {
  store.close();
  rmSync(dir, { recursive: true, force: true });
  vi.unstubAllEnvs();
  vi.useRealTimers();
  vi.resetAllMocks();
});

const header = { account: "a".repeat(64), validity: 9 };
function row(uid: number) {
  return { uid, from: "Synthetic", subject: "Example", text: "Hello", threadId: null, truncated: false };
}
function transport() {
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(), stdout: new PassThrough(), kill: vi.fn(),
  });
  const requests: unknown[] = [];
  child.stdin.on("data", (chunk: Buffer) => requests.push(JSON.parse(chunk.toString())));
  vi.mocked(spawn).mockReturnValueOnce(child as unknown as ReturnType<typeof spawn>);
  const send = (...frames: unknown[]) => {
    for (const frame of frames) child.stdout.write(JSON.stringify(frame) + "\n");
  };
  const finish = (...frames: unknown[]) => {
    send(...frames, []);
    child.stdout.end();
    child.emit("close", 0);
  };
  return { child, requests, send, finish };
}
const run = () => syncImapMail(store, controller.signal);

it("reconciles all sparse INBOX UIDs, skips the exact expiry boundary, and resumes without reading bodies again", async () => {
  const first = transport();
  const sync = run();
  const batch = [[900, now], [4, cutoff + 1000], [1, cutoff]];
  first.finish(header, batch, { ...row(900), truncated: true }, row(4));
  expect(await sync).toEqual({ checked: 3, imported: 2, skipped: 1, complete: true });
  expect(first.requests).toEqual([settings(cutoff), [900, 4]]);
  const page = await readHub(store);
  expect(page.messages.map((m) => m.occurredAt)).toEqual([now, cutoff + 1000].map((t) => new Date(t).toISOString()));
  expect(page.messages[0]).toMatchObject({ truncated: true, source: "lrz", delivery: "local" });
  expect(page.messages[0].conversationKey).not.toEqual(page.messages[1].conversationKey);
  expect(await store.list("")).toEqual([]);
  store.close();
  store = sqliteStore(dir);
  const next = transport();
  const retry = run();
  next.finish(header, [[902, now], ...batch], row(902));
  expect(await retry).toEqual({ checked: 4, imported: 1, skipped: 3, complete: true });
  expect(next.requests).toEqual([settings(cutoff), [902]]);
});

it("isolates separate mailboxes and UIDVALIDITY generations, and groups replies by the thread root", async () => {
  for (const meta of [header, { ...header, validity: 10 }, { ...header, account: "b".repeat(64) }]) {
    const pass = transport();
    const sync = run();
    pass.finish(meta, [[8, now], [5, now]], ...[8, 5].map((n) => ({ ...row(n), threadId: "c".repeat(64) })));
    expect(await sync).toMatchObject({ imported: 2 });
  }
  const { messages } = await readHub(store);
  expect(messages).toHaveLength(6);
  expect(new Set(messages.map((m) => m.conversationKey)).size).toBe(2);
});

it("proves only matched retained IDs on a successful UID scan, without refetching or changing existing messages", async () => {
  const first = transport();
  const sync = run();
  first.finish(header, [[8, now], [5, now]], row(8), row(5));
  await sync;
  const db = store.sqlite!;
  const origins = () => db.prepare("SELECT local_id, account FROM hub_lrz_origins").all();
  const mailbox = () => db.prepare("SELECT account, verified FROM hub_lrz_mailbox").get();
  const messages = () => db.prepare("SELECT * FROM hub_messages ORDER BY key").all();
  const original = messages();
  expect(origins()).toHaveLength(2);
  db.exec("DELETE FROM hub_lrz_origins; DELETE FROM hub_lrz_mailbox");
  const legacy = transport();
  const retry = run();
  legacy.finish(header, [[8, now], [5, cutoff]]);
  expect(await retry).toEqual({ checked: 2, imported: 0, skipped: 2, complete: true });
  expect(legacy.requests).toEqual([settings(cutoff), []]);
  expect(messages()).toEqual(original);
  expect(mailbox()).toEqual({ account: header.account, verified: now });
  const proof = { local_id: localImapId(header.account + ":INBOX:9:8"), account: header.account };
  expect(origins()).toEqual([proof]);

  const failed = transport();
  const attempt = run();
  failed.send({ ...header, account: "b".repeat(64) }, []);
  failed.child.stdout.end();
  failed.child.emit("close", 1);
  await expect(attempt).rejects.toThrow("unavailable");
  expect(mailbox()).toEqual({ account: header.account, verified: now });
  expect(origins()).toEqual([proof]);

  const switched = transport();
  const change = run();
  switched.finish({ ...header, account: "b".repeat(64) });
  await change;
  expect(mailbox()?.account).toBe("b".repeat(64));
  expect(origins()).toEqual([proof]);
  vi.setSystemTime(now + 31 * 86_400_000);
  expect(pruneLocalMessages(store)).toBe(2);
  expect(origins()).toEqual([]);
});

it("rechecks only legacy clipped projections once, guarding content and owner choices through restart", async () => {
  const first = transport();
  const sync = run();
  const batch = [5, 4, 3, 2, 1].map((n) => [n, now - (5 - n) * 1000]);
  first.finish(header, batch, ...batch.map(([n]) => ({ ...row(n), truncated: n !== 1 })));
  expect((await sync).imported).toBe(5);
  const [target, clipped, changed, owner] = (await readHub(store, { view: "discussions" })).messages;
  const db = store.sqlite!;
  // Simulate the original reader's unversioned rows and a subsequent owner revision.
  db.exec("UPDATE hub_messages SET revision=0");
  db.prepare("UPDATE hub_messages SET revision=2 WHERE key=?").run(owner.key);
  await reviewLocalMessage(store, { key: target.key, area: "personal", scope: "conversation" });
  await reviewLocalMessage(store, { key: target.key, quiet: true, discussionKey: target.discussionKey! });
  await pinLocalConversation(store, { conversationKey: target.conversationKey!, pinned: true });
  const payloads = () => db.prepare("SELECT key, payload, terms, expires FROM hub_messages ORDER BY key DESC").all();
  const original = payloads();
  vi.setSystemTime(now + 1000);
  const repair = transport();
  const pass = run();
  repair.finish(header, batch, row(5), { ...row(4), truncated: true }, { ...row(3), text: "Changed upstream" });
  expect(await pass).toEqual({ checked: 5, imported: 0, skipped: 5, complete: true });
  expect(repair.requests).toEqual([settings(cutoff + 1000), [5, 4, 3]]);
  const expected = JSON.parse(String(original[0].payload));
  expected.truncated = false;
  expect(payloads()).toEqual([{ ...original[0], payload: JSON.stringify(expected) }, ...original.slice(1)]);
  expect(expected.key).toBe(target.key);
  expect(clipped.truncated && changed.truncated).toBe(true);
  store.close();
  store = sqliteStore(dir);
  const next = transport();
  const again = run();
  next.finish(header, batch);
  expect((await again).skipped).toBe(5);
  expect(next.requests).toEqual([settings(cutoff + 1000), []]);
  const quiet = await readHub(store, { view: "discussions", visibility: "quiet" });
  expect(quiet.messages).toContainEqual(expect.objectContaining({
    key: target.key, area: "personal", quiet: true, truncated: false, conversationKey: target.conversationKey,
  }));
  expect((await readHub(store)).pinned).toContainEqual(expect.objectContaining({ conversationKey: target.conversationKey }));
  vi.setSystemTime(now + 31 * 86_400_000);
  expect(pruneLocalMessages(store)).toBe(5);
  expect(await store.list("")).toEqual([]);
});

it("reconciles an incomplete fetch on the next pass while preserving the other rows", async () => {
  const batch = [[8, now], [5, now], [1, now]];
  const pass = transport();
  const sync = run();
  pass.finish(header, [[9, null], ...batch], row(8), null, row(1));
  await expect(sync).rejects.toThrow("IMAP mail sync unavailable.");
  expect(pass.requests).toEqual([settings(cutoff), [8, 5, 1]]);
  expect((await readHub(store)).total).toBe(2);
  const retry = transport();
  const again = run();
  retry.finish(header, [[9, now], ...batch], row(9), row(5));
  expect(await again).toEqual({ checked: 4, imported: 2, skipped: 2, complete: true });
  expect(retry.requests).toEqual([settings(cutoff), [9, 5]]);
});

it("caps new bodies per pass and catches up older pages even with new arrivals", async () => {
  const uids = Array.from({ length: 270 }, (_, i) => 270 - i);
  const pass = transport();
  const sync = run();
  pass.send(header);
  for (let offset = 0; offset < uids.length; offset += 100) {
    const page = uids.slice(offset, offset + 100);
    pass.send(page.map((uid) => [uid, now]), ...page.filter((uid) => uid > 14).map(row));
  }
  pass.finish();
  expect(await sync).toEqual({ checked: 270, imported: 256, skipped: 0, complete: false });
  const next = transport();
  const retry = run();
  next.send(header, [[500, now]], row(500));
  for (let offset = 0; offset < uids.length; offset += 100) {
    const page = uids.slice(offset, offset + 100);
    next.send(page.map((uid) => [uid, now]), ...page.filter((uid) => uid <= 14).map(row));
  }
  next.finish();
  expect(await retry).toEqual({ checked: 271, imported: 15, skipped: 256, complete: true });
  expect((await readHub(store)).total).toBe(271);
});

it("connects only to the pinned system SSH destination with credentials, prompts, forwarding and diagnostics isolated", async () => {
  vi.stubEnv("BEEPER_ACCESS_TOKEN", "synthetic-only");
  vi.stubEnv("SSH_AUTH_SOCK", "unused");
  const pass = transport();
  const sync = run();
  pass.finish(header);
  expect(await sync).toEqual({ checked: 0, imported: 0, skipped: 0, complete: true });
  expect(spawn).toHaveBeenCalledTimes(1);
  expect(spawn).toHaveBeenCalledWith("/usr/bin/ssh", expect.arrayContaining([
    "-F", "/dev/null", "-T", "-oStrictHostKeyChecking=yes", "-oBatchMode=yes", "-oUpdateHostKeys=no",
    "-oPreferredAuthentications=publickey", "-oForwardAgent=no", "-oClearAllForwardings=yes", "reader.example.org",
  ]), {
    env: { PATH: "/usr/bin:/bin", LC_ALL: "C", SSH_ASKPASS_REQUIRE: "never" }, stdio: ["pipe", "pipe", "ignore"],
  });
  expect(pass.requests).toEqual([settings(cutoff)]);
});

it.each([
  ["NODE_ENV", "production"], ["DEPUTY_BEEPER_LOCAL", "0"], ["DEPUTY_HUB_IMAP", "0"], ["RAILWAY_SERVICE_ID", "hosted"],
])("never opens a remote process when %s disallows local mail", async (key, value) => {
  vi.stubEnv(key, value);
  await expect(run()).rejects.toThrow("IMAP mail sync unavailable.");
  expect(spawn).not.toHaveBeenCalled();
});

it("refuses an already cancelled pass and a non-SQLite store", async () => {
  await expect(syncImapMail({ ...store, sqlite: undefined }, controller.signal)).rejects.toThrow();
  controller.abort();
  await expect(run()).rejects.toThrow();
  expect(spawn).not.toHaveBeenCalled();
});

it.each(["abort", "timeout", "spawn", "oversize", "corrupt", "mismatch", "exit"])(
  "stops safely on %s and never surfaces a raw process or mailbox error", async (cause) => {
    if (cause === "timeout") vi.useFakeTimers({ now });
    const pass = transport();
    const sync = run();
    pass.send(header, [[8, now]]);
    if (cause === "abort") {
      pass.send(row(8));
      controller.abort();
    }
    if (cause === "timeout") vi.advanceTimersByTime(180_000);
    if (cause === "spawn") pass.child.emit("error", new Error("sensitive fixture"));
    if (cause === "oversize") pass.child.stdout.write("x".repeat(800_001));
    if (cause === "corrupt") pass.child.stdout.write("sensitive fixture\n");
    if (cause === "mismatch") pass.finish(row(1));
    if (cause === "exit") {
      pass.child.stdout.end();
      pass.child.emit("close", 1);
    }
    await expect(sync).rejects.toEqual(new Error("IMAP mail sync unavailable."));
    expect(pass.child.kill).toHaveBeenCalledWith("SIGKILL");
    expect((await readHub(store)).total).toBe(0);
  },
);


it("rejects untrusted host names, paths, exposed settings and missing profiles before starting SSH", async () => {
  for (const change of [{ sshHost: "-oOption" }, { host: "host/path" }, { profile: ".." }, { file: "dir/file" }, { arbitrary: "x" }]) {
    writeFileSync(config, JSON.stringify({ ...profile, ...change }));
    await expect(run()).rejects.toThrow("unavailable");
  }
  writeFileSync(config, JSON.stringify(profile));
  chmodSync(config, 0o644);
  await expect(run()).rejects.toThrow("unavailable");
  rmSync(config);
  await expect(run()).rejects.toThrow("unavailable");
  expect(spawn).not.toHaveBeenCalled();
});
