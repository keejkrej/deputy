import { spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import {
  chmodSync, existsSync, linkSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { request, type RequestOptions } from "node:https";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Readable } from "node:stream";
import { expect, it, onTestFinished, vi } from "vitest";

import { asEvent, messageId } from "../agent/lib/beeper/messages";
import { connectionKey, type Account } from "../agent/lib/beeper/status";
import { sha256 } from "../agent/lib/crypto";
import { recordLocalImapMail, recordLocalImapScan, recordLocalMessage } from "../agent/lib/hub/local";
import { mirrorCounts, writeMirrorBatch } from "../agent/lib/hub/mirror";
import { MIRROR_MAX_BYTES, MIRROR_MAX_MESSAGES, MirrorBatch } from "../agent/lib/hub/mirror-wire";
import { sqliteStore } from "../agent/lib/store";
import { runHubSync } from "../scripts/hub-sync";
import { shippedCatalog } from "./helpers";

vi.mock("node:https", () => ({ request: vi.fn() }));
const account: Account = {
  id: "fixture-account", identity: sha256("fixture-self"), source: "whatsapp", network: "WhatsApp",
  name: "fixture-profile", status: "connected",
};
const origin = "https://deputy.example.org";
const day = 86_400_000;
const lrzAccount = sha256("fixture-inbox");
const at = (days: number) => new Date(Date.now() - days * day).toISOString();

function responder(reply: (body: Buffer, n: number) => { status?: number; data: unknown }) {
  const calls: { url: string; options: RequestOptions; body: Buffer }[] = [];
  vi.mocked(request).mockImplementation(((url: string, options: RequestOptions, receive: (r: Readable) => void) => {
    const req = new EventEmitter();
    return Object.assign(req, {
      end(body: Buffer) {
        calls.push({ url, options, body });
        const { status, data } = reply(body, calls.length);
        const res = Readable.from([Buffer.from(JSON.stringify(data))]);
        receive(Object.assign(res, { statusCode: status ?? 200 }));
      },
    });
  }) as unknown as typeof request);
  return calls;
}

async function setup() {
  vi.stubEnv("DEPUTY_HUB_SYNC_ORIGIN", origin);
  onTestFinished(() => { vi.unstubAllEnvs(); });
  const home = realpathSync(mkdtempSync(join(tmpdir(), "deputy-sync-")));
  const dir = join(home, "store");
  const config = join(home, ".config", "deputy", "hub-sync", "config.json");
  const store = sqliteStore(dir);
  const db = store.sqlite!;
  onTestFinished(() => {
    store.close();
    rmSync(home, { recursive: true, force: true });
    vi.resetAllMocks();
  });
  for (const suffix of ["", "-shm", "-wal"]) chmodSync(join(dir, "deputy.db" + suffix), 0o600);
  const select = (...accounts: Account[]) => store.put(connectionKey, {
    accounts, subscriptions: accounts.map(({ id, identity }) => ({ id, identity })),
  });
  await select(account);
  const verifyMailbox = (owner = lrzAccount) => recordLocalImapScan(store, owner, []);
  verifyMailbox();
  const catalog = shippedCatalog();
  const chat = (id: string, days = 1, selected = account, senderID = "fixture-sender", text = "fixture-body") => {
    const row = { id, accountID: selected.id, chatID: "fixture-room", senderID, timestamp: at(days) };
    const room = { id: row.chatID, accountID: selected.id, type: "group" as const };
    const event = asEvent(selected, row, room, text, messageId(selected, row.chatID, id));
    return recordLocalMessage(store, catalog, selected.source, event, {
      linkedMessageKey: "whatsapp-" + "7".repeat(24), mentionsOwner: true,
    });
  };
  const mail = async (label: string, days = 2, text = "fixture-mail", owner = lrzAccount, verified = true) => {
    const id = [owner, "INBOX", 3, parseInt(sha256(label).slice(0, 7), 16)].join(":");
    const result = await recordLocalImapMail(store, {
      id, threadId: "fixture-thread", occurredAt: at(days), from: "fixture-from", subject: "fixture-subject", text,
    });
    if (verified) recordLocalImapScan(store, owner, [id]);
    return result;
  };
  const cli = (...args: string[]) => spawnSync(process.execPath, ["scripts/hub-sync.ts", ...args], {
    env: { HOME: home, DEPUTY_STORE_DIR: dir, DEPUTY_HUB_SYNC_ORIGIN: origin }, encoding: "utf8",
  });
  const report = vi.fn();
  const pause = vi.fn(async (_ms: number) => {});
  const signal = new AbortController();
  const run = (arg: string) => runHubSync([arg], { home, dir, report, pause, signal: signal.signal });
  return { db, dir, home, config, select, chat, mail, verifyMailbox, cli, run, report, pause, signal };
}

it("checks local scope without provisioning, uploading or modifying the collector", async () => {
  const { db, chat, mail, cli, config } = await setup();
  await chat("in");
  await mail("in");
  await chat("other", 2, { ...account, identity: sha256("other") });
  await chat("self", 2, account, "fixture-self");
  await chat("future", -1);
  const before = db.prepare("SELECT * FROM hub_messages").all();
  const dry = cli("--dry-run");
  expect(dry.status, dry.stderr).toBe(0);
  expect(JSON.parse(dry.stdout)).toMatchObject({ whatsapp: 1, lrz: 1 });
  expect(dry.stdout).not.toContain("fixture");
  expect(existsSync(config)).toBe(false);
  expect(db.prepare("SELECT * FROM hub_messages").all()).toEqual(before);
  expect(db.prepare("SELECT key FROM records").all()).toEqual([{ key: connectionKey }]);
});

it("creates an exclusive owner-only profile and emits only a digest to the provisioning pipe", async () => {
  const { config, cli, chat, dir } = await setup();
  await chat("in");
  const create = cli("--prepare");
  expect(create.status, create.stderr).toBe(0);
  expect(JSON.parse(create.stdout)).toEqual({ prepared: true });
  const { token, accountKey, ...other } = JSON.parse(readFileSync(config, "utf8"));
  expect(Buffer.from(token, "base64url")).toHaveLength(32);
  expect(accountKey).toBe(sha256(JSON.stringify([account.id, account.identity])));
  expect(other).toEqual({ origin, dir, lrzAccount });
  expect(statSync(dirname(config)).mode & 0o777).toBe(0o700);
  expect(statSync(config).mode & 0o777).toBe(0o600);
  expect(cli("--digest").stdout).toBe(sha256(token));
  expect(cli("--prepare").status).toBe(1);
  expect(cli("--digest").stdout).toBe(sha256(token));
  const invalid = cli("--once", "--token", "fixture-not-a-credential");
  expect(invalid.status).toBe(1);
  expect(invalid.stdout + invalid.stderr).not.toContain("fixture");
});

it("refuses exposed or redirected credentials, missing databases and changed account selections", async () => {
  const { db, dir, config, run, select, cli, chat } = await setup();
  await chat("in");
  await run("--prepare");
  const original = readFileSync(config);
  for (const [path, mode] of [[config, 0o600], [dirname(config), 0o700], [dir, 0o700]] as const) {
    chmodSync(path, mode | 0o044);
    await expect(run("--once")).rejects.toThrow();
    chmodSync(path, mode);
  }
  renameSync(config, config + ".other");
  symlinkSync(config + ".other", config);
  await expect(run("--once")).rejects.toThrow();
  rmSync(config);
  linkSync(config + ".other", config);
  await expect(run("--once")).rejects.toThrow();
  rmSync(config + ".other");
  writeFileSync(config, JSON.stringify({ ...JSON.parse(original.toString()), url: "https://example.test/" }));
  await expect(run("--once")).rejects.toThrow();
  writeFileSync(config, original);
  await select({ ...account, identity: sha256("changed") });
  await expect(run("--once")).rejects.toThrow("selection");
  await select(account, { ...account, id: "fixture-second" });
  await expect(run("--once")).rejects.toThrow("selection");
  await select();
  await expect(run("--once")).rejects.toThrow("selection");
  expect(request).not.toHaveBeenCalled();
  db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  renameSync(join(dir, "deputy.db"), join(dir, "moved.db"));
  expect(cli("--dry-run").status).toBe(1);
  expect(existsSync(join(dir, "deputy.db"))).toBe(false);
  symlinkSync(join(dir, "moved.db"), join(dir, "deputy.db"));
  expect(cli("--dry-run").status).toBe(1);
});

it("uploads only scoped fields and full retained text, respecting local choices and suppressing raw IDs", async () => {
  const { db, run, config, chat, mail, report } = await setup();
  const body = "ü".repeat(63_999) + "x";
  await mail("in", 1, body);
  await chat("in", 2, account, "fixture-sender", "fixture\x00-text\ud800");
  db.exec(`
    INSERT INTO hub_choices SELECT key, 'work', 0 FROM hub_messages WHERE source = 'whatsapp';
    INSERT INTO hub_choices SELECT conversation, 'personal', NULL FROM hub_messages WHERE source = 'whatsapp';
    UPDATE hub_messages SET payload = json_set(payload, '$.reason', 'fixture-secret', '$.metadata', 'fixture-extra');
  `);
  await chat("broker", 4);
  db.exec("UPDATE hub_messages SET local_id = NULL, broker_key = 'fixture' WHERE key = (SELECT min(key) FROM hub_messages)");
  await mail("wrong", 5);
  db.exec("UPDATE hub_messages SET payload = json_set(payload, '$.account', 'other') WHERE key = (SELECT min(key) FROM hub_messages)");
  await mail("expired", 6);
  db.exec("UPDATE hub_messages SET expires = 1 WHERE key = (SELECT min(key) FROM hub_messages)");
  await mail("wrong-source", 7);
  db.exec("UPDATE hub_messages SET payload = json_set(payload, '$.source', 'gmail') WHERE key = (SELECT min(key) FROM hub_messages)");
  await mail("wrong-status", 8);
  db.exec("UPDATE hub_messages SET payload = json_set(payload, '$.status', 'queued') WHERE key = (SELECT min(key) FROM hub_messages)");
  await mail("extra-time", 9);
  db.exec("UPDATE hub_messages SET expires = expires + 1000 WHERE key = (SELECT min(key) FROM hub_messages)");
  await run("--prepare");
  const remote = { sqlite: new DatabaseSync(":memory:") };
  onTestFinished(() => remote.sqlite.close());
  const owner = "0".repeat(64);
  const calls = responder((buffer) => {
    const data = JSON.parse(buffer.toString());
    return { data: data.verify ? mirrorCounts(remote, owner, data.digest) : writeMirrorBatch(remote, owner, data) };
  });
  const token = JSON.parse(readFileSync(config, "utf8")).token;
  expect(await run("--once")).toBe(true);
  expect(calls).toHaveLength(1);
  const call = calls[0];
  expect(call.url).toBe("https://deputy.example.org/api/hub/sync");
  expect(call.options).toMatchObject({ method: "POST", agent: false, rejectUnauthorized: true });
  expect(call.options.headers).toEqual({
    "content-type": "application/json", "content-length": call.body.length, authorization: "Bearer " + token,
  });
  const json = call.body.toString();
  const batch = MirrorBatch.parse(JSON.parse(json));
  expect(batch.messages).toHaveLength(2);
  expect(batch.messages[0]).toMatchObject({
    source: "whatsapp", chatName: "WhatsApp group", sender: "Unknown sender", senderKey: expect.stringMatching(/^[a-f0-9]{64}$/),
    text: "fixture-text�", mentionsOwner: true, linkedMessageKey: "whatsapp-" + "7".repeat(24),
    ownerArea: "work", conversationArea: "personal", quiet: false,
  });
  expect(batch.messages[1]).toMatchObject({ source: "lrz", chatName: "fixture-subject", sender: "fixture-from", text: body });
  for (const secret of [token, lrzAccount, "fixture-account", "fixture-profile", "fixture-room", "fixture-sender",
    "fixture-secret", "fixture-extra", "fixture-thread", "imap.example.org", "fixture-mail"]) expect(json).not.toContain(secret);
  expect(await run("--verify")).toBe(true);
  const digest = sha256(batch.messages.map((item) => sha256(JSON.stringify(item))).sort().join(""));
  expect(JSON.parse(calls[1].body.toString())).toEqual({ version: 1, verify: true, digest });
  expect(report).toHaveBeenLastCalledWith(expect.objectContaining({
    whatsapp: 1, lrz: 1, matches: true, hosted: { whatsapp: 1, lrz: 1 }, windowDays: 30, oldestAgeDays: 2,
  }));
  expect(JSON.stringify(report.mock.calls)).not.toContain("fixture");
  expect(JSON.stringify(report.mock.calls)).not.toContain(digest);
  db.exec("UPDATE hub_choices SET area = 'research' WHERE area = 'work'");
  expect(await run("--verify")).toBe(false); // Identical counts, different message content.
  expect(db.prepare("SELECT key FROM records").all()).toEqual([{ key: connectionKey }]);
});

it("splits by both encoded bytes and row count without losing an overflow row", async () => {
  const { chat, run, report } = await setup();
  await chat("large-1", 16, account, "fixture-sender", "\x01".repeat(100_000));
  await chat("large-2", 15, account, "fixture-sender", "\x02".repeat(100_000));
  for (let n = 0; n < 52; n++) await chat("small-" + n);
  await run("--prepare");
  const calls = responder((body) => ({
    data: { inserted: MirrorBatch.parse(JSON.parse(body.toString())).messages.length, updated: 0, ignored: 0 },
  }));
  expect(await run("--once")).toBe(true);
  const batches = calls.map(({ body }) => MirrorBatch.parse(JSON.parse(body.toString())));
  expect(batches.map(({ messages }) => messages.length)).toEqual([1, MIRROR_MAX_MESSAGES, 3]);
  expect(calls.every(({ body }) => body.length <= MIRROR_MAX_BYTES)).toBe(true);
  expect(new Set(batches.flatMap(({ messages }) => messages.map((message) => message.id))).size).toBe(54);
  expect(report).toHaveBeenLastCalledWith(expect.objectContaining({ whatsapp: 54, inserted: 54, invalid: 0 }));
});

it("retries a transient failure with the identical snapshot, rejects redirects, incomplete ACKs and private responses", async () => {
  const { mail, run, pause, report } = await setup();
  await mail("in");
  await run("--prepare");
  const data = { inserted: 0, updated: 0, ignored: 1 };
  const calls = responder((_, n) => n > 2 ? { data } : { status: n === 1 ? 503 : 429, data: "fixture-private" });
  expect(await run("--once")).toBe(true);
  expect(pause.mock.calls).toEqual([[1000], [2000]]);
  expect(calls).toHaveLength(3);
  expect(calls[0].body.equals(calls[2].body)).toBe(true);
  for (const [status, response, error] of [
    [302, "fixture-private", "rejected"], [403, "fixture-private", "authorization"],
    [200, { ...data, id: "fixture-private" }, "invalid_ack"], [200, { ...data, ignored: 0 }, "invalid_ack"],
    [200, "fixture".repeat(500), "invalid_ack"],
  ] as const) {
    const attempts = responder(() => ({ status, data: response }));
    await expect(run("--once")).rejects.toThrow(error);
    expect(attempts).toHaveLength(1);
  }
  responder(() => ({ data: { whatsapp: 0, lrz: 0, matches: false } }));
  expect(await run("--verify")).toBe(false);
  expect(report).toHaveBeenLastCalledWith(expect.objectContaining({ matches: false }));
  expect(JSON.stringify(report.mock.calls)).not.toContain("fixture");
});

it("rescans late rows, choices and revisions while skipping only ACKed versions", async () => {
  const { db, chat, mail, run, pause, signal } = await setup();
  await chat("first");
  await run("--prepare");
  const busy: unknown[] = [];
  const calls = responder(() => {
    busy.push(db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get()?.busy);
    return { data: { inserted: 1, updated: 0, ignored: 0 } };
  });
  pause.mockImplementation(async () => {
    switch (pause.mock.calls.length) {
      case 1: await mail("older", 29); break;
      case 2: break; // No changes.
      case 3: db.exec("INSERT INTO hub_choices SELECT conversation, 'research', NULL FROM hub_messages WHERE source = 'whatsapp'"); break;
      case 4: db.exec(`UPDATE hub_messages SET revision = revision + 1,
        payload = json_set(payload, '$.channel', 'social', '$.method', 'owner') WHERE source = 'whatsapp'`); break;
      default: signal.abort();
    }
  });
  expect(await run("--watch")).toBe(true);
  expect(pause.mock.calls).toEqual(Array(5).fill([30_000]));
  expect(busy).toEqual([0, 0, 0, 0]);
  const messages = calls.flatMap(({ body }) => MirrorBatch.parse(JSON.parse(body.toString())).messages);
  expect(messages.map((message) => message.source)).toEqual(["whatsapp", "lrz", "whatsapp", "whatsapp"]);
  expect(messages[2]).toMatchObject({ conversationArea: "research", id: messages[0].id });
  expect(messages[3]).toMatchObject({ channel: "social", method: "owner", id: messages[0].id });
});

it("resends a reverted choice after a lost ACK, and emits only a safe failure code", async () => {
  const { db, chat, run, pause, signal, report } = await setup();
  await chat("first");
  await run("--prepare");
  report.mockClear(); // Count only watch passes.
  const calls = responder((_, n) => ({ data: n === 2 ? { id: "fixture-private" } : { inserted: 1, updated: 0, ignored: 0 } }));
  pause.mockImplementation(async () => {
    if (pause.mock.calls.length === 1) db.exec("INSERT INTO hub_choices SELECT key, NULL, 1 FROM hub_messages");
    else if (pause.mock.calls.length === 2) db.exec("DELETE FROM hub_choices");
    else signal.abort();
  });
  await run("--watch");
  const items = calls.flatMap(({ body }) => MirrorBatch.parse(JSON.parse(body.toString())).messages);
  expect(items.map((item) => item.quiet)).toEqual([undefined, true, undefined]);
  expect(report.mock.calls[1]).toEqual([{ error: "invalid_ack" }]);
  expect(pause.mock.calls).toEqual([[30_000], [60_000], [30_000]]);
  expect(JSON.stringify(report.mock.calls)).not.toContain("fixture");
});

it("pins a fresh successful IMAP scan and never uploads an unverified, old or replacement mailbox", async () => {
  const { db, mail, verifyMailbox, run, report, config } = await setup();
  const other = sha256("fixture-other");
  await mail("old", 2, "fixture-other", other);
  await mail("legacy", 3, "fixture-unverified", lrzAccount, false);
  await mail("safe", 1, "fixture-approved");
  db.exec("DELETE FROM hub_lrz_mailbox");
  await expect(run("--prepare")).rejects.toThrow("lrz_unverified");
  verifyMailbox();
  db.exec("UPDATE hub_lrz_mailbox SET verified = verified - 660000");
  await expect(run("--prepare")).rejects.toThrow("lrz_unverified");
  expect(existsSync(config)).toBe(false);
  verifyMailbox();
  await run("--prepare");
  const calls = responder(() => ({ data: { inserted: 1, updated: 0, ignored: 0 } }));
  expect(await run("--once")).toBe(true);
  expect(report).toHaveBeenLastCalledWith(expect.objectContaining({ lrz: 1, unverifiedImap: 2 }));
  expect(calls[0].body.toString()).toContain("fixture-approved");
  expect(calls[0].body.toString()).not.toContain("fixture-other");
  expect(calls[0].body.toString()).not.toContain("fixture-unverified");
  await mail("other", 0, "fixture-replacement", other);
  await expect(run("--once")).rejects.toThrow("selection");
  const { lrzAccount: removed, ...oldProfile } = JSON.parse(readFileSync(config, "utf8"));
  expect(removed).toBe(lrzAccount);
  writeFileSync(config, JSON.stringify(oldProfile));
  await expect(run("--once")).rejects.toThrow();
  expect(calls).toHaveLength(1);
});

it("replays stale acknowledgments and periodically repairs missing hosted rows without an operator restart", async () => {
  const { chat, run, report, pause, signal } = await setup();
  await chat("in");
  await run("--prepare");
  const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now());
  onTestFinished(() => { clock.mockRestore(); });
  const calls = responder((body, index) => {
    if (JSON.parse(body.toString()).verify) return { data: { whatsapp: 0, lrz: 0, matches: false } };
    return { data: index === 1 ? { inserted: 0, updated: 0, ignored: 0, stale: 1 } : { inserted: 1, updated: 0, ignored: 0 } };
  });
  pause.mockImplementation(async () => {
    if (pause.mock.calls.length === 2) clock.mockReturnValue(Date.now() + 16 * 60_000);
    else clock.mockReturnValue(Date.now() + 30_000);
    if (calls.length >= 4 || pause.mock.calls.length > 6) signal.abort();
  });
  await run("--watch");
  const requests = calls.map(({ body }) => JSON.parse(body.toString()));
  expect(requests.map((request) => request.verify || false)).toEqual([false, false, true, false]);
  expect(requests[0].messages).toEqual(requests[1].messages);
  expect(requests[1].messages).toEqual(requests[3].messages);
  expect(requests[0].snapshotAt < requests[1].snapshotAt).toBe(true);
  expect(report).toHaveBeenCalledWith(expect.objectContaining({ stale: 1 }));
  expect(report).toHaveBeenCalledWith(expect.objectContaining({ matches: false }));
});

