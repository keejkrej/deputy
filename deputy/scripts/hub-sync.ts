import { createHash, randomBytes } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, writeFileSync, type Stats } from "node:fs";
import { request } from "node:https";
import { homedir } from "node:os";
import { isAbsolute, join, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as wait } from "node:timers/promises";
import { z } from "zod";

import type { HubMessage } from "../agent/lib/hub/contracts";
import type { MirrorMessage } from "../agent/lib/hub/mirror-wire";

// Node runs this standalone .ts file directly. Its imports need explicit extensions.
const adapter = "../agent/lib/imap/config.ts";
const { imapProfile, syncOrigin }: typeof import("../agent/lib/imap/config") = await import(adapter);
const wire = "../agent/lib/hub/mirror-wire.ts";
const {
  isMirrorDisplayName, MIRROR_MAX_BYTES, MIRROR_MAX_MESSAGES, MIRROR_MAX_SKEW_MS, MIRROR_WINDOW_DAYS, MirrorMessage: messageSchema,
}: typeof import("../agent/lib/hub/mirror-wire") = await import(wire);

const windowMs = MIRROR_WINDOW_DAYS * 86_400_000;
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const profile = z.strictObject({
  origin: syncOrigin, dir: z.string().refine(isAbsolute), accountKey: digest, lrzAccount: digest,
  token: z.string().regex(/^[\w-]{43}$/).refine((value) => Buffer.from(value, "base64url").toString("base64url") === value),
});
type Profile = z.infer<typeof profile>;
class SyncError extends Error {}

function privateFile(stat: Stats) {
  if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid?.() || (stat.mode & 0o777) !== 0o600) {
    throw new SyncError("unsafe_file");
  }
}

function configPath(home: string, create: boolean) {
  let path = realpathSync(home);
  const repo = join(import.meta.dirname, "../..") + sep;
  if ((path + sep).startsWith(repo)) throw new SyncError("unsafe_config");
  for (const part of [".config", "deputy", "hub-sync"]) {
    path = join(path, part);
    if (create && !lstatSync(path, { throwIfNoEntry: false })) mkdirSync(path, { mode: 0o700 });
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (!stat) return;
    if (!stat.isDirectory() || stat.uid !== process.getuid?.() ||
        (part === "hub-sync" ? (stat.mode & 0o777) !== 0o700 : (stat.mode & 0o022) !== 0)) {
      throw new SyncError("unsafe_config");
    }
  }
  return join(path, "config.json");
}

function readConfig(home: string) {
  const path = configPath(home, false);
  if (!path || !lstatSync(path, { throwIfNoEntry: false })) return;
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    privateFile(stat);
    if (stat.size > 4096) throw new SyncError("unsafe_config");
    const raw = JSON.parse(readFileSync(fd, "utf8"));
    // Pre-origin profiles are accepted only with an operator-pinned local adapter.
    if (raw && raw.origin === undefined) raw.origin = imapProfile(home)?.legacy?.origin;
    return profile.parse(raw);
  } finally {
    closeSync(fd);
  }
}

// Never call getStore, hubLocalConfig or any local initializer. Even a dry run must not
// create a database, prune a record, load the local encryption key or start a connector.
function openProjection(dir: string) {
  const stat = lstatSync(dir);
  if (!isAbsolute(dir) || !stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0) {
    throw new SyncError("unsafe_store");
  }
  const file = join(dir, "deputy.db");
  privateFile(lstatSync(file));
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    const sidecar = lstatSync(file + suffix, { throwIfNoEntry: false });
    if (sidecar) privateFile(sidecar);
  }
  const db = new DatabaseSync(file, { readOnly: true, timeout: 5000 });
  db.exec("PRAGMA query_only=ON; PRAGMA trusted_schema=OFF");
  return db;
}

