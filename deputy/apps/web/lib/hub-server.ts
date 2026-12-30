import { z } from "zod";

import {
  beeperAccountIds, BeeperSelectionError, readBeeperStatus, requestBeeperConnect, requestBeeperDisconnect, requestBeeperDiscovery, workerKey,
} from "../../../agent/lib/beeper/status";
import { getGoogleStatus } from "../../../agent/lib/google/status";
import {
  HostedHubQuery, HostedHubReview, HubPin, HubQuery, HubReview, OwnerHubQuery, OwnerHubReview, pinLocalConversation, readHostedHub,
  readHub, readLocalImapSummary, reviewHostedMessage, reviewLocalMessage,
} from "../../../agent/lib/hub";
import { isLocalHub } from "../../../agent/lib/hub/local";
import { readMirrorStatus } from "../../../agent/lib/hub/mirror";
import { pinnedMirrorOwner } from "../../../agent/lib/owner-scope";
import { getStore } from "../../../agent/lib/store";
import { readSmallBody } from "./auth";
import { mirrorOwnerHash } from "./hub-sync";
import type { HubConnectors } from "./hub-types";
import { hasOwnerSession, isLocalWebDev, isOwnerRequest } from "./owner";

const action = z.union([
  z.strictObject({ action: z.enum(["discover", "disconnect"]) }),
  z.strictObject({
    action: z.literal("connect"), accountIds: beeperAccountIds, roster: z.string().regex(/^[a-f0-9]{64}$/),
    historyAccountIds: beeperAccountIds.optional(),
  }),
]);
const lrzStatus = z.object({
  state: z.enum(["syncing", "connected", "partial", "error"]),
  checkedAt: z.iso.datetime().nullable(),
  skipped: z.int().nonnegative(),
});
const privateHeaders = {
  "cache-control": "private, no-store",
  "cross-origin-resource-policy": "same-origin",
  "referrer-policy": "no-referrer",
  "x-content-type-options": "nosniff",
};

function reply(body: unknown, status = 200) {
  return Response.json(body, { status, headers: privateHeaders });
}

function invalid(status = 400) {
  return reply({ error: "Invalid hub request.", ...(status === 403 && { code: "unsupported" }) }, status);
}

function authorized(request: Request) {
  const { headers } = request;
  // A hosted owner cookie never authorizes reads of a private loopback store.
  if (isLocalHub() && !isLocalWebDev(headers)) return false;
  const site = headers.get("sec-fetch-site");
  if (site && site !== "same-origin") return false;
  // Browsers normally omit Origin for a same-origin GET. Writes and searches always need it.
  if (request.method === "GET" && !headers.has("origin")) return hasOwnerSession(headers) || isLocalWebDev(headers);
  if (!isOwnerRequest(request)) return false;
  return !isLocalWebDev(headers) || headers.get("origin") === new URL(request.url).protocol + "//" + headers.get("host");
}

function localHub(request: Request) {
  return isLocalHub() && isLocalWebDev(request.headers);
}

async function connectors(request: Request): Promise<HubConnectors> {
  const store = getStore();
  const [beeper, google] = await Promise.all([readBeeperStatus(store), getGoogleStatus(store)]);
  const local = localHub(request);
  const owner = /^[a-f0-9]{64}$/.test(process.env.DEPUTY_HUB_SYNC_SHA256 ?? "") && pinnedMirrorOwner();
  let lrz: HubConnectors["lrz"];
  if (local) {
    const worker = (await store.get<string>(workerKey))?.value;
    const status = worker && lrzStatus.safeParse((await store.get("lrz/status/" + worker))?.value);
    lrz = { ...readLocalImapSummary(store), status: status && status.success ? status.data : undefined };
  }
  return {
    beeper, allowRecent: local, lrz,
    mirror: owner ? {
      ...readMirrorStatus(store, owner),
      serverConfigured: process.env.DEPUTY_BEEPER_SERVER_CONFIGURED === "1",
    } : undefined,
    gmail: {
      connected: google.configured && google.status === "active" && google.services.includes("gmail"),
      label: google.gmailLabel,
    },
  };
}

