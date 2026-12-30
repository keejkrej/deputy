import { extractBearerToken, type AuthFn } from "eve/channels/auth";
import type { SessionAuthContext } from "eve/context";
import { z } from "zod";

import { acceptsOwnerToken, hasOwnerSession, isTrustedOrigin } from "../../apps/web/lib/owner";
import { publicBaseUrl } from "./config";
import { sha256 } from "./crypto";
import { configuredOwnerScope } from "./owner-scope";
import { isPrimarySession, PHONE_AUTH, phoneGrant } from "./phone";

// Eve admits recorded members without consulting sessionAccess. Both user
// and service membership must change when a different owner is configured.
export const ownerPrincipalId = (scope: string) => "deputy-owner:" + scope;
const servicePrincipalId = (scope: string) => "deputy-service:" + scope;
const BROWSER_AUTH = "deputy-cookie";
const API_AUTH = "deputy-bearer";

export const answerDigest = (sessionId: string, interactionId: string, decision: string, phone?: unknown) =>
  sha256(JSON.stringify([sessionId, interactionId, decision, phone]));

const answer = z.strictObject({
  interactionId: z.string().min(1).max(256), optionId: z.string().min(1).max(256).optional(),
  text: z.string().max(4096).optional(),
}).refine((value) => !!value.optionId || !!value.text);
const decisions = z.array(answer).min(1).max(64)
  .refine((values) => new Set(values.map((value) => value.interactionId)).size === values.length);
const idempotencyKey = z.string().min(1).max(256).optional();
const phoneInput = z.union([
  z.strictObject({ message: z.string().min(1), idempotencyKey }),
  z.strictObject({ answers: decisions, idempotencyKey }),
]);

// Inspect an independent branch. The channel must receive the original body.
async function sessionBody(request: Request) {
  const limit = 64 * 1024;
  if (!request.body || Number(request.headers.get("content-length")) > limit) return;
  try {
    const reader = request.clone().body!.getReader();
    const parts: Uint8Array[] = [];
    let length = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > limit) {
        // The second tee branch belongs to Eve and hasn't been read yet.
        void reader.cancel().catch(() => {});
        return;
      }
      parts.push(value);
    }
    return JSON.parse(Buffer.concat(parts).toString("utf8")) as unknown;
  } catch {
    // Let Eve validate the original body. Parsing failures grant no decisions.
  }
}

// Eve accepts plain chat text like "1" as an implicit approval. Only attest to
// structured choices in the authenticated request. Don't retain body text.
function chatProof(sessionId: string, body: unknown, phone?: string): SessionAuthContext["attributes"] {
  if (!body || typeof body !== "object") return {};
  if ("message" in body && !("answers" in body)) {
    const message = body.message;
    const text = typeof message === "string" ? message.trim() : Array.isArray(message) &&
      message.some((part) => part?.type === "text" && typeof part.text === "string" && part.text.trim());
    return text ? { deputyMessage: sha256(sessionId) } : {};
  }
  if ("message" in body || !("answers" in body)) return {};
  const parsed = decisions.safeParse(body.answers);
  if (!parsed.success) return {};
  const deputyAnswers = parsed.data.flatMap(({ interactionId, optionId, text }) =>
    optionId === "deny" || (optionId === "approve" && text === undefined)
      ? [answerDigest(sessionId, interactionId, optionId, phone)] : []);
  // Count every wire answer, including free text that does not attest a choice.
  return deputyAnswers.length ? { deputyAnswers, deputyAnswerCount: String(parsed.data.length) } : {};
}

function phoneQuery(url: URL, stream: boolean): boolean {
  const fields: Record<string, RegExp> = { startIndex: /^\d{1,15}$/ };
  if (stream) Object.assign(fields, { follow: /^false$/, includeTailIndex: /^1$/ });
  for (const [name, value] of url.searchParams) {
    if (!Object.hasOwn(fields, name) || url.searchParams.getAll(name).length !== 1 || !fields[name].test(value)) return false;
  }
  // Every read stops at the current tail so revocation applies before any
  // subsequent messages are fetched. A live lease can outlast the grant.
  return stream ? !url.hash && url.searchParams.get("follow") === "false" : !url.search && !url.hash;
}

