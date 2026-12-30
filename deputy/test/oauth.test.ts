import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { beforeAll, describe, expect, it } from "vitest";

import { forgetMachine, getMachine, getMachineRecord, MachineUrlChangeError, openToken, saveMachine, type Machine } from "../agent/lib/t3/machines";
import { assertMcpUrl, CallbackError, completeMachineConnect, sameOriginFetch, startMachineConnect } from "../agent/lib/t3/oauth";
import { tempStore } from "./helpers";

const DEFAULT_HOST = "https://prod-0123456789abcdef.t3coderelay.com";
const HOST = DEFAULT_HOST;
const MCP_URL = `${HOST}/mcp`;
const REDIRECT = "https://deputy.example.com/eve/v1/t3/callback";

beforeAll(() => {
  process.env.DEPUTY_ENCRYPTION_KEY = randomBytes(32).toString("base64");
});

/** A fake T3 MCP OAuth server, shaped like the real discovery documents. */
function fakeT3(options: { tokenError?: string; host?: string; metadata?: Record<string, unknown>; authorizationServer?: string } = {}) {
  const HOST = options.host ?? DEFAULT_HOST;
  const MCP_URL = `${HOST}/mcp`;
  const calls: { method: string; url: string; body?: string; redirect?: RequestRedirect }[] = [];
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    const body = typeof init?.body === "string" ? init.body : init?.body?.toString();
    calls.push({ method: init?.method ?? "GET", url: url.toString(), ...(body ? { body } : {}), ...(init?.redirect ? { redirect: init.redirect } : {}) });
    const json = (value: unknown, status = 200) =>
      new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
    switch (url.pathname) {
      case "/.well-known/oauth-protected-resource/mcp":
        return json({ resource: MCP_URL, authorization_servers: [options.authorizationServer ?? HOST], scopes_supported: ["orchestration:read", "orchestration:operate"] });
      case "/.well-known/oauth-authorization-server":
        return json({
          issuer: HOST,
          authorization_endpoint: `${HOST}/oauth/mcp/authorize`,
          token_endpoint: `${HOST}/oauth/mcp/token`,
          registration_endpoint: `${HOST}/oauth/mcp/register`,
          revocation_endpoint: `${HOST}/oauth/mcp/revoke`,
          response_types_supported: ["code"],
          grant_types_supported: ["authorization_code"],
          code_challenge_methods_supported: ["S256"],
          token_endpoint_auth_methods_supported: ["none"],
          ...options.metadata,
        });
      case "/oauth/mcp/register":
        return json({ client_id: "client-123", client_name: "deputy", redirect_uris: [REDIRECT], grant_types: ["authorization_code"], response_types: ["code"], token_endpoint_auth_method: "none" }, 201);
      case "/oauth/mcp/token":
        if (options.tokenError) return json({ error: options.tokenError, error_description: "nope" }, 401);
        return json({ access_token: "secret-token-value", token_type: "Bearer", expires_in: 2_592_000, scope: "orchestration:read orchestration:operate" });
      default:
        return json({ error: "not_found" }, 404);
    }
  }) as typeof fetch;
  return { calls, fetchFn };
}

