import { z } from "zod";

// Keep this module independent of the tools and storage. The log sink validates
// these closed projections again before emitting anything from a tool.
const count = (max: number) => z.int().min(0).max(max);
const groups = count(30_000);
const elapsedMs = count(86_400_000);
// Eve also runs the request policy after an approval. Only interaction.opened
// counts as an actual prompt, and only execute can share or confirm a receipt.
const phase = z.enum(["request", "response", "execute"]);
const mode = z.enum(["approval-required", "auto-accept-edits", "auto", "full-access"]);
const tokens = count(10_000_000).optional();
const provider = z.enum(["openai", "anthropic"]);
const modelFailure = z.enum(["unconfigured", "quota", "rate_limit", "timeout", "auth", "model", "unavailable", "invalid_response"]);

export const toolDiagnostics = {
  "hub.recent": z.strictObject({
    status: z.enum(["ok", "inactive", "denied", "aborted", "unavailable", "unconfigured", "changed", "concurrent_write", "budget"]),
    elapsedMs,
    sourceFilter: z.boolean().optional(), areaFilter: z.boolean().optional(),
    matchedGroups: groups.optional(), archivedGroups: groups.optional(), filteredGroups: groups.optional(),
    preActivationMessages: groups.optional(), ambiguousGroups: groups.optional(), uninspectedGroups: groups.optional(),
    inspectLimit: groups.optional(), offerLimit: groups.optional(), reviewLimit: groups.optional(),
    inspectedGroups: groups.optional(), eligibleGroups: groups.optional(), offeredGroups: groups.optional(),
    offeredDms: count(4).optional(), offeredChats: count(4).optional(),
    mediaSkipped: groups.optional(), unreadableSkipped: groups.optional(), reviewsShown: groups.optional(),
  }),
  "hub.excerpt": z.strictObject({
    phase, elapsedMs,
    status: z.enum(["policy_passed", "approved", "denied", "rejected", "overview_required", "turn_reserved", "expired_or_missing",
      "changed", "concurrent_write", "unconfigured", "aborted", "unavailable", "shared"]),
    sharedMessages: count(5).optional(), sharedCharacters: count(1_600).optional(), clipped: z.boolean().optional(),
  }),
  "t3.write": z.strictObject({
    phase, elapsedMs, action: z.enum(["launch", "send"]),
    status: z.enum(["policy_passed", "approved", "denied", "rejected", "mode_unavailable", "expired", "changed",
      "unavailable", "uncertain", "confirmed"]),
    requestedMode: mode.or(z.literal("default")).optional(),
    allowedMode: z.enum(["approval-required", "full-access", "read-only", "operate"]).optional(),
    effectiveMode: mode.optional(),
  }),
  "t3.observed": z.strictObject({
    elapsedMs, failures: groups,
    status: z.enum(["running", "question", "approval", "secret", "input", "completed", "stopped", "failed", "changed", "unavailable"]),
  }),
  "hub.review": z.strictObject({
    elapsedMs, provider, messageCount: count(12), status: modelFailure.or(z.literal("ok")),
    inputTokens: tokens, outputTokens: tokens,
  }),
  "model.settings": z.strictObject({
    provider, action: z.enum(["save", "test", "select"]),
    status: z.enum(["ok", "forbidden", "invalid_request", "invalid_key", "invalid_model", "missing_key", "permission_denied",
      "workspace_required", "quota_exceeded", "rate_limited", "unavailable", "changed", "timeout"]),
  }),
  "model.failure": z.strictObject({ phase: z.enum(["resolve", "inference"]), status: modelFailure }),
} as const;

export type ToolDiagnostic<Name extends keyof typeof toolDiagnostics> = z.infer<(typeof toolDiagnostics)[Name]>;
export type HubRecentMetrics = Omit<ToolDiagnostic<"hub.recent">, "status" | "elapsedMs">;
