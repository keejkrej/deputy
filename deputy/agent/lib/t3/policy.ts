import { ACCOUNT_ID_PATTERN, AccountError, accountRuntimeMode, type AccountHost, type AccountRuntimeMode } from "./account-contract";
import { RUNTIME_MODES, type WriteInput } from "./action-input";
import type { Machine } from "./machines";

/** No general MCP passthrough. In particular schedules include private prompts. */
export const READ_ONLY_T3_TOOLS: ReadonlySet<string> = new Set([
  "t3_project_list",
  "t3_thread_list",
  "t3_thread_read",
  "t3_thread_wait",
  "t3_environment_links",
]);

export const T3_WRITE_DENIAL =
  "Each T3 start and follow-up needs a separate approval in the owner's chat. Leave a waiting_owner item if needed.";

export { RUNTIME_MODES };
export type RuntimeMode = (typeof RUNTIME_MODES)[number];
export const SUPERVISED_MODE = "approval-required" as const;

/** Fallback for clients that show Eve's prompt instead of the structured approval card. */
export function writePrompt(input: WriteInput): string {
  const mode = ("tool" in input ? input.args.runtimeMode : input.runtimeMode) ?? SUPERVISED_MODE;
  const device = input.environmentId ? `${input.machine} / ${input.environmentId}` : input.machine;
  const access = mode === "full-access" ? "Full access. Commands and edits can run without further approval."
    : mode === SUPERVISED_MODE ? "Supervised (approval-required)." : `${mode}. T3 may run actions without further approval.`;
  if ("tool" in input) {
    return [
      `Send a follow-up to thread ${input.args.threadId} on ${device}?`,
      access, "Keep the existing thread, model and settings.",
      ...(input.args.clientRequestId ? [`Request ID ${input.args.clientRequestId}`] : []),
      "", input.args.message,
    ].join("\n");
  }
  const model = input.modelSelection;
  const kind = input.taskKind ?? "normal";
  const effort = kind === "complex" ? "Astra Persistent or Opus High" : kind === "routine" ? "Low" : "High";
  return [
    `Start ${JSON.stringify(input.title)} on ${device}?`,
    input.scratch ? "Scratch folder." : `Project ${input.projectId}. ${input.worktree ? "New worktree." : "Use the project's workspace setting."}`,
    access,
    ...(input.itemId ? [`Track on ${input.itemId}.`] : []),
    model ? `Model ${model.model} on ${model.instanceId}. Settings ${JSON.stringify(model.options ?? {})}.`
      : "Use the saved project model and thinking preferences when available, otherwise choose from live T3 plans.",
    `Task difficulty ${kind}. Default thinking level ${effort}.` +
      (mode === "full-access" && kind === "complex" && model?.options?.ultracode !== false ? " Opus may use Ultracode." : ""),
    "", input.message,
  ].join("\n");
}

/** Only verified, current write grants can supply a new proposal's default.
 * Existing approvals and lower-level operations keep their original modes. */
export function accountDefaultMode(host: AccountHost): AccountRuntimeMode | undefined {
  if (host.access !== "approved" || !host.grantId || host.online === false ||
      (host.grantExpiresAt !== undefined && !(Date.parse(host.grantExpiresAt) > Date.now()))) return;
  return accountRuntimeMode.safeParse(host.runtimeMode).data;
}

export function manualDefaultMode(host: Machine, environmentId = host.environmentId): AccountRuntimeMode | undefined {
  if (host.status !== "active" || !(Date.parse(host.expiresAt) > Date.now()) ||
      !environmentId || !ACCOUNT_ID_PATTERN.test(environmentId) || !host.tokenEnc) return;
  const scopes = host.scope.split(/\s+/);
  if (!scopes.includes("orchestration:operate")) return;
  if (host.accessLevel === "operate") return SUPERVISED_MODE;
  if (host.accessLevel === "full-access" && scopes.includes("settings:write")) return "full-access";
}

/** Automatic inspection is for the interactive owner only. A wider grant
 * never overrides a narrower request, including an explicit supervised one. */
export function effectiveRuntimeMode<T extends RuntimeMode>(
  owner: boolean, requested: T | undefined, defaultMode: AccountRuntimeMode | undefined,
): T | AccountRuntimeMode {
  if (!owner) {
    if (requested !== undefined && requested !== SUPERVISED_MODE) throw new AccountError("denied");
    return SUPERVISED_MODE;
  }
  if (!defaultMode) throw new AccountError("approval_required");
  if (requested === "full-access" && defaultMode !== "full-access") throw new AccountError("mode_unavailable");
  return requested ?? defaultMode;
}
