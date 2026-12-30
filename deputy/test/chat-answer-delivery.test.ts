import { conversationOf, SessionStore, type SessionStreamEvent } from "eve/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { answerOutcome, canAnswer, currentReview } from "../apps/web/app/_components/answer-delivery";

const scope = { turnId: "turn" };
const meta = (line: number) => ({
  at: "2026-01-02T03:04:05.000Z", position: { line, index: 0 }, endOfLine: true,
});
const receipt = { deliveryId: "reply", ids: ["first"] };
const before: SessionStreamEvent[] = [
  { type: "interaction.opened", scope, meta: meta(0), data: {
    interactionId: "first", subject: { callId: "call-a" }, request: { kind: "approval", prompt: "Start?" },
  } },
  { type: "interaction.opened", scope, meta: meta(1), data: {
    interactionId: "second", subject: { callId: "call-b" }, request: { kind: "approval", prompt: "Save?" },
  } },
];
const admitted: SessionStreamEvent[] = [
  ...before,
  { type: "delivery.admitted", scope, meta: meta(2), data: { deliveryId: "reply" } },
  { type: "response.submitted", scope, meta: meta(3), data: {
    deliveryId: "reply", interactionId: "first", responseId: "r", value: { optionId: "approve" },
  } },
];
const refused: SessionStreamEvent[] = [
  ...admitted,
  { type: "response.settled", scope, meta: meta(4), data: { responseId: "r", outcome: "refused" } },
];

describe("chat answer delivery", () => {
  it("only locks the submitted request through admission and a delayed policy decision", () => {
    for (const events of [before, admitted, refused]) {
      const { view } = conversationOf(events);
      expect(answerOutcome(view, receipt)).toBe("pending");
      expect(canAnswer(view, "first", [receipt])).toBe(false);
      expect(canAnswer(view, "second", [receipt])).toBe(true);
    }
  });

  it.each(["refused", "failed", "ignored", "applied"] as const)(
    "restores a still-open request after a %s delivery left its answer refused",
    (outcome) => {
      const { view } = conversationOf([
        ...refused,
        { type: "delivery.settled", meta: meta(5), scope, data: { deliveryId: "reply", outcome } },
      ]);
      expect(answerOutcome(view, receipt)).toBe("refused");
      expect(canAnswer(view, "first", [])).toBe(true);
      expect(canAnswer(view, "unknown", [])).toBe(false);
    },
  );

  it("keeps an applied response locked while the next prompt awaits input and after final settlement", () => {
    const events: SessionStreamEvent[] = [
      ...admitted,
      { type: "delivery.settled", scope, meta: meta(4), data: { deliveryId: "reply", outcome: "awaiting-input" } },
    ];
    const { view } = conversationOf(events);
    expect(answerOutcome(view, receipt)).toBe("applied");
    expect(canAnswer(view, "first", [])).toBe(false);
    expect(canAnswer(view, "second", [])).toBe(true);
    const settled = conversationOf([
      ...events,
      { type: "interaction.settled", scope, meta: meta(5), data: { interactionId: "first", outcome: "accepted" } },
    ]);
    expect(canAnswer(settled.view, "first", [])).toBe(false);
  });
});