describe("startMachineConnect", () => {
  it("builds a PKCE S256 authorize URL with state, resource and the callback redirect", async () => {
    const store = tempStore();
    const t3 = fakeT3();
    const { authorizeUrl, expiresAt } = await startMachineConnect({ mcpUrl: MCP_URL, label: "desk1" }, { store, redirectUri: REDIRECT, fetchFn: t3.fetchFn });
    const url = new URL(authorizeUrl);
    expect(`${url.origin}${url.pathname}`).toBe(`${HOST}/oauth/mcp/authorize`);
    expect(url.searchParams.get("response_type")).toBe("code");
    expect(url.searchParams.get("client_id")).toBe("client-123");
    expect(url.searchParams.get("redirect_uri")).toBe(REDIRECT);
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("resource")).toBe(MCP_URL);
    const state = url.searchParams.get("state")!;
    expect(state.length).toBeGreaterThanOrEqual(43);
    expect(Date.parse(expiresAt) - Date.now()).toBeGreaterThan(9 * 60_000);

    // The stored verifier hashes to the challenge in the URL.
    const [stateKey] = await store.list("oauth-states/");
    const pending = (await store.get<{ codeVerifier: string; label: string }>(stateKey!))!.value;
    const challenge = createHash("sha256").update(pending.codeVerifier).digest("base64url");
    expect(url.searchParams.get("code_challenge")).toBe(challenge);
    expect(pending.label).toBe("desk1");

    const registration = t3.calls.find((call) => call.url.endsWith("/oauth/mcp/register"));
    expect(JSON.parse(registration!.body!)).toMatchObject({ redirect_uris: [REDIRECT], token_endpoint_auth_method: "none" });
  });

  it("registers once per authorization server and reuses the client", async () => {
    const store = tempStore();
    const t3 = fakeT3();
    await startMachineConnect({ mcpUrl: MCP_URL, label: "desk1" }, { store, redirectUri: REDIRECT, fetchFn: t3.fetchFn });
    await startMachineConnect({ mcpUrl: MCP_URL, label: "desk1" }, { store, redirectUri: REDIRECT, fetchFn: t3.fetchFn });
    expect(t3.calls.filter((call) => call.url.endsWith("/register"))).toHaveLength(1);
  });

  it("rejects non-https and non-/mcp URLs and bad labels", async () => {
    const deps = { store: tempStore(), redirectUri: REDIRECT, fetchFn: fakeT3().fetchFn };
    await expect(startMachineConnect({ mcpUrl: "http://10.0.0.2:3773/mcp", label: "x" }, deps)).rejects.toThrow("https");
    await expect(startMachineConnect({ mcpUrl: `${HOST}/`, label: "x" }, deps)).rejects.toThrow("/mcp");
    await expect(startMachineConnect({ mcpUrl: MCP_URL, label: "Bad Label" }, deps)).rejects.toThrow("label");
  });
});

describe("completeMachineConnect", () => {
  async function begin() {
    const store = tempStore();
    const t3 = fakeT3();
    const { authorizeUrl } = await startMachineConnect({ mcpUrl: MCP_URL, label: "desk1" }, { store, redirectUri: REDIRECT, fetchFn: t3.fetchFn });
    const state = new URL(authorizeUrl).searchParams.get("state")!;
    const deps = { store, redirectUri: REDIRECT, fetchFn: t3.fetchFn, resolveEnvironmentId: async () => "env-desk1" };
    return { store, t3, state, deps };
  }

  it("exchanges the code once and stores the sealed token", async () => {
    const { store, t3, state, deps } = await begin();
    const params = new URLSearchParams({ code: "auth-code", state, iss: HOST });
    const { machine } = await completeMachineConnect(params, deps);
    expect(machine).toMatchObject({ label: "desk1", environmentId: "env-desk1", accessLevel: "operate", status: "active" });
    expect(machine.tokenEnc).not.toContain("secret-token-value");
    const stored = await getMachine(store, "desk1");
    expect(openToken(stored!)).toBe("secret-token-value");
    expect(Date.parse(stored!.expiresAt) - Date.now()).toBeGreaterThan(29 * 86_400_000);

    const token = new URLSearchParams(t3.calls.find((call) => call.url.endsWith("/token"))!.body!);
    expect(token.get("grant_type")).toBe("authorization_code");
    expect(token.get("code")).toBe("auth-code");
    expect(token.get("redirect_uri")).toBe(REDIRECT);
    expect(token.get("client_id")).toBe("client-123");
    expect(token.get("code_verifier")).toBeTruthy();
    expect(token.get("resource")).toBe(MCP_URL);

    await expect(completeMachineConnect(params, deps)).rejects.toBeInstanceOf(CallbackError);
  });

  it("rejects unknown state, denial, issuer mismatch and expired state", async () => {
    const { state, deps } = await begin();
    await expect(completeMachineConnect(new URLSearchParams({ code: "c", state: "forged" }), deps)).rejects.toThrow("unknown, expired or already used");
    await expect(completeMachineConnect(new URLSearchParams({ error: "access_denied", state }), deps)).rejects.toThrow("access_denied");

    const second = await begin();
    await expect(completeMachineConnect(new URLSearchParams({ code: "c", state: second.state, iss: "https://evil.example" }), second.deps)).rejects.toThrow("Issuer mismatch");

    const third = await begin();
    const later = { ...third.deps, now: () => new Date(Date.now() + 11 * 60_000) };
    await expect(completeMachineConnect(new URLSearchParams({ code: "c", state: third.state }), later)).rejects.toThrow("expired");
  });

  it("lets exactly one of two concurrent callbacks with the same state through", async () => {
    const { state, deps } = await begin();
    const params = new URLSearchParams({ code: "auth-code", state, iss: HOST });
    const outcomes = await Promise.allSettled([completeMachineConnect(params, deps), completeMachineConnect(params, deps)]);
    expect(outcomes.filter((o) => o.status === "fulfilled")).toHaveLength(1);
    const rejected = outcomes.find((o) => o.status === "rejected") as PromiseRejectedResult;
    expect(rejected.reason).toBeInstanceOf(CallbackError);
  });

  it("forgets a cached client registration that T3 rejects as invalid_client", async () => {
    const store = tempStore();
    const bad = fakeT3({ tokenError: "invalid_client" });
    const { authorizeUrl } = await startMachineConnect({ mcpUrl: MCP_URL, label: "desk1" }, { store, redirectUri: REDIRECT, fetchFn: bad.fetchFn });
    expect(await store.list("oauth-clients/")).toHaveLength(1);
    const state = new URL(authorizeUrl).searchParams.get("state")!;
    const deps = { store, redirectUri: REDIRECT, fetchFn: bad.fetchFn, resolveEnvironmentId: async () => "env" };
    await expect(completeMachineConnect(new URLSearchParams({ code: "c", state }), deps)).rejects.toThrow("client registration");
    expect(await store.list("oauth-clients/")).toEqual([]);
  });
});

