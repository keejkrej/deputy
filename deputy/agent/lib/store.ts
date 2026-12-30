import { randomUUID } from "node:crypto";
import { mkdirSync } from "node:fs";
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";

/**
 * Small durable key/value store for JSON records.
 *
 * Railway uses SQLite on the volume shared by the web and agent processes.
 * The file backend is for local development. Blob is available for existing deployments.
 * Keys are slash-separated paths such as `items/itm_123` or `machines/desk1`.
 */
export interface StoredRecord<T> {
  readonly value: T;
  /** Changes on every write; pass it back as `ifVersion` for compare-and-set. */
  readonly version: string;
}

export interface PutOptions {
  /** Only write when the stored version still matches. */
  readonly ifVersion?: string;
  /** Only write when the key does not exist yet. */
  readonly ifAbsent?: boolean;
  /** Treat the record as gone after this many seconds. */
  readonly ttlSeconds?: number;
}

export interface Store {
  /** SQLite-only local features can keep application indexes alongside the shared records. */
  readonly sqlite?: DatabaseSync;
  /** Synchronous multi-key updates on the shared Railway volume. No I/O or awaits inside. */
  transaction?<T>(fn: (records: TransactionRecords) => T): T;
  get<T>(key: string): Promise<StoredRecord<T> | null>;
  put<T>(key: string, value: T, options?: PutOptions): Promise<string>;
  /** Keys under a prefix. Listing may lag a write by a few seconds on Blob; `get` never does. */
  list(prefix: string): Promise<string[]>;
  /** Newest keys first, strictly below `before`. Only indexed stores support bounded listing. */
  listPage?(prefix: string, before: string | undefined, limit: number): Promise<string[]>;
  /** A conditional acknowledgement never removes a newer value at the same key. */
  delete(key: string, options?: { readonly ifVersion: string }): Promise<void>;
  /**
   * Deletes expired records under a prefix, reading at most `limit` of them. Only records last
   * written at least `minAgeSeconds` ago are read (a record can't expire sooner than its TTL).
   * A record rewritten meanwhile is kept. A record that fails is counted and skipped, not thrown.
   */
  sweepExpired(prefix: string, options: SweepOptions): Promise<SweepResult>;
}

interface TransactionRecords {
  get<T>(key: string): StoredRecord<T> | null;
  put<T>(key: string, value: T, options?: PutOptions): string;
}

export interface SweepOptions {
  readonly limit: number;
  readonly minAgeSeconds?: number;
}

export interface SweepResult {
  readonly checked: number;
  readonly deleted: number;
  /** Records that failed to read or delete (logged); the sweep goes on past them. */
  readonly failed: number;
}

/** A conditional write lost: the key exists (`ifAbsent`) or changed (`ifVersion`). */
export class StoreConflictError extends Error {
  constructor(readonly key: string) {
    super(`Store conflict on ${key}`);
    this.name = "StoreConflictError";
  }
}

interface Envelope<T> {
  readonly expiresAt?: number;
  readonly value: T;
}

const KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:@-]*(?:\/[A-Za-z0-9][A-Za-z0-9._:@-]*)*$/;

export function assertKey(key: string): void {
  if (!KEY_PATTERN.test(key) || key.includes("..") || key.length > 400) {
    throw new TypeError(`Invalid store key: ${key}`);
  }
}

function wrap<T>(value: T, options: PutOptions | undefined): string {
  const envelope: Envelope<T> =
    options?.ttlSeconds === undefined
      ? { value }
      : { expiresAt: Date.now() + options.ttlSeconds * 1000, value };
  return JSON.stringify(envelope);
}

function unwrap<T>(text: string): T | null {
  const envelope = JSON.parse(text) as Envelope<T>;
  if (envelope.expiresAt !== undefined && envelope.expiresAt <= Date.now()) return null;
  return envelope.value;
}

const writtenBefore = (options: SweepOptions) => Date.now() - (options.minAgeSeconds ?? 0) * 1000;

/**
 * Read-modify-write with compare-and-set. `fn` returns the next value, or `undefined` to leave
 * the record unchanged. Retries on conflicts, so `fn` must be pure.
 */
