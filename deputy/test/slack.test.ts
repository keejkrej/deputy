import { createHmac } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import slackChannel from "../agent/channels/slack";
import { recordDigest } from "../agent/lib/digest";
import { readHub } from "../agent/lib/hub";
import { createItem, getItem, updateItem } from "../agent/lib/items";
import { slackStatus } from "../agent/lib/slack/config";
import { drainSlackInbox, receiveSlack } from "../agent/lib/slack/inbox";
import { drainSlackOutbox } from "../agent/lib/slack/outbox";
import * as stores from "../agent/lib/store";
import slackSchedule from "../agent/schedules/slack";
import { memory, recordingStarter, shippedCatalog, tempStore } from "./helpers";

const now = Date.parse("2026-12-19T10:00:00Z");
const team = "T01234567";
const owner = "U01234567";
const signingSecret = "s".repeat(32);
const botToken = "xoxb-fake-for-tests";
const dm = {
  type: "event_callback", team_id: team, event_id: "Ev1", event_time: now / 1000,
  event: { type: "message", channel: "D12345678", channel_type: "im", user: owner, text: "Review the paper draft." },
};

function request(body: unknown = dm, time = now, signedBody?: string) {
  const raw = typeof body === "string" ? body : JSON.stringify(body, null, 2);
  const ts = String(Math.floor(time / 1000));
  const hash = createHmac("sha256", signingSecret).update(`v0:${ts}:${signedBody ?? raw}`).digest("hex");
  return new Request("https://deputy.example/eve/v1/slack/events", {
    method: "POST",
    headers: { "x-slack-request-timestamp": ts, "x-slack-signature": `v0=${hash}` },
    body: raw,
  });
}