async function nativeAccess(request: Request): Promise<SessionAuthContext | null> {
  const url = new URL(request.url);
  const headers = request.headers;
  const origin = new URL(publicBaseUrl());
  // Next forwards Eve over loopback after verifying TLS and the canonical Host.
  if (url.origin !== origin.origin && !(headers.get("x-forwarded-proto") === "https" &&
      headers.get("x-forwarded-host") === origin.host)) return null;
  const record = await phoneGrant(headers);
  const deputyScope = configuredOwnerScope("railway");
  if (!record || !deputyScope) return null;
  let proof: ReturnType<typeof chatProof> = {};
  if (url.pathname === "/eve/v1/chat/primary") {
    // The primary handler independently enforces an empty body.
    if (request.method !== "POST" || url.search || url.hash) return null;
  } else {
    const match = /^\/eve\/v1\/session\/([\w-]{1,200})(\/stream)?$/.exec(url.pathname);
    if (!match || !phoneQuery(url, !!match[2]) || !(await isPrimarySession(match[1]))) return null;
    if (match[2]) {
      if (request.method !== "GET") return null;
    } else {
      if (request.method !== "POST" || headers.has("content-encoding") ||
        (headers.has("accept") && headers.get("accept") !== "application/json") ||
        !/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(headers.get("content-type") ?? "")) return null;
      const parsed = phoneInput.safeParse(await sessionBody(request));
      if (!parsed.success) return null;
      // Uploads can outlive the phone grant or the addressed conversation.
      // Check both again before Eve can admit a message or an approval.
      const [current, primary] = await Promise.all([phoneGrant(headers), isPrimarySession(match[1])]);
      if (!primary || current?.grant.id !== record.grant.id || current.owner !== record.owner) return null;
      proof = chatProof(match[1], parsed.data, record.grant.id);
    }
  }
  return { authenticator: PHONE_AUTH, principalId: ownerPrincipalId(deputyScope), principalType: "user",
    attributes: { deputyScope, deputyPhone: record.grant.id, ...proof } };
}

/** The ingest channel uses separate source credentials and never creates this principal. */
export function ownerOnlyAuth(): AuthFn<Request> {
  return async (request) => {
    const header = request.headers.get("authorization");
    if (header !== null) {
      if (header.startsWith("Bearer dpm1_")) return nativeAccess(request).catch(() => null);
      if (!acceptsOwnerToken(extractBearerToken(header))) return null;
      const deputyScope = configuredOwnerScope();
      if (!deputyScope) return null;
      return { authenticator: API_AUTH, principalId: servicePrincipalId(deputyScope), principalType: "service", attributes: { deputyScope } };
    }
    if (!hasOwnerSession(request.headers)) return null;
    const readOnly = request.method === "GET" || request.method === "HEAD";
    if ((!readOnly || request.headers.has("origin")) && !isTrustedOrigin(request)) return null;
    const deputyScope = configuredOwnerScope();
    if (!deputyScope) return null;
    const match = /^\/eve\/v1\/session\/([\w-]{1,200})$/.exec(new URL(request.url).pathname);
    let proof: ReturnType<typeof chatProof> = {};
    if (request.method === "POST" && match) {
      const body = await sessionBody(request);
      if (!hasOwnerSession(request.headers) || configuredOwnerScope() !== deputyScope) return null;
      proof = chatProof(match[1], body);
    }
    return { authenticator: BROWSER_AUTH, principalId: ownerPrincipalId(deputyScope), principalType: "user",
      attributes: { deputyScope, ...proof } };
  };
}

/** Authorizes access only. The session's original initiator still controls tool permissions. */
export function ownerSessionAccess(caller: SessionAuthContext): boolean {
  const scope = configuredOwnerScope();
  if (!scope || caller.attributes.deputyScope !== scope) return false;
  if (caller.authenticator === API_AUTH) {
    return caller.principalType === "service" && caller.principalId === servicePrincipalId(scope);
  }
  return caller.principalType === "user" && caller.principalId === ownerPrincipalId(scope) && (
    caller.authenticator === BROWSER_AUTH ||
    (caller.authenticator === PHONE_AUTH && typeof caller.attributes.deputyPhone === "string" &&
      /^[\w-]{22}$/.test(caller.attributes.deputyPhone) && scope === configuredOwnerScope("railway"))
  );
}