// Match precisely the selected Beeper account and its identity, including when a bridge
// reuses an account ID. The roster, history cursors and account names stay in SQLite.
function selectedAccount(db: DatabaseSync, preparing = false) {
  const rows = db.prepare(`
    SELECT a.value ->> 'id' AS id, a.value ->> 'identity' AS identity
    FROM records r, json_each(r.value, '$.subscriptions') s, json_each(r.value, '$.accounts') a
    WHERE r.key = 'beeper/connection' AND (r.expires IS NULL OR r.expires > ?)
      AND a.value ->> 'id' = s.value ->> 'id' AND a.value ->> 'identity' = s.value ->> 'identity'
      AND a.value ->> 'source' = 'whatsapp' AND a.value ->> 'network' = 'WhatsApp'
    LIMIT 2
  `).all(Date.now());
  const row = rows[0];
  if (rows.length !== 1 || typeof row.id !== "string" || !row.id || !digest.safeParse(row.identity).success) {
    throw new SyncError("selection");
  }
  // The host name is common to every IMAP account. Only the opted-in collector
  // can attest the login it actually checked. Never guess from a sender or subject.
  const ready = db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'hub_lrz_mailbox'").get();
  const mailbox = ready && db.prepare("SELECT account, verified FROM hub_lrz_mailbox WHERE slot = 1").get();
  const lrzAccount = digest.safeParse(mailbox?.account).data;
  const age = Date.now() - Number(mailbox?.verified);
  if (!lrzAccount || (preparing && (!Number.isFinite(age) || age < -MIRROR_MAX_SKEW_MS || age > 10 * 60_000))) {
    throw new SyncError("lrz_unverified");
  }
  return { accountKey: hash(JSON.stringify([row.id, row.identity])), identity: row.identity, id: row.id, lrzAccount };
}

type Account = ReturnType<typeof selectedAccount>;
const selected = (account: Account, config: Profile) =>
  account.accountKey === config.accountKey && account.lrzAccount === config.lrzAccount;
type Row = Record<string, unknown>;
const label = (value: string | null) => value?.replace(/[\p{Cc}\p{Cs}]/gu, " ").trim() ?? "";

function project(row: Row, item: HubMessage, account: Account, now: number): MirrorMessage | undefined {
  const occurred = Date.parse(item.occurredAt);
  const received = Date.parse(item.receivedAt);
  if (item.key !== row.key || item.source !== row.source || item.status !== "local" || item.delivery !== "local" ||
      item.itemId !== null || item.sessionId !== null || occurred + windowMs !== row.expires ||
      occurred + windowMs <= now || Math.max(occurred, received) > now + MIRROR_MAX_SKEW_MS ||
      item.key !== new Date(occurred).toISOString().replace(/[:.]/g, "") + "-" + row.local_id) return;
  const common = {
    id: row.local_id, chatKind: item.chatKind, conversationKey: item.conversationKey,
    occurredAt: new Date(occurred).toISOString(), receivedAt: new Date(received).toISOString(),
    text: item.text.replace(/\x00/g, "").replace(/\p{Cs}/gu, "�"), truncated: item.truncated ?? false,
    ownerArea: row.owner_area ?? undefined, conversationArea: row.conversation_area ?? undefined,
    quiet: row.quiet == null ? undefined : Boolean(row.quiet),
  };
  if (item.source === "lrz") return messageSchema.parse({
    ...common, source: "lrz", chatName: label(item.chatName) || "(No subject)", sender: label(item.sender) || "(Unknown sender)",
  });
  const display = (name: string | null, fallback: string) => {
    const clean = label(name);
    // asEvent can fall back to a (possibly clipped) sender ID or room ID for both names.
    const raw = [item.senderId, item.senderId?.slice(0, 256), item.chatId, account.id, item.account];
    return clean && isMirrorDisplayName(clean) && !raw.some((id) => id && label(id) === clean) ? clean : fallback;
  };
  const known = ["requests", "plans", "social", "updates", "review"].includes(item.channel);
  return messageSchema.parse({
    ...common, source: "whatsapp", chatName: display(item.chatName, item.chatKind === "dm" ? "WhatsApp chat" : "WhatsApp group"),
    sender: display(item.sender, "Unknown sender"), senderKey: hash(JSON.stringify(["whatsapp", account.accountKey, item.senderId])),
    linkedMessageKey: item.linkedMessageKey, mentionsOwner: item.mentionsOwner,
    channel: known ? item.channel : "review", method: known ? item.method : null, needsReview: known ? item.needsReview : true,
  });
}