export async function updateRecord<T>(
  store: Store,
  key: string,
  fn: (current: T | null) => T | undefined,
  options: { readonly ttlSeconds?: number | ((next: T) => number | undefined) } = {},
): Promise<T | null> {
  for (let attempt = 0; attempt < 12; attempt++) {
    const current = await store.get<T>(key);
    const next = fn(current?.value ?? null);
    if (next === undefined) return current?.value ?? null;
    const ttlSeconds = typeof options.ttlSeconds === "function" ? options.ttlSeconds(next) : options.ttlSeconds;
    const ttl = ttlSeconds === undefined ? {} : { ttlSeconds };
    try {
      await store.put(key, next, current ? { ...ttl, ifVersion: current.version } : { ...ttl, ifAbsent: true });
      return next;
    } catch (error) {
      if (!(error instanceof StoreConflictError)) throw error;
      // Full jitter keeps concurrent writers from colliding in lockstep.
      await new Promise((resolve) => setTimeout(resolve, Math.random() * 25 * 2 ** Math.min(attempt, 5)));
    }
  }
  throw new Error(`Gave up updating ${key} after repeated conflicts`);
}

/** `Promise.all` with bounded concurrency, so sweeps don't burst the store. */
export async function mapLimit<T, R>(inputs: readonly T[], fn: (input: T) => Promise<R>, limit = 8): Promise<R[]> {
  const results = new Array<R>(inputs.length);
  let next = 0;
  const worker = async () => {
    while (next < inputs.length) {
      const index = next++;
      results[index] = await fn(inputs[index] as T);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, inputs.length) }, worker));
  return results;
}

