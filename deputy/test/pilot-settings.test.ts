import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import t3 from "../agent/channels/t3";
import { pollKey } from "../agent/lib/google/status";
import { createItem, getItem } from "../agent/lib/items";
import { savePendingState } from "../agent/lib/oauth/common";
import { PHONE_AUTH } from "../agent/lib/phone";
import * as stores from "../agent/lib/store";
import { forgetMachine, getMachine, getMachineRecord, listMachines, markNeedsReauth, saveMachine, type Machine } from "../agent/lib/t3/machines";
import googleStatus from "../agent/tools/google_status";
import itemGet from "../agent/tools/item_get";
import itemsList from "../agent/tools/items_list";
import machinesList from "../agent/tools/machines_list";
import t3Call from "../agent/tools/t3_call";
import { ownerAuth, ownerCookie, ownerSessionBinding } from "../apps/web/lib/owner";
import { fakeToolContext } from "./helpers";
import { pilotCall, pilotOwner } from "./pilot-helpers";

const origin = "https://deputy.example";
let root: string;
let store: ReturnType<typeof stores.sqliteStore>;

beforeEach(() => {
  vi.stubEnv("PUBLIC_BASE_URL", origin);
  vi.stubEnv("DEPUTY_RAILWAY_CLIENT_ID", "client");
  vi.stubEnv("DEPUTY_OWNER_RAILWAY_USER_ID", "owner");
  vi.stubEnv("DEPUTY_SESSION_SECRET", "test".repeat(12));
  vi.stubEnv("DEPUTY_T3_SOCKET", undefined);
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("Unexpected request")));
  root = mkdtempSync(join(tmpdir(), "deputy-settings-"));
  store = stores.sqliteStore(root);
  vi.spyOn(stores, "getStore").mockReturnValue(store);
});
afterEach(() => {
  store.close();
  rmSync(root, { recursive: true, force: true });
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

function chats() {
  const web = pilotCall("tool", {});
  const owner = pilotOwner();
  const phone = { ...owner, authenticator: PHONE_AUTH, attributes: { ...owner.attributes, deputyPhone: "device" } };
  return [
    web, { ...web, session: { ...web.session, auth: { initiator: owner, current: phone } }, approval: { responder: owner } },
    { ...web, session: { ...web.session, auth: { initiator: phone, current: owner } }, approval: { responder: phone } },
    fakeToolContext("owner", "tool"), fakeToolContext("ingest", "tool"), fakeToolContext("schedule", "tool"),
  ];
}

type Tool = { execute(data: unknown, ctx: unknown): Promise<unknown> };
const run = (tool: unknown, ctx: unknown, data: unknown = {}) => (tool as Tool).execute(data, ctx);

describe("dashboard-only connector settings", () => {
  it("ships no connector mutations to Eve and denies generic T3 aliases even with a legacy responder", async () => {
    const files = readdirSync(new URL("../agent/tools/", import.meta.url));
    const approval = (t3Call as unknown as { approval: { request(ctx: unknown): unknown } }).approval;
    for (const tool of ["machine_connect", "machine_forget", "google_connect", "google_disconnect"]) {
      expect(files).not.toContain(tool + ".ts");
      const input = { machine: "desk", tool, args: { label: "desk", message: "approve" } };
      for (const ctx of chats()) {
        expect(await approval.request({ ...ctx, toolInput: input })).toMatchObject({ type: "denied" });
        await expect(run(t3Call, ctx, input)).rejects.toMatchObject({ code: "unsupported" });
      }
    }
    expect(await store.list("")).toEqual([]);
    expect(fetch).not.toHaveBeenCalled();
  });

  it("shows status without exposing manual endpoints, raw host errors, credentials or legacy health links", async () => {
    await saveMachine(store, {
      label: "desk", mcpUrl: "https://prod-0123456789abcdef.t3coderelay.com/mcp", tokenEnc: "private-token",
      status: "needs_reauth", accessLevel: "operate", scope: "orchestration:operate", lastError: "private-error",
      connectedAt: "2026-01-01", expiresAt: "2099-01-01",
    });
    await store.put("google/connection", {
      status: "active", services: ["calendar"], id: "private-grant", accessEnc: "private-access",
      refreshEnc: "private-refresh", account: "private-subject",
    });
    vi.stubEnv("DEPUTY_GMAIL_LABEL", "private-label");
    await store.put(pollKey("calendar", "private-subject"), { error: "private-poll-error" });
    const id = "itm_machine_desk_abcdef1234";
    await createItem(store, {
      id, title: "Renew access", status: "waiting_owner", trigger: "machine-health", notify: "silent",
      eventIds: [], note: "Open https://example.net/authorize?state=private-state",
    });
    for (const ctx of chats()) {
      const machines = await run(machinesList, ctx);
      const google = await run(googleStatus, ctx);
      expect(machines).toMatchObject({ machines: [{ label: "desk", status: "needs_reauth" }] });
      expect(google).toMatchObject({ status: "active", services: ["calendar"], calendar: { hasError: true } });
      const views = [await run(itemGet, ctx, { id, includePrompt: true }), await run(itemsList, ctx)];
      for (const view of views) expect(JSON.stringify(view)).toContain("/dashboard#t3");
      expect(JSON.stringify([machines, google, views])).not.toMatch(/private-|t3coderelay|\/authorize/);
    }
    expect((await getItem(store, id))?.history[0]?.note).toContain("private-state");
    expect((await getMachine(store, "desk"))?.tokenEnc).toBe("private-token");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("requires the same signed browser on manual MCP callbacks and rejects old unbound links", async () => {
    const route = (t3 as unknown as { routes: { handler(request: Request): Promise<Response> }[] }).routes[0]!;
    const cookie = ownerCookie(ownerAuth()!).split(";")[0]!;
    const ownerSession = ownerSessionBinding(new Headers({ cookie }));
    const pending = { previousVersion: null, label: "desk", expiresAt: "2099-01-01" };
    await savePendingState(store, "oauth-states", "legacy", pending, 60);
    await savePendingState(store, "oauth-states", "browser", { ...pending, ownerSession }, 60);
    const callback = (state: string, headers: HeadersInit) => route.handler(new Request(
      origin + "/eve/v1/t3/callback?error=access_denied&state=" + state, { headers },
    ));
    for (const authorization of ["Bearer phone", "Bearer service", ""]) {
      const rejected = await callback("browser", { authorization });
      expect(rejected.headers.get("location")).toBe("/dashboard?notice=t3-auth-expired#t3");
    }
    expect(await (await callback("legacy", { cookie })).text()).toContain("Start again from the dashboard");
    const other = ownerCookie(ownerAuth()!).split(";")[0]!;
    expect(await (await callback("browser", { cookie: other })).text()).toContain("Start again from the dashboard");
    expect(await (await callback("browser", { cookie })).text()).toContain("access_denied");
    expect(await (await callback("browser", { cookie })).text()).toContain("already used");
    expect(fetch).not.toHaveBeenCalled();
  });

  it("conditionally removes only the chosen SQLite grant, allowing a new connection under the same label", async () => {
    const machine: Machine = {
      label: "desk", mcpUrl: "https://prod-0123456789abcdef.t3coderelay.com/mcp", tokenEnc: "private-token",
      status: "active", accessLevel: "operate", scope: "orchestration:operate",
      connectedAt: "2026-01-01", expiresAt: "2099-01-01",
    };
    await saveMachine(store, machine);
    const first = (await getMachineRecord(store, machine.label))!;
    const next = { ...machine, tokenEnc: "private-renewal" };
    await saveMachine(store, next);
    expect(await forgetMachine(store, machine.label, first.version)).toBe(false);
    const current = (await getMachineRecord(store, machine.label))!;
    expect(current.value).toEqual(next);
    expect(await forgetMachine(store, machine.label, current.version)).toBe(true);
    expect(await getMachine(store, machine.label)).toBeNull();
    await markNeedsReauth(store, machine.label, "late failure");
    expect(await listMachines(store)).toEqual([]);
    const marker = (await store.get("machines/desk"))?.value;
    expect(marker).toEqual({ status: "forgotten", generation: expect.any(String) });
    expect(JSON.stringify(marker)).not.toMatch(/private-|t3coderelay/);
    await saveMachine(store, machine);
    expect(await getMachine(store, machine.label)).toEqual(machine);
  });
});
