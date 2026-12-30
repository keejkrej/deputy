import {
  closeSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, renameSync, rmdirSync,
  unlinkSync, writeFileSync, type Stats,
} from "node:fs";
import { join } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";

const retention = 48 * 60 * 60 * 1_000;
const ledger = "deputy.db";
const sidecars = ["-wal", "-shm", "-journal"];

function privateEntry(path: string, directory = false) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (stat && (stat.uid !== process.getuid?.() ||
      (directory ? !stat.isDirectory() || (stat.mode & 0o777) !== 0o700
        : !stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o777) !== 0o600))) {
    throw new Error("Unsafe ledger snapshot path");
  }
  return stat;
}

// Never let an orphaned journal or a truncated primary look like a fresh install.
function ledgerPresent(source: string) {
  const file = privateEntry(source);
  const companions = sidecars.map((suffix) => privateEntry(source + suffix));
  if (!file?.size) {
    if (companions.some((entry) => entry?.size)) throw new Error();
    return false;
  }
  const db = new DatabaseSync(source, { readOnly: true, timeout: 5_000 });
  try {
    // SQLite validates the page count including WAL pages. The primary itself must contain whole pages.
    const size = Number(db.prepare("PRAGMA page_size").get()?.page_size);
    if (!size || file.size % size !== 0 || !db.prepare("PRAGMA page_count").get()?.page_count) throw new Error();
    return true;
  } finally { db.close(); }
}

function syncDirectory(path: string) {
  const fd = openSync(path, "r");
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

// Only the single Railway launcher uses this directory, before any worker starts.
function discardIncomplete(dir: string) {
  if (!privateEntry(dir, true)) return;
  for (const name of [ledger, ...sidecars.map((suffix) => ledger + suffix), "ready"]) {
    const file = join(dir, name);
    if (privateEntry(file)) unlinkSync(file);
  }
  rmdirSync(dir);
}

async function copyLedger(source: string, destination: string) {
  writeFileSync(destination, "", { flag: "wx", mode: 0o600 });
  const db = new DatabaseSync(source, { readOnly: true, timeout: 5_000 });
  let pages: number;
  try { pages = await backup(db, destination); } finally { db.close(); }

  // The committed WAL contents are now in the copy. Keep it a standalone database.
  const copy = new DatabaseSync(destination);
  try {
    if (!pages || copy.prepare("PRAGMA journal_mode=DELETE").get()?.journal_mode !== "delete" ||
        copy.prepare("PRAGMA page_count").get()?.page_count !== pages ||
        copy.prepare("PRAGMA quick_check(1)").get()?.quick_check !== "ok") {
      throw new Error("Ledger snapshot verification failed");
    }
  } finally { copy.close(); }
}

const identity = (stat: Stats) => [stat.ino, stat.size, stat.mtimeMs].join(":");

/** Once per volume for the Hub rollout. The ready marker survives removal of the copy. */
export async function snapshotBeforeHub(store: string) {
  const ready = join(store, ".before-hub-v1");
  const pending = ready + ".partial";
  const snapshot = join(ready, ledger);
  const marker = join(ready, "ready");
  let created = false;
  let staging = false;
  try {
    if (!privateEntry(store, true)) throw new Error();
    const source = join(store, ledger);
    const populated = ledgerPresent(source);
    if (!privateEntry(ready, true)) {
      if (!populated && privateEntry(pending, true) && privateEntry(join(pending, ledger))?.size) throw new Error();
      discardIncomplete(pending);
      mkdirSync(pending, { mode: 0o700 });
      staging = true;
      let tag = "empty";
      if (populated) {
        const destination = join(pending, ledger);
        await copyLedger(source, destination);
        const verified = privateEntry(destination);
        if (!verified || sidecars.some((suffix) => privateEntry(destination + suffix))) throw new Error();
        tag = identity(verified);
        created = true;
      }
      // An empty installation must never snapshot a later, populated Hub database.
      writeFileSync(join(pending, "ready"), tag, { mode: 0o600, flag: "wx", flush: true });
      syncDirectory(pending);
      renameSync(pending, ready);
      staging = false;
      syncDirectory(store);
    }
    const completed = privateEntry(marker);
    if (!completed?.size || completed.size > 100) throw new Error();
    const expected = readFileSync(marker, "utf8");
    if (expected !== "empty" && !populated) throw new Error();
    const expires = Math.ceil(completed.mtimeMs) + retention;
    const cleanup = () => {
      if (!privateEntry(store, true) || !privateEntry(ready, true)) return;
      const current = privateEntry(snapshot);
      if (!current) {
        if (expected !== "empty" && Date.now() < expires) throw new Error();
        return;
      }
      if (identity(current) !== expected) throw new Error();
      const delay = expires - Date.now();
      if (delay <= 0) {
        if (!ledgerPresent(source)) throw new Error();
        unlinkSync(snapshot);
        syncDirectory(ready);
        return;
      }
      setTimeout(() => {
        try { cleanup(); } catch { console.warn("Pre-Hub ledger snapshot cleanup failed."); }
      }, Math.min(delay, retention)).unref();
    };
    cleanup();
    return created;
  } catch {
    if (staging) {
      try { discardIncomplete(pending); } catch { /* Retry only the known partial files on startup. */ }
    }
    throw new Error("Pre-Hub ledger snapshot failed.");
  }
}
