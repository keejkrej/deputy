import { randomBytes } from "node:crypto";
import type { SessionAuthContext } from "eve/context";

import { decryptSecret, encryptSecret, sha256 } from "./crypto";
import { hubExcerptInput, type HubExcerptInput } from "./hub-excerpt-input";
import { eligibleHubOwner, loadHubExcerpt, type HubExcerptSource } from "./hub-excerpt-source";
import { getEnabledModel, type EnabledModel } from "./model-settings";
import { isOwnerChat, type OwnerCall } from "./owner-approval";
import { ownerSessionAccess } from "./ownerAuth";
import { isCurrentAndroidGrant, isPrimarySession, phoneStillLinked } from "./phone";
import { getStore, updateRecord } from "./store";

const lifetime = 600;
const key = (candidate: string) => "hub-excerpts/v1/" + sha256(candidate);
const digest = (...parts: unknown[]) => sha256(JSON.stringify(parts));

type Principal = SessionAuthContext | null | undefined;
type Turn = { readonly id: string; readonly sequence: number };
type Offer = { sealed: string; binding: string; issued: Turn; expires: number; call?: string };
export class HubOverviewRequired extends Error {}
// Internal classifications only. Every caller still returns the same generic
// rejection to the agent, even for an expired or unknown opaque reference.
export class HubExcerptCheckError extends Error {
  constructor(readonly code: "denied" | "changed" | "expired_or_missing" | "unconfigured" | "concurrent_write") {
    super();
  }
}

function describe(candidate: string, value: HubExcerptSource, model: EnabledModel) {
  return hubExcerptInput.parse({
    candidate, source: value.source, area: value.area, at: value.at, messageCount: value.messageCount,
    characterCount: Array.from(value.text).length, clipped: value.clipped, provider: model.provider, model: model.model,
  });
}

function binding(owner: string, id: string, input: HubExcerptInput, locator: string, value: HubExcerptSource, model: EnabledModel) {
  if (!model.revision || !Number.isSafeInteger(model.enabledAt) || model.enabledAt <= 0 ||
      !/^[a-f0-9]{64}$/.test(locator) || !/^[a-f0-9]{64}$/.test(value.revision) || !value.text.trim()) throw new Error();
  return digest(owner, process.env.DEPUTY_HUB_SYNC_SHA256, id, input, locator, value.revision, value.text,
    model.enabledAt, model.revision);
}

/** Only hub_recent mints these. Eve receives a random reference and a fixed
 * description. No subject, message, sender or lookup key leaves the server. */
export async function offerHubExcerpt(
  session: OwnerCall["session"] & { readonly turn: Turn }, locator: string, projected: HubExcerptSource, model: EnabledModel,
): Promise<HubExcerptInput | null> {
  try {
    const owner = eligibleHubOwner();
    const current = session.auth.current;
    if (!owner || !session.turn?.id || !Number.isSafeInteger(session.turn.sequence) ||
        !isOwnerChat(session) || current?.attributes.deputyScope !== owner ||
        !await isPrimarySession(session.id) || !await phoneStillLinked(current, session.id)) return null;
    const input = describe(randomBytes(16).toString("hex"), projected, model);
    const id = key(input.candidate);
    const offer: Offer = {
      sealed: encryptSecret(JSON.stringify([locator, current.attributes.deputyPhone]), id),
      binding: binding(owner, session.id, input, locator, projected, model),
      issued: { id: sha256(session.turn.id), sequence: session.turn.sequence },
      expires: Date.now() + lifetime * 1000,
    };
    await getStore().put(id, offer, { ifAbsent: true, ttlSeconds: lifetime });
    return input;
  } catch {
    return null;
  }
}

/** Rebuild the projection under the same pins on every boundary, including
 * after spending approval. An offer is for exactly one call, even if skipped. */
