import { execFileSync } from "node:child_process";
import {
  chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync,
  symlinkSync, truncateSync, unlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { snapshotBeforeHub } from "../scripts/ledger-snapshot";

const retention = 48 * 60 * 60 * 1_000;

describe.skipIf(process.platform === "win32")("one-time Railway ledger snapshot", () => {
  let store: string, source: string, ready: string, snapshot: string;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    store = mkdtempSync(join(tmpdir(), "deputy-snapshot-"));
    source = join(store, "deputy.db");
    ready = join(store, ".before-hub-v1");
    snapshot = join(ready, "deputy.db");
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    rmSync(store, { recursive: true, force: true });
  });

  function fixture() {
    writeFileSync(source, "", { mode: 0o600, flag: "wx" });
    const db = new DatabaseSync(source);
    db.exec("PRAGMA journal_mode=WAL; CREATE TABLE records(key); INSERT INTO records VALUES (1)");
    return db;
  }

  it("publishes a standalone, private copy including committed WAL pages and keeps the first copy", async () => {
    const live = fixture();
    try {
      expect(statSync(source + "-wal").size).toBeGreaterThan(0);
      expect(await snapshotBeforeHub(store)).toBe(true);
      live.exec("INSERT INTO records VALUES (2)");
      expect(await snapshotBeforeHub(store)).toBe(false);
    } finally { live.close(); }
    expect(statSync(ready).mode & 0o777).toBe(0o700);
    for (const path of [snapshot, join(ready, "ready")]) expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(readdirSync(ready).sort()).toEqual(["deputy.db", "ready"]);
    const copy = new DatabaseSync(snapshot, { readOnly: true });
    try {
      expect(copy.prepare("PRAGMA quick_check").get()?.quick_check).toBe("ok");
      expect(copy.prepare("SELECT key FROM records").all()).toEqual([{ key: 1 }]);
    } finally { copy.close(); }
  });

  it("marks a new installation without creating a ledger or copying later messages", async () => {
    expect(await snapshotBeforeHub(store)).toBe(false);
    expect(existsSync(source)).toBe(false);
    fixture().close();
    expect(await snapshotBeforeHub(store)).toBe(false);
    expect(existsSync(snapshot)).toBe(false);
  });

  it("recognizes a fresh zero-byte store without recovery data", async () => {
    for (const suffix of ["", "-wal"]) writeFileSync(source + suffix, "", { mode: 0o600 });
    expect(await snapshotBeforeHub(store)).toBe(false);
    expect(existsSync(snapshot)).toBe(false);
  });

  it.each(["-wal", "-journal", "-shm"])("preserves orphaned %s data and refuses an empty ledger", async (suffix) => {
    const sidecar = source + suffix;
    writeFileSync(sidecar, "recovery data", { mode: 0o600 });
    await expect(snapshotBeforeHub(store)).rejects.toThrow("Pre-Hub ledger snapshot failed.");
    writeFileSync(source, "", { mode: 0o600 });
    await expect(snapshotBeforeHub(store)).rejects.toThrow("Pre-Hub ledger snapshot failed.");
    expect(existsSync(ready)).toBe(false);
    expect(readFileSync(sidecar, "utf8")).toBe("recovery data");
  });

  it("preserves an interrupted copy when the primary disappeared", async () => {
    const pending = ready + ".partial";
    mkdirSync(pending, { mode: 0o700 });
    writeFileSync(join(pending, "deputy.db"), "recoverable", { mode: 0o600 });
    await expect(snapshotBeforeHub(store)).rejects.toThrow("Pre-Hub ledger snapshot failed.");
    expect(readFileSync(join(pending, "deputy.db"), "utf8")).toBe("recoverable");
    expect(existsSync(ready)).toBe(false);
  });

  it("remembers a populated ledger even after normal backup expiry", async () => {
    fixture().close();
    await snapshotBeforeHub(store);
    vi.advanceTimersByTime(retention + 1_000);
    expect(existsSync(snapshot)).toBe(false);
    unlinkSync(source);
    await expect(snapshotBeforeHub(store)).rejects.toThrow("Pre-Hub ledger snapshot failed.");
    expect(existsSync(source)).toBe(false);
  });

  it.each(["missing", "empty", "partial page", "missing page"])(
    "retains the backup at expiry and refuses restart when the primary is %s", async (damage) => {
      fixture().close();
      await snapshotBeforeHub(store);
      if (damage === "missing") unlinkSync(source);
      else truncateSync(source, damage === "empty" ? 0 : statSync(source).size - (damage === "partial page" ? 1 : 4096));
      await expect(snapshotBeforeHub(store)).rejects.toThrow("Pre-Hub ledger snapshot failed.");
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      vi.advanceTimersByTime(retention + 1_000);
      expect(warn).toHaveBeenCalledWith("Pre-Hub ledger snapshot cleanup failed.");
      expect(existsSync(snapshot)).toBe(true);
      await expect(snapshotBeforeHub(store)).rejects.toThrow("Pre-Hub ledger snapshot failed.");
      expect(existsSync(snapshot)).toBe(true);
    },
  );

  it("runs under the production Node loader and does not keep a stopped launcher alive", () => {
    fixture().close();
    execFileSync(process.execPath, ["--input-type=module", "-e", `
      import { snapshotBeforeHub } from "./scripts/ledger-snapshot.ts";
      process.umask(0o077);
      if (!await snapshotBeforeHub(process.argv[1])) process.exitCode = 1;
    `, store], { timeout: 5_000, env: {} });
    expect(existsSync(snapshot)).toBe(true);
  });

  it.each(["timer", "restart"])("expires just this snapshot at 48 hours via %s", async (method) => {
    fixture().close();
    await snapshotBeforeHub(store);
    const neighbor = join(ready, "unrelated");
    writeFileSync(neighbor, "keep");
    const expiry = Math.ceil(statSync(join(ready, "ready")).mtimeMs) + retention;
    if (method === "timer") {
      vi.advanceTimersByTime(expiry - Date.now() - 1);
      expect(existsSync(snapshot)).toBe(true);
      vi.advanceTimersByTime(1);
    } else {
      vi.clearAllTimers();
      vi.setSystemTime(expiry + 1);
      await snapshotBeforeHub(store);
    }
    expect(existsSync(snapshot)).toBe(false);
    expect(existsSync(source)).toBe(true);
    expect(readFileSync(neighbor, "utf8")).toBe("keep");
    expect(await snapshotBeforeHub(store)).toBe(false);
    expect(existsSync(snapshot)).toBe(false);
  });

  it("recovers a partial backup on restart and never publishes an invalid database", async () => {
    writeFileSync(source, "invalid SQLite fixture", { mode: 0o600 });
    await expect(snapshotBeforeHub(store)).rejects.toThrow(/^Pre-Hub ledger snapshot failed\.$/);
    expect(existsSync(ready)).toBe(false);
    expect(existsSync(ready + ".partial")).toBe(false);
    unlinkSync(source);
    fixture().close();
    mkdirSync(ready + ".partial", { mode: 0o700 });
    for (const name of ["deputy.db", "deputy.db-journal", "ready"]) {
      writeFileSync(join(ready + ".partial", name), "interrupted", { mode: 0o600 });
    }
    expect(await snapshotBeforeHub(store)).toBe(true);
    expect(existsSync(ready + ".partial")).toBe(false);
  });

  it.each(["source", "sidecar", "destination", "partial", "hardlink", "permissions"])(
    "refuses an unsafe %s without disclosing paths or following a link", async (kind) => {
      fixture().close();
      const target = join(store, "unrelated");
      writeFileSync(target, "keep", { mode: 0o600 });
      if (kind === "source") { unlinkSync(source); symlinkSync(target, source); }
      if (kind === "sidecar") symlinkSync(target, source + "-wal");
      if (kind === "destination") symlinkSync(store, ready);
      if (kind === "partial") {
        mkdirSync(ready + ".partial", { mode: 0o700 });
        symlinkSync(target, join(ready + ".partial", "deputy.db"));
      }
      if (kind === "hardlink") linkSync(source, join(store, "alias"));
      if (kind === "permissions") chmodSync(source, 0o644);
      await expect(snapshotBeforeHub(store)).rejects.toThrow(/^Pre-Hub ledger snapshot failed\.$/);
      expect(readFileSync(target, "utf8")).toBe("keep");
    },
  );

  it("never deletes a replacement at the scheduled cleanup path", async () => {
    fixture().close();
    await snapshotBeforeHub(store);
    unlinkSync(snapshot);
    writeFileSync(snapshot, "keep", { mode: 0o600 });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.advanceTimersByTime(retention + 1_000);
    expect(warn).toHaveBeenCalledWith("Pre-Hub ledger snapshot cleanup failed.");
    expect(readFileSync(snapshot, "utf8")).toBe("keep");
  });
});
