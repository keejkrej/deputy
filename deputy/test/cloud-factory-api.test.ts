import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exportJWK, generateKeyPair, SignJWT, type JWTPayload } from "jose";
import { NextRequest } from "next/server";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as models from "../agent/lib/cloud-models";
import { cloudView, enqueueCloud, reconcileCloud, triageNext } from "../agent/lib/cloud-queue";
import * as deputy from "../agent/lib/deputy-model";
import { closeFeedbackBoard, createFeedback } from "../agent/lib/factory-board";
import * as tasks from "../agent/lib/factory-tasks";
import * as stores from "../agent/lib/store";
import { POST } from "../apps/web/app/api/cloud-factory/route";
import { proxy } from "../apps/web/proxy";

const url = "https://deputy.example/api/cloud-factory";
const signing = await generateKeyPair("RS256");
const jwk = { ...await exportJWK(signing.publicKey), alg: "RS256", use: "sig", kid: "local-test" };
const issuer = "https://token.actions.githubusercontent.com";
const sha = "a".repeat(40);
async function signed(claims: JWTPayload = {}, key = signing.privateKey) {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({
    iss: issuer, aud: "deputy-factory", sub: "repo:keejkrej@86006170/deputy@1517878870:ref:refs/heads/main", iat: now, exp: now + 300,
    repository: "keejkrej/deputy", repository_id: "1517878870", repository_owner_id: "86006170", repository_visibility: "public",
    runner_environment: "github-hosted", event_name: "schedule", ref: "refs/heads/main", sha, workflow_sha: sha,
    workflow_ref: "keejkrej/deputy/.github/workflows/deputy-factory.yml@refs/heads/main", run_id: "123", run_attempt: "1",
    ...claims,
  }).setProtectedHeader({ alg: "RS256", kid: jwk.kid }).sign(key);
}

