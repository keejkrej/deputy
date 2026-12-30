import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const oauth = vi.hoisted(() => {
  class CallbackError extends Error {}
  return { CallbackError, completeMachineConnect: vi.fn() };
});
vi.mock("../agent/lib/t3/oauth", () => oauth);

process.env.DEPUTY_STORE = "file";
process.env.DEPUTY_STORE_DIR = mkdtempSync(join(tmpdir(), "deputy-routes-"));

import events from "../agent/channels/events";
import { parseIngestTokens } from "../agent/lib/broker/ingest-auth";
import t3 from "../agent/channels/t3";
import { ownerAuth, ownerCookie, ownerSessionBinding } from "../apps/web/lib/owner";

type Handler = (request: Request, ctx: unknown) => Promise<Response>;
const route = (channel: unknown, method: string, path: string): Handler => {
  const found = (channel as { routes: { method: string; path: string; handler: Handler }[] }).routes.find(
    (candidate) => candidate.method === method && candidate.path === path,
  );
  if (!found) throw new Error(`no route ${method} ${path}`);
  return found.handler;
};

const TOKEN = "t".repeat(40);

describe("event token configuration", () => {
  it("isolates source credentials from the session and encryption secrets and never echoes secrets in errors", () => {
    for (const name of ["DEPUTY_OWNER_TOKEN", "DEPUTY_SESSION_SECRET", "DEPUTY_ENCRYPTION_KEY"]) {
      const bad = () => parseIngestTokens({ DEPUTY_INGEST_TOKEN_MANUAL: TOKEN, [name]: TOKEN });
      expect(bad).toThrow("unique token");
      expect(bad).not.toThrow(TOKEN);
    }
    expect(() => parseIngestTokens({ DEPUTY_INGEST_TOKENS: `invalid ${TOKEN}` })).not.toThrow(TOKEN);
  });
});