function endpoint(name: "messages" | "connectors" | "beeper" | "review" | "pin") {
  return async (request: Request): Promise<Response> => {
    if (!authorized(request)) return reply({ error: "Sign in to Deputy and try again." }, 403);
    // Production authorization above always requires the owner session. Select the
    // receipt projection from server mode, never from a query or the storage backend.
    const hosted = process.env.NODE_ENV === "production";
    if ((name === "pin" || (name === "review" && !hosted)) && !localHub(request)) return invalid(403);
    const params = new URL(request.url).searchParams;
    let input: unknown;
    if (request.method === "GET" && (name === "messages" || name === "connectors")) {
      // Keep message searches and account selections out of request logs.
      if (params.size && name !== "messages") return invalid();
      if (params.has("q") || params.has("conversationKey") || params.has("discussionKey") || params.has("anchorKey") ||
          params.size !== new Set(params.keys()).size) return invalid();
      input = Object.fromEntries(params);
    } else if (request.method === "POST" && name !== "connectors") {
      if (params.size || !request.body) return invalid();
      if (request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
        return invalid(415);
      }
      const body = await readSmallBody(request, name === "beeper" ? 100 * 1024 : 4096).catch(() => null);
      if (body === null) return invalid(413);
      try { input = JSON.parse(body); } catch { return invalid(); }
    } else {
      return invalid(405);
    }

    try {
      if (name === "messages") {
        if (hosted) {
          const owner = mirrorOwnerHash();
          const query = (owner ? OwnerHubQuery : HostedHubQuery).safeParse(input);
          if (!query.success) return invalid();
          return reply(await readHostedHub(getStore(), { ...query.data, excludeGmail: true }, owner));
        }
        const query = HubQuery.safeParse(input);
        if (!query.success) return invalid();
        const { area, view, discussionKey, visibility, anchorKey } = query.data;
        if ((area || view || discussionKey || visibility || anchorKey) && !localHub(request)) return invalid(403);
        return reply(await readHub(getStore(), query.data));
      }
      if (name === "connectors") return reply(await connectors(request));
      if (name === "review") {
        let message;
        if (hosted) {
          const owner = mirrorOwnerHash();
          const command = (owner ? OwnerHubReview : HostedHubReview).safeParse(input);
          if (!command.success) return invalid();
          message = await reviewHostedMessage(getStore(), command.data, owner);
        } else {
          const command = HubReview.safeParse(input);
          if (!command.success) return invalid();
          message = await reviewLocalMessage(getStore(), command.data);
        }
        return message ? reply(message) : reply({ error: "Message unavailable." }, 404);
      }
      if (name === "pin") {
        const command = HubPin.safeParse(input);
        if (!command.success) return invalid();
        const result = await pinLocalConversation(getStore(), command.data);
        return result ? reply(result) : reply({ error: "Conversation unavailable." }, 404);
      }
      const command = action.safeParse(input);
      if (!command.success) return invalid();
      switch (command.data.action) {
        case "discover": return reply(await requestBeeperDiscovery(getStore()));
        case "connect": {
          const { accountIds, roster, historyAccountIds } = command.data;
          if (historyAccountIds && !localHub(request)) return invalid(403);
          if (historyAccountIds?.some((id) => !accountIds.includes(id))) return invalid();
          return reply(await requestBeeperConnect(getStore(), accountIds, { roster, historyAccountIds }));
        }
        case "disconnect": return reply(await requestBeeperDisconnect(getStore()));
      }
    } catch (error) {
      if (error instanceof BeeperSelectionError) return invalid();
      // No request text, tokens or storage errors in replies or framework logs.
      return reply({ error: "The message hub is unavailable. Try again." }, 503);
    }
  };
}

export const hubMessages = endpoint("messages");
export const hubConnectors = endpoint("connectors");
export const hubBeeper = endpoint("beeper");
export const hubReview = endpoint("review");
export const hubPin = endpoint("pin");
