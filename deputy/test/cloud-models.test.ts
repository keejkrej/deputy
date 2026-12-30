import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { implement, isCloudPath, plan, review, triageFeedback } from "../agent/lib/cloud-models";
import { randomToken } from "../agent/lib/crypto";
import { applyModelSettings, getModelSettings } from "../agent/lib/model-settings";
import * as stores from "../agent/lib/store";

const request = vi.fn<typeof fetch>();
const input = { title: "Wrong action label", details: "Change Save to Save draft on the compose button." };
const file = { path: "apps/web/app/compose.tsx", content: "return <button>Save</button>" };
const edit = { path: file.path, before: ">Save<", after: ">Save draft<" };
const model = "gpt-6.3-astra";
let root: string;
let store: ReturnType<typeof stores.sqliteStore>;

beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "deputy-cloud-"));
  store = stores.sqliteStore(root);
  vi.spyOn(stores, "getStore").mockReturnValue(store);
  vi.stubGlobal("fetch", request.mockReset());
  vi.stubEnv("DEPUTY_RAILWAY_CLIENT_ID", "client");
  vi.stubEnv("DEPUTY_OWNER_RAILWAY_USER_ID", "owner");
  vi.stubEnv("DEPUTY_SESSION_SECRET", randomToken());
  vi.stubEnv("DEPUTY_ENCRYPTION_KEY", Buffer.alloc(32, 1).toString("base64"));
  const { version } = await getModelSettings(store);
  const saved = await applyModelSettings(store, { action: "save", provider: "openai", apiKey: "sk-proj-" + randomToken(), version });
  request.mockResolvedValueOnce(Response.json({ data: [{ id: model }] }));
  await applyModelSettings(store, { action: "select", provider: "openai", model, enabled: true, version: saved.status.version });
  request.mockClear();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  store.close();
  rmSync(root, { force: true, recursive: true });
});

function answer(output: object) {
  request.mockResolvedValueOnce(Response.json({
    id: "resp_1", model, created_at: 1700000000, status: "completed", usage: { input_tokens: 10, output_tokens: 10 },
    output: [{ id: "msg_1", type: "message", role: "assistant", content: [{ type: "output_text", text: JSON.stringify(output), annotations: [] }] }],
  }));
}

it("runs bounded, isolated, tool-free phases through Deputy's selected model", async () => {
  answer({ actionable: true, summary: "Check the label at https://private.invalid." });
  const report = { ...input, notes: ["excluded private data"], summary: "Verify compose label." };
  expect(await triageFeedback(report)).toEqual({ actionable: true, summary: "Check the label at [link]" });
  answer({ paths: [file.path], message: "Inspect the button." });
  expect((await plan(report, [file.path])).paths).toEqual([file.path]);
  answer({ edits: [edit], message: "Propose a new label." });
  expect((await implement(report, [file])).edits).toEqual([edit]);
  answer({ approved: false, message: "Need a test for this button." });
  expect((await review(report, "-Save\n+Save draft", "Typecheck passed")).approved).toBe(false);
  expect(request).toHaveBeenCalledTimes(4);
  for (const [url, options] of request.mock.calls) {
    expect(url).toBe("https://api.openai.com/v1/responses");
    expect(options?.signal).toBeTruthy();
    const body = JSON.parse(String(options?.body));
    expect(body).toMatchObject({ model, reasoning: { effort: "low" }, store: false });
    expect(body.max_output_tokens).toBeLessThanOrEqual(8192);
    expect(body.tools ?? []).toHaveLength(0);
    expect(options?.body).not.toContain("excluded private data");
  }
  expect(request.mock.calls[1][1]?.body).toContain(report.summary);
  expect(request.mock.calls[2][1]?.body).toContain(report.summary);
  expect(request.mock.calls[3][1]?.body).not.toContain(report.summary);
  expect(request.mock.calls[3][1]?.body).not.toContain("Propose a new label");
  await applyModelSettings(store, { action: "disable", version: (await getModelSettings(store)).version });
  await expect(plan(report, [file.path])).rejects.toThrow("cloud model step");
  expect(request).toHaveBeenCalledTimes(4);
});

it("asks about placeholder feedback locally and rejects sensitive or oversized input before inference", async () => {
  expect(await triageFeedback({ title: "Test", details: "test!" })).toMatchObject({ actionable: false });
  expect(isCloudPath("apps/web/app/[slug]/(dashboard)/page.tsx")).toBe(true);
  for (const path of ["../profile/preferences.md", "agent/../profile.md", "agent/node_modules/plugin/index.ts", "agent/.env.ts", "agent/key.ts\n"]) {
    await expect(plan(input, [path])).rejects.toThrow("limits");
  }
  await expect(implement(input, [{ ...file, content: 'const token = "syntheticprivatevalue"' }])).rejects.toThrow("limits");
  await expect(review(input, "a".repeat(100_001), "OK")).rejects.toThrow("limits");
  expect(request).not.toHaveBeenCalled();
});

it("rejects invented paths, ambiguous edits, extra fields and failures without retrying or leaking data", async () => {
  answer({ paths: ["agent/absent.ts"], message: "Sample." });
  await expect(plan(input, [file.path])).rejects.toThrow("limits");
  answer({ edits: [edit], message: "Sample." });
  await expect(implement(input, [{ ...file, content: file.content.repeat(2) }])).rejects.toThrow("limits");
  answer({ approved: true, message: "Sample.", debug: "Private." });
  await expect(review(input, "diff", "passed")).rejects.toThrow("cloud model step");
  request.mockResolvedValueOnce(new Response("Private.", { status: 503 }));
  await expect(triageFeedback(input)).rejects.toThrow("cloud model step");
  expect(request).toHaveBeenCalledTimes(4);
});

it("keeps private report text and identifiers out of the public patch without blocking short UI labels", async () => {
  const feedback = { ...input, summary: "Private summary for the reviewer." };
  for (const candidate of [
    { ...edit, after: "// " + input.details },
    { ...edit, after: "// " + feedback.summary },
    { ...edit, path: "test/wrong-action-label.ts", before: "" },
    { ...edit, after: "// itm_0123456789abcdef" },
    { ...edit, after: "owner@example.test" },
    { ...edit, after: "// /Users/example/private" },
    { ...edit, after: "const location = '/Users/example/private'" },
    { ...edit, after: "Bearer " + "x".repeat(32) },
  ]) {
    answer({ edits: [candidate], message: "Ready." });
    await expect(implement(feedback, [file])).rejects.toThrow("limits");
  }
  answer({ edits: [edit], message: "Ready." });
  expect((await implement(feedback, [file])).edits).toEqual([edit]);
});