describe("MCP URL and origin checks", () => {
  const ok = (url: string, env: NodeJS.ProcessEnv = { VERCEL_ENV: "production" }) => assertMcpUrl(url, env).toString();

  it("accepts only T3 Connect prod relay endpoints in production", () => {
    expect(ok(MCP_URL)).toBe(MCP_URL);
    for (const bad of [
      "http://prod-0123456789abcdef.t3coderelay.com/mcp",
      "https://prod-0123456789abcde.t3coderelay.com/mcp",
      "https://prod-0123456789abcdeg.t3coderelay.com/mcp",
      "https://nightly-0123456789abcdef.t3coderelay.com/mcp",
      "https://prod-0123456789abcdef.t3coderelay.com.evil.example/mcp",
      "https://evil.example/prod-0123456789abcdef.t3coderelay.com/mcp",
      "https://prod-0123456789abcdef.t3coderelay.com:8443/mcp",
      "https://user:pw@prod-0123456789abcdef.t3coderelay.com/mcp",
      "https://prod-0123456789abcdef.t3coderelay.com/mcp?x=1",
      "https://prod-0123456789abcdef.t3coderelay.com/other/mcp",
      "https://169.254.169.254/mcp",
      "http://localhost:3773/mcp",
      "http://127.0.0.1:3773/mcp",
    ]) {
      expect(() => ok(bad), bad).toThrow();
    }
  });

  it("allows loopback only during explicit local development and tests", () => {
    expect(ok("http://localhost:3773/mcp", { EVE_DEV: "1" })).toBe("http://localhost:3773/mcp");
    expect(ok("http://127.0.0.1:3773/mcp", { NODE_ENV: "development" })).toBe("http://127.0.0.1:3773/mcp");
    for (const env of [{}, { VERCEL_ENV: "preview" }, { NODE_ENV: "production" }, { EVE_DEV: "1", RAILWAY_PROJECT_ID: "project" },
      { NODE_ENV: "development", RAILWAY_ENVIRONMENT: "production" }, { RAILWAY_SERVICE_ID: "service" }]) {
      expect(() => ok("http://localhost:3773/mcp", env)).toThrow("prod-<16 hex>");
    }
    expect(() => ok("http://10.0.0.2:3773/mcp", { NODE_ENV: "development" })).toThrow("https");
  });

  it("refuses an authorization server, issuer or endpoint on another origin", async () => {
    const evil = "https://evil.example";
    const cases = [
      { authorizationServer: evil },
      { metadata: { issuer: evil } },
      { metadata: { token_endpoint: `${evil}/token` } },
      { metadata: { authorization_endpoint: `${evil}/authorize` } },
      { metadata: { registration_endpoint: `${evil}/register` } },
    ];
    for (const options of cases) {
      const t3 = fakeT3(options);
      const store = tempStore();
      await expect(startMachineConnect({ mcpUrl: MCP_URL, label: "desk1" }, { store, redirectUri: REDIRECT, fetchFn: t3.fetchFn }), JSON.stringify(options)).rejects.toThrow();
      expect(t3.calls.some((call) => call.url.startsWith(evil)), JSON.stringify(options)).toBe(false);
      expect(await store.list("oauth-states/")).toEqual([]);
    }
  });
});

