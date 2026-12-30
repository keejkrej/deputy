import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createElement, type ComponentType } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { listFactory, type FactoryItem } from "../agent/lib/factory";
import { closeFeedback } from "../agent/lib/factory-board";
import * as stores from "../agent/lib/store";
import { POST } from "../apps/web/app/api/feedback/route";
import { GET } from "../apps/web/app/api/feedback/status/route";
import { feedbackDraft } from "../apps/web/lib/feedback-draft";
import { browserDestination } from "../apps/web/lib/login-destination";
import { ownerAuth, ownerCookie } from "../apps/web/lib/owner";

vi.mock("@/lib/utils", () => import("../apps/web/lib/utils"));
vi.mock("@/components/ui/button", () => vi.importActual("../apps/web/components/ui/button.tsx"));
vi.mock("@/components/ui/input", () => vi.importActual("../apps/web/components/ui/input.tsx"));
vi.mock("@/components/ui/textarea", () => vi.importActual("../apps/web/components/ui/textarea.tsx"));

const origin = "https://deputy.example";
const report = { title: "Keep my scroll position", details: "Opening the keyboard hides the latest reply." };
let dir: string;
let store: ReturnType<typeof stores.sqliteStore>;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "deputy-feedback-ui-"));
  store = stores.sqliteStore(dir);
  vi.spyOn(stores, "getStore").mockReturnValue(store);
  vi.stubEnv("PUBLIC_BASE_URL", origin);
  vi.stubEnv("DEPUTY_CLOUD_FACTORY", "");
  vi.stubEnv("DEPUTY_FACTORY_DISPATCH", undefined);
  vi.stubEnv("DEPUTY_STORE_DIR", dir);
  vi.stubEnv("DEPUTY_OWNER_RAILWAY_USER_ID", "owner");
  vi.stubEnv("DEPUTY_RAILWAY_CLIENT_ID", "app");
  vi.stubEnv("DEPUTY_SESSION_SECRET", "s".repeat(32));
});

afterEach(async () => {
  store.close();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await rm(dir, { recursive: true, force: true });
});

function submit(body: unknown, headers: Record<string, string> = {}) {
  const cookie = ownerCookie(ownerAuth()!).split(";")[0];
  return POST(new Request(origin + "/api/feedback", {
    method: "POST", headers: { origin, cookie, "content-type": "application/json", ...headers }, body: JSON.stringify(body),
  }));
}

it("accepts only signed-in, same-origin feedback and leaves work idle with cloud processing off", async () => {
  for (const header of ["cookie", "origin", "sec-fetch-site", "authorization"]) {
    expect((await submit(report, { [header]: "invalid" })).status).toBe(403);
  }
  expect((await submit({ ...report, status: "done" })).status).toBe(400);
  expect((await submit({ ...report, details: "owner@example.org" })).status).toBe(400);
  expect((await submit({ ...report, details: "x".repeat(13_000) })).status).toBe(413);
  expect(await listFactory()).toEqual([]);
  const saved = await submit(report);
  expect(saved.status).toBe(204);
  expect(saved.headers.get("cache-control")).toContain("no-store");
  expect(await listFactory()).toMatchObject([{ ...report, stage: "open", links: [] }]);
  const [item] = await listFactory();
  await closeFeedback(item.id, "dismissed");
  expect((await submit(report)).status).toBe(409);
  expect(await listFactory()).toMatchObject([{ ...report, stage: "dismissed" }]);
  expect((await submit({ ...report, details: "The issue now affects the desktop app too." })).status).toBe(204);
});

it("keeps the feedback destination across login and drafts only fixed requests with a valid ID", async () => {
  expect(browserDestination({ pathname: "/dashboard", hash: "#feedback" })).toBe("/dashboard#feedback");
  const { Feedback } = await vi.importActual<{ Feedback: ComponentType<{ items: FactoryItem[]; enabled: boolean }> }>(
    "../apps/web/app/dashboard/feedback.tsx",
  );
  await submit(report);
  const [item] = await listFactory();
  const render = (stage: FactoryItem["stage"]) =>
    renderToStaticMarkup(createElement(Feedback, { enabled: false, items: [{ ...item, stage }] }));
  expect(render("open")).toContain(report.details);
  expect(render("open")).toContain(`href="/#feedback-propose-${item.id}"`);
  expect(render("review")).toContain("Ready for review");
  expect(render("review")).toContain(`href="/#feedback-check-${item.id}"`);
  expect(render("done")).not.toContain("/#feedback-");
  expect(render("dismissed")).not.toContain("/#feedback-");
  const done = { ...item, stage: "done" as const, noteCount: 6, notes: ["Verified on mobile."] };
  const result = renderToStaticMarkup(createElement(Feedback, { enabled: false, items: [done] }));
  expect(result).toContain("Latest of 6 updates");
  expect(result).toContain("Verified on mobile.");
  expect(feedbackDraft("#feedback-propose-" + item.id)).toBe(`Prepare a T3 Code task for Deputy feedback ${item.id} and show me the approval request.`);
  expect(feedbackDraft("#feedback-check-" + item.id)).toContain("verify the result");
  expect(feedbackDraft("#feedback-propose-" + item.id + " extra")).toBeUndefined();
  expect(feedbackDraft("#feedback-send-" + item.id)).toBeUndefined();
});

