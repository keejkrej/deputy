import { createHmac } from "node:crypto";
import { z } from "zod";

import { readBody } from "../broker/body";
import { DEDUPE_TTL_SECONDS, ingest, type BrokerDeps } from "../broker/broker";
import { EnvelopeError, eventKey, type IncomingEvent } from "../broker/envelope";
import { safeEqual } from "../crypto";
import { StoreConflictError, type Store } from "../store";
import { slackConfig } from "./config";
import { deliver, newDelivery, type Delivery } from "./delivery";

const PREFIX = "slack/inbox/";
const OwnerMessage = z.object({
  type: z.literal("event_callback"),
  team_id: z.string(),
  event_id: z.string().min(1).max(256),
  event_time: z.number().int().min(0).max(9_999_999_999).optional(),
  event: z.object({
    type: z.literal("message"),
    channel_type: z.literal("im"),
    channel: z.string().regex(/^D[A-Z0-9]+$/),
    team: z.string().optional(),
    user: z.string(),
    text: z.string().trim().min(1).max(100_000),
    // Exclude bot messages, edits, deletes, shared files and other message subtypes.
    bot_id: z.never().optional(),
    bot_profile: z.never().optional(),
    subtype: z.never().optional(),
    hidden: z.literal(false).optional(),
  }),
});

interface QueuedMessage {
  readonly slack: Delivery;
  readonly message: IncomingEvent;
}

/** Authenticate the exact bytes before parsing, persist a single record, then acknowledge Slack. */
export async function receiveSlack(request: Request, store: Store, now = Date.now()): Promise<Response> {
  const config = slackConfig();
  if (!config?.signingSecret) return new Response(null, { status: 503 });
  const timestamp = request.headers.get("x-slack-request-timestamp") ?? "";
  const signature = request.headers.get("x-slack-signature") ?? "";
  if (!/^\d{10}$/.test(timestamp) || Math.abs(Math.floor(now / 1_000) - Number(timestamp)) > 300 ||
      !/^v0=[a-f0-9]{64}$/.test(signature)) return new Response(null, { status: 401 });

  let payload: unknown;
  try {
    const raw = await readBody(request);
    const mac = createHmac("sha256", config.signingSecret).update(`v0:${timestamp}:`).update(raw).digest("hex");
    if (!safeEqual(signature, `v0=${mac}`)) return new Response(null, { status: 401 });
    payload = JSON.parse(raw.toString("utf8"));
  } catch (error) {
    return new Response(null, { status: error instanceof EnvelopeError && error.message.includes("exceeds") ? 413 : 400 });
  }
  const challenge = z.object({ type: z.literal("url_verification"), challenge: z.string().min(1).max(1_000) }).safeParse(payload);
  if (challenge.success) return Response.json({ challenge: challenge.data.challenge });
  const parsed = OwnerMessage.safeParse(payload);
  if (!parsed.success) return new Response(null);
  const { event, team_id, event_id, event_time } = parsed.data;
  if (team_id !== config.team || (event.team && event.team !== config.team) || event.user !== config.owner) {
    return new Response(null);
  }
  const key = eventKey({ source: "slack", id: event_id });
  try {
    if (!(await store.get(`dedupe/${key}`))) {
      await store.put<QueuedMessage>(`${PREFIX}${key}`, {
        slack: newDelivery(config.target, now),
        message: {
          id: event_id,
          type: "message.im",
          occurredAt: new Date(event_time === undefined ? now : event_time * 1_000).toISOString(),
          actor: event.user,
          data: { account: team_id, chat_kind: "dm", chat_id: event.channel, chat_name: "Deputy", sender_id: event.user },
          text: event.text,
        },
      }, { ifAbsent: true, ttlSeconds: DEDUPE_TTL_SECONDS });
    }
  } catch (error) {
    // A retry is acknowledged. A storage outage must instead ask Slack to retry.
    if (!(error instanceof StoreConflictError)) return new Response(null, { status: 503 });
  }
  return new Response(null);
}

/** The schedule supplies appAuth. A signed owner DM opens an unattended review with read-only T3 access. */
export async function drainSlackInbox(deps: BrokerDeps, now = Date.now()) {
  const config = slackConfig();
  if (!config?.signingSecret) return { sent: 0, failed: 0 };
  const { store } = deps;
  let sent = 0;
  let failed = 0;
  for (const key of await store.list(PREFIX)) {
    if (sent + failed >= 10) break;
    const record = await store.get<QueuedMessage>(key);
    if (!record || record.value.slack.target !== config.target) continue;
    const result = await deliver(store, key, record, now, async () => {
      await ingest("slack", record.value.message, deps);
    }, () => DEDUPE_TTL_SECONDS);
    if (result === "sent") {
      await store.delete(key);
      sent++;
    } else if (result !== "skipped") failed++;
  }
  return { sent, failed };
}
