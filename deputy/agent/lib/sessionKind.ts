import type { SessionAuth } from "eve/context";
import { isScheduleAuth } from "eve/schedules";

/** The authenticator the events channel stamps on every session it starts from an ingested event. */
export const INGEST_AUTHENTICATOR = "deputy-ingest";

type Auth = SessionAuth["current"];

/** The part of eve's `ctx.session` (tools, approval policies) this module reads. */
export interface SessionLike {
  readonly auth: Pick<SessionAuth, "current" | "initiator">;
  readonly schedule?: unknown;
}

/**
 * `unattended`: nobody is there to supervise. The session was started by an ingested event (the
 * ingest authenticator) or by a schedule (`ctx.session.schedule`, or the app identity schedules
 * send as), or carries no identity at all (no auth, or eve's anonymous principal). Event text can be written by anyone holding the
 * ingest token, so these sessions must never run code on the owner's machines unsupervised.
 * `owner`: a live conversation the owner authenticated into (eve channel).
 */
export type SessionKind = "owner" | "unattended";

/** eve's synthetic principal for anonymous callers (`none()`): `principalType: "anonymous"`. */
export const ANONYMOUS_PRINCIPAL_TYPE = "anonymous";

function unattendedAuth(auth: Auth): boolean {
  return (
    auth === null ||
    auth === undefined ||
    auth.principalType === ANONYMOUS_PRINCIPAL_TYPE ||
    auth.authenticator === INGEST_AUTHENTICATOR ||
    isScheduleAuth(auth)
  );
}

export function sessionKind(session: SessionLike): SessionKind {
  if (session.schedule !== undefined) return "unattended";
  return unattendedAuth(session.auth.initiator) || unattendedAuth(session.auth.current) ? "unattended" : "owner";
}

export function isUnattended(session: SessionLike): boolean {
  return sessionKind(session) === "unattended";
}