// ---------------------------------------------------------------------------
// Every conditional write is one SQL statement. A lock in one Node process alone would not
// protect concurrent writes from the other process, such as a browser OAuth callback.
export function sqliteStore(root: string): Store & { close(): void } {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(root, "deputy.db"), { timeout: 5_000 });
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = FULL;
    CREATE TABLE IF NOT EXISTS records (
      key TEXT PRIMARY KEY, version TEXT NOT NULL, value TEXT NOT NULL,
      written INTEGER NOT NULL, expires INTEGER
    ) STRICT;
    CREATE INDEX IF NOT EXISTS by_expiry ON records(expires) WHERE expires IS NOT NULL;
  `);
  // Abandoned OAuth attempts, finished items and leases also expire outside the event sweep.
  // Bound maintenance work per minute, including when a long-lived worker is kept busy.
  const prune = db.prepare(`
    DELETE FROM records WHERE key IN
      (SELECT key FROM records WHERE expires <= ? ORDER BY expires LIMIT 200)`);
  let nextPrune = 0;
  function pruneExpired() {
    const now = Date.now();
    if (now < nextPrune) return;
    nextPrune = now + 60_000;
    try {
      prune.run(now);
    } catch {
      console.error("store-sweep: SQLite expiry cleanup failed");
    }
  }
  const read = db.prepare("SELECT value, version FROM records WHERE key = ? AND (expires IS NULL OR expires > ?)");
  const update = db.prepare(`
    UPDATE records SET value = ?, version = ?, written = ?, expires = ?
    WHERE key = ? AND version = ? AND (expires IS NULL OR expires > ?)`);
  const put = db.prepare(`
    INSERT INTO records(value, version, written, expires, key) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, version = excluded.version,
      written = excluded.written, expires = excluded.expires
    WHERE ? = 0 OR records.expires <= excluded.written`);
  // Store keys are ASCII, with no DEL. This range covers exactly the requested prefix,
  // including literal '_' characters, and uses the primary key index.
  const list = db.prepare(`
    SELECT key FROM records WHERE key >= ? AND key < ? AND (expires IS NULL OR expires > ?) ORDER BY key`);
  const listPage = db.prepare(`
    SELECT key FROM records WHERE key >= ? AND key < ? AND (expires IS NULL OR expires > ?)
    ORDER BY key DESC LIMIT ?`);
  const candidates = db.prepare(`
    SELECT key, version FROM records WHERE key >= ? AND key < ? AND written <= ?
    ORDER BY expires NULLS LAST, key LIMIT ?`);
  const sweep = db.prepare("DELETE FROM records WHERE key = ? AND version = ? AND expires <= ?");
  const remove = db.prepare("DELETE FROM records WHERE key = ?");
  const acknowledge = db.prepare("DELETE FROM records WHERE key = ? AND version = ?");

  const records: TransactionRecords = {
    get<T>(key: string) {
      assertKey(key);
      pruneExpired();
      const row = read.get(key, Date.now());
      return row ? { value: JSON.parse(String(row.value)) as T, version: String(row.version) } : null;
    },
    put<T>(key: string, value: T, options?: PutOptions) {
      assertKey(key);
      pruneExpired();
      const now = Date.now();
      const version = randomUUID();
      const expires = options?.ttlSeconds === undefined ? null : now + options.ttlSeconds * 1_000;
      const args = [JSON.stringify(value), version, now, expires, key];
      const result = options?.ifVersion !== undefined
        ? update.run(...args, options.ifVersion, now)
        : put.run(...args, options?.ifAbsent ? 1 : 0);
      if (!result.changes) throw new StoreConflictError(key);
      return version;
    },
  };
  return {
    sqlite: db,
    close: () => db.close(),
    async get<T>(key: string) { return records.get<T>(key); },
    async put<T>(key: string, value: T, options?: PutOptions) { return records.put(key, value, options); },
    transaction(fn) {
      db.exec("BEGIN IMMEDIATE");
      try {
        const result = fn(records);
        if (result instanceof Promise) throw new TypeError("Store transactions must be synchronous.");
        db.exec("COMMIT");
        return result;
      } catch (error) {
        if (db.isTransaction) db.exec("ROLLBACK");
        throw error;
      }
    },
    async list(prefix: string) {
      pruneExpired();
      return list.all(prefix, prefix + "\x7f", Date.now()).map((row) => String(row.key));
    },
    async listPage(prefix, before, limit) {
      pruneExpired();
      const end = prefix + "\x7f";
      return listPage.all(prefix, before && before < end ? before : end, Date.now(), limit).map((row) => String(row.key));
    },
    async delete(key, options) {
      assertKey(key);
      if (options) acknowledge.run(key, options.ifVersion);
      else remove.run(key);
    },
    async sweepExpired(prefix: string, options: SweepOptions) {
      const rows = candidates.all(prefix, prefix + "\x7f", writtenBefore(options), options.limit);
      let deleted = 0;
      let failed = 0;
      for (const { key, version } of rows) {
        try {
          deleted += Number(sweep.run(key, version, Date.now()).changes);
        } catch {
          failed++;
          console.error("store-sweep: SQLite delete failed");
        }
      }
      return { checked: rows.length, deleted, failed };
    },
  };
}

// ---------------------------------------------------------------------------
// Vercel Blob (private store: BLOB_READ_WRITE_TOKEN or OIDC BLOB_STORE_ID on Vercel)

export function blobStore(prefix = "deputy"): Store {
  const pathname = (key: string) => `${prefix}/${key}.json`;
  const blob = () => import("@vercel/blob");

  /** The stored body and ETag, expired or not. */
  async function readRaw(key: string): Promise<{ text: string; etag: string } | null> {
    const { get } = await blob();
    const result = await get(pathname(key), {
      access: "private",
      useCache: false,
      headers: { "accept-encoding": "identity" },
    });
    if (result === null) return null;
    if (result.statusCode !== 200 || result.stream === null) {
      throw new Error(`Vercel Blob returned ${result.statusCode} for ${key}`);
    }
    return { text: await new Response(result.stream).text(), etag: result.blob.etag };
  }

  return {
    async get<T>(key: string) {
      assertKey(key);
      const raw = await readRaw(key);
      if (raw === null) return null;
      const value = unwrap<T>(raw.text);
      return value === null ? null : { value, version: raw.etag };
    },

    async put<T>(key: string, value: T, options?: PutOptions) {
      assertKey(key);
      const { put, BlobPreconditionFailedError } = await blob();
      const write = (overwrite: { allowOverwrite: boolean; ifMatch?: string }) =>
        put(pathname(key), wrap(value, options), {
          access: "private",
          addRandomSuffix: false,
          ...overwrite,
          contentType: "application/json",
          ...(options?.ttlSeconds === undefined
            ? {}
            : { ttlDays: Math.max(1, Math.ceil(options.ttlSeconds / 86_400)) }),
        });
      try {
        const result = await write({ allowOverwrite: options?.ifAbsent !== true, ifMatch: options?.ifVersion });
        return result.etag;
      } catch (error) {
        if (error instanceof BlobPreconditionFailedError) throw new StoreConflictError(key);
        if (options?.ifAbsent !== true) throw error;
        // A create over an existing pathname fails with a generic error; look before mapping.
        const raw = await readRaw(key);
        if (raw === null) throw error;
        if (unwrap(raw.text) !== null) throw new StoreConflictError(key);
        // Expired but not yet removed by Blob: absent, as in the file store. Overwrite exactly
        // that expired copy, so a concurrent create still wins or loses cleanly.
        try {
          return (await write({ allowOverwrite: true, ifMatch: raw.etag })).etag;
        } catch (overwriteError) {
          if (overwriteError instanceof BlobPreconditionFailedError) throw new StoreConflictError(key);
          throw overwriteError;
        }
      }
    },

    async list(keyPrefix: string) {
      const { list } = await blob();
      const keys: string[] = [];
      let cursor: string | undefined;
      do {
        const page = await list({ prefix: `${prefix}/${keyPrefix}`, cursor, limit: 1000 });
        for (const item of page.blobs) {
          keys.push(item.pathname.slice(prefix.length + 1, -".json".length));
        }
        cursor = page.hasMore ? page.cursor : undefined;
      } while (cursor);
      return keys;
    },

    async delete(key, options) {
      assertKey(key);
      const { del, BlobNotFoundError, BlobPreconditionFailedError } = await blob();
      try {
        await del(pathname(key), options && { ifMatch: options.ifVersion });
      } catch (error) {
        if (!options || !(error instanceof BlobPreconditionFailedError || error instanceof BlobNotFoundError)) throw error;
      }
    },

    async sweepExpired(keyPrefix: string, options: SweepOptions) {
      const { list, del, BlobNotFoundError, BlobPreconditionFailedError } = await blob();
      const cutoff = writtenBefore(options);
      let checked = 0;
      let deleted = 0;
      let failed = 0;
      let cursor: string | undefined;
      do {
        const page = await list({ prefix: `${prefix}/${keyPrefix}`, cursor, limit: 1000 });
        for (const item of page.blobs) {
          if (checked >= options.limit) return { checked, deleted, failed };
          if (new Date(item.uploadedAt).getTime() > cutoff) continue;
          checked++;
          const key = item.pathname.slice(prefix.length + 1, -".json".length);
          try {
            const raw = await readRaw(key);
            if (raw === null || unwrap(raw.text) !== null) continue;
            await del(item.pathname, { ifMatch: raw.etag }); // only the expired copy we read
            deleted++;
          } catch (error) {
            // Rewritten or already gone since the read: nothing to delete.
            if (error instanceof BlobPreconditionFailedError || error instanceof BlobNotFoundError) continue;
            failed++; // one bad record must not stop the sweep
            console.error("store-sweep record failed", key, (error as Error).message);
          }
        }
        cursor = page.hasMore ? page.cursor : undefined;
      } while (cursor);
      return { checked, deleted, failed };
    },
  };
}

// ---------------------------------------------------------------------------
// Local files (eve dev / tests). One process, so a per-key promise chain serializes writes.

interface FileRecord {
  readonly version: string;
  readonly body: string;
}

export function fileStore(root: string): Store {
  const locks = new Map<string, Promise<unknown>>();
  const path = (key: string) => join(root, ...key.split("/")) + ".json";

  async function read(key: string): Promise<FileRecord | null> {
    try {
      return JSON.parse(await readFile(path(key), "utf8")) as FileRecord;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }

  /** Windows: a rename over a file another handle has open (a concurrent read) fails briefly. */
  async function renameWithRetry(from: string, to: string): Promise<void> {
    for (let attempt = 0; ; attempt++) {
      try {
        return await rename(from, to);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (process.platform !== "win32" || (code !== "EPERM" && code !== "EBUSY") || attempt >= 5) throw error;
        await new Promise((resolve) => setTimeout(resolve, 10 * 2 ** attempt));
      }
    }
  }

  function locked<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const previous = locks.get(key) ?? Promise.resolve();
    const next = previous.then(fn, fn);
    locks.set(
      key,
      next.catch(() => undefined),
    );
    return next;
  }

  async function walk(dir: string): Promise<string[]> {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    const files: string[] = [];
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) files.push(...(await walk(full)));
      else if (entry.name.endsWith(".json")) files.push(full);
    }
    return files;
  }

  async function listKeys(prefix: string): Promise<string[]> {
    const files = await walk(root);
    return files
      .map((file) => relative(root, file).split(sep).join("/").slice(0, -".json".length))
      .filter((key) => key.startsWith(prefix))
      .sort();
  }

  return {
    async get<T>(key: string) {
      assertKey(key);
      const record = await read(key);
      if (record === null) return null;
      const value = unwrap<T>(record.body);
      return value === null ? null : { value, version: record.version };
    },

    async put<T>(key: string, value: T, options?: PutOptions) {
      assertKey(key);
      return locked(key, async () => {
        const current = await read(key);
        const live = current !== null && unwrap(current.body) !== null;
        if (options?.ifAbsent === true && live) throw new StoreConflictError(key);
        if (options?.ifVersion !== undefined && current?.version !== options.ifVersion) {
          throw new StoreConflictError(key);
        }
        const record: FileRecord = { version: randomUUID(), body: wrap(value, options) };
        const target = path(key);
        await mkdir(dirname(target), { recursive: true });
        const temp = `${target}.${record.version}.tmp`;
        await writeFile(temp, JSON.stringify(record));
        await renameWithRetry(temp, target);
        return record.version;
      });
    },

    list: listKeys,

    async delete(key, options) {
      assertKey(key);
      await locked(key, async () => {
        if (options && (await read(key))?.version !== options.ifVersion) return;
        await rm(path(key), { force: true });
      });
    },

    async sweepExpired(prefix: string, options: SweepOptions) {
      const cutoff = writtenBefore(options);
      let checked = 0;
      let deleted = 0;
      let failed = 0;
      for (const key of await listKeys(prefix)) {
        if (checked >= options.limit) break;
        const written = await stat(path(key)).then((info) => info.mtimeMs, () => null); // null: already gone
        if (written === null || written > cutoff) continue;
        checked++;
        try {
          await locked(key, async () => {
            const record = await read(key); // under the lock, so a concurrent write is never removed
            if (record === null || unwrap(record.body) !== null) return;
            await rm(path(key), { force: true });
            deleted++;
          });
        } catch (error) {
          failed++; // one bad record must not stop the sweep
          console.error("store-sweep record failed", key, (error as Error).message);
        }
      }
      return { checked, deleted, failed };
    },
  };
}

// ---------------------------------------------------------------------------

let instance: Store | undefined;

/**
 * The Railway launcher supplies an absolute DEPUTY_STORE_DIR on the mounted volume, shared
 * across both processes. Never silently fall back to ephemeral storage there.
 */
export function getStore(): Store {
  if (instance) return instance;
  const hosted = process.env.VERCEL_ENV === "production" || process.env.VERCEL_ENV === "preview";
  const railway = Boolean(process.env.RAILWAY_SERVICE_ID || process.env.RAILWAY_ENVIRONMENT_ID);
  const kind = process.env.DEPUTY_STORE ?? (railway ? "sqlite" : hosted ? "blob" : "file");
  if (kind === "sqlite") {
    const root = process.env.DEPUTY_STORE_DIR;
    if (!root) throw new Error("DEPUTY_STORE=sqlite requires DEPUTY_STORE_DIR");
    instance = sqliteStore(root);
  } else if (kind === "blob") {
    if (!process.env.BLOB_STORE_ID && !process.env.BLOB_READ_WRITE_TOKEN) {
      throw new Error(
        "DEPUTY_STORE=blob needs a connected Blob store (BLOB_READ_WRITE_TOKEN or BLOB_STORE_ID). See deputy/README.md#storage.",
      );
    }
    instance = blobStore();
  } else if (kind === "file") {
    instance = fileStore(process.env.DEPUTY_STORE_DIR ?? join(process.cwd(), ".eve", "deputy-store"));
  } else {
    throw new Error(`Unknown DEPUTY_STORE: ${kind}`);
  }
  return instance;
}