describe("label URL replacement", () => {
  const OTHER = "https://prod-fedcba9876543210.t3coderelay.com";
  const existing: Machine = {
    label: "desk1",
    mcpUrl: MCP_URL,
    tokenEnc: "v1.x.y.z",
    expiresAt: "2027-01-01T00:00:00.000Z",
    scope: "orchestration:read",
    accessLevel: "read-only",
    status: "active",
    connectedAt: "2026-12-01T00:00:00.000Z",
  };

  it("refuses to point an existing label at another URL without replace", async () => {
    const store = tempStore();
    await saveMachine(store, existing);
    const t3 = fakeT3({ host: OTHER });
    await expect(startMachineConnect({ mcpUrl: `${OTHER}/mcp`, label: "desk1" }, { store, redirectUri: REDIRECT, fetchFn: t3.fetchFn })).rejects.toThrow("replace");
    expect(t3.calls).toEqual([]);
    await expect(saveMachine(store, { ...existing, mcpUrl: `${OTHER}/mcp` })).rejects.toBeInstanceOf(MachineUrlChangeError);
    // Re-approving the same URL is fine.
    await saveMachine(store, { ...existing, scope: "orchestration:read orchestration:operate" });
  });

  it("replaces the URL when the owner passed replace: true", async () => {
    const store = tempStore();
    await saveMachine(store, existing);
    const t3 = fakeT3({ host: OTHER });
    const { authorizeUrl } = await startMachineConnect({ mcpUrl: `${OTHER}/mcp`, label: "desk1", replace: true }, { store, redirectUri: REDIRECT, fetchFn: t3.fetchFn });
    const state = new URL(authorizeUrl).searchParams.get("state")!;
    const deps = { store, redirectUri: REDIRECT, fetchFn: t3.fetchFn, resolveEnvironmentId: async () => "env-new" };
    const { machine } = await completeMachineConnect(new URLSearchParams({ code: "c", state, iss: OTHER }), deps);
    expect(machine.mcpUrl).toBe(`${OTHER}/mcp`);
    expect((await getMachine(store, "desk1"))?.mcpUrl).toBe(`${OTHER}/mcp`);
  });

  it("requires the initiating browser and rejects a renewal after a manual grant is forgotten", async () => {
    const store = tempStore();
    await saveMachine(store, existing);
    const t3 = fakeT3();
    const deps = { store, redirectUri: REDIRECT, fetchFn: t3.fetchFn, ownerSession: "owner", resolveEnvironmentId: async () => "env" };
    const { authorizeUrl } = await startMachineConnect({ mcpUrl: MCP_URL, label: "desk1" }, deps);
    const state = new URL(authorizeUrl).searchParams.get("state")!;
    const params = new URLSearchParams({ code: "c", state, iss: HOST });
    const before = t3.calls.length;
    for (const ownerSession of [undefined, "another-browser"]) {
      await expect(completeMachineConnect(params, { ...deps, ownerSession })).rejects.toThrow("browser");
    }
    await forgetMachine(store, existing.label);
    await expect(completeMachineConnect(params, deps)).rejects.toThrow("changed");
    expect(t3.calls).toHaveLength(before);
    expect(await getMachine(store, existing.label)).toBeNull();
  });

  it("cannot resurrect a grant forgotten while the token exchange is in flight", async () => {
    const store = tempStore();
    await saveMachine(store, existing);
    const t3 = fakeT3();
    const deps = { store, redirectUri: REDIRECT, fetchFn: t3.fetchFn, ownerSession: "owner" };
    const { authorizeUrl } = await startMachineConnect({ mcpUrl: MCP_URL, label: "desk1" }, deps);
    const state = new URL(authorizeUrl).searchParams.get("state")!;
    await expect(completeMachineConnect(new URLSearchParams({ code: "c", state, iss: HOST }), {
      ...deps, resolveEnvironmentId: async () => {
        await forgetMachine(store, existing.label);
        return "env";
      },
    })).rejects.toThrow("changed");
    expect(await getMachine(store, existing.label)).toBeNull();
  });

  it.each(["before", "during"])("blocks a stale initial callback when another grant is forgotten %s its exchange", async (when) => {
    const store = tempStore();
    const t3 = fakeT3();
    const deps = { store, redirectUri: REDIRECT, fetchFn: t3.fetchFn, ownerSession: "owner", resolveEnvironmentId: async () => "env" };
    async function begin() {
      const { authorizeUrl } = await startMachineConnect({ mcpUrl: MCP_URL, label: existing.label }, deps);
      return new URLSearchParams({ code: "c", state: new URL(authorizeUrl).searchParams.get("state")!, iss: HOST });
    }
    const first = await begin();
    const second = await begin();
    async function connectAndForget() {
      await completeMachineConnect(first, deps);
      expect(await forgetMachine(store, existing.label)).toBe(true);
    }
    if (when === "before") await connectAndForget();
    await expect(completeMachineConnect(second, {
      ...deps, resolveEnvironmentId: async () => {
        if (when === "during") await connectAndForget();
        return "env";
      },
    })).rejects.toThrow("changed");
    expect(await getMachine(store, existing.label)).toBeNull();
    await completeMachineConnect(await begin(), deps);
    expect((await getMachine(store, existing.label))?.mcpUrl).toBe(MCP_URL);
  });

  it("refuses a stale renew or replace submission even if the machine changes before discovery", async () => {
    const store = tempStore();
    await saveMachine(store, existing);
    const previousVersion = (await getMachineRecord(store, existing.label))!.version;
    await forgetMachine(store, existing.label);
    const t3 = fakeT3();
    for (const replace of [false, true]) {
      await expect(startMachineConnect({ mcpUrl: MCP_URL, label: existing.label, replace, previousVersion }, {
        store, redirectUri: REDIRECT, fetchFn: t3.fetchFn,
      })).rejects.toThrow("changed");
    }
    expect(t3.calls).toEqual([]);
    expect(await store.list("oauth-states/")).toEqual([]);
  });

  it("refuses at the callback when the label moved after the link was made", async () => {
    const store = tempStore();
    const t3 = fakeT3({ host: OTHER });
    const { authorizeUrl } = await startMachineConnect({ mcpUrl: `${OTHER}/mcp`, label: "desk1" }, { store, redirectUri: REDIRECT, fetchFn: t3.fetchFn });
    await saveMachine(store, existing); // connected to MCP_URL meanwhile
    const state = new URL(authorizeUrl).searchParams.get("state")!;
    const deps = { store, redirectUri: REDIRECT, fetchFn: t3.fetchFn, resolveEnvironmentId: async () => "env" };
    await expect(completeMachineConnect(new URLSearchParams({ code: "c", state, iss: OTHER }), deps)).rejects.toBeInstanceOf(CallbackError);
    expect((await getMachine(store, "desk1"))?.mcpUrl).toBe(MCP_URL);
  });
});

