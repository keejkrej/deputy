import { z } from "zod";

import { t3CallbackUrl } from "../../../agent/lib/config";
import { getStore } from "../../../agent/lib/store";
import { accountRequest, accountThreadLink } from "../../../agent/lib/t3/account";
import {
  ACCOUNT_ID_PATTERN, AccountError, accountErrors, accountMessage, accountOutputs, accountRuntimeMode, linkedAtSchema, MANAGED_MCP_URL,
  PROJECT_ID_PATTERN, SCRATCH_PROJECT_ID, THREAD_ID_PATTERN, type AccountErrorCode,
} from "../../../agent/lib/t3/account-contract";
import { dispatchAccountPrompt, readAccountPromptResult } from "../../../agent/lib/t3/account-dispatch";
import { startHostGrant } from "../../../agent/lib/t3/account-grant";
import { readSmallBody } from "./auth";
import { notice, ownerForm, redirect } from "./connector-forms";
import { isOwnerRequest, ownerSessionBinding } from "./owner";
import { isT3VerificationUrl, type T3ConnectRequest, type T3ConnectResponse } from "./t3-connect-api";

// Allow for JSON escaping of a full-length prompt. The limit applies to the actual stream.
const MAX_BODY_BYTES = 100 * 1024;
const id = z.string().regex(ACCOUNT_ID_PATTERN);
const itemId = z.string().regex(/^itm_[0-9a-f]{16}$/);
const projectId = z.string().regex(PROJECT_ID_PATTERN);
const target = z.strictObject({ accountId: id, hostId: id, linkedAt: linkedAtSchema });
const grantTarget = target.extend({ runtimeMode: accountRuntimeMode.optional(), grantId: z.uuid().optional() });
const boundMode = (input: z.infer<typeof grantTarget>) => input.runtimeMode !== "full-access" || Boolean(input.grantId);
const requestSchema = z.union([
  z.strictObject({ action: z.enum(["status", "start", "poll", "cancel", "refresh"]) }),
  z.strictObject({ action: z.literal("signOut"), accountId: id }),
  grantTarget.extend({ action: z.literal("projects") }).refine(boundMode),
  target.extend({ action: z.literal("result"), itemId }),
  grantTarget.extend({ action: z.literal("dispatch"), projectId, requestId: z.uuid(), prompt: accountMessage }).refine(boundMode),
]);

const threadStatus = z.string().regex(/^[a-z_]{1,64}$/);
const threadSchema = z.object({
  itemId, threadId: z.string().regex(THREAD_ID_PATTERN), status: threadStatus, runtimeMode: accountRuntimeMode.optional(),
});
const resultSchema = z.object({
  status: threadStatus, waitingForInput: z.boolean(), settled: z.boolean(),
  text: z.string().max(8_000).nullable(), truncated: z.boolean(),
});

function statusOf(raw: unknown) {
  const status = accountOutputs.status.parse(raw);
  if (status.state !== "pending") return status;
  if (!isT3VerificationUrl(status.verificationUrl) || !/^[A-Za-z0-9-]{4,24}$/.test(status.userCode)) {
    throw new AccountError("unavailable");
  }
  if (!(Date.parse(status.expiresAt) > Date.now())) throw new AccountError("expired");
  return { ...status, pollAfterSeconds: Math.max(5, status.pollAfterSeconds) };
}

// One owner, one Next process. Bound bursts without using caller-controlled IP addresses or IDs.
// The device-flow client separately enforces the provider's actual polling interval.
type Action = T3ConnectRequest["action"] | "authorize";
const maxPerMinute: Record<Action, number> = {
  status: 90, start: 5, poll: 20, cancel: 10, refresh: 20, signOut: 5, authorize: 10, projects: 30, dispatch: 12, result: 20,
};
const calls = new Map<Action, number[]>();
function limit(action: Action) {
  const now = Date.now();
  const recent = (calls.get(action) ?? []).filter((time) => time > now - 60_000);
  if (recent.length >= maxPerMinute[action]) {
    throw new AccountError("rate_limited", Math.ceil((recent[0] + 60_000 - now) / 1000));
  }
  recent.push(now);
  calls.set(action, recent);
}

