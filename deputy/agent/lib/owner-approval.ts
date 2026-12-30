import type { SessionAuth, SessionAuthContext } from "eve/context";
import type { ApprovalStatus } from "eve/tools/approval";

import { sha256 } from "./crypto";
import { configuredOwnerScope } from "./owner-scope";
import { answerDigest, ownerSessionAccess } from "./ownerAuth";
import { phoneStillLinked } from "./phone";
import { getStore, StoreConflictError, updateRecord } from "./store";

type Principal = SessionAuthContext | null | undefined;
interface Chat {
  readonly auth: SessionAuth;
  readonly schedule?: unknown;
  readonly parent?: unknown;
  readonly predecessor?: unknown;
}

export interface OwnerCall {
  readonly session: Chat & { readonly id: string };
  readonly callId: string;
  readonly abortSignal: AbortSignal;
  readonly approval?: { readonly responder: Principal };
}

function interactiveOwner(user: Principal, scope = configuredOwnerScope()) {
  return !!scope && user?.principalType === "user" && ownerSessionAccess(user) && user.attributes.deputyScope === scope;
}

/** A web session can read imported conversations. It cannot grant them authority. */
export function isOwnerChat(session: Chat): boolean {
  const { current, initiator, steeredBy } = session.auth;
  const scope = configuredOwnerScope();
  return interactiveOwner(current, scope) && interactiveOwner(initiator, scope) && session.schedule === undefined &&
    !session.parent && !session.predecessor && !steeredBy?.length;
}

// Proposal and decision records contain no prompts, credentials, or raw device identifiers.
// An expired proposal cannot be refreshed by Eve's normal post-approval policy recheck.
const proposalLifetimeMs = 24 * 60 * 60 * 1000;
const retention = { ttlSeconds: 90 * 86_400 };
interface Proposal {
  action: string;
  binding: string;
  expires: number;
  decision?: string;
}
const key = (sessionId: string, callId: string) => "owner-approvals/v1/" + sha256(JSON.stringify([sessionId, callId]));
const denied = { type: "denied", reason: "Ask for approval in a new owner chat or leave a waiting_owner item." } as const;
const changed = "This action has changed or expired. Ask for a new proposal.";
const refused = { status: "rejected", reason: "Use the action controls in your signed-in chat to decide each proposal." } as const;

function digest(value: unknown): string {
  // The host may serialize a parsed object with its keys in a different order.
  return sha256(JSON.stringify(value, (_key, v) => v && typeof v === "object" && !Array.isArray(v)
    ? Object.fromEntries(Object.keys(v).sort().map((name) => [name, v[name]])) : v));
}

function action(toolName: string, input: unknown, requester: Principal): string {
  return digest([configuredOwnerScope(), requester?.attributes.deputyPhone, toolName, input]);
}

/** Eve asks before showing the call and again after approval. Pin the first
 * proposal, including its non-public destination, without ever replacing it. */
export async function requestOwnerApproval(
  ctx: OwnerCall, toolName: string, input: unknown, binding: unknown = null,
): Promise<ApprovalStatus> {
  if (!isOwnerChat(ctx.session) || !ctx.session.id || !ctx.callId || !toolName || input === undefined ||
    !await phoneStillLinked(ctx.session.auth.current, ctx.session.id)) return denied;
  ctx.abortSignal.throwIfAborted();
  const next = { action: action(toolName, input, ctx.session.auth.current), binding: digest(binding), expires: Date.now() + proposalLifetimeMs };
  const proposal = await updateRecord<Proposal>(getStore(), key(ctx.session.id, ctx.callId),
    (old) => old === null ? next : undefined, retention);
  if (!proposal || proposal.action !== next.action || proposal.binding !== next.binding || proposal.expires <= Date.now() ||
    proposal.decision === "denied" || proposal.decision === "spent") return { type: "denied", reason: changed };
  return "user-approval";
}

interface Answer {
  readonly session: { readonly id: string; readonly initiator: Principal; readonly parent?: unknown };
  readonly request: {
    readonly interactionId: string;
    readonly callId: string;
    readonly toolName: string;
    readonly toolInput?: unknown;
    readonly principal: Principal;
  };
  readonly response: { readonly principal: SessionAuthContext; readonly decision: "approve" | "deny" };
}

function confirmed(user: Principal, proof: string): boolean {
  const answers = user?.attributes.deputyAnswers;
  return /^[a-f0-9]{64}$/.test(proof) && interactiveOwner(user) && Array.isArray(answers) && answers.includes(proof);
}

/** The first structured answer wins. Only that specific interaction may
 * authorize the executor, even in a batch containing several approved calls. */
export async function ownerApprovalResponse({ session, request, response }: Answer) {
  const proof = answerDigest(session.id, request.interactionId, response.decision, response.principal.attributes.deputyPhone);
  if (!confirmed(response.principal, proof) || !interactiveOwner(request.principal) ||
      !interactiveOwner(session.initiator) || session.parent ||
      !await phoneStillLinked(response.principal, session.id) ||
      (response.decision === "approve" && !await phoneStillLinked(request.principal, session.id))) return refused;
  const decision = response.decision === "deny" ? "denied" : proof;
  const payload = action(request.toolName, request.toolInput, request.principal);
  const saved = await updateRecord<Proposal>(getStore(), key(session.id, request.callId), (old) =>
    old && old.action === payload && old.decision === undefined && old.expires > Date.now()
      ? { ...old, decision } : undefined, retention);
  if (response.decision === "deny" && (!saved || saved.expires <= Date.now())) return { status: "allowed" } as const;
  if (!saved || saved.action !== payload || saved.decision !== decision || saved.expires <= Date.now())
    return { status: "rejected", reason: changed } as const;
  return { status: "allowed" } as const;
}

export class OwnerApprovalError extends Error {
  constructor(readonly code: "denied" | "conflict") {
    super(code === "denied" ? denied.reason : changed);
  }
}

/** Consume before the first write. A timeout or process crash must not give
 * another invocation permission to perform an uncertain operation twice. */
export async function consumeOwnerApproval(
  ctx: OwnerCall, toolName: string, input: unknown, binding: unknown = null,
): Promise<void> {
  const responder = ctx.approval?.responder;
  if (!isOwnerChat(ctx.session) || !interactiveOwner(responder) || !ctx.session.id || !ctx.callId)
    throw new OwnerApprovalError("denied");
  const store = getStore();
  const id = key(ctx.session.id, ctx.callId);
  const saved = await store.get<Proposal>(id);
  if (!saved || saved.value.expires <= Date.now() || saved.value.action !== action(toolName, input, ctx.session.auth.current) ||
      saved.value.binding !== digest(binding) || !saved.value.decision || !confirmed(responder, saved.value.decision))
    throw new OwnerApprovalError("conflict");
  if (!await phoneStillLinked(ctx.session.auth.current, ctx.session.id) ||
      !await phoneStillLinked(responder, ctx.session.id)) throw new OwnerApprovalError("denied");
  ctx.abortSignal.throwIfAborted();
  try {
    await store.put(id, { ...saved.value, decision: "spent" }, { ...retention, ifVersion: saved.version });
  } catch (error) {
    if (error instanceof StoreConflictError) throw new OwnerApprovalError("conflict");
    throw error;
  }
}