export async function checkHubExcerpt(
  raw: unknown, sessionId: string, callId: string, requester: Principal, responder?: Principal, claim?: Turn, retries = 2,
): Promise<{ input: HubExcerptInput; binding: string; value: HubExcerptSource }> {
  const input = hubExcerptInput.parse(raw);
  const id = key(input.candidate);
  const owner = eligibleHubOwner();
  const valid = (user: Principal) => user?.principalType === "user" && ownerSessionAccess(user) &&
    user.attributes.deputyScope === owner;
  if (!owner || !sessionId || !callId || !valid(requester) || (!claim && !valid(responder))) throw new HubExcerptCheckError("denied");
  const store = getStore();
  if (!store.sqlite) throw new Error();
  const version = store.sqlite.prepare("SELECT data_version, total_changes() AS writes FROM pragma_data_version");
  const before = version.get()!;
  const offer = (await store.get<Offer>(id))?.value;
  const call = digest(sessionId, callId);
  if (!offer || offer.expires <= Date.now()) throw new HubExcerptCheckError("expired_or_missing");
  if (offer.call !== call && (!claim || offer.call)) throw new HubExcerptCheckError("denied");
  if (claim && (!claim.id || !Number.isSafeInteger(claim.sequence) || claim.sequence <= offer.issued.sequence ||
      sha256(claim.id) === offer.issued.id || requester?.attributes.deputyMessage !== sha256(sessionId)))
    throw new HubOverviewRequired();
  const [locator, originGrant] = JSON.parse(decryptSecret(offer.sealed, id)) as [string, string | null];
  const authorized = async () => await isPrimarySession(sessionId) && await phoneStillLinked(requester, sessionId) &&
    await phoneStillLinked(responder, sessionId) && (originGrant === null || await isCurrentAndroidGrant(originGrant));
  if (!await authorized()) throw new HubExcerptCheckError("denied");
  const value = await loadHubExcerpt(locator);
  const model = await getEnabledModel(store);
  if (!await authorized()) throw new HubExcerptCheckError("denied");
  const after = version.get()!;
  const concurrentWrite = before.data_version !== after.data_version || before.writes !== after.writes;
  if (!model) throw new HubExcerptCheckError("unconfigured");
  if (!value || eligibleHubOwner() !== owner) throw new HubExcerptCheckError(concurrentWrite ? "concurrent_write" : "changed");
  if (offer.expires <= Date.now()) throw new HubExcerptCheckError("expired_or_missing");
  if (digest(input) !== digest(describe(input.candidate, value, model)) ||
      offer.binding !== binding(owner, sessionId, input, locator, value, model)) throw new HubExcerptCheckError("changed");
  // Other proposals can commit on this same connection between awaits.
  // Never publish across a write, but allow a bounded fresh snapshot.
  if (concurrentWrite) {
    if (!retries) throw new HubExcerptCheckError("concurrent_write");
    return checkHubExcerpt(raw, sessionId, callId, requester, responder, claim, retries - 1);
  }
  if (claim && !offer.call) {
    const saved = await updateRecord<Offer>(store, id, (record) =>
      record?.binding === offer.binding && record.expires > Date.now() && !record.call
        ? { ...record, call } : undefined,
    { ttlSeconds: (record) => Math.ceil((record.expires - Date.now()) / 1000) });
    if (!saved || saved.expires <= Date.now()) throw new HubExcerptCheckError("expired_or_missing");
    if (saved.call !== call || saved.binding !== offer.binding) throw new HubExcerptCheckError("changed");
  }
  return { input, binding: offer.binding, value };
}

// An owner chooses one exchange at a time, even if a model proposes several
// concurrently. Eve's recheck of the same call must see the same reservation.
export async function reserveExcerptTurn(sessionId: string, turnId: string, callId: string) {
  if (!turnId) return false;
  const call = digest(callId);
  const id = "hub-excerpt-turns/v1/" + digest(sessionId, turnId);
  const reserved = await updateRecord<string>(getStore(), id, (old) => old === null ? call : undefined,
    { ttlSeconds: lifetime });
  return reserved === call;
}
