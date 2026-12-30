import { randomBytes } from "node:crypto";
import { createElement, type ComponentType } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ingest, type BrokerDeps } from "../agent/lib/broker/broker";
import { pollKey } from "../agent/lib/google/status";
import { createItem, updateItem } from "../agent/lib/items";
import { probeMachines } from "../agent/lib/t3/health";
import { saveMachine, sealToken } from "../agent/lib/t3/machines";
import { loadDashboard, type Dashboard } from "../apps/web/lib/dashboard";
import { browserDestination } from "../apps/web/lib/login-destination";
import { memory, recordingStarter, shippedCatalog, tempStore } from "./helpers";

vi.mock("@/lib/utils", () => import("../apps/web/lib/utils"));
vi.mock("@/components/ui/button", () => vi.importActual("../apps/web/components/ui/button.tsx"));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));
vi.mock("../apps/web/app/dashboard/model-settings", () => ({ ModelSettings: () => { throw new Error("Unopened settings mounted"); } }));

async function pane(which: "Work" | "Activity", data: Dashboard) {
  const views = await vi.importActual<Record<typeof which, ComponentType<{ data: Dashboard }>>>("../apps/web/app/dashboard/work.tsx");
  return renderToStaticMarkup(createElement(views[which], { data }));
}

beforeEach(() => {
  vi.stubEnv("DEPUTY_ENCRYPTION_KEY", randomBytes(32).toString("base64"));
  for (const name of ["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET", "SLACK_SIGNING_SECRET", "SLACK_BOT_TOKEN"]) vi.stubEnv(name, undefined);
});
afterEach(() => { vi.unstubAllEnvs(); });

const now = new Date("2026-12-17T12:00:00Z");

describe("dashboard navigation", () => {
  it("maps only validated section, digest and work targets, including OAuth returns", async () => {
    type Destination = (hash: string, notice?: "google" | "t3") => { pane: string; target: string };
    const { dashboardDestination: route } = await vi.importActual<{ dashboardDestination: Destination }>(
      "../apps/web/app/dashboard/dashboard-target.tsx",
    );
    for (const id of ["connections", "t3", "models", "items", "inbox", "google", "slack"]) {
      expect(route("#" + id)).toEqual({ pane: id, target: id });
    }
    for (const id of ["itm_0123456789abcdef", "itm_google_abcdef0123456789", "itm_machine_mac_1-mini_abcdef0123"]) {
      expect(route("#" + id, "t3")).toEqual({ pane: "items", target: id });
    }
    expect(route("#digest")).toEqual({ pane: "inbox", target: "digest" });
    expect(route("", "google")).toEqual({ pane: "google", target: "google" });
    expect(route("", "t3")).toEqual({ pane: "t3", target: "t3" });
    for (const hash of ["", "#itm_test", "#models?secret=ignored", "#google#slack", "#__proto__"]) {
      expect(route(hash)).toEqual({ pane: "items", target: "items" });
    }
  });

  it("renders Work first, with refresh and navigation but no mounted setup controls", async () => {
    const panes = { items: "First pane", inbox: "Receipts", t3: "T3 form", google: "Google form", slack: "Slack form", connections: "Setup" };
    const { DashboardTarget } = await vi.importActual<{
      DashboardTarget: ComponentType<{ panes: typeof panes; count: number; now: string }>;
    }>("../apps/web/app/dashboard/dashboard-target.tsx");
    const html = renderToStaticMarkup(createElement(DashboardTarget, { panes, count: 0, now: now.toISOString() }));
    expect(html).toContain('aria-label="Dashboard view"');
    expect(html).toContain('aria-current="page" href="#items"');
    expect(html).toContain('aria-label="Refresh dashboard"');
    expect(html).toContain("First pane");
    expect(html).not.toMatch(/Receipts|T3 form|Google form|Slack form|Setup|>0<|Triggers/);
  });
});

