import type { InstrumentationContext, InstrumentationEvent, TraceCaptureContext } from "eve/instrumentation";
import { afterEach, expect, it, vi } from "vitest";

import instrumentation from "../agent/instrumentation/diagnostics";
import { sha256 } from "../agent/lib/crypto";
import { diagnostic, observeLifecycle } from "../agent/lib/diagnostics";

const secret = "PRIVATE-CANARY";
const owner = sha256(JSON.stringify(["deputy:owner:v1", "railway", secret]));
const sessionId = secret + "-session";
const turnId = secret + "-turn";
const callId = secret + "-call";
const scope = { turnId, sessionId, runId: secret, attempt: 0 };
const release = { revisionStatus: "verified", revision: "a".repeat(40), sourceDigest: "b".repeat(64) };
const ref = "t-" + sha256(JSON.stringify(["debug-v2", owner, sessionId, turnId])).slice(0, 12);
const call = "c-" + sha256(JSON.stringify(["debug-call-v2", owner, sessionId, callId])).slice(0, 12);

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

function fixture() {
  vi.stubEnv("DEPUTY_RAILWAY_CLIENT_ID", "fixture");
  vi.stubEnv("DEPUTY_OWNER_RAILWAY_USER_ID", secret);
  vi.stubEnv("DEPUTY_SESSION_SECRET", secret.repeat(3));
  vi.stubEnv("DEPUTY_RELEASE", JSON.stringify({ ...release, private: secret }));
  vi.stubEnv("RAILWAY_DEPLOYMENT_ID", secret);
  const now = vi.spyOn(Date, "now").mockReturnValue(1000);
  const rows: Record<string, unknown>[] = [];
  const log = vi.spyOn(console, "log").mockImplementation((line) => rows.push(JSON.parse(line)));
  const state = new Map<string, ReturnType<InstrumentationContext["state"]["get"]>>();
  function fire(type: InstrumentationEvent["type"], key: string, extra: object = {}) {
    const handler = instrumentation.events![type]!;
    handler({ type, idempotencyKey: secret + key, ...extra } as never, {
      state: { get: () => state.get(key), set: (value) => state.set(key, value) },
    });
  }
  function check() {
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) expect(row).toMatchObject({ message: "deputy.diagnostic.v1", ...release });
    expect(JSON.stringify([...rows, ...state.values()])).not.toMatch(new RegExp([secret, owner, sha256(secret)].join("|")));
  }
  return { fire, rows, check, log, now, state };
}

it("disables both content directions even in development and observes only selected Eve operations", () => {
  for (const audience of ["public", "private", "unknown"]) {
    const trace = { audience, environment: "development" } as TraceCaptureContext;
    expect(instrumentation.tracePolicy!(trace)).toEqual({ emit: true, recordInputs: false, recordOutputs: false });
  }
  expect(instrumentation.events!["session.started"]).toBeUndefined();
  expect(instrumentation.events!["memory.operation.started"]).toBeUndefined();
});

it("links a paused turn, approval and tool to the storage projection without exposing inputs, answers or output", () => {
  const { fire, rows, check, now } = fixture();
  fire("turn.started", "turn", { sessionId, turnId, currentPrincipal: { id: secret } });
  fire("delivery.consumed", "delivery", { sessionId, turnId, input: { message: secret } });
  fire("call.requested", "tool", { scope, callId, toolName: "hub_excerpt", input: secret });
  fire("interaction.opened", "ask", { scope, kind: "approval", call: { callId, name: "hub_excerpt" }, request: secret });
  fire("delivery.settled", "delivery", { sessionId, turnId, outcome: "awaiting-input" });
  now.mockReturnValue(5200);
  fire("interaction.settled", "ask", { scope, kind: "approval", outcome: "accepted", answer: secret, responder: { id: secret } });
  diagnostic("hub.excerpt", { sessionId, turnId, callId }, { phase: "execute", status: "shared", elapsedMs: 21, sharedMessages: 1 });
  fire("call.settled", "tool", { scope, outcome: "completed", durationMs: 25, output: secret });
  fire("turn.settled", "turn", { sessionId, turnId, outcome: "completed" });
  expect(rows).toHaveLength(8);
  for (const row of rows) expect(row.ref).toBe(ref);
  for (const index of [1, 2, 4, 5, 6]) expect(rows[index].call).toBe(call);
  expect(rows[3]).toMatchObject({ outcome: "awaiting-input", durationMs: 0 });
  expect(rows[4]).toMatchObject({ outcome: "accepted", kind: "approval", durationMs: 4200, op: rows[2].op });
  expect(rows[6]).toMatchObject({ tool: "hub_excerpt", durationMs: 4200, executionMs: 25, op: rows[1].op });
  expect(rows[7]).toMatchObject({ event: "turn.settled", durationMs: 4200, op: rows[0].op });
  expect(rows[0].op).toBe("o-" + sha256(JSON.stringify(["debug-op-v2", owner, sessionId, secret + "turn"])).slice(0, 12));
  expect(rows[1].op).not.toBe(rows[2].op);
  check();
});