describe("POST /eve/v1/events/:source auth", () => {
  const ingest = route(events, "POST", "/eve/v1/events/:source");
  const sends: { address: string; options: { auth?: { authenticator?: string } } }[] = [];
  const ctx = {
    params: { source: "manual" },
    from: (address: string) => ({
      send: async (_message: string, options: { auth?: { authenticator?: string } }) => {
        sends.push({ address, options });
        return { sessionId: "ses_route", deliveryId: "d1", result: async () => ({ outcome: "handled" }) };
      },
    }),
  };
  const dryRun = route(events, "POST", "/eve/v1/events/:source/dry-run");
  const post = (headers: Record<string, string>, options: { source?: string; dry?: boolean; body?: string } = {}) => {
    const { source = "manual", dry = false, body = JSON.stringify({ id: "r-1", type: "task", text: "route test" }) } = options;
    return (dry ? dryRun : ingest)(
      new Request(`https://deputy.example/eve/v1/events/${source}${dry ? "/dry-run" : ""}`, {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body,
      }),
      { ...ctx, params: { source } },
    );
  };

  beforeEach(() => {
    sends.length = 0;
    vi.stubEnv("DEPUTY_INGEST_TOKEN_MANUAL", TOKEN);
    vi.stubEnv("DEPUTY_INGEST_TOKENS", undefined);
    vi.stubEnv("DEPUTY_OWNER_TOKEN", "o".repeat(40));
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("answers 503 when no ingest token is configured", async () => {
    vi.stubEnv("DEPUTY_INGEST_TOKEN", TOKEN); // retiring the shared token never grants manual access
    vi.stubEnv("DEPUTY_INGEST_TOKEN_MANUAL", undefined);
    const response = await post({ authorization: `Bearer ${TOKEN}` });
    expect(response.status).toBe(503);
    vi.stubEnv("DEPUTY_INGEST_TOKEN_MANUAL", "too-short");
    expect((await post({ authorization: "Bearer too-short" })).status).toBe(503);
    expect(sends).toEqual([]);
  });

  it("answers 401 for a missing or wrong token", async () => {
    const attempts: Record<string, string>[] = [{}, { authorization: `Bearer ${"x".repeat(40)}` }, { authorization: TOKEN }, { authorization: `Basic ${TOKEN}` }];
    for (const headers of attempts) {
      const response = await post(headers);
      expect(response.status).toBe(401);
      expect(response.headers.get("www-authenticate")).toBe("Bearer");
    }
    expect(sends).toEqual([]);
  });

  it("binds tokens to exact source names on ingest and dry-run, even when the body claims another source", async () => {
    const custom = "c".repeat(40);
    vi.stubEnv("DEPUTY_INGEST_TOKENS", JSON.stringify({ "custom-work": custom }));
    const headers = { authorization: `Bearer ${custom}` };
    const body = JSON.stringify({ id: "fake-manual", type: "task", source: "manual", text: "spoof" });
    for (const dry of [true, false]) {
      expect((await post(headers, { dry, body })).status).toBe(401);
      expect((await post({ authorization: `Bearer ${TOKEN}` }, { dry, source: "custom-work", body })).status).toBe(401);
      expect((await post(headers, { dry, source: "custom_work", body })).status).toBe(503);
      expect((await post(headers, { dry, source: "constructor", body })).status).toBe(503);
      const accepted = await post(headers, { dry, source: "custom-work", body });
      expect(accepted.status).toBe(dry ? 200 : 202);
      expect(await accepted.json()).toMatchObject({ trigger: null, deliver: "digest" });
    }
    expect(sends).toEqual([]);
  });

  it.each(["slack", "t3", "whatsapp", "beeper"])("reserves %s for its own connector even when an extra key was specified", async (source) => {
    const custom = "c".repeat(40);
    vi.stubEnv("DEPUTY_INGEST_TOKENS", JSON.stringify({ [source]: custom }));
    expect(() => parseIngestTokens()).toThrow("reserved");
    for (const dry of [true, false]) {
      const body = JSON.stringify({ type: source === "slack" ? "message.im" : "thread.run_settled", text: "spoof" });
      expect((await post({ authorization: `Bearer ${custom}` }, { source, dry, body })).status).toBe(503);
    }
    expect(sends).toEqual([]);
  });

  it("fails closed for malformed source maps, weak keys, manual overrides and reused credentials", async () => {
    const shared = "s".repeat(40);
    const owner = "o".repeat(40);
    for (const config of ["not-json", "null", "[]", '{"notes":false}', JSON.stringify({ manual: shared }), JSON.stringify({ notes: "short" }),
      JSON.stringify({ notes: TOKEN }), JSON.stringify({ notes: owner }), JSON.stringify({ notes: shared, other: shared })]) {
      vi.stubEnv("DEPUTY_INGEST_TOKENS", config);
      expect((await post({ authorization: `Bearer ${shared}` }, { source: "notes" })).status).toBe(503);
    }
    for (const config of [JSON.stringify({ manual: shared }), JSON.stringify({ notes: TOKEN })]) {
      vi.stubEnv("DEPUTY_INGEST_TOKENS", config);
      expect((await post({ authorization: `Bearer ${TOKEN}` })).status).toBe(503);
    }
    vi.stubEnv("DEPUTY_INGEST_TOKENS", undefined);
    vi.stubEnv("DEPUTY_INGEST_TOKEN_MANUAL", owner);
    expect((await post({ authorization: `Bearer ${owner}` })).status).toBe(503);
    expect(sends).toEqual([]);
  });

  it("previews a matching calendar event without exposing private memory", async () => {
    const calendar = "d".repeat(40);
    vi.stubEnv("DEPUTY_INGEST_TOKENS", JSON.stringify({ calendar }));
    const response = await post({ authorization: `Bearer ${calendar}` }, {
      source: "calendar",
      dry: true,
      body: JSON.stringify({ id: "cal-synthetic", type: "event.ended", subject: "Draft review", data: { calendar_id: "cal-synthetic" } }),
    });
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toMatchObject({
      trigger: "paper-meeting",
      enrichment: [{ name: "memory_lookup", status: "done" }],
      envelope: { enrichments: { memory_lookup: [] } },
    });
    expect(sends).toEqual([]);
  });

  it("rejects malformed, empty and oversized bodies before ingest", async () => {
    const headers = { authorization: `Bearer ${TOKEN}` };
    for (const body of ["", "invalid", "{}", JSON.stringify({ type: "task", data: { big: "😀".repeat(65_536) } })]) {
      const response = await post(headers, { body });
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ ok: false });
    }
    expect(sends).toEqual([]);
  });

  it("accepts the right token and starts an ingest session", async () => {
    const response = await post({ authorization: `Bearer ${TOKEN}` });
    expect(response.status).toBe(202);
    expect(await response.json()).toMatchObject({ ok: true, status: "accepted", trigger: "manual-task", sessionId: "ses_route" });
    expect(sends).toHaveLength(1);
    expect(sends[0]!.options.auth?.authenticator).toBe("deputy-ingest");
    expect((await post({ authorization: `Bearer ${TOKEN}` })).status).toBe(200); // duplicate
  });
});