describe("checking a web approval against the committed Eve stream", () => {
  const view = conversationOf(before).view;
  const ids = new Set(["first"]);
  const headers = (tail: string) => ({
    "content-type": "application/x-ndjson", "x-eve-stream-version": "27", "x-eve-stream-tail-index": tail,
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  it("uses a single bounded GET and accepts unrelated updates already observed by the live reader", async () => {
    const fetch = vi.fn(async () => new Response(null, { headers: headers("1") }));
    vi.stubGlobal("fetch", fetch);
    expect(await currentReview("test", ids, view, () => view)).toBe(true);
    expect(fetch).toHaveBeenCalledExactlyOnceWith(
      "/eve/v1/session/test/stream?includeTailIndex=1&follow=false&startIndex=2",
      expect.objectContaining({ cache: "no-store", credentials: "same-origin", redirect: "error" }),
    );
    fetch.mockResolvedValue(new Response(null, { headers: headers("2") }));
    expect(await currentReview("test", ids, view, () => conversationOf(admitted.slice(0, 3)).view)).toBe(true);
    expect(await currentReview("test", ids, view, () => conversationOf(admitted).view)).toBe(false);
    expect(await currentReview("test", ids, view, () => null)).toBe(false);
  });

  it("fails closed on missing, older, newer, unauthorized or unrecognized stream metadata", async () => {
    const fetch = vi.fn();
    vi.stubGlobal("fetch", fetch);
    for (const response of [
      new Response(null), new Response(null, { status: 401, headers: headers("1") }),
      new Response(null, { headers: { ...headers("1"), "x-eve-stream-version": "28" } }),
      ...["0", "2", "none"].map((tail) => new Response(null, { headers: headers(tail) })),
    ]) {
      fetch.mockResolvedValueOnce(response);
      expect(await currentReview("test", ids, view, () => view)).toBe(false);
    }
    fetch.mockRejectedValueOnce(new TypeError("disconnected"));
    expect(await currentReview("test", ids, view, () => view)).toBe(false);
  });

  it("limits an unresponsive check to five seconds", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", (_: string, { signal }: RequestInit) => new Promise((_resolve, reject) => {
      signal!.addEventListener("abort", () => reject(new Error("aborted")));
    }));
    const check = currentReview("test", ids, view, () => view);
    await vi.advanceTimersByTimeAsync(5000);
    expect(await check).toBe(false);
  });

  it("detects a missing final decision across an actual follow reconnect and reloads the complete history", async () => {
    const closed: SessionStreamEvent = {
      type: "interaction.settled", scope, meta: meta(2), data: { interactionId: "first", outcome: "withdrawn", reason: "Changed 🟠" },
    };
    const lines = [...before, closed].map(({ meta, ...fact }) => JSON.stringify({ at: meta.at, facts: [fact] }) + "\n");
    const encoder = new TextEncoder();
    const data = encoder.encode(lines.join(""));
    const split = data.indexOf(0xf0) + 1;
    const checks: number[] = [];
    let reads = 0;
    let resume!: () => void;
    const reconnected = new Promise<void>((resolve) => { resume = resolve; });
    vi.stubGlobal("fetch", async (url: string) => {
      const query = new URL(url, "https://test.invalid").searchParams;
      const cursor = Number(query.get("startIndex") ?? "0");
      if (query.get("follow") === "false") {
        checks.push(cursor);
        return new Response(lines.slice(cursor).join(""), { headers: headers("2") });
      }
      reads++;
      if (reads === 1) return new Response(data.slice(0, split), { headers: headers("2") });
      const body = new ReadableStream({
        start(controller) {
          if (cursor === 0) {
            controller.enqueue(data.slice(0, split));
            controller.enqueue(data.slice(split));
          } else controller.enqueue(encoder.encode(lines.slice(cursor).join("")));
          resume();
        },
      });
      return new Response(body, { headers: headers("2") });
    });
    const mount = () => new SessionStore({
      baseUrl: "https://test.invalid", initialSession: { sessionId: "test", streamIndex: 0 },
    });
    const live = mount();
    const stop = live.observe();
    try {
      await live.resume();
      await reconnected;
      expect(await currentReview("test", ids, view, () => live.snapshot.view)).toBe(false);
      expect(checks).toEqual([2]);
    } finally { stop(); }
    const refreshed = mount();
    const close = refreshed.observe();
    try {
      await refreshed.resume();
      expect(canAnswer(refreshed.snapshot.view, "first", [])).toBe(false);
      expect(canAnswer(refreshed.snapshot.view, "second", [])).toBe(true);
      expect(refreshed.snapshot.session?.streamIndex).toBe(3);
    } finally { close(); }
  });
});
