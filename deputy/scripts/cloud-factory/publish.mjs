import { randomUUID } from "node:crypto";
import { ok } from "node:assert/strict";
import { allowed } from "./sandbox.mjs";

export class StaleBase extends Error {}

async function github(path, body) {
  const response = await fetch("https://api.github.com/repos/keejkrej/deputy/" + path, {
    method: body ? "POST" : "GET",
    headers: {
      "Content-Type": "application/json",
      Authorization: "Bearer " + process.env.GITHUB_TOKEN,
    },
    body: body && JSON.stringify(body),
    signal: AbortSignal.timeout(25_000), redirect: "error",
  });
  ok(response.ok);
  return response.json();
}

// A new branch only. Never force-push, update a ref, or open a second PR after an
// uncertain response. Accept recovery only for exactly the tested commit.
export async function publish({ id, base, updated }, request = github) {
  ok(/^itm_[0-9a-f]{16}$/.test(id) && /^[a-f0-9]{40}$/.test(base));
  ok(updated.length > 0 && updated.length <= 20);
  // Never publish the private report, identifiers or the model's handoff.
  const title = "deputy: propose a reviewed change";
  const branch = "deputy/factory-" + randomUUID();
  const tree = updated.map(({ path, content }) => {
    ok(allowed(path) && typeof content === "string" && content.length <= 120_000);
    ok(!path.includes(id) && !content.includes(id));
    return { type: "blob", mode: "100644", path: "deputy/" + path, content };
  });
  const main = await request("git/ref/heads/main");
  if (main.object.sha !== base) throw new StaleBase("The tested base changed before publication");
  const source = await request("git/commits/" + base);
  const changes = await request("git/trees", { base_tree: source.tree.sha, tree });
  const commit = await request("git/commits", { message: title, tree: changes.sha, parents: [base] });
  try {
    await request("git/refs", { ref: "refs/heads/" + branch, sha: commit.sha });
  } catch {
    const existing = await request("git/ref/heads/" + branch);
    ok(existing.object.sha === commit.sha);
  }
  let pr;
  try {
    pr = await request("pulls", {
      base: "main", head: branch, draft: true, title,
      body: "Agent and web TypeScript checks and Vitest passed in an offline container. " +
        "A separate model review accepted the patch. Please review before merging.",
    });
  } catch {
    [pr] = await request("pulls?state=open&base=main&head=" + encodeURIComponent("keejkrej:" + branch));
  }
  ok(pr?.draft === true && pr.head.sha === commit.sha && pr.head.ref === branch && pr.base.ref === "main");
  ok(Number.isSafeInteger(pr.number) && pr.number > 0);
  return pr.number;
}
