/**
 * Live test against a real T3 Code machine. Skipped unless DEPUTY_T3_TOKEN_FILE points to a
 * JSON file `{ "mcpUrl": "...", "access_token": "...", "expires_in": 2592000, "scope": "..." }`
 * (e.g. from the headless pairing-code flow, see README). Read-only: lists threads and links.
 */
import { mkdtempSync, readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { fakeToolContext } from "./helpers";

const tokenFile = process.env.DEPUTY_T3_TOKEN_FILE;

describe.skipIf(!tokenFile)("T3 adapter against a live machine", () => {
  const setup = async () => {
    process.env.DEPUTY_ENCRYPTION_KEY ??= randomBytes(32).toString("base64");
    process.env.DEPUTY_STORE = "file";
    process.env.DEPUTY_STORE_DIR = mkdtempSync(join(tmpdir(), "deputy-live-"));
    const credentials = JSON.parse(readFileSync(tokenFile!, "utf8")) as { mcpUrl: string; access_token: string; expires_in: number; scope: string };
    const { getStore } = await import("../agent/lib/store");
    const { saveMachine, sealToken, accessLevelFromScope } = await import("../agent/lib/t3/machines");
    const { resolveEnvironmentId } = await import("../agent/lib/t3/client");
    const environmentId = await resolveEnvironmentId(credentials.mcpUrl, credentials.access_token);
    const now = new Date();
    await saveMachine(getStore(), {
      label: "live",
      mcpUrl: credentials.mcpUrl,
      environmentId,
      tokenEnc: sealToken("live", credentials.access_token),
      expiresAt: new Date(now.getTime() + credentials.expires_in * 1000).toISOString(),
      scope: credentials.scope,
      accessLevel: accessLevelFromScope(credentials.scope),
      status: "active",
      connectedAt: now.toISOString(),
    });
    return { credentials, environmentId, store: getStore() };
  };

  it("resolves the environment, lists links and threads, and flags a rejected token", async () => {
    const { environmentId, store, credentials } = await setup();
    expect(environmentId).toMatch(/^[0-9a-f-]{36}$/);

    const machinesList = (await import("../agent/tools/machines_list")).default;
    const t3Call = (await import("../agent/tools/t3_call")).default;
    const threadsList = (await import("../agent/tools/threads_list")).default;
    const t3Tools = (await import("../agent/tools/t3_tools")).default;
    const ctx = fakeToolContext("schedule", "read");

    const machines = await machinesList.execute!({}, ctx);
    console.log("machines_list", JSON.stringify(machines));

    const links = (await t3Call.execute!({ machine: "live", tool: "t3_environment_links", args: {} }, ctx)) as { isError: boolean; result: { environmentId: string; links: unknown[] } };
    console.log("t3_environment_links", JSON.stringify(links));
    expect(links.isError).toBe(false);
    expect(links.result.environmentId).toBe(environmentId);

    const threads = (await threadsList.execute!({ machine: "live", limit: 3 }, ctx)) as { total: number; threads: Record<string, unknown>[] };
    console.log("threads_list", JSON.stringify(threads));
    expect(threads.threads.length).toBeGreaterThan(0);
    expect(Object.keys(threads.threads[0]!)).toContain("threadId");

    const threadRead = (await import("../agent/tools/thread_read")).default;
    const first = threads.threads[0]!.threadId as string;
    const read = (await threadRead.execute!({ machine: "live", threadId: first, limit: 2 }, ctx)) as unknown as { thread: { threadId: string }; items: unknown[] };
    console.log("thread_read", JSON.stringify(read).slice(0, 600));
    expect(read.thread.threadId).toBe(first);

    const tools = (await t3Tools.execute!({ machine: "live" }, ctx)) as { tools: { name: string }[] };
    const names = tools.tools.map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(["t3_thread_read", "t3_thread_wait", "t3_thread_list"]));
    expect(names).not.toContain("t3_thread_launch");
    console.log("t3_tools count", tools.tools.length);

    // A rejected token marks the machine needs_reauth.
    const { saveMachine, sealToken, getMachine } = await import("../agent/lib/t3/machines");
    const live = (await getMachine(store, "live"))!;
    await saveMachine(store, { ...live, label: "revoked", tokenEnc: sealToken("revoked", "not-a-real-token") });
    await expect(t3Call.execute!({ machine: "revoked", tool: "t3_environment_links", args: {} }, ctx)).rejects.toThrow("rejected the token");
    const revoked = await getMachine(store, "revoked");
    console.log("revoked machine", JSON.stringify({ status: revoked?.status, lastError: revoked?.lastError }));
    expect(revoked?.status).toBe("needs_reauth");
    expect(credentials.mcpUrl).toMatch(/\/mcp$/);
  }, 60_000);
});

/**
 * The real OAuth flow through the adapter, approved headlessly with a one-time pairing code
 * (`t3 auth pairing create --scope orchestration:read --ttl 5m --json` on the host) instead of the
 * hosted approval page. Skipped unless DEPUTY_T3_PAIRING_CODE and DEPUTY_T3_MCP_URL are set.
 */
const pairingCode = process.env.DEPUTY_T3_PAIRING_CODE;
const pairingMcpUrl = process.env.DEPUTY_T3_MCP_URL;

describe.skipIf(!pairingCode || !pairingMcpUrl)("T3 OAuth against a live machine", () => {
  it("connects through discovery, registration, PKCE and the token exchange", async () => {
    process.env.DEPUTY_ENCRYPTION_KEY ??= randomBytes(32).toString("base64");
    const { fileStore } = await import("../agent/lib/store");
    const { startMachineConnect, completeMachineConnect } = await import("../agent/lib/t3/oauth");
    const { resolveEnvironmentId } = await import("../agent/lib/t3/client");
    const { openToken } = await import("../agent/lib/t3/machines");
    const store = fileStore(mkdtempSync(join(tmpdir(), "deputy-oauth-")));
    const redirectUri = "http://127.0.0.1/eve/v1/t3/callback";

    const { authorizeUrl } = await startMachineConnect({ mcpUrl: pairingMcpUrl!, label: "paired" }, { store, redirectUri });
    const url = new URL(authorizeUrl);
    console.log("authorize URL params", JSON.stringify([...url.searchParams.keys()]));
    // What the approval page posts after the owner chooses: here, a pairing code instead of a sign-in.
    const decision = await fetch(new URL("/oauth/mcp/decision", url.origin), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        authorization: Object.fromEntries(url.searchParams),
        decision: { _tag: "pairing-code", access: "read-only", code: pairingCode },
      }),
    });
    const { redirectTo } = (await decision.json()) as { redirectTo: string };
    const callback = new URL(redirectTo);
    expect(callback.origin + callback.pathname).toBe(redirectUri);

    const { machine } = await completeMachineConnect(callback.searchParams, { store, redirectUri, resolveEnvironmentId });
    console.log("connected", JSON.stringify({ label: machine.label, environmentId: machine.environmentId, accessLevel: machine.accessLevel, scope: machine.scope, expiresAt: machine.expiresAt }));
    expect(machine.accessLevel).toBe("read-only");
    expect(machine.environmentId).toMatch(/^[0-9a-f-]{36}$/);
    expect(openToken(machine).length).toBeGreaterThan(20);
    await expect(completeMachineConnect(callback.searchParams, { store, redirectUri, resolveEnvironmentId })).rejects.toThrow("already used");

    // Clean up: revoke the test sign-in (RFC 7009).
    const revoke = await fetch(new URL("/oauth/mcp/revoke", url.origin), {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token: openToken(machine) }),
    });
    expect(revoke.status).toBe(200);
  }, 60_000);
});
