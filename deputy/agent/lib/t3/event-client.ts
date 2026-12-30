import { z } from "zod";

import type { Store } from "../store";
import { markNeedsReauth, openToken, type Machine } from "./machines";
import { assertMcpUrl } from "./oauth";

/**
 * MCP Events requires the stateless 2026-07-28 protocol, newer than the SDK used for tools.
 * See modelcontextprotocol.io/extensions/events/overview and T3's MilestoneEvents.test.ts.
 * Keep this client limited to discovery and subscription management on an approved T3 origin.
 */
const VERSION = "2026-07-28";
const EXTENSION = "io.modelcontextprotocol/events";
export const SETTLED = "thread.run_settled";

export class EventsUnsupported extends Error {}

const Discovery = z.object({ capabilities: z.object({ extensions: z.record(z.string(), z.unknown()) }) });
const Listing = z.object({
  events: z.array(z.object({ name: z.string(), delivery: z.array(z.string()) })),
  nextCursor: z.string().nullish(),
});
const Subscription = z.object({
  id: z.string().min(1).max(256),
  refreshBefore: z.iso.datetime({ offset: true }),
  cursor: z.string().max(4096).nullish(),
  truncated: z.boolean(),
});

export interface Target {
  readonly url: string;
  readonly threadIds: readonly string[];
}

export function eventClient(store: Store, machine: Machine, send: typeof fetch = fetch) {
  const url = assertMcpUrl(machine.mcpUrl);
  const authorization = `Bearer ${openToken(machine)}`;
  async function rpc(method: string, params: Record<string, unknown> = {}) {
    const response = await send(url, {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(8_000),
      headers: {
        authorization,
        accept: "application/json, text/event-stream",
        "content-type": "application/json",
        "mcp-protocol-version": VERSION,
        "mcp-method": method,
        ...(params.name ? { "mcp-name": SETTLED } : {}),
      },
      body: JSON.stringify({
        jsonrpc: "2.0", id: 1, method,
        params: {
          ...params,
          _meta: {
            "io.modelcontextprotocol/protocolVersion": VERSION,
            "io.modelcontextprotocol/clientCapabilities": { extensions: { [EXTENSION]: {} } },
            "io.modelcontextprotocol/clientInfo": { name: "deputy", version: "1.0.0" },
          },
        },
      }),
    });
    if (response.status === 401) await markNeedsReauth(store, machine.label, "401 from T3", machine.tokenEnc);
    if ([400, 404, 405].includes(response.status) && method === "server/discover") throw new EventsUnsupported();
    if (!response.ok) throw new Error("T3 Events request failed");
    const base = z.object({ jsonrpc: z.literal("2.0"), id: z.literal(1) });
    const result = z.union([
      base.extend({ error: z.object({ code: z.number() }) }),
      base.extend({ result: z.unknown() }),
    ]).parse(await response.json());
    if ("error" in result) {
      if (result.error.code === -32601) throw new EventsUnsupported();
      throw new Error("T3 Events rejected this request");
    }
    return result.result;
  }
  return {
    async discover() {
      const discovery = Discovery.safeParse(await rpc("server/discover"));
      if (!discovery.success || !discovery.data.capabilities.extensions[EXTENSION]) throw new EventsUnsupported();
      let cursor: string | null | undefined;
      // T3 advertises a small, fixed list of milestone types.
      for (let page = 0; page < 4; page++) {
        const listing = Listing.parse(await rpc("events/list", cursor ? { cursor } : {}));
        if (listing.events.some((event) => event.name === SETTLED && event.delivery.includes("webhook"))) return;
        cursor = listing.nextCursor;
        if (!cursor) break;
      }
      throw new EventsUnsupported();
    },
    async subscribe(target: Target, secret: string, cursor: string | null) {
      return Subscription.parse(await rpc("events/subscribe", {
        name: SETTLED,
        arguments: { threadIds: target.threadIds },
        delivery: { mode: "webhook", url: target.url, secret: `whsec_${secret}` },
        cursor,
        maxAgeMs: 3_600_000,
        ttlMs: 3_600_000,
      }));
    },
    async unsubscribe(target: Target) {
      await rpc("events/unsubscribe", {
        name: SETTLED,
        arguments: { threadIds: target.threadIds },
        delivery: { url: target.url },
      });
    },
  };
}