let root: string;
let store: ReturnType<typeof stores.sqliteStore>;
let token: string;
const path = "agent/tools/todo.ts";
const files = [{ path, content: "const n = 1;" }];
const edits = [{ path, before: "1", after: "2" }];
const diff = `diff --git a/${path} b/${path}\n-const n = 1;\n+const n = 2;`;
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), "deputy-cloud-api-"));
  vi.stubEnv("DEPUTY_STORE_DIR", root);
  vi.stubEnv("PUBLIC_BASE_URL", "https://deputy.example");
  vi.stubEnv("DEPUTY_RAILWAY_CLIENT_ID", "client");
  vi.stubEnv("DEPUTY_OWNER_RAILWAY_USER_ID", "owner");
  vi.stubEnv("DEPUTY_SESSION_SECRET", "s".repeat(32));
  vi.stubEnv("DEPUTY_CLOUD_FACTORY", "1");
  vi.stubEnv("DEPUTY_FACTORY_DISPATCH", undefined);
  store = stores.sqliteStore(root);
  vi.spyOn(stores, "getStore").mockReturnValue(store);
  vi.stubGlobal("fetch", async (input: string) => {
    expect(String(input)).toBe(issuer + "/.well-known/jwks");
    return Response.json({ keys: [jwk] });
  });
  token = await signed();
  vi.spyOn(models, "triageFeedback").mockResolvedValue({ actionable: true, summary: "Check the todo count." });
  vi.spyOn(models, "plan").mockResolvedValue({ paths: [path], message: "Selected the todo tool." });
  vi.spyOn(models, "implement").mockResolvedValue({ edits, message: "Updated the count." });
  vi.spyOn(models, "review").mockResolvedValue({ approved: true, message: "The count is correct." });
});
afterEach(async () => {
  await closeFeedbackBoard();
  store.close();
  rmSync(root, { force: true, recursive: true });
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

function post(body: unknown, jwt = token) {
  return POST(new Request(url, { method: "POST", headers: {
    authorization: "Bearer " + jwt, "content-type": "application/json",
  }, body: JSON.stringify(body) }));
}

async function claim() {
  const feedback = await createFeedback({ title: "Wrong count", details: "Two todos should be shown." });
  await enqueueCloud(feedback);
  await triageNext();
  expect(await (await post({ action: "claim" })).json()).toEqual({ id: feedback.id });
  return feedback.id;
}

it("requires the enabled factory on the original HTTPS origin and a verified public main workflow", async () => {
  const edge = (proto: string, host: string) => proxy(new NextRequest(url, {
    method: "POST", headers: { "x-forwarded-proto": proto, host },
  }));
  expect(edge("http", "deputy.example").status).toBe(403);
  expect(edge("https", "another.example").status).toBe(403);
  expect(edge("https", "deputy.example").status).toBe(200);
  const ping = { action: "ping" };
  const readiness = vi.spyOn(deputy, "resolveDeputyModel").mockRejectedValue(new Error("private provider details"));
  vi.stubEnv("DEPUTY_CLOUD_FACTORY", "0");
  expect((await post(ping)).status).toBe(404);
  vi.stubEnv("DEPUTY_CLOUD_FACTORY", "1");
  for (const claims of [
    { iss: "another" }, { aud: "other" }, { exp: 1 }, { sub: "another" }, { ref: "refs/heads/dev" },
    { repository: "other/deputy" }, { repository_id: "2" }, { repository_owner_id: "3" }, { repository_visibility: "private" },
    { sub: "repo:keejkrej/deputy:ref:refs/heads/main" }, { sub: "repo:other@123/deputy@1517878870:ref:refs/heads/main" },
    { event_name: "pull_request" }, { workflow_ref: "another" }, { job_workflow_ref: "another" },
    { runner_environment: "self-hosted" }, { workflow_sha: "b".repeat(40) }, { run_id: "" }, { run_attempt: "0" },
  ]) expect((await post(ping, await signed(claims))).status).toBe(403);
  expect((await post(ping, await signed({}, (await generateKeyPair("RS256")).privateKey))).status).toBe(403);
  expect(readiness).not.toHaveBeenCalled();
  expect(await (await post(ping, await signed({
    event_name: "workflow_dispatch",
  }))).json()).toEqual({ ok: true, modelReady: false });
  expect(await store.list("cloud-factory/")).toEqual([]);
});

it("fences each paid step to one run, one selection, and one attempt before accepting a draft", async () => {
  const id = await claim();
  const published = { action: "published", id, number: 42 };
  expect((await post(published)).status).toBe(409);
  const plan = { action: "plan", id, paths: [path] };
  expect((await post({ ...plan, paths: ["agent/../private.ts"] })).status).toBe(400);
  expect((await post(plan, await signed({ run_attempt: "2" }))).status).toBe(409);
  expect((await post(plan, await signed({ run_id: "124" }))).status).toBe(409);
  const other = "c".repeat(40);
  expect((await post(plan, await signed({ workflow_sha: other, sha: other }))).status).toBe(409);
  const attempts = await Promise.all([post(plan), post(plan)]);
  expect(attempts.map(r => r.status).sort()).toEqual([200, 409]);
  expect(await attempts.find(r => r.status === 200)!.json()).toEqual({ paths: [path] });
  expect(models.plan).toHaveBeenCalledTimes(1);
  expect((await post({ action: "implement", id, files: [{ path: "agent/other.ts", content: "x" }] })).status).toBe(400);
  const enriched = edits.map(edit => ({ ...edit, privateNote: "private metadata" }));
  vi.mocked(models.implement).mockResolvedValueOnce({ edits: enriched, message: "private handoff" });
  expect(await (await post({ action: "implement", id, files })).json()).toEqual({ edits });
  expect(models.implement).toHaveBeenCalledTimes(1);
  const review = { action: "review", id, tests: "Passed", passed: true, diff };
  expect((await post({ ...review, diff: "diff --git a/other b/other" })).status).toBe(400);
  expect(await (await post(review)).json()).toEqual({ approved: true });
  expect((await post(review)).status).toBe(409);
  expect(models.review).toHaveBeenCalledTimes(1);
  expect((await post({ action: "failure", stage: "publish", id })).status).toBe(200);
  expect((await cloudView(id))?.stage).toBe("publishing");
  // The runner loses the first HTTP response after the receipt is durable.
  await closeFeedbackBoard();
  expect((await post(published)).status).toBe(200);
  store.close();
  store = stores.sqliteStore(root);
  vi.mocked(stores.getStore).mockReturnValue(store);
  expect((await post(published, await signed())).status).toBe(200);
  expect((await post({ ...published, number: 43 })).status).toBe(409);
  expect((await post({ ...published, id: "itm_0000000000000000" })).status).toBe(409);
  expect((await post(published, await signed({ run_id: "124" }))).status).toBe(409);
  expect((await post(published, await signed({ run_attempt: "2" }))).status).toBe(409);
  expect((await post(published, await signed({ workflow_sha: other, sha: other }))).status).toBe(409);
  expect((await cloudView(id))?.messages.filter(m => m.text.startsWith("Opened draft PR"))).toHaveLength(1);
  expect(await cloudView(id)).toMatchObject({ stage: "draft", draftUrl: "https://github.com/keejkrej/deputy/pull/42" });
});

it("rejects publication after failed tests without billing a review", async () => {
  const id = await claim();
  await post({ action: "plan", id, paths: [path] });
  await post({ action: "implement", id, files });
  expect(await (await post({ action: "review", id, diff, tests: "Failed", passed: false })).json()).toEqual({ approved: false });
  expect(models.review).not.toHaveBeenCalled();
  expect((await post({ action: "published", id, number: 42 })).status).toBe(409);
  expect((await cloudView(id))?.stage).toBe("attention");
});

it("releases a stale base only at publication and ignores late draft receipts", async () => {
  const id = await claim();
  const stale = { action: "failure", stage: "stale", id };
  expect((await post(stale)).status).toBe(409);
  await post({ action: "plan", id, paths: [path] });
  await post({ action: "implement", id, files });
  await post({ action: "review", id, diff, tests: "Passed", passed: true });
  expect((await post(stale)).status).toBe(200);
  expect((await cloudView(id))?.stage).toBe("attention");
  expect((await post({ action: "published", id, number: 42 })).status).toBe(409);
});

it.each(["postProgress", "settleTask"] as const)("acknowledges a committed receipt while Board %s is unavailable", async method => {
  const id = await claim();
  await post({ action: "plan", id, paths: [path] });
  await post({ action: "implement", id, files });
  await post({ action: "review", id, diff, tests: "Passed", passed: true });
  const published = { action: "published", id, number: 42 };
  vi.stubEnv("DEPUTY_FACTORY_DISPATCH", "paused");
  const broken = vi.spyOn(tasks, method).mockRejectedValue(new Error("Board unavailable"));
  expect((await post(published)).status).toBe(200);
  expect((await post(published, await signed())).status).toBe(200);
  expect((await post({ ...published, number: 43 })).status).toBe(409);
  expect((await post(published, await signed({ run_attempt: "2" }))).status).toBe(409);
  expect(await cloudView(id)).toMatchObject({ stage: "draft", draftUrl: "https://github.com/keejkrej/deputy/pull/42" });
  expect(broken).toHaveBeenCalled();
  broken.mockRestore();
  await closeFeedbackBoard();
  store.close();
  store = stores.sqliteStore(root);
  vi.mocked(stores.getStore).mockReturnValue(store);
  await reconcileCloud();
  await reconcileCloud();
  expect((await tasks.readProgress(id)).filter(m => m.role === "Publisher")).toHaveLength(1);
  expect((await cloudView(id))?.messages.filter(m => m.role === "Publisher")).toHaveLength(1);
  expect(models.review).toHaveBeenCalledTimes(1);
});
