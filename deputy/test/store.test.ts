import { describe, expect, it, vi } from "vitest";

const fsMock = vi.hoisted(() => ({ renameFailures: [] as string[] }));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    rename: async (from: string, to: string) => {
      const code = fsMock.renameFailures.shift();
      if (code) throw Object.assign(new Error(`${code}: operation not permitted, rename`), { code });
      return actual.rename(from, to);
    },
  };
});

import { sweepExpiredEvents } from "../agent/lib/broker/broker";
import { StoreConflictError, updateRecord } from "../agent/lib/store";
import { tempStore } from "./helpers";

describe("file store", () => {
  it("supports compare-and-set, create-only and prefix listing", async () => {
    const store = tempStore();
    const v1 = await store.put("items/a", { n: 1 });
    await expect(store.put("items/a", { n: 2 }, { ifAbsent: true })).rejects.toBeInstanceOf(StoreConflictError);
    await expect(store.put("items/a", { n: 2 }, { ifVersion: "stale" })).rejects.toBeInstanceOf(StoreConflictError);
    await store.put("items/a", { n: 2 }, { ifVersion: v1 });
    expect((await store.get<{ n: number }>("items/a"))?.value).toEqual({ n: 2 });
    await store.put("items/b", { n: 3 });
    await store.put("machines/m", {});
    expect(await store.list("items/")).toEqual(["items/a", "items/b"]);
    await store.delete("items/a", { ifVersion: v1 });
    const latest = await store.get("items/a");
    expect(latest?.value).toEqual({ n: 2 });
    await store.delete("items/a", { ifVersion: latest!.version });
    expect(await store.get("items/a")).toBeNull();
  });

  it("expires records after their TTL", async () => {
    const store = tempStore();
    vi.useFakeTimers({ now: new Date("2026-12-17T10:00:00Z") });
    try {
      await store.put("dedupe/x", { at: 1 }, { ttlSeconds: 60 });
      expect(await store.get("dedupe/x")).not.toBeNull();
      vi.setSystemTime(new Date("2026-12-17T10:01:01Z"));
      expect(await store.get("dedupe/x")).toBeNull();
      await store.put("dedupe/x", { at: 2 }, { ifAbsent: true }); // expired counts as absent
    } finally {
      vi.useRealTimers();
    }
  });

  it("serializes concurrent read-modify-write", async () => {
    const store = tempStore();
    await Promise.all(Array.from({ length: 10 }, () => updateRecord<number>(store, "counter", (n) => (n ?? 0) + 1)));
    expect((await store.get<number>("counter"))?.value).toBe(10);
  }, 20_000);

  it.runIf(process.platform === "win32")("retries a rename that Windows refuses while the target is open", async () => {
    const store = tempStore();
    fsMock.renameFailures.push("EPERM", "EBUSY");
    await store.put("items/a", { n: 1 });
    expect((await store.get<{ n: number }>("items/a"))?.value).toEqual({ n: 1 });
    fsMock.renameFailures.push(...Array(6).fill("EPERM"));
    await expect(store.put("items/a", { n: 2 })).rejects.toThrow("EPERM");
    fsMock.renameFailures.length = 0;
  });

  it("sweeps expired records under a prefix, bounded and keeping live ones", async () => {
    const store = tempStore();
    for (const key of ["dedupe/a", "dedupe/b", "dedupe/c"]) await store.put(key, { at: 1 }, { ttlSeconds: 60 });
    await store.put("dedupe/live", { at: 1 });
    await store.put("items/x", { at: 1 }, { ttlSeconds: 60 });
    vi.useFakeTimers({ now: Date.now() + 120_000 });
    try {
      expect(await store.sweepExpired("dedupe/", { limit: 2 })).toEqual({ checked: 2, deleted: 2, failed: 0 });
      expect(await store.sweepExpired("dedupe/", { limit: 10 })).toEqual({ checked: 2, deleted: 1, failed: 0 });
      expect(await store.list("dedupe/")).toEqual(["dedupe/live"]);
      expect(await store.list("items/")).toEqual(["items/x"]); // other prefixes untouched
      // Records written more recently than minAgeSeconds are not even read.
      expect(await store.sweepExpired("items/", { limit: 10, minAgeSeconds: 3_600 })).toEqual({ checked: 0, deleted: 0, failed: 0 });
    } finally {
      vi.useRealTimers();
    }
  });

  it("sweepExpiredEvents covers event records and OAuth states with each prefix's TTL as minimum age", async () => {
    const calls: [string, unknown][] = [];
    const store = { ...tempStore(), sweepExpired: async (prefix: string, options: unknown) => (calls.push([prefix, options]), { checked: 0, deleted: 0, failed: 0 }) };
    await sweepExpiredEvents(store);
    expect(calls).toEqual([
      ["inbox/", { limit: 200, minAgeSeconds: 7 * 86_400 }],
      ["dedupe/", { limit: 200, minAgeSeconds: 7 * 86_400 }],
      ["events/", { limit: 200, minAgeSeconds: 30 * 86_400 }],
      ["slack/inbox/", { limit: 200, minAgeSeconds: 7 * 86_400 }],
      ["oauth-states/", { limit: 200, minAgeSeconds: 600 }],
      ["google-states/", { limit: 200, minAgeSeconds: 600 }],
    ]);
  });

  it("sweepExpiredEvents isolates prefixes: one that throws doesn't stop the others", async () => {
    const swept: string[] = [];
    const store = {
      ...tempStore(),
      sweepExpired: async (prefix: string) => {
        swept.push(prefix);
        if (prefix === "inbox/") throw new Error("list failed");
        return { checked: 1, deleted: 1, failed: 0 };
      },
    };
    expect(await sweepExpiredEvents(store)).toEqual({
      "inbox/": { error: "list failed" },
      "dedupe/": { checked: 1, deleted: 1, failed: 0 },
      "events/": { checked: 1, deleted: 1, failed: 0 },
      "slack/inbox/": { checked: 1, deleted: 1, failed: 0 },
      "oauth-states/": { checked: 1, deleted: 1, failed: 0 },
      "google-states/": { checked: 1, deleted: 1, failed: 0 },
    });
    expect(swept).toEqual(["inbox/", "dedupe/", "events/", "slack/inbox/", "oauth-states/", "google-states/"]);
  });

  it("rejects unsafe keys", async () => {
    const store = tempStore();
    await expect(store.put("../escape", 1)).rejects.toThrow("Invalid store key");
    await expect(store.put("a//b", 1)).rejects.toThrow("Invalid store key");
  });
});