beforeEach(() => {
  vi.stubGlobal("fetch", () => { throw new Error("Unexpected network access"); });
  vi.stubEnv("SLACK_TEAM_ID", team);
  vi.stubEnv("SLACK_OWNER_USER_ID", owner);
  vi.stubEnv("SLACK_SIGNING_SECRET", signingSecret);
  vi.stubEnv("SLACK_BOT_TOKEN", botToken);
  vi.stubEnv("PUBLIC_BASE_URL", "https://deputy.example");
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("Slack Events API", () => {
  it("runs the signed route through a SQLite restart and starts only an app-authenticated session", async () => {
    const root = mkdtempSync(join(tmpdir(), "deputy-slack-"));
    let store = stores.sqliteStore(root);
    try {
      vi.spyOn(stores, "getStore").mockImplementation(() => store);
      vi.stubEnv("SLACK_BOT_TOKEN", undefined);
      const { routes } = slackChannel as unknown as { routes: { path: string; handler(req: Request): Promise<Response> }[] };
      expect(routes[0]?.path).toBe("/eve/v1/slack/events");
      expect((await routes[0]!.handler(request(dm, Date.now()))).status).toBe(200);
      store.close();
      store = stores.sqliteStore(root);
      const appAuth = { authenticator: "app", principalType: "runtime", principalId: "eve:app", attributes: {} };
      const send = vi.fn(async () => ({ sessionId: "ses_dispatch" }));
      const { run } = slackSchedule as unknown as { run(args: unknown): Promise<void> };
      await run({ appAuth, to: () => ({ send }) });
      expect(send).toHaveBeenCalledWith(expect.stringContaining("unattended"), expect.objectContaining({ auth: appAuth }));
      expect((await store.get("slack/health"))?.value).toMatchObject({ issue: null });
      expect(await store.list("slack/inbox/")).toEqual([]);
    } finally {
      store.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("verifies URL challenges over the original bytes and rejects stale, changed and oversized payloads", async () => {
    const store = tempStore();
    const challenge = { type: "url_verification", challenge: "verify me" };
    expect(await (await receiveSlack(request(challenge), store, now)).json()).toEqual({ challenge: "verify me" });
    expect((await receiveSlack(request(challenge, now, JSON.stringify(challenge)), store, now)).status).toBe(401);
    for (const offset of [-301_000, 301_000]) {
      expect((await receiveSlack(request(dm, now + offset), store, now)).status).toBe(401);
    }
    expect((await receiveSlack(request("{"), store, now)).status).toBe(400);
    expect((await receiveSlack(request("x".repeat(256 * 1024 + 1)), store, now)).status).toBe(413);
    expect(await store.list("slack/inbox/")).toEqual([]);
  });

  it("disables intake without a signing secret and cannot be configured to notify a channel", async () => {
    expect(slackStatus({})).toEqual({ inbound: false, outbound: false });
    vi.stubEnv("SLACK_SIGNING_SECRET", undefined);
    expect(slackStatus()).toEqual({ inbound: false, outbound: true });
    expect((await receiveSlack(request(), tempStore(), now)).status).toBe(503);
    vi.stubEnv("SLACK_OWNER_USER_ID", "C01234567");
    expect(slackStatus()).toEqual({ inbound: false, outbound: false });
  });

  it("acknowledges and discards other senders, teams, channels, bots, edits and empty DMs", async () => {
    const store = tempStore();
    const variants = [
      { user: "U99999999" }, { team: "T99999999" }, { channel_type: "mpim" }, { channel: "C123456" },
      { bot_id: "B123" }, { bot_profile: {} }, { subtype: "message_changed" }, { hidden: true }, { text: " " },
    ];
    for (const variant of variants) {
      const body = { ...dm, event: { ...dm.event, ...variant } };
      expect((await receiveSlack(request(body), store, now)).status).toBe(200);
    }
    expect((await receiveSlack(request({ ...dm, team_id: "T99999999" }), store, now)).status).toBe(200);
    expect(await store.list("slack/inbox/")).toEqual([]);
  });

  it("persists once before ack, dispatches through the broker, then deduplicates Slack retries", async () => {
    const store = tempStore();
    const { calls, startSession } = recordingStarter();
    const deps = { store, catalog: shippedCatalog(), memory: () => memory, startSession };
    await Promise.all([receiveSlack(request(), store, now), receiveSlack(request(), store, now)]);
    expect(calls).toHaveLength(0);
    expect(await store.list("slack/inbox/")).toHaveLength(1);
    await Promise.all([drainSlackInbox(deps, now), drainSlackInbox(deps, now)]);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.message).toContain(dm.event.text);
    expect(calls[0]?.message).toContain("unattended");
    expect(calls[0]?.address).toMatch(/^item:itm_/);
    expect((await readHub(store)).messages).toMatchObject([{
      source: "slack", account: team, chatKind: "dm", chatId: dm.event.channel, senderId: owner,
      channel: "slack-message", status: "delivered", delivery: "immediate", text: dm.event.text,
    }]);
    expect((await receiveSlack(request(), store, now)).status).toBe(200);
    expect(await store.list("slack/inbox/")).toEqual([]);
  });

  it("requests redelivery on storage failure and retries an interrupted broker delivery later", async () => {
    const store = tempStore();
    const unavailable = { ...store, put: async () => { throw new Error("Disk unavailable"); } };
    expect((await receiveSlack(request(), unavailable, now)).status).toBe(503);
    await receiveSlack(request(), store, now);
    const { calls, startSession } = recordingStarter();
    const deps = { store, catalog: shippedCatalog(), memory: () => memory, startSession };
    expect(await drainSlackInbox({ ...deps, startSession: async () => { throw new Error("Offline"); } }, now))
      .toEqual({ sent: 0, failed: 1 });
    await drainSlackInbox(deps, now + 1_000);
    expect(calls).toHaveLength(0);
    await drainSlackInbox(deps, now + 60_000);
    expect(calls).toHaveLength(1);
    expect(await store.list("items/")).toHaveLength(1);
  });
});

function fakeApi(options: { workspace?: string; reject?: boolean } = {}) {
  const messages: URLSearchParams[] = [];
  const send: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.origin !== "https://slack.com" || init?.redirect !== "error") throw new Error("Unexpected destination");
    if (url.pathname === "/api/auth.test") {
      return Response.json({ ok: true, team_id: options.workspace ?? team, bot_id: "B123" });
    }
    if (url.pathname !== "/api/chat.postMessage") throw new Error("Unexpected Slack method");
    messages.push(new URLSearchParams(String(init.body)));
    return Response.json(options.reject ? { ok: false, error: "ratelimited" } : { ok: true });
  };
  return { send, messages };
}

const item = {
  id: "itm_test", title: "sensitive title", trigger: "manual", eventIds: [], notify: "once" as const,
  note: "private token https://sensitive.example/", now: new Date(now),
};

describe("Slack owner notifications", () => {
  it.each([
    ["machine-health", "/dashboard#t3"],
    ["google-health", "/dashboard#google"],
    ["manual", "/dashboard"],
  ])("links closed %s items without a chat to a visible dashboard destination", async (trigger, path) => {
    const store = tempStore();
    const { send, messages } = fakeApi();
    await createItem(store, { ...item, trigger, notify: "interrupt", status: "waiting_owner" });
    await updateItem(store, item.id, { status: "done" }, new Date(now));
    expect(await drainSlackOutbox(store, now, send)).toBe("sent");
    expect(messages[0]?.get("text")).toContain(`<https://deputy.example${path}|Open Deputy>`);
  });

  it("sends a single link, never item contents, after the first actionable status", async () => {
    const store = tempStore();
    const { send, messages } = fakeApi();
    await createItem(store, item);
    expect(await drainSlackOutbox(store, now, send)).toBe("skipped");
    await updateItem(store, item.id, { status: "waiting_owner" }, new Date(now));
    await Promise.all([drainSlackOutbox(store, now, send), drainSlackOutbox(store, now, send)]);
    expect(messages).toHaveLength(1);
    const message = messages[0]!;
    expect(message.get("channel")).toBe(owner);
    expect(message.get("text")).toContain("https://deputy.example/dashboard#itm_test");
    expect(message.get("unfurl_links")).toBe("false");
    expect(message.get("unfurl_media")).toBe("false");
    expect(message.get("text")).not.toMatch(/sensitive|token/);
    await updateItem(store, item.id, { status: "done" }, new Date(now));
    expect(await drainSlackOutbox(store, now, send)).toBe("skipped");
    expect((await getItem(store, item.id))?.slack?.state).toBe("sent");
  });

  it("never sends silent, digest-only, previously disabled, or other owners’ items", async () => {
    const store = tempStore();
    const { send, messages } = fakeApi();
    for (const notify of ["silent", "digest"] as const) {
      await createItem(store, { ...item, id: `itm_${notify}`, notify, status: "done" });
    }
    vi.stubEnv("SLACK_BOT_TOKEN", undefined);
    await createItem(store, { ...item, id: "itm_before", status: "waiting_owner" });
    vi.stubEnv("SLACK_BOT_TOKEN", botToken);
    expect(await drainSlackOutbox(store, now, send)).toBe("skipped");
    await createItem(store, { ...item, notify: "interrupt" });
    vi.stubEnv("SLACK_OWNER_USER_ID", "U99999999");
    expect(await drainSlackOutbox(store, now, send)).toBe("skipped");
    expect(messages).toHaveLength(0);
  });

  it("checks the bot workspace, backs off on Slack failures and reuses a stable client message ID", async () => {
    const store = tempStore();
    await createItem(store, { ...item, notify: "interrupt" });
    const wrong = fakeApi({ workspace: "T99999999" });
    expect(await drainSlackOutbox(store, now, wrong.send)).toBe("retry");
    expect(wrong.messages).toHaveLength(0);
    const reject = fakeApi({ reject: true });
    expect(await drainSlackOutbox(store, now + 1_000, reject.send)).toBe("skipped");
    expect(await drainSlackOutbox(store, now + 60_000, reject.send)).toBe("retry");
    const accepted = fakeApi();
    expect(await drainSlackOutbox(store, now + 180_000, accepted.send)).toBe("sent");
    const id = accepted.messages[0]?.get("client_msg_id");
    expect(id).toBeTruthy();
    expect(id).toBe(reject.messages[0]?.get("client_msg_id"));
    await updateItem(store, item.id, { status: "done", sessionId: "ses_123" }, new Date(now + 200_000));
    expect(await drainSlackOutbox(store, now + 200_000, accepted.send)).toBe("sent");
    expect(accepted.messages[1]?.get("client_msg_id")).not.toBe(id);
    expect(accepted.messages[1]?.get("text")).toContain("https://deputy.example/s/ses_123");
  });

  it("stops automatic retries after eight failed attempts", async () => {
    const store = tempStore();
    const { send, messages } = fakeApi({ reject: true });
    await createItem(store, { ...item, status: "done" });
    for (let attempt = 0; attempt < 8; attempt++) {
      const result = await drainSlackOutbox(store, now + attempt * 3_600_000 * 2, send);
      expect(result).toBe(attempt === 7 ? "failed" : "retry");
    }
    expect(await drainSlackOutbox(store, now + 86_400_000, send)).toBe("skipped");
    expect(messages).toHaveLength(8);
  });

  it("preserves item edits that race with a leased delivery", async () => {
    const store = tempStore();
    const { send } = fakeApi();
    await createItem(store, { ...item, status: "waiting_owner" });
    const updating: typeof fetch = async (input, init) => {
      await updateItem(store, item.id, { note: "Concurrent edit" });
      return send(input, init);
    };
    expect(await drainSlackOutbox(store, now, updating)).toBe("sent");
    const current = await getItem(store, item.id);
    expect(current?.history.at(-1)?.note).toBe("Concurrent edit");
    expect(current?.slack?.state).toBe("sent");
  });

  it("records the latest successful digest, with one optional DM per day", async () => {
    const store = tempStore();
    const { send, messages } = fakeApi();
    const digest = { date: "2026-12-19", sessionId: "ses_digest", events: 3, openItems: 2 };
    await recordDigest(store, digest, now);
    expect((await store.get("digest/latest"))?.value).toMatchObject(digest);
    expect(await drainSlackOutbox(store, now, send)).toBe("sent");
    expect(messages[0]?.get("text")).toContain("https://deputy.example/s/ses_digest");
    await recordDigest(store, digest, now);
    expect(await drainSlackOutbox(store, now, send)).toBe("skipped");
    vi.stubEnv("SLACK_BOT_TOKEN", undefined);
    await recordDigest(store, { ...digest, date: "2026-12-20" }, now);
    expect((await store.get("digest/latest"))?.value).toMatchObject({ date: "2026-12-20" });
    expect(await drainSlackOutbox(store, now, send)).toBe("skipped");
  });
});