it("restricts live updates to the owner, with no shared cache or external callers", async () => {
  await submit(report);
  const cookie = ownerCookie(ownerAuth()!).split(";")[0];
  const request = (headers: Record<string, string>) =>
    GET(new Request(origin + "/api/feedback/status", { headers }));
  const invalid: Record<string, string>[] = [{ cookie: "" }, { "sec-fetch-site": "cross-site" }, { authorization: "Bearer other" }];
  for (const extra of invalid) {
    const response = await request({ cookie, ...extra });
    expect(response.status).toBe(403);
    expect(await response.text()).toBe("");
  }
  const response = await request({ cookie, "sec-fetch-site": "same-origin" });
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  expect(await response.json()).toMatchObject({ enabled: false, items: [{ ...report, stage: "open" }] });

  vi.stubEnv("DEPUTY_CLOUD_FACTORY", "1");
  const [existing] = await listFactory();
  expect(existing.cloud).toBeUndefined();
  expect((await submit({ action: "queue", id: existing.id })).status).toBe(204);
  const queued = await (await request({ cookie })).json();
  expect(queued).toMatchObject({ enabled: true, items: [{ ...report, cloud: {
    stage: "queued", messages: [{ role: "Deputy", at: expect.any(String), text: expect.any(String) }],
  } }] });
  expect(Object.keys(queued.items[0].cloud).sort()).toEqual(["messages", "stage"]);
});

it("fetches one page of recent reports and accepts only a single Board cursor", async () => {
  const cookie = ownerCookie(ownerAuth()!).split(";")[0];
  const page = (params = "", session = cookie) => GET(new Request(origin + "/api/feedback/status" + params, {
    headers: { cookie: session },
  }));
  for (const params of ["?other=1", "?before=", "?before=invalid", "?before=1.2&before=2.3", "?before=1.2&limit=1000"]) {
    expect((await page(params, "")).status).toBe(403);
    expect((await page(params)).status).toBe(400);
  }
  for (let i = 0; i < 51; i++) await submit({ ...report, title: `Report ${i}` });
  const first = await (await page()).json();
  expect(first.items).toHaveLength(50);
  expect(first.items[0].title).toBe("Report 50");
  expect(first.items.at(-1).title).toBe("Report 1");
  expect(first.older).toMatch(/^\d+\.\d+$/);
  const cursor = `?before=${encodeURIComponent(first.older)}`;
  const older = await page(cursor);
  expect(older.headers.get("cache-control")).toBe("private, no-store");
  const last = await older.json();
  expect(last).toStrictEqual({ items: [expect.objectContaining({ title: "Report 0" })], enabled: false });
  await submit({ ...report, title: "Newer report" });
  expect(await (await page(cursor)).json()).toEqual(last);
  expect((await (await page()).json()).items[0].title).toBe("Newer report");
  const { Feedback } = await vi.importActual<{ Feedback: ComponentType<typeof first> }>(
    "../apps/web/app/dashboard/feedback.tsx",
  );
  expect(renderToStaticMarkup(createElement(Feedback, first))).toContain("Older feedback");
  expect(renderToStaticMarkup(createElement(Feedback, { ...first, older: undefined }))).not.toContain("Older feedback");
});

it("requires the cloud submit button and distinguishes historical duplicates from active work", async () => {
  const cloud = { ...report, submitToCloud: true };
  expect((await submit(cloud)).status).toBe(412);
  expect(await listFactory()).toEqual([]);
  vi.stubEnv("DEPUTY_CLOUD_FACTORY", "1");
  expect((await submit(report)).status).toBe(204);
  expect(await (await submit(cloud)).json()).toEqual({ status: "unqueued", canQueue: true });
  const [existing] = await listFactory();
  expect(existing.cloud).toBeUndefined();
  expect((await submit({ action: "queue", id: existing.id })).status).toBe(204);
  expect(await (await submit(cloud)).json()).toEqual({ status: "unqueued", canQueue: false });
  expect((await submit({ ...cloud, title: "Fresh report" })).status).toBe(204);
  expect((await listFactory()).find(item => item.title === "Fresh report")?.cloud?.stage).toBe("queued");
});

