import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { sqliteStore, StoreConflictError, updateRecord } from "../agent/lib/store";

describe("Railway SQLite store", () => {
  const cleanups: (() => void)[] = [];
  afterEach(() => {
    while (cleanups.length) cleanups.pop()!();
    vi.useRealTimers();
  });
  function volume() {
    const dir = mkdtempSync(join(tmpdir(), "deputy-db-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    return () => {
      const connection = sqliteStore(dir);
      cleanups.push(() => connection.close());
      return connection;
    };
  }

  it("preserves records across a restart and rejects stale writes from another connection", async () => {
    const connect = volume();
    const web = connect();
    const eve = connect();
    const version = await eve.put("state/foo", { status: "new" }, { ifAbsent: true });
    await expect(web.put("state/foo", {}, { ifAbsent: true })).rejects.toBeInstanceOf(StoreConflictError);
    await web.put("state/foo", { status: "consumed" }, { ifVersion: version });
    await expect(eve.put("state/foo", {}, { ifVersion: version })).rejects.toBeInstanceOf(StoreConflictError);
    await expect(eve.put("state/missing", {}, { ifVersion: version })).rejects.toBeInstanceOf(StoreConflictError);
    await Promise.all([web, eve, web, eve].map((store) => updateRecord<number>(store, "count", (n) => (n ?? 0) + 1)));
    cleanups.pop()!();
    cleanups.pop()!();
    const reopened = connect();
    expect((await reopened.get("state/foo"))?.value).toEqual({ status: "consumed" });
    expect((await reopened.get("count"))?.value).toBe(4);
    await reopened.delete("count");
    expect(await reopened.get("count")).toBeNull();
    await expect(reopened.put("../outside", {})).rejects.toThrow("Invalid store key");
  });

  it("expires logically before cleanup and sweeps a bounded exact prefix", async () => {
    const db = volume()();
    const now = Date.now();
    vi.useFakeTimers({ now });
    const first = await db.put("in_box/one", "old", { ttlSeconds: 30 });
    for (const key of ["in_box/two", "in_box/three", "inxbox/three"]) await db.put(key, {}, { ttlSeconds: 30 });
    await db.put("in_box/live", 0);
    vi.setSystemTime(now + 31_000);
    expect(await db.get("in_box/one")).toBeNull();
    await expect(db.put("in_box/one", {}, { ifVersion: first })).rejects.toBeInstanceOf(StoreConflictError);
    await db.put("in_box/one", "new", { ifAbsent: true });
    expect(await db.sweepExpired("in_box/", { limit: 5, minAgeSeconds: 60 })).toEqual({ checked: 0, deleted: 0, failed: 0 });
    expect(await db.sweepExpired("in_box/", { limit: 1 })).toEqual({ checked: 1, deleted: 1, failed: 0 });
    expect(await db.sweepExpired("in_box/", { limit: 5 })).toEqual({ checked: 3, deleted: 1, failed: 0 });
    expect(await db.list("in_box/")).toEqual(["in_box/live", "in_box/one"]);
    expect(await db.list("inxbox/")).toEqual([]);
    expect(await db.sweepExpired("inxbox/", { limit: 5 })).toEqual({ checked: 1, deleted: 1, failed: 0 });
    expect((await db.get("in_box/live"))?.value).toBe(0);
  });

  it("hides expired keys immediately and bounds cleanup on a long-lived connection", async () => {
    const db = volume()();
    const now = Date.now();
    vi.useFakeTimers({ now });
    for (let i = 0; i < 201; i++) await db.put("items/" + i, "expired", { ttlSeconds: 30 });
    await db.put("items/live", "keep");
    vi.setSystemTime(now + 31_000);
    expect(await db.list("items/")).toEqual(["items/live"]);
    vi.setSystemTime(now + 61_000);
    expect(await db.list("items/")).toEqual(["items/live"]);
    expect(await db.sweepExpired("items/", { limit: 300 })).toEqual({ checked: 2, deleted: 1, failed: 0 });
    await db.put("other/lease", {}, { ttlSeconds: 10 });
    vi.setSystemTime(now + 122_000);
    await db.get("items/live");
    expect(await db.sweepExpired("other/", { limit: 1 })).toEqual({ checked: 0, deleted: 0, failed: 0 });
  });
});
