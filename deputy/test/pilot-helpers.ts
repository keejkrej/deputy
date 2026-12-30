import { randomUUID } from "node:crypto";
import type { SessionAuthContext } from "eve/context";

import { publicBaseUrl } from "../agent/lib/config";
import { configuredOwnerScope } from "../agent/lib/owner-scope";
import { ownerApprovalResponse } from "../agent/lib/owner-approval";
import { ownerOnlyAuth, ownerPrincipalId } from "../agent/lib/ownerAuth";
import { ownerAuth, ownerCookie } from "../apps/web/lib/owner";

/** Callers supply a synthetic token and origin, and a private test store. */
export function pilotOwner(): SessionAuthContext {
  const deputyScope = configuredOwnerScope();
  if (!deputyScope) throw new Error("Missing test owner");
  return { authenticator: "deputy-cookie", principalId: ownerPrincipalId(deputyScope), principalType: "user", attributes: { deputyScope } };
}

export function pilotCall<T>(toolName: string, toolInput: T, callId: string = randomUUID(), sessionId = "ses_test") {
  const current = pilotOwner();
  return {
    session: { id: sessionId, auth: { current, initiator: current }, turn: { id: "turn_1", sequence: 1 } },
    toolName, toolInput, callId, abortSignal: new AbortController().signal,
  };
}

export async function pilotResponder(sessionId: string, body: unknown) {
  const origin = publicBaseUrl();
  const cookie = ownerCookie(ownerAuth()!).split(";")[0];
  const caller = await ownerOnlyAuth()(new Request(`${origin}/eve/v1/session/${sessionId}`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie, origin },
    body: JSON.stringify(body),
  }));
  if (!caller) throw new Error("Missing test responder");
  return caller;
}

/** Simulate Eve's explicit owner answer after approval.request has opened the proposal. */
export async function approveCall<T extends {
  session: { id: string; auth: { current: SessionAuthContext; initiator: SessionAuthContext } };
  callId: string;
}>(ctx: T, toolName: string, toolInput: unknown, decision: "approve" | "deny" = "approve") {
  const interactionId = randomUUID();
  const responder = await pilotResponder(ctx.session.id, { answers: [{ interactionId, optionId: decision }] });
  const response = await ownerApprovalResponse({
    request: { callId: ctx.callId, interactionId, toolName, toolInput, principal: ctx.session.auth.current },
    response: { decision, principal: responder },
    session: { id: ctx.session.id, initiator: ctx.session.auth.initiator },
  });
  if (response.status !== "allowed") throw new Error("Owner approval rejected");
  return { ...ctx, approval: { responder } };
}
