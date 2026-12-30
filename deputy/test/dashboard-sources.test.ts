import { createElement, type ComponentType } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Dashboard } from "../apps/web/lib/dashboard";
import { browserDestination } from "../apps/web/lib/login-destination";
import type { Dispatch, Launch } from "../apps/web/app/dashboard/t3-connect-state";
import type { T3ConnectResponse } from "../apps/web/lib/t3-connect-api";

vi.mock("@/lib/utils", () => import("../apps/web/lib/utils"));
vi.mock("@/lib/connector-forms", () => import("../apps/web/lib/connector-forms"));
vi.mock("@/lib/t3-connect-api", () => import("../apps/web/lib/t3-connect-api"));
vi.mock("@/components/ui/button", () => ({ Button: "button" }));
vi.mock("@/components/ui/input", () => ({ Input: "input" }));
vi.mock("@/components/ui/textarea", () => ({ Textarea: "textarea" }));

const now = "2026-12-27T14:00:00Z";
const poll = { error: null, lastPolledAt: null };
const google: Dashboard["google"] = {
  status: "not_connected", configured: false, calendar: poll, gmail: poll, gmailLabel: "Deputy",
  services: [], expiresAt: null, refreshExpiresAt: null,
};
const hub: NonNullable<Dashboard["hub"]> = {
  whatsapp: { count: 1_234, lastImportedAt: now }, lrz: { count: 1, lastImportedAt: null },
  serverConfigured: false, reviews: { reviewed: 0, reviewing: 0, failed: 0, uncertain: 0, waiting: 0, modelState: "disabled", alert: null },
};
const base: Dashboard = {
  now, google, hub, machines: [], digest: { queued: 0, latest: null }, items: [], inbox: [], deferred: [],
  slack: { inbound: false, outbound: false, health: null },
};
type Pane = "Connections" | "T3Workspace" | "GoogleSource" | "SlackSource";
async function pane(which: Pane, overrides: Partial<Dashboard> = {}, notice?: string) {
  const ui = await vi.importActual<Record<Pane, ComponentType<{ data: Dashboard; notice?: string }>>>(
    "../apps/web/app/dashboard/connections.tsx",
  );
  return renderToStaticMarkup(createElement(ui[which], { data: { ...base, ...overrides }, notice }));
}

beforeEach(() => {
  vi.stubEnv("PUBLIC_BASE_URL", "https://deputy.example");
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("Unexpected request")));
});
afterEach(() => {
  const request = fetch;
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  expect(request).not.toHaveBeenCalled();
});