function projection(db: DatabaseSync, account: Account) {
  // Match the exact account-scoped conversation key created in projectMessage. Only
  // fetch the body once the row qualifies, including an exact IMAP login association.
  db.function("approved_sender", (chat, conversation, sender) => Number(
    typeof chat === "string" && chat && typeof sender === "string" && sender && hash(sender) !== account.identity &&
    hash(JSON.stringify(["whatsapp", "WhatsApp", account.accountKey, chat])) === conversation,
  ));
  const scope = `local_id IS NOT NULL AND broker_key IS NULL AND expires > ?
    AND status = 'local' AND source IN ('whatsapp', 'lrz')`;
  const proven = `EXISTS (SELECT 1 FROM hub_lrz_origins o WHERE o.local_id = hub_messages.local_id AND o.account = ?)`;
  const page = db.prepare(`
    SELECT key, source, local_id, expires, revision, m.area AS owner_area, c.area AS conversation_area, m.quiet,
      source = 'lrz' AND NOT ${proven} AS unverified
    FROM hub_messages LEFT JOIN hub_choices m ON m.target = key LEFT JOIN hub_choices c ON c.target = conversation
    WHERE ${scope} AND key > ? ORDER BY key LIMIT ?
  `);
  const body = db.prepare(`
    SELECT payload FROM hub_messages WHERE ${scope} AND key = ? AND local_id = ? AND revision = ?
      AND payload ->> 'delivery' = 'local' AND (
        (source = 'whatsapp' AND kind IN ('dm', 'group') AND payload ->> 'type' = 'message.received'
          AND payload ->> 'network' = 'WhatsApp' AND approved_sender(payload ->> 'chatId', conversation, payload ->> 'senderId'))
        OR (source = 'lrz' AND ${proven} AND kind = 'email' AND payload ->> 'type' = 'email.received'
          AND ((payload ->> 'network' = 'IMAP' AND payload ->> 'account' IS NULL)
            OR (payload ->> 'network' = ? AND payload ->> 'account' = ?))
          AND payload ->> 'chatId' IS NULL AND payload ->> 'senderId' IS NULL AND payload ->> 'channel' = 'lrz')
      )
  `);
  return { page, body };
}

const count = z.int().nonnegative();
const counts = z.strictObject({ whatsapp: count, lrz: count, matches: z.boolean() });
const ack = z.strictObject({ inserted: count, updated: count, ignored: count, stale: count.optional() });

// Direct HTTPS, no proxy agent, redirects, cookies or response logging. Reject invalid
// TLS even if a developer's shell would otherwise disable certificate verification.
function post({ token, origin }: Profile, body: Buffer, signal: AbortSignal) {
  return new Promise<Buffer>((resolve, reject) => {
    const req = request(origin + "/api/hub/sync", {
      method: "POST", agent: false, rejectUnauthorized: true,
      signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)]),
      headers: { authorization: "Bearer " + token, "content-type": "application/json", "content-length": body.length },
    }, (res) => {
      res.on("error", reject);
      if (res.statusCode !== 200) {
        const status = res.statusCode ?? 0;
        reject(new SyncError(status === 403 ? "authorization" : status === 429 || status >= 500 ? "unavailable" : "rejected"));
        res.destroy();
        return;
      }
      let size = 0;
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => {
        if ((size += chunk.length) > 1024) res.destroy(new SyncError("invalid_ack"));
        else chunks.push(chunk);
      });
      res.on("end", () => resolve(Buffer.concat(chunks)));
    });
    req.on("error", reject);
    req.end(body);
  });
}

type Options = {
  home: string;
  dir: string;
  signal: AbortSignal;
  pause(ms: number): Promise<void>;
  report(summary: object): void;
};

async function send<T>(config: Profile, body: Buffer, schema: z.ZodType<T>, options: Options, current: () => boolean) {
  if (body.length > MIRROR_MAX_BYTES) throw new SyncError("too_large");
  for (let attempt = 0; ; attempt++) {
    options.signal.throwIfAborted();
    if (!current()) throw new SyncError("changed");
    try {
      const response = await post(config, body, options.signal);
      const data = schema.safeParse(JSON.parse(response.toString("utf8")));
      if (!data.success) throw new SyncError("invalid_ack");
      return data.data;
    } catch (error) {
      if (error instanceof SyncError && error.message !== "unavailable") throw error;
      if (attempt === 2) throw new SyncError("unavailable");
      await options.pause(1000 * 2 ** attempt);
    }
  }
}

type Cache = { fingerprints: Map<string, string>; scope?: string; lastAudit?: number; lastPass?: number };
type Pending = { item: MirrorMessage; fingerprint: string; expires: number };

