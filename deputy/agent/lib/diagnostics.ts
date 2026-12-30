import type { InstrumentationContext, InstrumentationEvent } from "eve/instrumentation";
import { z } from "zod";

import { releaseFields } from "../../scripts/release";
import { sha256 } from "./crypto";
import { DEPUTY_DEFAULT_MODELS } from "./deputy-model-default";
import { configuredOwnerScope } from "./owner-scope";
import { toolDiagnostics, type ToolDiagnostic } from "./tool-diagnostics";

type References = { sessionId?: string; turnId?: string; callId?: string; runId?: string };
type Fields = Record<string, string | number | boolean | undefined>;

// Eve reuses turn and call IDs across sessions. Keep these namespaces in sync
// with deputy-debug. A T3 run can outlive its originating Eve session.
const namespaces = { t: "debug-v2", c: "debug-call-v2", o: "debug-op-v2", r: "debug-run-v1" };
function validId(id: unknown) {
  return typeof id === "string" && id.length > 0 && id.length <= 2048;
}

function references(sessionId?: string) {
  const owner = configuredOwnerScope("railway");
  return (prefix: keyof typeof namespaces, id: unknown) => {
    if (!owner || !validId(id) || (prefix !== "r" && !validId(sessionId))) return;
    const parts = prefix === "r" ? [namespaces.r, owner, id] : [namespaces[prefix], owner, sessionId, id];
    return prefix + "-" + sha256(JSON.stringify(parts)).slice(0, 12);
  };
}

function write(event: string, fields: Fields) {
  console.log(JSON.stringify({ message: "deputy.diagnostic.v1", event, ...releaseFields(), ...fields }));
}

/** Tool observations cross a closed, runtime-checked schema before reaching stdout. */
export function diagnostic<Name extends keyof typeof toolDiagnostics>(
  event: Name, ids: References, fields: ToolDiagnostic<Name>,
) {
  try {
    if (typeof event !== "string" || !Object.hasOwn(toolDiagnostics, event)) return;
    const parsed = toolDiagnostics[event].safeParse(fields);
    if (!parsed.success) return;
    // Settings, provider failures and background reviews have no reliable turn identity.
    const chat = event === "hub.recent" || event === "hub.excerpt" || event === "t3.write";
    const trackedRun = event === "t3.write" || event === "t3.observed";
    if (!chat && !trackedRun) return write(event, parsed.data);
    const reference = references(ids.sessionId);
    write(event, {
      ref: chat ? reference("t", ids.turnId) : undefined,
      call: chat ? reference("c", ids.callId) : undefined,
      run: trackedRun ? reference("r", ids.runId) : undefined, ...parsed.data,
    });
  } catch {
    // A bad observation or failed log sink must never change a tool's result.
  }
}

const tools = z.enum([
  "factory_feedback", "google_status", "hub_excerpt", "hub_recent", "item_create", "item_get", "item_update", "items_list",
  "machines_list", "memory_list", "memory_read", "memory_search", "t3_call", "t3_models", "t3_tools",
  "thread_launch", "thread_read", "thread_wait", "threads_list", "other",
]);
const models = z.enum([...Object.values(DEPUTY_DEFAULT_MODELS), "other"]);
const outcomes = z.enum([
  "completed", "cancelled", "failed", "handled", "awaiting-input", "applied", "ignored", "refused",
  "abandoned", "interrupted", "rejected", "accepted", "declined", "invalid", "withdrawn", "expired",
]);
const kinds = z.enum(["approval", "question", "sign-in", "budget"]);
const finishes = z.enum(["stop", "length", "content-filter", "tool-calls", "error"]);
const errors = z.enum(["MODEL_CALL_FAILED", "TOOL_CALL_FAILED", "MODEL_REFUSED", "BUDGET_EXCEEDED", "RATE_LIMITED", "TIMEOUT"]);

// Eve preserves this small slot across a pause, then releases it on settlement.
const started = z.strictObject({
  at: z.int().nonnegative(),
  op: z.string().regex(/^o-[a-f0-9]{12}$/).optional(),
  call: z.string().regex(/^c-[a-f0-9]{12}$/).optional(),
  tool: tools.optional(),
  model: models.optional(),
  provider: z.enum(["openai", "anthropic", "other"]).optional(),
});

function count(value: unknown, limit = 2_147_483_647) {
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= limit) return value;
}

function provider(value: string) {
  if (value === "openai" || value === "openai.responses") return "openai";
  if (value === "anthropic" || value === "anthropic.messages") return "anthropic";
  return "other";
}

/** Project primitives explicitly even when Eve already withheld the payload. */
export function observeLifecycle(event: InstrumentationEvent, context: InstrumentationContext) {
  try {
    const { state } = context;
    const name = event.type;
    const now = Date.now();
    const scope = "scope" in event ? event.scope : event;
    const reference = references(scope.sessionId);
    const refs = {
      ref: reference("t", "turnId" in scope ? scope.turnId : undefined),
      op: reference("o", event.idempotencyKey),
      attempt: "attempt" in scope ? count(scope.attempt, 10_000) : undefined,
    };
    switch (name) {
      case "delivery.consumed":
        state.set({ at: now });
        return;
      case "turn.started":
        state.set({ at: now });
        return write(name, refs);
      case "model.started":
      case "model.call.started": {
        const model = name === "model.started" ? event.operation : event.model;
        state.set({ at: now, provider: provider(model.provider), model: models.safeParse(model.modelId).data ?? "other" });
        return;
      }
      case "call.requested":
      case "interaction.opened": {
        const call = reference("c", name === "call.requested" ? event.callId : event.call?.callId);
        const toolName = name === "call.requested" ? event.toolName : event.call?.name;
        const tool = tools.safeParse(toolName).data ?? "other";
        state.set({ at: now, tool, ...(call && refs.op && { call, op: refs.op }) });
        return write(name, {
          ...refs, call, tool,
          kind: name === "interaction.opened" ? kinds.safeParse(event.kind).data ?? "other" : undefined,
        });
      }
      case "turn.settled":
      case "delivery.settled":
      case "model.retried":
      case "model.settled":
      case "model.call.settled":
      case "call.settled":
      case "interaction.settled":
        break;
      default:
        return;
    }

    const prior = started.safeParse(state.get()).data;
    const fields: Fields = {
      ...refs, call: refs.op && refs.op === prior?.op ? prior.call : undefined,
      tool: prior?.tool, provider: prior?.provider, model: prior?.model,
      durationMs: prior && count(now - prior.at),
      outcome: name !== "model.retried" ? outcomes.safeParse(event.outcome).data ?? "other" : undefined,
    };
    if ("errorCode" in event && event.errorCode) fields.errorCode = errors.safeParse(event.errorCode).data ?? "other";
    // Wall time above includes any approval pause. Eve may omit execution time.
    if (name === "call.settled") fields.executionMs = count(event.durationMs);
    if (name === "interaction.settled") fields.kind = kinds.safeParse(event.kind).data ?? "other";
    // Count each provider invocation once. Attempts and enclosing tools can overlap.
    if (name === "model.call.settled" && event.outcome === "completed") {
      fields.finish = finishes.safeParse(event.finishReason).data ?? "other";
      fields.inputTokens = count(event.usage?.inputTokens);
      fields.outputTokens = count(event.usage?.outputTokens);
      fields.cacheReadTokens = count(event.usage?.inputTokenDetails?.cacheReadTokens);
      fields.cacheWriteTokens = count(event.usage?.inputTokenDetails?.cacheWriteTokens);
    }
    write(name, fields);
  } catch {
    // Avoid propagating or logging a potentially private instrumentation error.
  }
}
