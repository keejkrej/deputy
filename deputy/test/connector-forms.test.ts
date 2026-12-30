import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import * as google from "../agent/lib/google/oauth";
import * as stores from "../agent/lib/store";
import { getMachine, getMachineRecord, saveMachine, type Machine } from "../agent/lib/t3/machines";
import * as t3 from "../agent/lib/t3/oauth";
import { connectGoogle, connectT3, connectorNotice } from "../apps/web/lib/connector-forms";
import { loadDashboard } from "../apps/web/lib/dashboard";
import { ownerAuth, ownerCookie, ownerSessionBinding } from "../apps/web/lib/owner";
import { tempStore } from "./helpers";

const host = "https://deputy.example";
const relay = "https://prod-0123456789abcdef.t3coderelay.com";
const mcpUrl = relay + "/mcp";
const newRelay = "https://prod-1123456789abcdef.t3coderelay.com";
const label = "mac-mini";
let store: stores.Store;
let cookie: string;

beforeEach(() => {
  vi.stubEnv("PUBLIC_BASE_URL", host);
  vi.stubEnv("DEPUTY_RAILWAY_CLIENT_ID", "client");
  vi.stubEnv("DEPUTY_OWNER_RAILWAY_USER_ID", "owner");
  vi.stubEnv("DEPUTY_SESSION_SECRET", randomBytes(32).toString("base64url"));
  vi.stubEnv("DEPUTY_ENCRYPTION_KEY", randomBytes(32).toString("base64"));
  vi.stubEnv("GOOGLE_CLIENT_ID", "test-client");
  vi.stubEnv("GOOGLE_CLIENT_SECRET", "test-only-private");
  vi.stubGlobal("fetch", () => { throw new Error("Unexpected network request"); });
  cookie = ownerCookie(ownerAuth()!).split(";")[0];
  store = tempStore();
  vi.spyOn(stores, "getStore").mockReturnValue(store);
  vi.spyOn(t3, "startMachineConnect").mockImplementation(async ({ mcpUrl }) => ({
    authorizeUrl: new URL("/oauth/authorize?state=opaque", mcpUrl).href, expiresAt: new Date().toISOString(),
  }));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

function form(body: Record<string, string>, headers: Record<string, string> = {}) {
  return new Request(host + "/api/connectors/test", {
    method: "POST", body: new URLSearchParams(body), headers: { cookie, origin: host, ...headers },
  });
}

describe("dashboard connection forms", () => {
  it.each([connectGoogle, connectT3])("requires POST, the signed-in owner, trusted origin and a small native form", async (submit) => {
    expect((await submit(new Request(host))).status).toBe(405);
    expect((await submit(form({}, { cookie: "" }))).status).toBe(403);
    expect((await submit(form({}, { origin: "https://another.example" }))).status).toBe(403);
    expect((await submit(form({}, { origin: "" }))).status).toBe(403);
    expect((await submit(form({}, { "content-type": "application/json" }))).status).toBe(415);
    expect((await submit(form({ oversize: "x".repeat(1100) }))).status).toBe(400);
    expect(stores.getStore).not.toHaveBeenCalled();
  });

  it("uses only the trusted callback and T3 relay with a non-replaying redirect", async () => {
    const response = await connectT3(form({ action: "connect", label, mcpUrl, next: "https://elsewhere.example" }));
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe(relay + "/oauth/authorize?state=opaque");
    expect(response.headers.get("referrer-policy")).toBe("no-referrer");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(t3.startMachineConnect).toHaveBeenCalledWith(
      { label, mcpUrl, replace: false, previousVersion: null },
      { store, redirectUri: host + "/eve/v1/t3/callback", ownerSession: ownerSessionBinding(new Headers({ cookie })) },
    );
  });

  it("rejects malformed or credential-bearing addresses, invalid labels and unexpected redirect origins", async () => {
    const invalid = await connectT3(form({ action: "connect", label: "Not valid", mcpUrl }));
    expect(invalid.headers.get("location")).toBe("/dashboard?notice=t3-label#t3");
    for (const url of ["https://example.com/mcp", mcpUrl + "?token=private", relay + "/other"]) {
      const bad = await connectT3(form({ action: "connect", label, mcpUrl: url }));
      expect(bad.headers.get("location")).toBe("/dashboard?notice=t3-url#t3");
    }
    expect(t3.startMachineConnect).not.toHaveBeenCalled();
    vi.mocked(t3.startMachineConnect).mockResolvedValueOnce({ authorizeUrl: "https://another.example", expiresAt: "" });
    const unsafe = await connectT3(form({ action: "connect", label, mcpUrl }));
    expect(unsafe.headers.get("location")).toBe("/dashboard?notice=t3-error#t3");
    expect(connectorNotice("toString")).toBeUndefined();
  });

  it("requires a label-specific confirmation before moving a machine and renews only the stored URL", async () => {
    await saveMachine(store, {
      label, mcpUrl, status: "active", accessLevel: "operate", scope: "orchestration:operate",
      connectedAt: "2026-12-01T00:00:00Z", expiresAt: "2026-12-31T00:00:00Z", tokenEnc: "fixture",
    });
    const { connection } = (await loadDashboard(store)).machines[0]!;
    const previousVersion = (await getMachineRecord(store, label))!.version;
    const change = { label, mcpUrl: newRelay + "/mcp" };
    for (const action of ["connect", "replace"]) {
      const response = await connectT3(form({ action, ...change, confirm: "another-label", connection }));
      expect(response.headers.get("location")).toBe("/dashboard?notice=t3-replace#t3");
    }
    expect(t3.startMachineConnect).not.toHaveBeenCalled();
    const renewal = await connectT3(form({ action: "renew", ...change, connection }));
    expect(renewal.headers.get("location")).toContain(relay + "/");
    expect(t3.startMachineConnect).toHaveBeenLastCalledWith({ label, mcpUrl, replace: false, previousVersion }, expect.anything());
    const replacement = await connectT3(form({ action: "replace", ...change, confirm: label, connection }));
    expect(replacement.headers.get("location")).toContain(newRelay + "/");
    expect(t3.startMachineConnect).toHaveBeenLastCalledWith({ ...change, replace: true, previousVersion }, expect.anything());
  });

  it("forgets only a confirmed, unchanged manual connection from the signed-in dashboard", async () => {
    const machine: Machine = {
      label, mcpUrl, status: "active", accessLevel: "operate", scope: "orchestration:operate",
      connectedAt: "2026-12-01T00:00:00Z", expiresAt: "2026-12-31T00:00:00Z", tokenEnc: "fixture",
    };
    await saveMachine(store, machine);
    const { connection } = (await loadDashboard(store)).machines[0]!;
    const data = { label, action: "forget", confirm: label, connection };
    for (const bad of [{ confirm: "" }, { confirm: "other" }]) {
      expect((await connectT3(form({ ...data, ...bad }))).headers.get("location")).toBe("/dashboard?notice=t3-forget-confirm#t3");
    }
    for (const token of ["phone", "service"]) {
      expect((await connectT3(form(data, { cookie: "", authorization: "Bearer " + token }))).status).toBe(403);
    }
    expect((await connectT3(form(data, { origin: "https://other.example" }))).status).toBe(403);
    expect(await getMachine(store, label)).toEqual(machine);
    const updated = { ...machine, tokenEnc: "replacement" };
    await saveMachine(store, updated);
    for (const action of ["forget", "renew", "replace"]) {
      for (const stale of [connection, ""]) {
        expect((await connectT3(form({ ...data, action, connection: stale, mcpUrl }))).headers.get("location"))
          .toBe("/dashboard?notice=t3-changed#t3");
      }
    }
    expect(await getMachine(store, label)).toEqual(updated);
    const refreshed = (await loadDashboard(store)).machines[0]!;
    const confirmed = await connectT3(form({ ...data, connection: refreshed.connection }));
    expect(confirmed.headers.get("location")).toBe("/dashboard?notice=t3-forgotten#t3");
    expect(await getMachine(store, label)).toBeNull();
    expect(t3.startMachineConnect).not.toHaveBeenCalled();
  });

  it("starts Google approval only for selected services, with no secret or custom redirect in the response", async () => {
    for (const services of ["", "drive"]) {
      const invalid = await connectGoogle(form({ action: "connect", services }));
      expect(invalid.headers.get("location")).toBe("/dashboard?notice=google-services#google");
    }
    const response = await connectGoogle(form({ action: "connect", services: "gmail", next: "https://another.example" }));
    expect(response.status).toBe(303);
    const redirect = new URL(response.headers.get("location")!);
    expect(redirect.origin).toBe("https://accounts.google.com");
    expect(redirect.searchParams.get("redirect_uri")).toBe(host + "/eve/v1/google/callback");
    expect(redirect.searchParams.get("scope")).toContain("gmail.readonly");
    expect(redirect.searchParams.get("scope")).not.toContain("calendar");
    expect(redirect.href).not.toContain("test-only-private");
    const [key] = await store.list("google-states/");
    expect((await store.get(key!))?.value).toMatchObject({ ownerSession: ownerSessionBinding(new Headers({ cookie })) });
  });

  it("requires explicit consent for disconnect and distinguishes unsuccessful remote revocation", async () => {
    const disconnect = vi.spyOn(google, "disconnectGoogle").mockResolvedValue({ disconnected: true, revoked: false });
    expect((await connectGoogle(form({ action: "disconnect" }))).headers.get("location")).toBe("/dashboard?notice=google-confirm#google");
    expect(disconnect).not.toHaveBeenCalled();
    const response = await connectGoogle(form({ action: "disconnect", confirm: "revoke" }));
    expect(response.headers.get("location")).toBe("/dashboard?notice=google-revoke#google");
    expect(disconnect).toHaveBeenCalledWith({ store });
  });
});
