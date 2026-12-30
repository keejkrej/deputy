import { spawn } from "node:child_process";
import type { Readable } from "node:stream";
import { z } from "zod";

import { hasLocalImapMail, recordLocalImapMail, recordLocalImapScan } from "../hub/local";
import type { Store } from "../store";
import { imapProfile } from "./config";
import { reader } from "./reader";

const uid = z.int().positive().max(0xffffffff);
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const mailbox = z.strictObject({ account: digest, validity: uid });
const page = z.array(z.tuple([uid, z.int().positive().nullable()])).max(100);
const message = z.strictObject({
  uid, threadId: digest.nullable(), from: z.string().max(640), subject: z.string().max(1024),
  text: z.string().max(128_000), truncated: z.boolean(),
});
const maxBodies = 256;
const maxCandidates = 50_000;
const maxFrame = 800_000; // JSON escapes can use twelve bytes per Unicode character.
const failure = () => new Error("IMAP mail sync unavailable.");

// Use the system client and the owner's pinned host and key. No inherited worker credentials,
// interactive prompts, client config overrides, forwarding or user-provided command text.
function connect(sshHost: string) {
  return spawn("/usr/bin/ssh", [
    "-F", "/dev/null", "-T", "-oBatchMode=yes", "-oStrictHostKeyChecking=yes", "-oUpdateHostKeys=no",
    "-oIdentitiesOnly=yes", "-oPreferredAuthentications=publickey", "-oAddKeysToAgent=no",
    "-oForwardAgent=no", "-oClearAllForwardings=yes", "-oConnectTimeout=7", "-oConnectionAttempts=1",
    "-oServerAliveInterval=5", "-oServerAliveCountMax=1", sshHost, reader,
  ], {
    env: { PATH: "/usr/bin:/bin", LC_ALL: "C", SSH_ASKPASS_REQUIRE: "never" },
    stdio: ["pipe", "pipe", "ignore"],
  });
}

// Bound even a malformed response that never emits a newline. The reader sends ASCII JSON.
async function* frames(stdout: Readable) {
  let tail = "";
  let remaining = 128 * 1024 * 1024;
  for await (const chunk of stdout) {
    remaining -= chunk.length;
    if (remaining < 0) throw failure();
    const lines = (tail + (chunk as Buffer).toString("ascii")).split("\n");
    tail = lines.pop()!;
    if (tail.length > maxFrame) throw failure();
    for (const line of lines) {
      if (line.length > maxFrame) throw failure();
      yield JSON.parse(line) as unknown;
    }
  }
  if (tail) throw failure();
}

async function ingest(store: Store, child: ReturnType<typeof connect>, signal: AbortSignal, profile: NonNullable<ReturnType<typeof imapProfile>>) {
  const cutoff = Date.now() - 30 * 86_400_000;
  const { host, profile: directory, file, domain, legacy } = profile;
  child.stdin.write(JSON.stringify({ cutoff, host, directory, file, domain, legacy: !!legacy }) + "\n");
  const stream = frames(child.stdout);
  const next = async () => (await stream.next()).value;
  const { account, validity } = mailbox.parse(await next());
  const id = (n: number) => [account, "INBOX", validity, n].join(":");
  const matched: string[] = [];
  let checked = 0, imported = 0, skipped = 0, requested = 0;
  let previous = Infinity, complete = true, failed = false;

  // A fresh UID snapshot catches late arrivals and holes. The indexed rows are the durable
  // checkpoint, so a failed page cannot advance a cursor past older or partially written mail.
  for (;;) {
    signal.throwIfAborted();
    const batch = page.parse(await next());
    if (!batch.length) break;
    const pending = new Map<number, number>();
    for (const [n, received] of batch) {
      if (++checked > maxCandidates || n >= previous) throw failure();
      previous = n;
      if (received === null) {
        failed = true; // Missing INTERNALDATE, including an expunge between SEARCH and FETCH.
      } else if (received <= cutoff || received > Date.now() + 300_000) {
        skipped++;
      } else if (hasLocalImapMail(store, id(n))) {
        matched.push(id(n));
        skipped++;
      } else if (requested === maxBodies) {
        complete = false;
      } else {
        requested++;
        pending.set(n, received);
      }
    }
    child.stdin.write(JSON.stringify([...pending.keys()]) + "\n");
    for (const [n, received] of pending) {
      const item = await next();
      if (item === null) {
        failed = true; // An expunge or failed fetch must not strand the remainder of this page.
        continue;
      }
      const { uid, threadId, ...body } = message.parse(item);
      if (n !== uid) throw failure();
      signal.throwIfAborted();
      const result = await recordLocalImapMail(store, {
        ...body, id: id(n), threadId: threadId && account + ":" + threadId, occurredAt: new Date(received).toISOString(),
      });
      if (result.status !== "expired") matched.push(id(n));
      if (result.status === "accepted") imported++;
      else skipped++;
    }
  }
  child.stdin.end();
  if (failed || !(await stream.next()).done) throw failure();
  return { account, matched, result: { checked, imported, skipped, complete } };
}

/** A single read-only pass, only from the opted-in, leased local hub worker. */
export async function syncImapMail(store: Store, signal: AbortSignal) {
  if (!store.sqlite || process.env.NODE_ENV !== "development" || process.env.DEPUTY_BEEPER_LOCAL !== "1" ||
      process.env.DEPUTY_HUB_IMAP !== "1" || process.env.RAILWAY_SERVICE_ID || signal.aborted) throw failure();
  try {
    const profile = imapProfile();
    if (!profile) throw failure();
    const child = connect(profile.sshHost);
    const stop = new AbortController();
    const active = AbortSignal.any([signal, stop.signal]);
    const terminate = () => {
      child.stdin.destroy();
      child.stdout.destroy();
      child.kill("SIGKILL");
    };
    const closed = new Promise<number | null>((resolve) => {
      child.once("close", resolve);
      child.on("error", () => stop.abort());
      child.stdin.on("error", () => stop.abort());
    });
    active.addEventListener("abort", terminate, { once: true });
    const timer = setTimeout(() => stop.abort(), 180_000);
    try {
      const { result, account, matched } = await ingest(store, child, active, profile);
      if (await closed !== 0 || active.aborted) throw failure();
      recordLocalImapScan(store, account, matched);
      return result;
    } catch {
      stop.abort();
      throw failure();
    } finally {
      clearTimeout(timer);
      active.removeEventListener("abort", terminate);
    }
  } catch {
    // No Python diagnostics, mailbox data, command lines or parser errors leave this boundary.
    throw failure();
  }
}