// Each pass starts at the beginning, including late/backfilled messages and edits to
// existing rows. Keep only acknowledged fingerprints in memory. Restarting is a replay.
async function scan(db: DatabaseSync, account: Account, config: Profile | undefined, cache: Cache, options: Options) {
  const { page, body } = projection(db, account);
  const mail = imapProfile(options.home);
  const stats = {
    whatsapp: 0, lrz: 0, excluded: 0, unverifiedImap: 0, invalid: 0, inserted: 0, updated: 0, ignored: 0, stale: 0,
    windowDays: MIRROR_WINDOW_DAYS, oldestAgeDays: 0,
  };
  const scope = config && hash(JSON.stringify(config));
  if (scope !== cache.scope) {
    cache.fingerprints.clear();
    cache.scope = scope;
  }
  const seen = new Set<string>();
  const digests: string[] = [];
  let after = "";
  for (;;) {
    options.signal.throwIfAborted();
    const now = Date.now();
    const envelope = { version: 1, snapshotAt: new Date(now).toISOString(), messages: [] as MirrorMessage[] };
    let bytes = Buffer.byteLength(JSON.stringify(envelope));
    const pending: Pending[] = [];
    // .all() and .get() finish synchronously. No SQLite cursor spans a network wait.
    const rows = page.all(account.lrzAccount, now, after, MIRROR_MAX_MESSAGES);
    if (!rows.length) break;
    for (const row of rows) {
      if (row.unverified) {
        stats.unverifiedImap++;
        stats.excluded++;
        after = String(row.key);
        continue;
      }
      const id = String(row.local_id);
      const fingerprint = hash(JSON.stringify(row));
      if (cache.fingerprints.get(id) === fingerprint) {
        stats[row.source as "whatsapp" | "lrz"]++;
        seen.add(id);
      } else {
        const value = body.get(now, row.key, row.local_id, row.revision, account.lrzAccount,
          mail?.legacy?.network ?? null, mail?.legacy ? mail.host : null);
        let item: MirrorMessage | undefined;
        if (value) {
          try {
            item = project(row, JSON.parse(String(value.payload)), account, now);
          } catch {
            // Do not expose malformed data in a diagnostic, or block the rest of the window.
            stats.invalid++;
            after = String(row.key);
            continue;
          }
        }
        if (item) {
          const serialized = JSON.stringify(item);
          const size = Buffer.byteLength(serialized) + (pending.length ? 1 : 0);
          if (bytes + size > MIRROR_MAX_BYTES) {
            if (!pending.length) throw new SyncError("too_large");
            break; // Seek to this row again using the previous key after the current ACK.
          }
          bytes += size;
          if (!config) digests.push(hash(serialized));
          stats[item.source]++;
          pending.push({ item, fingerprint, expires: Number(row.expires) });
          envelope.messages.push(item);
        } else {
          stats.excluded++;
          after = String(row.key);
          continue;
        }
      }
      stats.oldestAgeDays = Math.max(stats.oldestAgeDays, Math.floor((now + windowMs - Number(row.expires)) / 86_400_000));
      after = String(row.key);
    }
    if (!config || !pending.length) continue;
    // A lost ACK can still mean the server applied this change. Forget previous
    // versions before sending so reverting an edit during a failed upload also syncs.
    for (const { item } of pending) cache.fingerprints.delete(item.id);
    const result = await send(config, Buffer.from(JSON.stringify(envelope)), ack, options, () =>
      pending.every((row) => row.expires > Date.now()) && selected(selectedAccount(db), config));
    if (result.inserted + result.updated + result.ignored + (result.stale ?? 0) !== pending.length) {
      throw new SyncError("invalid_ack");
    }
    stats.inserted += result.inserted;
    stats.updated += result.updated;
    stats.ignored += result.ignored;
    if (result.stale) {
      // An aggregate ACK cannot tell us which rows lost a race. Replay the entire
      // batch with fresh snapshots on the next pass and continue the other pages.
      stats.stale += result.stale;
      continue;
    }
    for (const { item, fingerprint } of pending) {
      cache.fingerprints.set(item.id, fingerprint);
      seen.add(item.id);
    }
  }
  for (const id of cache.fingerprints.keys()) if (!seen.has(id)) cache.fingerprints.delete(id);
  return { stats, digest: config ? undefined : hash(digests.sort().join("")) };
}