const httpStatus: Record<AccountErrorCode, number> = {
  invalid_request: 400, denied: 403, supervision_required: 403, mode_unavailable: 403, not_found: 404,
  signed_out: 409, conflict: 409, account_changed: 409, result_unavailable: 409,
  approval_required: 409, offline: 409, busy: 409, expired: 410, unsupported: 422, provider_unavailable: 422, workspace_unsupported: 422,
  rate_limited: 429, unavailable: 503, timeout: 504, uncertain: 502,
};

function reply(body: T3ConnectResponse, status = 200) {
  const headers = new Headers({ "cache-control": "no-store", "referrer-policy": "no-referrer" });
  if (!body.ok && body.retryAfterSeconds) headers.set("retry-after", String(body.retryAfterSeconds));
  return Response.json(body, { status, headers });
}

function failure(code: AccountErrorCode, retryAfterSeconds?: number, status = httpStatus[code]) {
  const retry = retryAfterSeconds && Number.isSafeInteger(retryAfterSeconds) && retryAfterSeconds > 0 ? retryAfterSeconds : undefined;
  return reply({ ok: false, code, error: accountErrors[code], retryAfterSeconds: retry }, status);
}

async function selection({ accountId, hostId, linkedAt }: z.infer<typeof target>) {
  const status = statusOf(await accountRequest("status", {}));
  if (status.state !== "signedIn") throw new AccountError("signed_out");
  if (accountId !== status.accountId) throw new AccountError("account_changed");
  const selected = status.hosts.find(({ id }) => id === hostId);
  if (selected && selected.linkedAt !== linkedAt) throw new AccountError("account_changed");
  return { status, selected, device: { accountId, environmentId: hostId, linkedAt } };
}

// Use a direct navigation so OAuth state is never returned to client JavaScript.
export const authorizeT3Host = ownerForm(async (form, store, headers) => {
  const fields = Object.fromEntries(form);
  const input = grantTarget.safeParse(fields);
  if (!input.success || form.size !== Object.keys(fields).length) return new Response(null, { status: 400 });
  const ownerSession = ownerSessionBinding(headers);
  if (!ownerSession) return notice("t3-auth-expired");
  const { runtimeMode, grantId } = input.data;
  if (runtimeMode !== "full-access") return notice("t3-auth-reload");
  try {
    limit("authorize");
    const { selected, device } = await selection(input.data);
    if (!selected || selected.grantId !== grantId) return notice("t3-auth-changed");
    // The grant layer resolves the current managed endpoint and pins its issuer to that device.
    const grant = await startHostGrant(device, { ownerSession, store, runtimeMode, grantId: grantId ?? null });
    const url = new URL(grant.authorizeUrl);
    const params = url.searchParams;
    const resource = `${url.origin}/mcp`;
    // The SDK creates exactly these seven fields. Don't forward duplicate or additional parameters.
    if (!MANAGED_MCP_URL.test(resource) || url.username || url.password || url.hash ||
      url.pathname !== "/oauth/mcp/authorize" || params.size !== 7 || params.get("resource") !== resource ||
      params.get("redirect_uri") !== t3CallbackUrl() || params.get("response_type") !== "code" ||
      params.get("code_challenge_method") !== "S256" || !params.get("code_challenge") ||
      !params.get("client_id") || !params.get("state")?.startsWith("host.")) return notice("t3-auth-error");
    return redirect(url.href);
  } catch (error) {
    if (error instanceof AccountError) {
      switch (error.code) {
        case "conflict":
        case "account_changed":
        case "not_found":
        case "signed_out": return notice("t3-auth-changed");
        case "offline":
        case "timeout": return notice("t3-auth-offline");
        case "denied": return notice("t3-auth-denied");
        case "expired": return notice("t3-auth-expired");
        case "supervision_required": return notice("t3-auth-limited");
        case "mode_unavailable": return notice("t3-auth-mode");
        case "rate_limited": return notice("t3-auth-rate");
      }
    }
    return notice("t3-auth-error");
  }
}, "t3-auth-error");