describe("dashboard data", () => {
  it("retains MCP thread links and supported dashboard fragments without accepting a different destination", async () => {
    const store = tempStore();
    const itemId = "itm_0123456789abcdef";
    const threadId = "mcp:launch:" + "1".repeat(64);
    const link = `t3-thread://v2/mac_1/${threadId}`;
    const web = `https://app.t3.codes/t/${threadId}`;
    const nightly = `https://nightly.app.t3.codes/t/${threadId}`;
    await createItem(store, { id: itemId, title: "Test", trigger: "t3-connect", eventIds: [], notify: "once", status: "dispatched", now });
    const supplied = [
      link, `[Open in T3](${link})`, web, nightly,
      link.replace("mac_1", "other"), link + "extra", link + "?other", link + "/more", link + "#fragment",
      web.replace("app.t3.codes", "app.t3.codes.example"), web.replace("app.t3.codes", "user@app.t3.codes"),
      web.replace("https:", "http:"), "blob:" + web,
    ];
    for (const [index, href] of supplied.entries()) {
      await updateItem(store, itemId, {
        addThread: { machine: "box" + index, threadId, environmentId: "mac_1", link: href, supervised: true },
      }, now);
    }
    const data = await loadDashboard(store, now);
    const projected = data.items[0].threads.map((thread) => thread.link);
    expect(projected.slice(0, 4)).toEqual([link, link, web, nightly]);
    expect(projected.slice(4).every((href) => href === undefined)).toBe(true);
    const page = "https://deputy.example/dashboard?notice=t3-authorized";
    expect(browserDestination(new URL(page + "#" + itemId))).toBe("/dashboard#" + itemId);
    expect(browserDestination(new URL(page + "#t3"))).toBe("/dashboard#t3");
    for (const fragment of [threadId, link, web, nightly]) {
      expect(browserDestination(new URL(page + "#" + fragment))).toBe("/dashboard");
    }
  });

  it("shows empty activity without listing bundled triggers when no events have arrived", async () => {
    const data = await loadDashboard(tempStore(), now);
    expect(data).toMatchObject({
      machines: [],
      google: { configured: false, status: "not_connected", services: [] },
      slack: { inbound: false, outbound: false, health: null },
      digest: { queued: 0, latest: null },
      items: [],
      inbox: [],
      deferred: [],
    });
    expect(data).not.toHaveProperty("triggers");
    const html = await pane("Work", data);
    expect(html).toContain("No open work");
    expect(html).toContain('href="#t3"');
    expect(html).toContain('href="/"');
    expect(html).not.toMatch(/Google|Gmail|Slack|Triggers|WhatsApp|IMAP/);
    const activity = await pane("Activity", data);
    expect(activity).toContain("No recent events");
    expect(activity).not.toMatch(/<table|Events \(latest 50\)|0 events/);
  });

  it("shows machines, owner actions first, the inbox and an immediate calendar delivery", async () => {
    const store = tempStore();
    await saveMachine(store, {
      label: "box",
      mcpUrl: "https://prod-0000000000000000.t3coderelay.com/mcp",
      tokenEnc: sealToken("box", "t"),
      expiresAt: "2027-01-10T00:00:00.000Z",
      scope: "orchestration:read",
      accessLevel: "read-only",
      status: "active",
      connectedAt: "2026-12-10T00:00:00.000Z",
    });
    await probeMachines(store, async () => ({ isError: false, result: { links: [{ label: "linked", status: "reachable" }] } }), () => now);
    const starter = recordingStarter();
    const deps: BrokerDeps = { store, catalog: shippedCatalog(), memory: () => memory, startSession: starter.startSession, now: () => now };
    await ingest("manual", { id: "t1", type: "task", text: "Do the thing" }, deps);
    await ingest("calendar", { id: "c1", type: "event.ended", subject: "Draft review", data: { calendar_id: "c1" } }, deps);
    await ingest("calendar", { id: "c2", type: "event.ended", subject: "Standup" }, deps);
    await createItem(store, {
      id: "itm_wait", title: "Needs the owner", trigger: "agent", eventIds: [], notify: "once", status: "waiting_owner",
      note: "Choose the target branch.", sessionId: "ses_1", now,
    });
    await updateItem(store, "itm_wait", { addThread: { machine: "box", threadId: "th1", link: "[Thread](t3-thread://v2/env/th1)", supervised: true } }, now);

    const data = await loadDashboard(store, now);
    expect(data.machines).toEqual([
      expect.objectContaining({ label: "box", status: "active", daysLeft: 23, expiresAt: "2027-01-10T00:00:00.000Z", probes: 1, probesOk: 1,
        lastProbe: expect.objectContaining({ ok: true, links: [{ label: "linked", status: "reachable" }] }) }),
    ]);
    expect(data.items[0]).toMatchObject({
      id: "itm_wait", status: "waiting_owner", sessionId: "ses_1", note: "Choose the target branch.",
      threads: [{ machine: "box", link: "t3-thread://v2/env/th1" }],
    });
    expect(data.inbox.map((entry) => [entry.source, entry.trigger, entry.delivery]).sort()).toEqual([
      ["calendar", null, "dropped"],
      ["calendar", "paper-meeting", "immediate"],
      ["manual", "manual-task", "immediate"],
    ]);
    expect(data.deferred).toEqual([]);
    expect(data.items.map((item) => item.trigger).sort()).toEqual(["agent", "manual-task", "paper-meeting"]);
    expect(data).not.toHaveProperty("triggers");
    const work = await pane("Work", data);
    expect(work).toContain("Needs your input");
    expect(work).toContain("Choose the target branch.");
    expect(work).toContain('href="t3-thread://v2/env/th1"');
    expect(work).toContain('href="/s/ses_1"');
    expect(work).toContain("Manual task");
    expect(work).not.toMatch(/>itm_|manual-task|paper-meeting|>dispatched</);
    const activity = await pane("Activity", data);
    expect(activity).toContain("Draft review");
    expect(activity).toContain("Standup");
    expect(activity).toContain("Skipped");
    expect(activity).toContain('href="#itm_');
    expect(activity).not.toContain("<table");
  });

  it("separates retained imports and review batches from assigned work, with links for model recovery", async () => {
    const data = await loadDashboard(tempStore(), now);
    const hub: NonNullable<Dashboard["hub"]> = {
      whatsapp: { count: 1_234, lastImportedAt: null }, lrz: { count: 1, lastImportedAt: null }, serverConfigured: false,
      reviews: { modelState: "disabled", alert: null, reviewed: 0, reviewing: 0, waiting: 0, failed: 0, uncertain: 0 },
    };
    const work = await pane("Work", { ...data, hub });
    expect(work).toContain("No open work");
    expect(work).toContain("1,234 WhatsApp messages and 1 IMAP email from the last 30 days.");
    expect(work).toContain('href="#models"');
    expect(work).toContain("Set up a model");
    expect(work).not.toMatch(/>Ask Deputy<|0 reviews|0 messages|online|Live sync/);
    const reviews = { ...hub.reviews, waiting: 3, reviewing: 1, failed: 2, reviewed: 8, uncertain: 1, modelState: "enabled" as const };
    const enabled = await pane("Work", { ...data, hub: { ...hub, reviews } });
    expect(enabled).toContain('href="#inbox"');
    expect(enabled).toContain("15 minutes of quiet");
    const activity = await pane("Activity", { ...data, hub: { ...hub, reviews } });
    expect(activity).toContain("3 messages waiting, 1 review in progress");
    expect(activity).toContain("8 completed reviews, 2 failed reviews, 1 unconfirmed review for messages from the last 30 days.");
    expect(activity).toContain('id="digest"');
    expect(activity).not.toMatch(/>0<|<table/);
    for (const alert of ["quota", "auth", "model"] as const) {
      const paused = await pane("Work", { ...data, hub: { ...hub, reviews: { ...reviews, modelState: "paused", alert } } });
      expect(paused).toContain('href="#models"');
      expect(paused).toContain("WhatsApp reviews paused");
    }
  });

  it("keeps decisions first, followed by finished runs and ongoing tasks, with native thread links", async () => {
    const data = await loadDashboard(tempStore(), now);
    const task = { id: "itm_0123456789abcdef", title: "Work in progress", trigger: "t3-connect",
      statusLabel: "dispatched", status: "dispatched" as const, updatedAt: now.toISOString(), note: null, threads: [] };
    const html = await pane("Work", { ...data, items: [
      task,
      { ...task, id: "itm_1123456789abcdef", title: "Check results", status: "waiting_owner", statusLabel: "Ready for review" },
      { ...task, id: "itm_2123456789abcdef", title: "Pending approval", status: "waiting_owner", statusLabel: "Needs your input",
        threads: [{ label: "Open in T3 Code", machine: "box", threadId: "th1", link: "t3-thread://v2/env/th1", supervised: false }] },
    ] });
    expect(html.indexOf("Needs your input")).toBeGreaterThan(-1);
    expect(html.indexOf("Ready for review")).toBeGreaterThan(html.indexOf("Needs your input"));
    expect(html.indexOf("In progress")).toBeGreaterThan(html.indexOf("Ready for review"));
    expect(html).toContain('id="itm_2123456789abcdef"');
    expect(html).toContain('href="t3-thread://v2/env/th1"');
    expect(html).toContain("Open in T3 Code (unsupervised)");
    expect(html).not.toMatch(/>dispatched<|>waiting_owner<|>itm_|>t3-connect</);
  });

  it("projects Google, Slack and digest health without returning grants, private receipts, prompts or unsafe links", async () => {
    const store = tempStore();
    vi.stubEnv("GOOGLE_CLIENT_ID", "client");
    vi.stubEnv("GOOGLE_CLIENT_SECRET", "private-client");
    vi.stubEnv("SLACK_TEAM_ID", "T12345678");
    vi.stubEnv("SLACK_OWNER_USER_ID", "U12345678");
    vi.stubEnv("SLACK_SIGNING_SECRET", "private-key".repeat(4));
    vi.stubEnv("SLACK_BOT_TOKEN", "xoxb-private-key");
    await store.put("google/connection", {
      id: "g1", account: "account", services: ["gmail"], accessEnc: "private-token", refreshEnc: "private-refresh",
      status: "active", expiresAt: now.toISOString(), refreshExpiresAt: null,
    });
    await store.put(pollKey("gmail", "account"), { lastPolledAt: now.toISOString(), error: "Add the missing label.", cursor: "private-cursor" });
    await store.put("slack/health", { at: now.toISOString(), issue: "outbound" });
    await store.put("queue/digest/evt1", { text: "private-queued" });
    await store.put("digest/latest", { date: "2026-12-17", sessionId: "ses_d", events: 1, openItems: 2, slack: "private-receipt" });
    await createItem(store, {
      id: "itm_health", title: "Renew access", trigger: "machine-health", eventIds: [], notify: "interrupt", status: "waiting_owner",
      note: "Re-approve box: https://example.com/start?state=private-oauth", prompt: "private-prompt", now,
    });
    await updateItem(store, "itm_health", { addThread: { machine: "box", threadId: "th1", link: "javascript:alert(1)" } });
    const data = await loadDashboard(store, now);
    expect(data.google).toMatchObject({ configured: true, services: ["gmail"], gmail: { lastPolledAt: now.toISOString(), error: "Add the missing label." } });
    const html = await pane("Work", data);
    expect(html).toContain('href="#google"');
    expect(html).toContain('href="#slack"');
    expect(html).toContain('href="#t3"');
    expect(html).not.toMatch(/javascript:|private-/);
    expect(data.slack).toMatchObject({ inbound: true, outbound: true, health: { issue: "outbound" } });
    expect(data.digest).toEqual({ queued: 1, latest: { date: "2026-12-17", sessionId: "ses_d", events: 1, openItems: 2 } });
    expect(data.items[0].note).toBeNull();
    expect(data.items[0].threads[0].link).toBeUndefined();
    expect(JSON.stringify(data)).not.toContain("private-");
  });
});