describe("GET /eve/v1/t3/callback", () => {
  const callback = route(t3, "GET", "/eve/v1/t3/callback");
  const redirectUri = "https://deputy.example/eve/v1/t3/callback";
  let cookie: string;
  const get = (session = cookie) => callback(new Request(redirectUri + "?state=s&code=c", { headers: { cookie: session } }), {});
  const XSS = `<img src=x onerror="alert('x')">&`;

  beforeEach(() => {
    vi.stubEnv("PUBLIC_BASE_URL", "https://deputy.example");
    vi.stubEnv("DEPUTY_RAILWAY_CLIENT_ID", "test-client");
    vi.stubEnv("DEPUTY_OWNER_RAILWAY_USER_ID", "test-owner");
    vi.stubEnv("DEPUTY_SESSION_SECRET", "test".repeat(12));
    cookie = ownerCookie(ownerAuth()!).split(";")[0]!;
    oauth.completeMachineConnect.mockReset();
  });
  afterEach(() => vi.unstubAllEnvs());

  it("redirects unsigned callbacks before touching the one-time authorization", async () => {
    const response = await get("");
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe("/dashboard?notice=t3-auth-expired#t3");
    expect(oauth.completeMachineConnect).not.toHaveBeenCalled();
  });

  it("escapes HTML from error messages", async () => {
    oauth.completeMachineConnect.mockRejectedValue(new oauth.CallbackError(XSS));
    const response = await get();
    expect(response.status).toBe(400);
    const html = await response.text();
    expect(html).not.toContain("<img");
    expect(html).toContain("&#60;img src=x onerror=&#34;alert(&#39;x&#39;)&#34;&#62;&#38;");
  });

  it("passes the verified browser binding, escapes the title and keeps upstream diagnostics private", async () => {
    oauth.completeMachineConnect.mockResolvedValue({
      machine: { label: "desk1 " + XSS, accessLevel: "operate", expiresAt: "2027-01-16T00:00:00.000Z" },
      environmentError: "private-host-error",
    });
    const response = await get();
    expect(response.status).toBe(200);
    const ownerSession = ownerSessionBinding(new Headers({ cookie }));
    expect(ownerSession).toMatch(/^[a-f0-9]{64}$/);
    expect(oauth.completeMachineConnect).toHaveBeenCalledWith(
      new URLSearchParams("state=s&code=c"), expect.objectContaining({ ownerSession, redirectUri }),
    );
    expect(response.headers.get("content-type")).toContain("text/html");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    const html = await response.text();
    expect(html).toContain("Connected desk1 &#60;img");
    expect(html).not.toContain("<img");
    expect(html).toContain("The environment ID could not be resolved");
    expect(html).not.toContain("private-host-error");
    expect(html).not.toContain(ownerSession);
  });
});