it("bounds one-shot retries for a stale snapshot and checks the account again between attempts", async () => {
  const { chat, run, pause, verifyMailbox } = await setup();
  await chat("in");
  await run("--prepare");
  const calls = responder(() => ({ data: { inserted: 0, updated: 0, ignored: 0, stale: 1 } }));
  expect(await run("--once")).toBe(false);
  expect(calls).toHaveLength(3);
  expect(pause.mock.calls).toEqual([[1000], [2000]]);
  pause.mockImplementation(async () => { verifyMailbox(sha256("replacement")); });
  await expect(run("--once")).rejects.toThrow("selection");
  expect(calls).toHaveLength(4);
});


it("accepts legacy mail only under the trusted adapter and never redirects an existing profile from the environment", async () => {
  const { config, db, mail, run } = await setup();
  await mail("previous");
  db.exec("UPDATE hub_messages SET payload=json_set(payload,'$.network','Example Inbox','$.account','imap.example.org')");
  await run("--prepare");
  const data = JSON.parse(readFileSync(config, "utf8"));
  delete data.origin;
  writeFileSync(config, JSON.stringify(data));
  vi.stubEnv("DEPUTY_HUB_SYNC_ORIGIN", "https://other.example.org");
  await expect(run("--once")).rejects.toThrow();
  expect(request).not.toHaveBeenCalled();
  writeFileSync(join(dirname(config), "..", "imap.json"), JSON.stringify({
    host: "imap.example.org", sshHost: "reader.example.org", file: "mail.json", profile: "sample",
    legacy: { origin, network: "Example Inbox" },
  }), { mode: 0o600 });
  const calls = responder(() => ({ data: { inserted: 1, updated: 0, ignored: 0 } }));
  expect(await run("--once")).toBe(true);
  expect(calls[0]?.url).toBe(origin + "/api/hub/sync");
  expect(calls[0]?.body.toString()).not.toContain("imap.example.org");
});

it.each(["http://example.org", "https://example.org/other", "https://foo@example.org", "https://example.org/"])(
  "refuses noncanonical or unsafe sync origin %s", async value => {
    const { run } = await setup();
    vi.stubEnv("DEPUTY_HUB_SYNC_ORIGIN", value);
    await expect(run("--prepare")).rejects.toThrow();
    expect(request).not.toHaveBeenCalled();
  },
);