it("discloses paused and triage-only dispatch while retaining explicit cloud submission", async () => {
  vi.stubEnv("DEPUTY_CLOUD_FACTORY", "1");
  await submit(report);
  const cookie = ownerCookie(ownerAuth()!).split(";")[0];
  const { Feedback } = await vi.importActual<{ Feedback: ComponentType }>("../apps/web/app/dashboard/feedback.tsx");
  for (const mode of ["paused", "unexpected", "triage", "active"]) {
    vi.stubEnv("DEPUTY_FACTORY_DISPATCH", mode);
    const snapshot = await (await GET(new Request(origin + "/api/feedback/status", { headers: { cookie } }))).json();
    expect(snapshot).toMatchObject({ enabled: true, dispatch: mode === "unexpected" ? "paused" : mode });
    const html = renderToStaticMarkup(createElement(Feedback, snapshot));
    expect(html).toContain("Save only");
    expect(html).toContain("Submit to cloud");
    expect(html).toContain("paid model");
    if (mode === "active") {
      expect(html).toContain("every 10 minutes");
      expect(html).toContain("Run in cloud");
    } else {
      expect(html).toContain(mode === "triage" ? "Only triage is active" : "Cloud submissions stay queued");
      expect(html).toContain("Queue for cloud");
      expect(html).not.toContain("every 10 minutes");
      expect(html).not.toContain("Run in cloud");
    }
  }
  expect((await listFactory())[0].cloud).toBeUndefined();
});

it("shows actual handoffs, safe draft links and only available actions", async () => {
  const { Feedback } = await vi.importActual<{ Feedback: ComponentType<{ items: FactoryItem[]; enabled: boolean }> }>(
    "../apps/web/app/dashboard/feedback.tsx",
  );
  await submit(report);
  const [item] = await listFactory();
  const render = (cloud?: FactoryItem["cloud"], enabled = true) =>
    renderToStaticMarkup(createElement(Feedback, { enabled, items: [{ ...item, cloud }] }));
  expect(render()).toContain("Run in cloud");
  expect(render()).toMatch(/value="cloud"[^>]*>Submit to cloud/);
  expect(render()).toMatch(/value="save"[^>]*>Save only/);
  expect(render()).toMatch(/Proposed code and draft PRs will be public[\s\S]*Submit to cloud/);
  expect(render()).toMatch(/Cloud changes and draft PRs will be public[\s\S]*no private details[\s\S]*Run in cloud/);
  expect(render()).toContain("every 10 minutes");
  expect(render(undefined, false)).toMatch(/value="save"[^>]*>Save feedback/);
  expect(render(undefined, false)).not.toContain("Run in cloud");
  expect(render({ stage: "ready", messages: [] })).toContain("Waiting for GitHub runner");
  expect(render({ stage: "ready", messages: [] })).toContain("Ask T3 in chat");
  expect(render({ stage: "attention", messages: [] })).toContain("Retry in cloud");
  for (const stage of ["coding", "testing", "review", "publishing"] as const) {
    const running = render({ stage, messages: [] });
    expect(running).not.toContain("Ask T3 in chat");
    expect(running).not.toContain("Run in cloud");
  }
  const draftUrl = "https://github.com/keejkrej/deputy/pull/42";
  const draft = render({ stage: "draft", draftUrl, messages: [
    { role: "Coder", text: "Updated the scroll handler.", at: "2026-12-30T09:00:00Z" },
    { role: "Reviewer", text: "Checked <scroll> after the keyboard opens.", at: "2026-12-30T09:10:00Z" },
  ] });
  expect(draft).toContain("Agent conversation");
  expect(draft).toContain("Independent reviewer");
  expect(draft).toContain("Checked &lt;scroll&gt;");
  expect(draft).toContain("2026-12-30T09:10:00Z");
  expect(draft).toContain(`href="${draftUrl}"`);
  expect(draft).not.toContain("Ask T3 in chat");
  expect(render({ stage: "draft", messages: [], draftUrl: "https://example.com/pull/42" })).not.toContain("example.com");
});
