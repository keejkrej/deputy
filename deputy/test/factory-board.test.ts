import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  appendFeedback, closeFeedback, closeFeedbackBoard, createFeedback, FeedbackInputError, feedbackChannel, getFeedback, linkFeedback,
  listFeedback, listFeedbackPage, withBoard,
} from "../agent/lib/factory-board";

const reads = vi.fn();
vi.mock("@vercel/board", async importOriginal => {
  const sdk = await importOriginal<typeof import("@vercel/board")>();
  return { ...sdk, board(...args: Parameters<typeof sdk.board>) {
    const board = sdk.board(...args);
    const threads = board.threads;
    board.threads = query => {
      reads(query);
      return threads(query);
    };
    return board;
  } };
});

const report = { title: "Keep chat position", details: "Opening the keyboard moves the last message offscreen." };
let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "deputy-board-"));
  vi.stubEnv("DEPUTY_STORE_DIR", dir);
  vi.stubEnv("DEPUTY_OWNER_RAILWAY_USER_ID", "first-owner");
  vi.stubEnv("DEPUTY_RAILWAY_CLIENT_ID", "app");
  vi.stubEnv("DEPUTY_SESSION_SECRET", "s".repeat(32));
  vi.stubEnv("BOARD_URL", "https://example.invalid");
  vi.stubGlobal("fetch", vi.fn(() => { throw new Error("No external calls"); }));
});

afterEach(async () => {
  await closeFeedbackBoard();
  reads.mockClear();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  await rm(dir, { recursive: true, force: true });
});

it("keeps an active request on its own handle across owner and directory changes", async () => {
  const saved = await createFeedback(report);
  await withBoard(async original => {
    vi.stubEnv("DEPUTY_OWNER_RAILWAY_USER_ID", "second-owner");
    expect(await listFeedback()).toEqual([]);
    vi.stubEnv("DEPUTY_OWNER_RAILWAY_USER_ID", "first-owner");
    vi.stubEnv("DEPUTY_STORE_DIR", join(dir, "another-store"));
    expect(await listFeedback()).toEqual([]);
    expect((await original.posted(saved.id)).labels.feedback).toBe(saved.id);
  });
  vi.stubEnv("DEPUTY_STORE_DIR", dir);
  expect(await getFeedback(saved.id)).toEqual(saved);
});

it("reads one Board page for the dashboard even with 1,000 reports and other task roots", async () => {
  await withBoard(async board => {
    for (let i = 0; i < 1_000; i++) {
      await board.post(feedbackChannel, {
        text: `Report ${i}\nDescription`, noSync: true,
        labels: { feedback: "itm_" + String(i).padStart(16, "0"), state: "open" },
      });
    }
    await board.tasks.create("deputy/factory", { text: "Check tests", noSync: true });
  });
  const first = await listFeedbackPage(50);
  expect(reads).toHaveBeenCalledExactlyOnceWith({ channel: feedbackChannel, limit: 50, before: undefined });
  expect(first.items).toHaveLength(50);
  expect(first.items[0].title).toBe("Report 999");
  expect(first.older).toBeTruthy();
  const second = await listFeedbackPage(50, first.older);
  expect(reads).toHaveBeenCalledTimes(2);
  expect(second.items[0].title).toBe("Report 949");
  expect(second.items.at(-1)?.title).toBe("Report 900");
}, 20_000);

