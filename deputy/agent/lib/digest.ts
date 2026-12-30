import { ownerDelivery, type Delivery } from "./slack/delivery";
import { updateRecord, type Store } from "./store";

export interface Digest {
  readonly date: string;
  readonly sessionId: string;
  readonly deliveryId?: string;
  readonly events: number;
  readonly openItems: number;
  readonly slack?: Delivery;
}

export const DIGEST_KEY = "digest/latest";

/** Successful sessions stay reachable from the dashboard. At most one Slack notice per day. */
export async function recordDigest(store: Store, digest: Omit<Digest, "slack">, now = Date.now()) {
  const notice = ownerDelivery(now);
  await updateRecord<Digest>(store, DIGEST_KEY, (current) => {
    if (current && current.date > digest.date) return undefined;
    if (digest.deliveryId && current?.sessionId === digest.sessionId && current.deliveryId === digest.deliveryId) return undefined;
    return { ...digest, slack: current?.date === digest.date ? current.slack : notice };
  });
}