it("emits provider usage only for completed calls and records retries and failed, refused or cancelled work", () => {
  const { fire, rows, check, now } = fixture();
  const model = { provider: "openai.responses", modelId: "gpt-6.3-astra" };
  fire("model.started", "first", { scope, operation: model });
  fire("model.call.started", "provider", { scope, model, input: secret, runtimeContext: secret });
  fire("model.call.settled", "provider", { scope, outcome: "failed", error: secret, errorType: secret });
  fire("model.retried", "first", { scope, errorCode: "MODEL_CALL_FAILED", error: secret });
  const retry = { ...scope, attempt: 1 };
  fire("model.started", "next", { scope: retry, operation: model });
  fire("model.call.started", "retry", { scope: retry, model });
  now.mockReturnValue(1100);
  const usage = { inputTokens: 115, outputTokens: 42, inputTokenDetails: { cacheReadTokens: 55, cacheWriteTokens: 0 } };
  fire("model.call.settled", "retry", { scope: retry, outcome: "completed", finishReason: "tool-calls",
    usage, providerMetadata: secret, content: secret, responseId: secret });
  fire("model.settled", "next", { scope: retry, outcome: "completed", usage });
  fire("delivery.settled", "rejection", { outcome: "refused", reason: secret });
  fire("turn.settled", "end", { turnId, outcome: "cancelled" });
  expect(rows.map((row) => row.outcome)).toEqual(["failed", undefined, "completed", "completed", "refused", "cancelled"]);
  expect(rows[1]).toMatchObject({ event: "model.retried", attempt: 0, errorCode: "MODEL_CALL_FAILED" });
  expect(rows.filter((row) => "inputTokens" in row)).toEqual([expect.objectContaining({
    attempt: 1, durationMs: 100, model: "gpt-6.3-astra", provider: "openai", finish: "tool-calls",
    inputTokens: 115, outputTokens: 42, cacheReadTokens: 55, cacheWriteTokens: 0,
  })]);
  check();
});

it("keeps aliases stable across replays, separate across owners and absent without a configured scope", () => {
  const { fire, rows, check } = fixture();
  const ids = { sessionId, turnId: turnId + "\n" + secret, callId, runId: secret + "-run" };
  const write = () => diagnostic("t3.write", ids, { action: "launch", phase: "execute", status: "confirmed", elapsedMs: 40 });
  write();
  write();
  expect(rows[0]).toMatchObject({ ref: expect.stringMatching(/^t-[0-9a-f]{12}$/), call, run: expect.stringMatching(/^r-[0-9a-f]{12}$/) });
  expect(rows[1]).toEqual(rows[0]);
  vi.stubEnv("DEPUTY_OWNER_RAILWAY_USER_ID", secret + "-another");
  write();
  for (const field of ["ref", "call", "run"]) expect(rows[2][field]).not.toBe(rows[0][field]);
  vi.stubEnv("DEPUTY_OWNER_RAILWAY_USER_ID", undefined);
  write();
  fire("call.settled", "lost", { scope, outcome: "rejected" });
  for (const field of ["ref", "call", "run"]) expect(rows[3]).not.toHaveProperty(field);
  expect(rows[4]).toEqual({ message: "deputy.diagnostic.v1", ...release, event: "call.settled", outcome: "rejected", attempt: 0 });
  check();
});

