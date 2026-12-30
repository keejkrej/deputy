import { defineChannel, POST } from "eve/channels";
import { turn } from "eve/events";
import { isScheduleAuth } from "eve/schedules";

import { readBody } from "../lib/broker/body";
import { bindDigest, dryRun, ingest, isDigestSource, settleDigest, type SessionStarter } from "../lib/broker/broker";
import { catalog } from "../lib/broker/catalog";
import { EnvelopeError } from "../lib/broker/envelope";
import { ingestToken } from "../lib/broker/ingest-auth";
import { safeEqual } from "../lib/crypto";
import { memorySnapshot } from "../lib/memory-snapshot";
import { INGEST_AUTHENTICATOR } from "../lib/sessionKind";
import { rememberWorkSession } from "../lib/owner-sessions";
import { getStore } from "../lib/store";

export interface SessionTarget {
  /** Channel address of the session, e.g. `item:itm_…` or `digest:2026-12-17:…`. */
  readonly address: string;
}

function unauthorized(status: number, error: string): Response {
  return Response.json({ ok: false, error }, { status, headers: { "www-authenticate": "Bearer", "cache-control": "no-store" } });
}

function checkBearer(request: Request, source: string): Response | null {
  const expected = ingestToken(source);
  if (!expected) return unauthorized(503, "Event ingest is not configured for this source");
  const header = request.headers.get("authorization") ?? "";
  const token = header.startsWith("Bearer ") ? header.slice("Bearer ".length) : "";
  return token && safeEqual(token, expected) ? null : unauthorized(401, "Invalid ingest token");
}

async function readJson(request: Request): Promise<unknown> {
  const body = await readBody(request);
  try {
    return JSON.parse(body.toString("utf8"));
  } catch {
    throw new EnvelopeError("Body is not JSON");
  }
}

function badRequest(error: unknown): Response {
  if (error instanceof EnvelopeError) return Response.json({ ok: false, error: error.message }, { status: 400 });
  throw error;
}

/**
 * Event inbox and the home of every deputy-started session. Connectors POST envelopes here;
 * the broker routes them deterministically (no model call until delivery). Schedules hand
 * sessions to this channel with `to(events, { address })`.
 */
export default defineChannel<undefined, void, SessionTarget>({
  events: {
    async "session.started"(_event, ctx) {
      await rememberWorkSession(ctx.session.id);
    },
    async "delivery.admitted"({ data }, ctx) {
      const address = ctx.channel.continuation?.token;
      if (address?.startsWith("digest:") && isDigestSource(data)) {
        await bindDigest(getStore(), address, { sessionId: ctx.session.id, deliveryId: data.deliveryId });
      }
    },
    async "delivery.settled"({ data }, ctx) {
      if (ctx.channel.continuation?.token.startsWith("digest:")) {
        const turnOutcome = data.turnId && turn(ctx.view, data.turnId)?.outcome;
        await settleDigest(getStore(), { sessionId: ctx.session.id, deliveryId: data.deliveryId }, { outcome: data.outcome, turnOutcome });
      }
    },
  },
  routes: [
    POST("/eve/v1/events/:source", async (request, { from, params }) => {
      const source = params.source ?? "";
      const denied = checkBearer(request, source);
      if (denied) return denied;
      const startSession: SessionStarter = async (address, message, options) => {
        return from(address).send(message, {
          ...options,
          auth: { authenticator: INGEST_AUTHENTICATOR, principalType: "service", principalId: `ingest:${source}`, attributes: {} },
        });
      };
      try {
        const body = await readJson(request);
        const store = getStore();
        const result = await ingest(source, body, { store, catalog, memory: memorySnapshot, startSession });
        return Response.json({ ok: true, ...result }, { status: result.status === "duplicate" ? 200 : 202 });
      } catch (error) {
        return badRequest(error);
      }
    }),

    POST("/eve/v1/events/:source/dry-run", async (request, { params }) => {
      const source = params.source ?? "";
      const denied = checkBearer(request, source);
      if (denied) return denied;
      try {
        const body = await readJson(request);
        const result = await dryRun(source, body, {
          store: getStore(),
          catalog,
          // A connector may preview its own routing, but cannot search private memory.
          memory: () => ({ createdAt: new Date().toISOString(), commit: null, files: {} }),
        });
        return Response.json({ ok: true, ...result }, { headers: { "cache-control": "no-store" } });
      } catch (error) {
        return badRequest(error);
      }
    }),
  ],

  async receive({ message, target, ...send }, { from }) {
    const channel = from(target.address);
    if (target.address.startsWith("digest:") && isScheduleAuth(send.auth)) {
      // create() claims the address without starting a turn. Save the session before
      // sending so recovery can still find the delivery if the sender never returns.
      const { session } = await channel.create({ auth: send.auth });
      if (!await bindDigest(getStore(), target.address, { sessionId: session.id })) {
        throw new Error("Digest no longer owns its queue claim");
      }
      return session.send(message, send);
    }
    return channel.send(message, send);
  },
});