it("persists one private Board thread across independent handles and concurrent retries", async () => {
  const [first, second] = await Promise.all([
    createFeedback(report), createFeedback({ ...report, title: " Keep   chat position " }),
  ]);
  await closeFeedbackBoard();
  expect(first).toEqual(second);
  expect(first).toMatchObject({ ...report, status: "open", id: expect.stringMatching(/^itm_[0-9a-f]{16}$/) });
  expect(await listFeedback()).toEqual([{ ...first, noteCount: 0 }]);
  await Promise.all([appendFeedback(first.id, "Also on mobile"), appendFeedback(first.id, "Also on mobile")]);
  expect((await getFeedback(first.id))?.notes).toEqual(["Also on mobile"]);
  vi.stubEnv("DEPUTY_SESSION_SECRET", "r".repeat(32));
  expect((await getFeedback(first.id))?.title).toEqual(first.title);
  vi.stubEnv("DEPUTY_OWNER_RAILWAY_USER_ID", "different-owner");
  expect(await listFeedback()).toEqual([]);
  expect(await getFeedback(first.id)).toBeNull();
  expect((await createFeedback(report)).id).not.toEqual(first.id);
  vi.stubEnv("DEPUTY_OWNER_RAILWAY_USER_ID", undefined);
  await expect(listFeedback()).rejects.toThrow("unavailable");
  expect(fetch).not.toHaveBeenCalled();
});

it("requires a link before completion and refuses to replace a link or reopen closed feedback", async () => {
  const { id } = await createFeedback(report);
  await expect(closeFeedback(id, "done")).rejects.toThrow(FeedbackInputError);
  const links = await Promise.all([linkFeedback(id, id), linkFeedback(id, id)]);
  expect(links[0]).toEqual(links[1]);
  await expect(closeFeedback(id, "dismissed", "open")).rejects.toThrow(FeedbackInputError);
  await expect(linkFeedback(id, "itm_0123456789abcdef")).rejects.toThrow(FeedbackInputError);
  await appendFeedback(id, "Also on mobile");
  await appendFeedback(id, "Verified: chat stays anchored");
  const closed = await closeFeedback(id, "done");
  expect(await listFeedback()).toMatchObject([{
    id, status: "done", noteCount: 2, notes: ["Verified: chat stays anchored"],
  }]);
  expect(closed).toMatchObject({ itemId: id, status: "done" });
  expect(await createFeedback(report)).toEqual(closed);
  expect(await closeFeedback(id, "done")).toEqual(closed);
  await expect(linkFeedback(id, id)).rejects.toThrow(FeedbackInputError);
  await expect(closeFeedback(id, "dismissed")).rejects.toThrow(FeedbackInputError);
  await expect(appendFeedback(id, "New details")).rejects.toThrow(FeedbackInputError);
});

it("allows only one terminal transition across competing handles", async () => {
  const { id } = await createFeedback(report);
  await linkFeedback(id, id);
  const results = await Promise.allSettled([closeFeedback(id, "done"), closeFeedback(id, "dismissed")]);
  expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
  expect(["done", "dismissed"]).toContain((await getFeedback(id))?.status);
});

it("rejects unsafe descriptions, oversized notes and invalid IDs", async () => {
  for (const details of ["", "token=abc", "me@example.org", "https://example.org", "a\u0000b", "long ".repeat(500)]) {
    await expect(createFeedback({ ...report, details })).rejects.toThrow(FeedbackInputError);
  }
  expect(await listFeedback()).toEqual([]);
  const { id } = await createFeedback(report);
  await expect(appendFeedback(id, "sk-example")).rejects.toThrow(FeedbackInputError);
  await expect(linkFeedback(id, "../other")).rejects.toThrow(FeedbackInputError);
  expect(await getFeedback("../other")).toBeNull();
  expect(await closeFeedback(id, "dismissed")).toMatchObject({ status: "dismissed", notes: [] });
});

it("lists newest activity first and keeps older open threads past a full Board page", async () => {
  const oldest = await createFeedback(report);
  const recent = await createFeedback({ ...report, title: "Old report with a new note" });
  for (let i = 0; i < 101; i++) {
    await createFeedback({ ...report, title: `Keyboard behavior ${i}` });
  }
  await appendFeedback(recent.id, "The latest build has the same issue");
  const rows = await listFeedback();
  expect(rows).toHaveLength(103);
  expect(rows[0]?.id).toBe(recent.id);
  expect(rows[1]?.title).toBe("Keyboard behavior 100");
  expect(rows.at(-1)).toEqual({ ...oldest, noteCount: 0 });
});
