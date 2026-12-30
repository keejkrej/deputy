import type { ReactElement, ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const auth = vi.hoisted(() => ({
  hasOwnerSession: vi.fn(() => true),
  isLocalWebDev: vi.fn(() => false),
  isPrimarySession: vi.fn(async (id: string) => id === "main"),
}));

vi.mock("@/lib/chat-attachments", () => import("../apps/web/lib/chat-attachments"));
vi.mock("@/lib/owner", () => auth);
vi.mock("../agent/lib/phone", () => auth);
vi.mock("@/components/ui/button", () => ({ Button: ({ children }: { children: ReactNode }) => children }));
vi.mock("@/components/ai-elements/message", () => ({ Message: "div", MessageContent: "p" }));
vi.mock("next/headers", () => ({ headers: async () => new Headers({ host: "deputy.example" }) }));
vi.mock("../apps/web/app/_components/owner-gate.tsx", () => ({
  OwnerGate: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("../apps/web/app/_components/agent-chat.tsx", () => ({
  AgentChat: ({ sessionId }: { sessionId?: string }) => "Eve client " + (sessionId ?? "unbound"),
}));

const { AuthenticatedAgentChat } = await vi.importActual<{
  AuthenticatedAgentChat(props: { sessionId?: string }): Promise<ReactElement>;
}>("../apps/web/app/_components/authenticated-agent-chat.tsx");
const { resolvePrimaryChat } = await vi.importActual<{
  resolvePrimaryChat(signal: AbortSignal): Promise<unknown>;
}>("../apps/web/app/_components/primary-chat.tsx");
const { readWorkChat } = await vi.importActual<{
  readWorkChat(id: string, signal: AbortSignal): Promise<unknown>;
}>("../apps/web/app/_components/work-chat.tsx");

beforeEach(() => vi.clearAllMocks());
afterEach(() => vi.unstubAllGlobals());

describe("web primary chat", () => {
  it("only opens the live primary chat for a matching signed-in link or the landing page", async () => {
    const landing = renderToStaticMarkup(await AuthenticatedAgentChat({}));
    expect(landing).toContain("Opening Deputy");
    expect(landing).not.toContain("Eve client");
    expect(auth.isPrimarySession).not.toHaveBeenCalled();
    expect(renderToStaticMarkup(await AuthenticatedAgentChat({ sessionId: "main" }))).toBe(landing);
    const legacy = renderToStaticMarkup(await AuthenticatedAgentChat({ sessionId: "work_123" }));
    expect(legacy).toContain("Opening work chat");
    expect(legacy).toContain('href="/">Open main chat');
    expect(legacy).not.toMatch(/Eve client|work_123|textarea/);
    auth.isPrimarySession.mockRejectedValueOnce(new Error("storage details"));
    expect(renderToStaticMarkup(await AuthenticatedAgentChat({ sessionId: "lost" }))).toBe(legacy);
  });

  it("keeps unsigned loopback development separate from owner session lookup", async () => {
    auth.hasOwnerSession.mockReturnValueOnce(false);
    auth.isLocalWebDev.mockReturnValueOnce(true);
    expect(renderToStaticMarkup(await AuthenticatedAgentChat({ sessionId: "local" }))).toBe("Eve client local");
    expect(auth.isPrimarySession).not.toHaveBeenCalled();
  });

  it("sends no message, destination or token and never opens a fallback session on error", async () => {
    const request = vi.fn()
      .mockResolvedValueOnce(Response.json({ sessionId: "wrun_123" }))
      .mockResolvedValueOnce(Response.json({ sessionId: "bad/id" }))
      .mockResolvedValueOnce(new Response(null, { status: 403 }))
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockRejectedValueOnce(new Error("details"));
    vi.stubGlobal("fetch", request);
    const signal = new AbortController().signal;
    expect(await resolvePrimaryChat(signal)).toEqual({ sessionId: "wrun_123" });
    expect(await resolvePrimaryChat(signal)).toBe("unavailable");
    expect(await resolvePrimaryChat(signal)).toBe("signed-out");
    expect(await resolvePrimaryChat(signal)).toBe("unavailable");
    expect(await resolvePrimaryChat(signal)).toBe("unavailable");
    for (const call of request.mock.calls) {
      expect(call).toEqual(["/eve/v1/chat/primary", { method: "POST", cache: "no-store", redirect: "error", signal }]);
    }
  });
});

describe("historical work links", () => {
  const signal = new AbortController().signal;
  const read = () => readWorkChat("old", signal);
  const source = [
    { type: "session.started", data: { runtime: { agentId: "deputy", agentName: "deputy", eveVersion: "1.18.0" } } },
    { type: "delivery.admitted", data: { deliveryId: "d", source: { channel: "channel:eve" } } },
    { type: "turn.started", data: { cause: { deliveryId: "d" }, follows: null, turnId: "turn" }, scope: { turnId: "turn" } },
    { type: "delivery.consumed", data: {
      deliveryId: "d", turnId: "turn", parts: [{ kind: "text", text: "Check my work" }],
    }, scope: { turnId: "turn" } },
    { type: "interaction.opened", scope: { turnId: "turn" }, data: {
      interactionId: "hold", subject: { callId: "action" }, request: { kind: "approval", prompt: "Sensitive payload" },
    } },
  ];
  const stream = (events: object[]) => new Response(events.map((event) =>
    JSON.stringify({ at: "2026-01-02T03:04:05.000Z", facts: [event] }) + "\n").join(""), {
    headers: {
      "content-type": "application/x-ndjson", "x-eve-stream-version": "27",
      "x-eve-stream-tail-index": String(events.length - 1),
    },
  });
  it.each([401, 403, 404, 410])("uses one read and hides session details on HTTP %i", async (status) => {
    const request = vi.fn().mockResolvedValue(Response.json({ message: "Internal error details" }, { status }));
    vi.stubGlobal("fetch", request);
    expect(await read()).toBeNull();
    expect(request).toHaveBeenCalledExactlyOnceWith(
      expect.stringMatching(/^\/eve\/v1\/session\/old\/stream\?.*follow=false/),
      expect.objectContaining({ credentials: "same-origin", redirect: "error" }),
    );
    expect(request.mock.calls[0][1].method ?? "GET").toBe("GET");
  });
  const probe = "/eve/v1/session/old/stream?includeTailIndex=1&follow=false&startIndex=" + source.length;
  it("checks the committed cursor once before showing only the text of an open chat", async () => {
    const history = stream(source);
    const request = vi.fn().mockResolvedValueOnce(history)
      .mockResolvedValueOnce(new Response(null, { headers: history.headers }));
    vi.stubGlobal("fetch", request);
    expect(await read()).toEqual([{ id: expect.any(String), role: "user", text: "Check my work" }]);
    expect(request).toHaveBeenCalledTimes(2);
    expect(request).toHaveBeenNthCalledWith(2, probe,
      expect.objectContaining({ cache: "no-store", credentials: "same-origin", redirect: "error", signal }));
  });
  it("withholds a valid prefix when Eve ignores a malformed final record on clean EOF", async () => {
    const response = stream(source);
    const prefix = await response.text();
    response.headers.set("x-eve-stream-tail-index", String(source.length));
    const cancel = vi.fn();
    const request = vi.fn()
      .mockResolvedValueOnce(new Response(prefix + '{"at":"2026-01-02T03:04:05.000Z","facts":[', { headers: response.headers }))
      .mockResolvedValueOnce(new Response(new ReadableStream({ cancel }), { headers: response.headers }));
    vi.stubGlobal("fetch", request);
    expect(await read()).toBe("unverified");
    expect(request).toHaveBeenCalledTimes(2);
    expect(request.mock.calls[1][0]).toBe(probe);
    expect(cancel).toHaveBeenCalledOnce();
  });
  it("does not loop or reveal history if the probe fails or the snapshot changes", async () => {
    const request = vi.fn();
    vi.stubGlobal("fetch", request);
    for (const response of [
      new Response(null), new Response(null, { status: 403 }), stream([...source, source[0]]),
      stream(source.slice(0, -1)), new Error("offline"),
    ]) {
      request.mockClear().mockResolvedValueOnce(stream(source));
      if (response instanceof Error) request.mockRejectedValueOnce(response);
      else request.mockResolvedValueOnce(response);
      expect(await read()).toBe("unverified");
      expect(request).toHaveBeenCalledTimes(2);
    }
  });
  it("never probes ended sessions, malformed links or disconnected reads", async () => {
    const request = vi.fn().mockResolvedValueOnce(stream([
      ...source, { type: "session.ended", data: { outcome: "completed", cause: { deliveryId: "d" } } },
    ])).mockRejectedValueOnce(new Error("private details"));
    vi.stubGlobal("fetch", request);
    expect(await readWorkChat("../other", signal)).toBeNull();
    expect(request).not.toHaveBeenCalled();
    expect(await read()).toBeNull();
    expect(request).toHaveBeenCalledOnce();
    expect(await read()).toBeNull();
    expect(request).toHaveBeenCalledTimes(2);
  });
  it("does not display a partial transcript after the read times out", async () => {
    const controller = new AbortController();
    const response = stream(source);
    const prefix = new Uint8Array(await response.arrayBuffer());
    response.headers.set("x-eve-stream-tail-index", String(source.length));
    let first = true;
    const body = new ReadableStream({
      pull(reader) {
        if (first) reader.enqueue(prefix);
        else {
          controller.abort();
          reader.close();
        }
        first = false;
      },
    }, { highWaterMark: 0 });
    const request = vi.fn().mockResolvedValue(new Response(body, { headers: response.headers }));
    vi.stubGlobal("fetch", request);
    expect(await readWorkChat("old", controller.signal)).toBeNull();
    expect(controller.signal.aborted).toBe(true);
    expect(request).toHaveBeenCalledTimes(1);
  });
});