describe("dashboard sources", () => {
  it("shows actual 30-day imports and an explicit picker instead of unconfigured setup", async () => {
    const html = await pane("Connections");
    for (const text of ["WhatsApp", "IMAP Inbox", "Last 30 days", "1,234 messages", "1 email",
      "Last import 27 Dec, 15:00", "Import time unavailable", 'href="/hub"', 'aria-haspopup="dialog"', "Add connection"]) {
      expect(html).toContain(text);
    }
    expect(html).not.toMatch(/Google|Gmail|Slack|T3 Connect|Beeper|Set up|online|connected|Last sync/i);
    const empty = await pane("Connections", { hub: { ...hub, lrz: { count: 0, lastImportedAt: null }, serverConfigured: true } });
    expect(empty).toContain("No recent imports");
    expect(empty).toContain("Beeper on this server");
    const local = await pane("Connections", { hub: undefined });
    expect(local).toContain("Manage in Hub");
    expect(local).not.toMatch(/Imports from your Mac|WhatsApp|IMAP Inbox/);
  });

  it("keeps live connections, reauthorization and delivery failures visible", async () => {
    const active: Dashboard["google"] = { ...google, configured: true, services: ["calendar"], status: "active" };
    const html = await pane("Connections", {
      google: active,
      slack: { inbound: true, outbound: false, health: { issue: "inbound", at: now } },
    });
    expect(html).toContain('href="#google"');
    expect(html).toContain("Google Calendar");
    expect(html).not.toMatch(/Gmail|Add connection/);
    expect(html).toContain('href="#slack"');
    expect(html).toContain("Check delivery");
    for (const issue of [{ status: "needs_reauth" as const }, { refreshExpiresAt: now }]) {
      expect(await pane("Connections", { google: { ...active, ...issue } })).toContain("Reconnect");
    }
    expect(await pane("Connections", { google: { ...active, calendar: { ...poll, error: "Sync error" } } })).toContain("Check sync");
  });

  it("keeps existing links and notices, Google consent, revocation and Slack instructions in dedicated panes", async () => {
    for (const fragment of ["connections", "t3", "google", "slack"]) {
      expect(browserDestination(new URL("https://deputy.example/dashboard#" + fragment))).toBe("/dashboard#" + fragment);
    }
    const setup = await pane("GoogleSource");
    expect(setup).toContain("https://deputy.example/eve/v1/google/callback");
    expect(setup).not.toContain("Gmail");
    const granted = await pane("GoogleSource", {
      google: { ...google, configured: true, services: ["calendar"], status: "needs_reauth" },
    }, "google-confirm");
    expect(granted).toContain("Confirm that you want to revoke access");
    expect(granted).toContain('action="/api/connectors/google"');
    expect(granted).toContain("Google grants mailbox read access");
    expect(granted).toContain("Disconnect Google");
    expect(granted).toContain("Reconnect Google");
    expect(granted).not.toMatch(/SLACK_TEAM_ID|T3 Connect/);
    expect(await pane("SlackSource")).toContain("https://deputy.example/eve/v1/slack/events");
  });

  it("preserves active mail scopes and shows the right recovery step for broken or expired grants", async () => {
    const active: Dashboard["google"] = {
      ...google, configured: true, services: ["gmail"], status: "active", gmail: { ...poll, error: "Add the missing label." },
    };
    const mail = await pane("GoogleSource", { google: active });
    expect(mail).toContain("Add the missing label.");
    expect(mail).toContain("Google grants mailbox read access.");
    expect(mail).toMatch(/<input(?=[^>]*type="hidden")(?=[^>]*name="services")[^>]*value="gmail"/);
    expect(mail).toContain("Disconnect Google");
    const expired = await pane("GoogleSource", { google: { ...active, refreshExpiresAt: now } });
    expect(expired).toContain("Reconnect Google to resume imports.");
    expect(expired).not.toContain("Google access expires");
    const incomplete = await pane("Connections", { google: { ...active, configured: false } });
    expect(incomplete).toContain("Check setup");
    expect(incomplete).not.toContain("Google Calendar");
  });

  it("keeps T3 in a separate workspace with visible renewals and no duplicate pane id or accordion", async () => {
    const html = await pane("T3Workspace", { machines: [{
      label: "fixture", connection: "grant", status: "needs_reauth", accessLevel: "read-only", expiresAt: now, daysLeft: 0, lastProbe: null, probesOk: 0, probes: 0,
    }] }, "t3-missing");
    expect(html).toContain("T3 Connect");
    expect(html).toContain("That machine is no longer connected");
    expect(html).toContain("Renew access for fixture");
    expect(html).toContain("Replace URL");
    expect(html).toContain("Forget fixture?");
    expect(html).toContain("Advanced MCP access");
    expect(html).not.toMatch(/<details|id="t3"|Gmail|WhatsApp/);
  });

  it("shows a known T3 approval failure without a signed-in T3 session but reserves success for a verified grant", async () => {
    expect(await pane("T3Workspace", {}, "t3-auth-changed")).toContain("The account, device or access level changed.");
    expect(await pane("T3Workspace", {}, "t3-auth-arbitrary-input")).not.toContain("arbitrary-input");
    for (const code of ["t3-authorized", "t3-authorized-full"]) {
      expect(await pane("T3Workspace", {}, code)).not.toContain("Device authorized");
    }
  });

  it("refreshes Work once for a confirmed launch while retaining the thread, without resending the request", async () => {
    type Success = Extract<T3ConnectResponse, { ok: true }>;
    const { dispatchThread } = await vi.importActual<{
      dispatchThread(request: Dispatch, host: Launch["host"], run: (request: Dispatch) => Promise<Success | undefined>,
        refresh: () => void): Promise<Launch | undefined>;
    }>("../apps/web/app/dashboard/t3-hosts.tsx");
    const host: Launch["host"] = { id: "mac", linkedAt: now, name: "Fixture", online: true, access: "approved" };
    const request: Dispatch = { action: "dispatch", accountId: "owner", hostId: host.id, linkedAt: now,
      projectId: "project", prompt: "Synthetic request", requestId: crypto.randomUUID() };
    const status = { state: "signedIn" as const, accountId: request.accountId, hosts: [host] };
    const thread = { threadId: "thread", itemId: "itm_0123456789abcdef", link: "t3-thread://v2/mac/thread", status: "running" };
    const refresh = vi.fn();
    const run = vi.fn().mockResolvedValue({ ok: true, status, thread });
    expect(await dispatchThread(request, host, run, refresh)).toEqual({ accountId: request.accountId, host, thread });
    expect(run.mock.calls).toEqual([[request]]);
    expect(refresh).toHaveBeenCalledTimes(1);
    for (const result of [undefined, { ok: true, status }, { ok: true, status: { ...status, accountId: "other" }, thread }]) {
      expect(await dispatchThread(request, host, vi.fn().mockResolvedValue(result), refresh)).toBeUndefined();
    }
    expect(refresh).toHaveBeenCalledTimes(1);
  });
});
