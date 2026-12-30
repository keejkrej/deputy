import { beforeEach, describe, expect, it, vi } from "vitest";

const blob = vi.hoisted(() => ({
  BlobPreconditionFailedError: class BlobPreconditionFailedError extends Error {},
  BlobNotFoundError: class BlobNotFoundError extends Error {},
  get: vi.fn(),
  put: vi.fn(),
  list: vi.fn(),
  del: vi.fn(),
}));
vi.mock("@vercel/blob", () => blob);

import { blobStore, StoreConflictError } from "../agent/lib/store";

const found = (body: unknown, etag: string) => ({
  statusCode: 200,
  stream: new Response(JSON.stringify({ value: body })).body,
  blob: { etag },
});

describe("Vercel Blob store", () => {
  beforeEach(() => vi.clearAllMocks());

  it("reads private blobs uncached and returns the ETag as version", async () => {
    blob.get.mockResolvedValue(found({ a: 1 }, "etag-1"));
    expect(await blobStore().get("items/x")).toEqual({ value: { a: 1 }, version: "etag-1" });
    expect(blob.get).toHaveBeenCalledWith("deputy/items/x.json", expect.objectContaining({ access: "private", useCache: false }));
    blob.get.mockResolvedValue(null);
    expect(await blobStore().get("items/missing")).toBeNull();
  });

  it("maps create-only, compare-and-set and TTL onto put options", async () => {
    blob.put.mockResolvedValue({ etag: "etag-2" });
    await blobStore().put("dedupe/x", { at: 1 }, { ifAbsent: true, ttlSeconds: 7 * 86_400 });
    expect(blob.put).toHaveBeenLastCalledWith("deputy/dedupe/x.json", expect.any(String), expect.objectContaining({ access: "private", addRandomSuffix: false, allowOverwrite: false, ttlDays: 7 }));
    await blobStore().put("items/x", { a: 2 }, { ifVersion: "etag-1" });
    expect(blob.put).toHaveBeenLastCalledWith("deputy/items/x.json", expect.any(String), expect.objectContaining({ allowOverwrite: true, ifMatch: "etag-1" }));
  });

  it("acknowledges only the selected ETag, ignoring an already replaced or missing record", async () => {
    const store = blobStore();
    blob.del.mockRejectedValueOnce(new blob.BlobPreconditionFailedError("changed"))
      .mockRejectedValueOnce(new blob.BlobNotFoundError("gone"))
      .mockRejectedValueOnce(new Error("offline"));
    await store.delete("queue/digest/x", { ifVersion: "selected" });
    expect(blob.del).toHaveBeenCalledWith("deputy/queue/digest/x.json", { ifMatch: "selected" });
    await store.delete("queue/digest/x", { ifVersion: "selected" });
    await expect(store.delete("queue/digest/x", { ifVersion: "selected" })).rejects.toThrow("offline");
  });

  it("turns precondition failures and existing creates into conflicts", async () => {
    blob.put.mockRejectedValueOnce(new blob.BlobPreconditionFailedError("stale"));
    await expect(blobStore().put("items/x", {}, { ifVersion: "old" })).rejects.toBeInstanceOf(StoreConflictError);
    blob.put.mockRejectedValueOnce(new Error("This blob already exists"));
    blob.get.mockResolvedValueOnce(found({}, "etag-3"));
    await expect(blobStore().put("items/x", {}, { ifAbsent: true })).rejects.toBeInstanceOf(StoreConflictError);
  });

  it("treats an expired blob as absent for create-only writes, replacing exactly that copy", async () => {
    const expired = () => ({
      statusCode: 200,
      stream: new Response(JSON.stringify({ expiresAt: Date.now() - 1_000, value: { old: true } })).body,
      blob: { etag: "etag-expired" },
    });
    blob.put.mockRejectedValueOnce(new Error("This blob already exists")).mockResolvedValueOnce({ etag: "etag-new" });
    blob.get.mockResolvedValueOnce(expired());
    expect(await blobStore().put("dedupe/x", { at: 2 }, { ifAbsent: true })).toBe("etag-new");
    expect(blob.put).toHaveBeenLastCalledWith("deputy/dedupe/x.json", expect.any(String), expect.objectContaining({ allowOverwrite: true, ifMatch: "etag-expired" }));

    // Someone else replaced the expired copy first: a conflict, as for any create-only race.
    blob.put.mockRejectedValueOnce(new Error("This blob already exists")).mockRejectedValueOnce(new blob.BlobPreconditionFailedError("changed"));
    blob.get.mockResolvedValueOnce(expired());
    await expect(blobStore().put("dedupe/x", { at: 3 }, { ifAbsent: true })).rejects.toBeInstanceOf(StoreConflictError);

    // Gone by the time we look: the original error stands.
    blob.put.mockRejectedValueOnce(new Error("boom"));
    blob.get.mockResolvedValueOnce(null);
    await expect(blobStore().put("dedupe/x", { at: 4 }, { ifAbsent: true })).rejects.toThrow("boom");
  });

  it("sweeps expired blobs old enough to have expired, deleting exactly the copy it read", async () => {
    const old = new Date(Date.now() - 10 * 86_400_000);
    blob.list
      .mockResolvedValueOnce({ blobs: [{ pathname: "deputy/dedupe/a.json", uploadedAt: old }, { pathname: "deputy/dedupe/new.json", uploadedAt: new Date() }], hasMore: true, cursor: "c1" })
      .mockResolvedValueOnce({ blobs: [{ pathname: "deputy/dedupe/b.json", uploadedAt: old }, { pathname: "deputy/dedupe/c.json", uploadedAt: old }], hasMore: false });
    const record = (expiresAt: number | undefined, etag: string) => ({
      statusCode: 200,
      stream: new Response(JSON.stringify({ ...(expiresAt === undefined ? {} : { expiresAt }), value: {} })).body,
      blob: { etag },
    });
    blob.get
      .mockResolvedValueOnce(record(Date.now() - 1_000, "etag-a")) // expired
      .mockResolvedValueOnce(record(Date.now() + 86_400_000, "etag-b")) // rewritten since: live
      .mockResolvedValueOnce(record(Date.now() - 1_000, "etag-c")); // expired, but rewritten before the delete
    blob.del.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new blob.BlobPreconditionFailedError("changed"));
    expect(await blobStore().sweepExpired("dedupe/", { limit: 10, minAgeSeconds: 7 * 86_400 })).toEqual({ checked: 3, deleted: 1, failed: 0 });
    expect(blob.get).toHaveBeenCalledTimes(3); // the recent blob is never read
    expect(blob.del.mock.calls).toEqual([
      ["deputy/dedupe/a.json", { ifMatch: "etag-a" }],
      ["deputy/dedupe/c.json", { ifMatch: "etag-c" }],
    ]);
  });

  it("skips records already deleted and counts failing ones without stopping the sweep", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const old = new Date(0);
    blob.list.mockResolvedValueOnce({ blobs: ["gone", "bad", "unreadable", "ok"].map((name) => ({ pathname: `deputy/dedupe/${name}.json`, uploadedAt: old })), hasMore: false });
    const expired = (etag: string) => ({ statusCode: 200, stream: new Response(JSON.stringify({ expiresAt: 1, value: {} })).body, blob: { etag } });
    blob.get
      .mockResolvedValueOnce(expired("etag-gone"))
      .mockResolvedValueOnce(expired("etag-bad"))
      .mockResolvedValueOnce({ statusCode: 500, stream: null, blob: { etag: "x" } }) // read fails
      .mockResolvedValueOnce(expired("etag-ok"));
    blob.del
      .mockRejectedValueOnce(new blob.BlobNotFoundError("gone")) // removed by Blob's TTL meanwhile
      .mockRejectedValueOnce(new Error("network"))
      .mockResolvedValueOnce(undefined);
    expect(await blobStore().sweepExpired("dedupe/", { limit: 10 })).toEqual({ checked: 4, deleted: 1, failed: 2 });
    expect(blob.del).toHaveBeenLastCalledWith("deputy/dedupe/ok.json", { ifMatch: "etag-ok" });
    expect(console.error).toHaveBeenCalledWith("store-sweep record failed", "dedupe/bad", "network");
    expect(console.error).toHaveBeenCalledTimes(2);
    vi.mocked(console.error).mockRestore();
  });

  it("stops sweeping after the read limit", async () => {
    const old = new Date(0);
    blob.list.mockResolvedValueOnce({ blobs: ["a", "b", "c"].map((name) => ({ pathname: `deputy/inbox/${name}.json`, uploadedAt: old })), hasMore: true, cursor: "c1" });
    const live = () => ({ statusCode: 200, stream: new Response(JSON.stringify({ value: {} })).body, blob: { etag: "e" } });
    blob.get.mockResolvedValueOnce(live()).mockResolvedValueOnce(live());
    expect(await blobStore().sweepExpired("inbox/", { limit: 2 })).toEqual({ checked: 2, deleted: 0, failed: 0 });
    expect(blob.list).toHaveBeenCalledTimes(1);
  });

  it("lists keys across pages", async () => {
    blob.list
      .mockResolvedValueOnce({ blobs: [{ pathname: "deputy/items/a.json" }], hasMore: true, cursor: "c1" })
      .mockResolvedValueOnce({ blobs: [{ pathname: "deputy/items/b.json" }], hasMore: false });
    expect(await blobStore().list("items/")).toEqual(["items/a", "items/b"]);
    expect(blob.list).toHaveBeenLastCalledWith(expect.objectContaining({ prefix: "deputy/items/", cursor: "c1" }));
  });
});
