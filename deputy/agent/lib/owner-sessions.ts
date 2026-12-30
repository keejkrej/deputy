import type { EveSessionAccess } from "eve/channels/eve";

import { sha256 } from "./crypto";
import { CLOSED_ITEM_TTL_SECONDS } from "./items";
import { configuredOwnerScope } from "./owner-scope";
import { ownerSessionAccess } from "./ownerAuth";
import { isPrimarySession, PHONE_AUTH } from "./phone";
import { getStore, updateRecord } from "./store";

const workKey = (sessionId: string) => "work-session-owner/v1/" + sha256(sessionId);

/** Only the events channel's session.started handler may pin an imported
 * conversation. A later message, link or owner rotation cannot claim it. */
export async function rememberWorkSession(sessionId: string) {
  const owner = configuredOwnerScope();
  if (!owner) return;
  await updateRecord<string>(getStore(), workKey(sessionId), (old) => old === null ? owner : undefined,
    { ttlSeconds: CLOSED_ITEM_TTL_SECONDS });
}

/** Eve already admits its own session members. This is the narrow exception
 * for cross-device access to the primary and signed web access to Work. */
export const ownerSessionSharing: EveSessionAccess = async (caller, { sessionId }) => {
  if (!ownerSessionAccess(caller) || caller.principalType !== "user") return false;
  if (await isPrimarySession(sessionId)) return true;
  if (caller.authenticator === PHONE_AUTH) return false;
  const work = await getStore().get<string>(workKey(sessionId));
  return !!work && work.value === caller.attributes.deputyScope;
};