async function perform(input: T3ConnectRequest, signedInOwner: boolean): Promise<T3ConnectResponse> {
  const { action } = input;
  switch (action) {
    case "status":
    case "start":
    case "poll":
    case "cancel":
    case "refresh":
      return { ok: true, status: statusOf(await accountRequest(action, {})) };
    case "signOut":
      return { ok: true, status: statusOf(await accountRequest("disconnect", { accountId: input.accountId })) };
  }

  const { status, selected, device } = await selection(input);
  if (!selected) throw new AccountError("not_found");
  if (!signedInOwner && selected.runtimeMode === "full-access") throw new AccountError("denied");
  if (selected.access !== "approved" || (selected.grantExpiresAt && Date.parse(selected.grantExpiresAt) <= Date.now())) {
    throw new AccountError("approval_required");
  }
  if (action === "result") {
    // The durable receipt identifies the original thread, permission and run. The browser supplies none of them.
    const { text, ...result } = resultSchema.parse(await readAccountPromptResult(getStore(), { ...device, itemId: input.itemId }));
    selected.online = true;
    return { ok: true, status, result: { ...result, answer: text ?? undefined } };
  }
  // Compare the exact choice shown in this tab. Missing mode is always supervised, even after an upgrade.
  const { runtimeMode = "approval-required", grantId } = input;
  if (selected.grantId !== grantId) throw new AccountError("conflict");
  if ((selected.runtimeMode ?? "approval-required") !== runtimeMode) throw new AccountError("mode_unavailable");
  const bound = { ...device, runtimeMode, grantId };
  if (action === "dispatch") {
    const thread = threadSchema.parse(await dispatchAccountPrompt(getStore(), {
      ...bound, projectId: input.projectId, prompt: input.prompt, requestId: input.requestId,
    }));
    if ((thread.runtimeMode ?? "approval-required") !== runtimeMode) throw new AccountError("uncertain");
    return { ok: true, status, thread: { ...thread, link: accountThreadLink(device, thread.threadId) } };
  }
  const { projects, scratch } = accountOutputs.projects.parse(await accountRequest("projects", bound));
  selected.online = true;
  return {
    ok: true, status, scratch,
    projects: projects.map((project) => project.id === SCRATCH_PROJECT_ID ? { ...project, name: "Scratch (no project)" } : project),
  };
}

export async function t3Connect(request: Request): Promise<Response> {
  if (request.method !== "POST") return failure("invalid_request", undefined, 405);
  if (!isOwnerRequest(request)) {
    return reply({ ok: false, code: "forbidden", error: "Sign in to Deputy and try again." }, 403);
  }
  if (new URL(request.url).search) return failure("invalid_request");
  if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
    return failure("invalid_request", undefined, 415);
  }
  if (!request.body) return failure("invalid_request");
  const text = await readSmallBody(request, MAX_BODY_BYTES).catch(() => null);
  if (text === null) return failure("invalid_request", undefined, 413);
  let input: T3ConnectRequest;
  try {
    input = requestSchema.parse(JSON.parse(text));
  } catch {
    return failure("invalid_request");
  }
  try {
    limit(input.action);
    const signedInOwner = Boolean(ownerSessionBinding(request.headers));
    if (!signedInOwner && "runtimeMode" in input && input.runtimeMode === "full-access") return failure("denied");
    const response = await perform(input, signedInOwner);
    if (!signedInOwner && response.ok && response.status.state === "signedIn") {
      response.status.fullAccessAvailable = false;
      for (const host of response.status.hosts) {
        if (host.runtimeMode === "full-access") delete host.grantId;
      }
    }
    return reply(response);
  } catch (error) {
    // Never log or echo provider messages, device codes, account payloads, or prompts.
    if (error instanceof AccountError && Object.hasOwn(accountErrors, error.code)) return failure(error.code, error.retryAfterSeconds);
    return failure(input.action === "dispatch" ? "uncertain" : "unavailable");
  }
}