describe("same-origin fetch", () => {
  it("sends every discovery, registration and token request with redirect: error", async () => {
    const t3 = fakeT3();
    const store = tempStore();
    const { authorizeUrl } = await startMachineConnect({ mcpUrl: MCP_URL, label: "desk1" }, { store, fetchFn: t3.fetchFn, redirectUri: REDIRECT });
    const state = new URL(authorizeUrl).searchParams.get("state")!;
    await completeMachineConnect(new URLSearchParams({ code: "the-code", state, iss: HOST }), {
      store,
      fetchFn: t3.fetchFn,
      redirectUri: REDIRECT,
      resolveEnvironmentId: async () => "env-desk1",
    });
    expect(t3.calls.length).toBeGreaterThanOrEqual(4);
    expect(t3.calls.every((call) => call.redirect === "error")).toBe(true);
  });

  it("refuses a same-origin endpoint that redirects to another host (real fetch)", async () => {
    const listen = async (handler: Parameters<typeof createServer>[1]) => {
      const server = createServer(handler);
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      return { server, origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
    };
    let elsewhereHits = 0;
    const elsewhere = await listen((_request, response) => {
      elsewhereHits++;
      response.writeHead(200, { "content-type": "application/json" }).end('{"access_token":"stolen"}');
    });
    const relay = await listen((request, response) => {
      if (request.url === "/ok") return response.writeHead(200, { "content-type": "text/plain" }).end("ok");
      response.writeHead(307, { location: `${elsewhere.origin}/token` }).end();
    });
    try {
      const guarded = sameOriginFetch(relay.origin);
      expect(await (await guarded(`${relay.origin}/ok`)).text()).toBe("ok");
      // A plain fetch would follow the 307 to the other host; the guarded one refuses, even if asked to follow.
      await expect(guarded(`${relay.origin}/token`, { method: "POST", body: "code=x", redirect: "follow" })).rejects.toThrow();
      await expect(guarded(`${elsewhere.origin}/token`)).rejects.toThrow("Refusing to fetch");
      expect(elsewhereHits).toBe(0);
    } finally {
      await new Promise((resolve) => relay.server.close(resolve));
      await new Promise((resolve) => elsewhere.server.close(resolve));
    }
  });
});