async function pass(mode: string, options: Options, cache: Cache) {
  const config = readConfig(options.home);
  if (!config && mode !== "--prepare" && mode !== "--dry-run") throw new SyncError("missing_config");
  if (mode === "--digest") {
    if (process.stdout.isTTY) throw new SyncError("pipe_required");
    process.stdout.write(hash(config!.token));
    return true;
  }
  const dir = config?.dir ?? options.dir;
  const db = openProjection(dir);
  try {
    const account = selectedAccount(db, mode === "--prepare");
    if (config && !selected(account, config)) throw new SyncError("selection");
    if (mode === "--prepare") {
      if (config) throw new SyncError("already_prepared");
      const data = {
        origin: syncOrigin.parse(process.env.DEPUTY_HUB_SYNC_ORIGIN),
        dir: realpathSync(dir), accountKey: account.accountKey, lrzAccount: account.lrzAccount,
        token: randomBytes(32).toString("base64url"),
      };
      writeFileSync(configPath(options.home, true)!, JSON.stringify(data), { flag: "wx", mode: 0o600 });
      options.report({ prepared: true });
      return true;
    }
    const now = Date.now();
    cache.lastAudit ??= now;
    const verify = mode === "--verify" || (mode === "--watch" &&
      (now < (cache.lastPass ?? now) || now - cache.lastAudit >= 15 * 60_000));
    cache.lastPass = now;
    const upload = mode === "--once" || mode === "--watch";
    const { stats, digest } = await scan(db, account, upload ? config : undefined, cache, options);
    if (verify && config) {
      // Upload new arrivals first. Recompute the aggregate from scratch every 15
      // minutes, even for messages whose local revision has not changed.
      cache.lastAudit = now;
      const current = digest ?? (await scan(db, account, undefined, { fingerprints: new Map() }, options)).digest;
      const body = Buffer.from(JSON.stringify({ version: 1, verify: true, digest: current }));
      const { matches: same, ...hosted } = await send(config, body, counts, options, () => selected(selectedAccount(db), config));
      const matches = same && stats.whatsapp === hosted.whatsapp && stats.lrz === hosted.lrz && stats.invalid === 0;
      if (!matches) cache.fingerprints.clear();
      options.report({ ...stats, hosted, matches });
      return matches;
    }
    options.report(stats);
    return stats.stale ? "stale" as const : stats.invalid === 0;
  } finally {
    db.close();
  }
}

const reason = (error: unknown) => error instanceof SyncError ? error.message : "local_store_or_config";

export async function runHubSync(args: string[], options: Options) {
  const mode = args[0];
  if (args.length !== 1 || !["--prepare", "--digest", "--dry-run", "--once", "--verify", "--watch"].includes(mode)) {
    throw new SyncError("usage");
  }
  const cache: Cache = { fingerprints: new Map() };
  if (mode !== "--watch") {
    for (let attempt = 0; ; attempt++) {
      const result = await pass(mode, options, cache);
      if (result !== "stale") return result;
      if (attempt === 2) return false;
      await options.pause(1000 * 2 ** attempt);
    }
  }
  let retry = 30_000;
  while (!options.signal.aborted) {
    try {
      await pass(mode, options, cache);
      retry = 30_000;
    } catch (error) {
      if (options.signal.aborted) break;
      options.report({ error: reason(error) });
      retry = Math.min(300_000, retry * 2);
    }
    if (!options.signal.aborted) await options.pause(retry);
  }
  return true;
}

if (import.meta.main) {
  process.umask(0o077);
  const controller = new AbortController();
  const { signal } = controller;
  for (const name of ["SIGINT", "SIGTERM"] as const) process.once(name, () => controller.abort());
  try {
    const network = ["--once", "--watch", "--verify"].includes(process.argv[2]);
    if ((network && process.platform !== "darwin") || process.env.NODE_DEBUG || process.env.RAILWAY_SERVICE_ID ||
        process.env.RAILWAY_ENVIRONMENT_ID || process.env.NODE_ENV === "production") throw new SyncError("local_only");
    const ok = await runHubSync(process.argv.slice(2), {
      home: homedir(), dir: process.env.DEPUTY_STORE_DIR ?? join(import.meta.dirname, "../.eve/hub-local"),
      signal, pause: (ms) => wait(ms, undefined, { signal }), report: (summary) => console.log(JSON.stringify(summary)),
    });
    if (!ok) process.exitCode = 1;
  } catch (error) {
    if (!signal.aborted) {
      console.error(JSON.stringify({ error: reason(error) }));
      process.exitCode = 1;
    }
  }
}
