import { ok } from "node:assert/strict";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { apply, sandbox, select, stage } from "./sandbox.mjs";
import { publish, StaleBase } from "./publish.mjs";

// Set only by the repository owner via the DEPUTY_FACTORY_URL Actions secret.
// No user inputs or API responses may supply a destination or redirect a token.
export function endpoint(origin) {
  const url = new URL(origin);
  ok(url.protocol === "https:" && (origin === url.origin || origin === url.origin + "/"));
  return url.origin + "/api/cloud-factory";
}

async function post(payload) {
  const destination = endpoint(process.env.DEPUTY_FACTORY_URL);
  // GitHub OIDC tokens are short lived. Get a fresh one even for the final receipt.
  const url = new URL(process.env.ACTIONS_ID_TOKEN_REQUEST_URL);
  url.searchParams.set("audience", "deputy-factory");
  const token = await fetch(url, {
    headers: { Authorization: "Bearer " + process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN },
    signal: AbortSignal.timeout(15_000), redirect: "error",
  });
  ok(token.ok);
  const { value } = await token.json();
  const response = await fetch(destination, {
    method: "POST", redirect: "error", signal: AbortSignal.timeout(155_000),
    headers: { Authorization: "Bearer " + value, "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (!response.ok) console.error("Deputy endpoint returned HTTP", response.status);
  ok(response.ok);
  return response.json();
}

export async function work(root, id, call, test) {
  let phase = "plan";
  try {
    const paths = stage(root);
    const plan = await call({ action: phase, id, paths });
    const files = select(root, paths, plan.paths);
    if (!files.length) return;
    phase = "implement";
    const { edits } = await call({ action: phase, id, files });
    if (!edits.length) return;
    const { diff, updated } = apply(root, files, edits);
    phase = "test";
    const passed = test(root);
    phase = "review";
    const tests = passed ? "Agent and web TypeScript checks and Vitest passed in an offline container."
      : "Agent or web TypeScript checks or Vitest failed in an offline container.";
    const review = await call({ action: phase, id, diff, tests, passed });
    if (passed && review.approved === true) return updated;
  } catch {
    console.error("Cloud work stopped during " + phase);
    await call({ action: "failure", stage: phase, id });
    throw new Error("Work failed");
  }
}

export async function publishAndReport(data, createDraft, call) {
  let number;
  try {
    number = await createDraft(data);
  } catch (error) {
    await call({ action: "failure", id: data.id, stage: error instanceof StaleBase ? "stale" : "publish" });
    throw new Error("Publication failed");
  }
  // Only retry the receipt. The draft already exists even if both replies are lost.
  const report = () => call({ action: "published", id: data.id, number });
  await report().catch(report);
}

async function main() {
  const { GITHUB_REF, GITHUB_REPOSITORY, GITHUB_SHA, RUNNER_TEMP, SELF_TEST } = process.env;
  ok(GITHUB_REPOSITORY === "keejkrej/deputy" && GITHUB_REF === "refs/heads/main");
  ok(process.env.GITHUB_REPOSITORY_ID === "1517878870" && process.env.GITHUB_REPOSITORY_OWNER_ID === "86006170");
  ok(["schedule", "workflow_dispatch"].includes(process.env.GITHUB_EVENT_NAME));
  const receipt = join(RUNNER_TEMP, "deputy-reviewed.json");
  if (process.argv[2] === "publish") {
    ok(SELF_TEST !== "true" && process.env.GITHUB_TOKEN);
    const data = JSON.parse(readFileSync(receipt, "utf8"));
    rmSync(receipt);
    ok(data.base === GITHUB_SHA);
    return publishAndReport(data, publish, post);
  }
  const root = mkdtempSync(join(tmpdir(), "deputy-work-"));
  try {
    if (SELF_TEST === "true") {
      const probe = await post({ action: "ping" });
      if (probe.ok !== true || probe.modelReady !== true) {
        console.error("Deputy setup check failed");
        throw new Error("Setup incomplete");
      }
      console.log("Signed setup check passed");
      stage(root);
      ok(sandbox(root));
      console.log("Clean sandbox checks passed");
      return;
    }
    const { id } = await post({ action: "claim" });
    if (id === null) return console.log("Check complete");
    ok(/^itm_[0-9a-f]{16}$/.test(id));
    const updated = await work(root, id, post, sandbox);
    if (!updated) return console.log("Check complete");
    writeFileSync(receipt, JSON.stringify({ id, base: GITHUB_SHA, updated }), { flag: "wx", mode: 0o600 });
    appendFileSync(process.env.GITHUB_OUTPUT, "approved=true\n");
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
}

if (import.meta.main) {
  main().catch(() => {
    // Don't forward arbitrary model text, test output, request bodies or tokens to Actions logs.
    console.error("Deputy cloud factory stopped");
    process.exitCode = 1;
  });
}