it("separates repeated Eve IDs by session and keeps a T3 run linked when a later session follows up", () => {
  const { fire, rows, check } = fixture();
  for (const id of [sessionId, sessionId + "-other", undefined]) {
    const ids = { sessionId: id, turnId: "turn_1", callId, runId: secret + "-run" };
    fire("call.requested", "same", { scope: ids, callId, toolName: "thread_launch" });
    diagnostic("t3.write", ids, { action: "launch", phase: "execute", status: "confirmed", elapsedMs: 40 });
    fire("call.settled", "same", { scope: ids, outcome: "completed" });
  }
  for (const field of ["ref", "call", "op"]) {
    expect(rows[0][field]).toBeDefined();
    expect(rows[3][field]).toBeDefined();
    expect(rows[0][field]).not.toBe(rows[3][field]);
    for (const start of [0, 3]) {
      expect(rows[start + 2][field]).toBe(rows[start][field]);
      if (field !== "op") expect(rows[start + 1][field]).toBe(rows[start][field]);
    }
    for (const row of rows.slice(6)) expect(row).not.toHaveProperty(field);
  }
  const run = "r-" + sha256(JSON.stringify(["debug-run-v1", owner, secret + "-run"])).slice(0, 12);
  for (const i of [1, 4, 7]) expect(rows[i].run).toBe(run);
  expect(JSON.stringify(rows)).not.toContain("turn_1");
  check();
});

it("keeps settings and provider failures free of keys, arbitrary errors and inferred chat references", () => {
  const { rows, check } = fixture();
  const ids = { ...scope, callId };
  const setting = { provider: "anthropic", action: "test", status: "invalid_key" } as const;
  const failure = { phase: "inference", status: "auth" } as const;
  diagnostic("model.settings", ids, setting);
  diagnostic("model.failure", ids, failure);
  diagnostic("model.settings", ids, { ...setting, key: secret } as never);
  diagnostic("model.settings", ids, { ...setting, provider: secret } as never);
  diagnostic("model.failure", ids, { ...failure, status: secret } as never);
  diagnostic("model.failure", ids, { ...failure, error: secret } as never);
  expect(rows).toEqual([
    { message: "deputy.diagnostic.v1", event: "model.settings", ...release, ...setting },
    { message: "deputy.diagnostic.v1", event: "model.failure", ...release, ...failure },
  ]);
  check();
});

it("drops malformed fields, arbitrary names, corrupted state and unknown events, and isolates broken sinks", () => {
  const { fire, rows, check, log, state } = fixture();
  diagnostic("hub.recent", {}, { status: "ok", elapsedMs: 5, input: secret } as never);
  diagnostic("hub.recent", {}, { status: "ok", elapsedMs: Number.NaN });
  diagnostic("toString" as never, {}, {} as never);
  diagnostic(secret as never, {}, {} as never);
  expect(rows).toHaveLength(0);
  fire("call.requested", "unknown", { scope, callId, toolName: secret });
  fire("call.settled", "unknown", { scope, outcome: secret, error: secret, errorCode: secret, durationMs: -1 });
  state.set("corrupt", { at: 0, tool: secret, call: secret });
  fire("model.call.settled", "corrupt", { scope: { attempt: 10001 }, outcome: "completed", finishReason: secret,
    usage: { inputTokens: -1, outputTokens: 3.14, inputTokenDetails: { cacheReadTokens: Infinity, cacheWriteTokens: 2 ** 32 } } });
  state.delete("corrupt");
  expect(rows[0].tool).toBe("other");
  expect(rows[1]).toMatchObject({ outcome: "other", errorCode: "other" });
  expect(rows[1]).not.toHaveProperty("executionMs");
  expect(rows[2]).toEqual({ message: "deputy.diagnostic.v1", ...release, event: "model.call.settled",
    outcome: "completed", finish: "other" });
  check();
  log.mockImplementation(() => { throw new Error(secret); });
  expect(() => fire("turn.started", "broken", { turnId })).not.toThrow();
  expect(() => diagnostic("hub.recent", { turnId }, { status: "ok", elapsedMs: 1 })).not.toThrow();
  const fail = () => { throw new Error(secret); };
  expect(() => observeLifecycle({ type: "turn.started", turnId } as never, { state: { get: fail, set: fail } })).not.toThrow();
  expect(() => observeLifecycle({ type: "turn.settled", turnId } as never, { state: { get: fail, set: fail } })).not.toThrow();
  expect(log).toHaveBeenCalledTimes(5);
});
