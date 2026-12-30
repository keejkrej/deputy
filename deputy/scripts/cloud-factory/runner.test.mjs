import { deepEqual, equal, match, rejects, throws } from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { allowed, apply, select, stage } from "./sandbox.mjs";
import { publish, StaleBase } from "./publish.mjs";
import { endpoint, publishAndReport, work } from "./run.mjs";

const id = "itm_0123456789abcdef";
const base = "a".repeat(40);
const path = "agent/agent.ts";
const rootFor = t => {
  const root = mkdtempSync(join(tmpdir(), "factory-tests-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  return root;
};

test("only accepts a repository-configured bare HTTPS origin", () => {
  equal(endpoint("https://example.com/"), "https://example.com/api/cloud-factory");
  equal(endpoint("https://example.com"), "https://example.com/api/cloud-factory");
  for (const invalid of [undefined, "", "http://example.com", "//example.com", "https://name@example.com",
    "https://example.com/subpath", "https://example.com?url=x", "https://example.com#fragment"]) {
    throws(() => endpoint(invalid));
  }
});

test("only ships tracked Deputy application inputs and an empty memory snapshot", t => {
  const root = rootFor(t);
  const paths = stage(root);
  equal(paths.includes(path), true);
  equal(allowed("apps/web/app/thing/[...id]/page.tsx"), true);
  for (const outside of ["agent/../profile/notes.md", "apps/web/node_modules/code.ts", "/agent/root.ts", "agent/.env.ts",
    "agent/notes.ts\n", "test/tools.js", "scripts/cloud-factory/run.mjs", ".github/workflows/test.yml"]) {
    equal(allowed(outside), false);
    throws(() => select(root, paths, [outside]));
  }
  for (const excluded of [".env.example", ".env.local", ".git", "node_modules", "apps/mobile", "devices"]) {
    equal(existsSync(join(root, "source", excluded)), false);
  }
  deepEqual(JSON.parse(readFileSync(join(root, "source/memory-snapshot/snapshot.json"))).files, {});
  throws(() => apply(root, [], [{ path, before: "", after: "overwrite unselected file" }]));
});

test("rejects nonunique, overlapping and out-of-scope edits", t => {
  const files = [{ path, content: "a b c b" }];
  const edit = { path, before: "a b", after: "change" };
  for (const edits of [[{ ...edit, before: "b" }], [edit, { ...edit, before: "b c" }],
    [{ ...edit, path: "agent/../../profile/a.md", before: "" }], [{ ...edit, before: "missing" }]]) {
    throws(() => apply(rootFor(t), files, edits));
  }
});

test("tests and reviews the actual changes and requires both checks to pass", async t => {
  const added = "test/new.test.ts";
  for (const [passed, approved] of [[false, true], [true, false], [true, true]]) {
    const root = rootFor(t);
    const calls = [];
    const output = await work(root, id, async step => {
      equal(step.id, id);
      calls.push(step.action);
      if (step.action === "plan") return { paths: [path] };
      if (step.action === "implement") return { edits: [
        { path, before: step.files[0].content, after: "export const example = 1;\n" },
        { path: added, before: "", after: "export const check = 1;\n" },
      ] };
      match(step.diff, /diff --git a\/agent\/agent.ts b\/agent\/agent.ts/);
      match(step.diff, /\+\+\+ b\/test\/new\.test\.ts/);
      match(step.diff, /\+export const example = 1;/);
      equal(step.passed, passed);
      return { approved };
    }, dir => {
      equal(readFileSync(join(dir, "source", path), "utf8"), "export const example = 1;\n");
      return passed;
    });
    deepEqual(calls, ["plan", "implement", "review"]);
    equal(output?.length, passed && approved ? 2 : undefined);
  }
});

test("reports a bounded stage on failure without leaking the underlying error", async t => {
  const calls = [];
  const logs = [];
  t.mock.method(console, "error", (...args) => logs.push(args));
  await rejects(work(rootFor(t), id, async step => {
    if (step.action === "plan") throw new Error("sensitive provider message");
    calls.push(step);
  }), /Work failed/);
  deepEqual(calls, [{ id, action: "failure", stage: "plan" }]);
  deepEqual(logs, [["Cloud work stopped during plan"]]);
});

test("a lost acknowledgement retries the same receipt once without publishing again", async () => {
  for (const lostReplies of [1, 2]) {
    let drafts = 0;
    const calls = [];
    const result = publishAndReport({ id }, async () => {
      drafts++;
      return 42;
    }, async payload => {
      calls.push(payload);
      if (calls.length <= lostReplies) throw new Error("Reply lost");
    });
    if (lostReplies === 1) await result;
    else await rejects(result, /Reply lost/);
    equal(drafts, 1);
    const receipt = { action: "published", id, number: 42 };
    deepEqual(calls, [receipt, receipt]);
  }
});

test("publisher can only create a new branch and draft for the tested commit", async () => {
  let branch;
  const data = { id, base, updated: [{ path, content: "tested contents" }] };
  const writes = [];
  const github = async (endpoint, body) => {
    equal(JSON.stringify([endpoint, body]).includes(id), false);
    if (body) writes.push(endpoint);
    if (endpoint === "git/ref/heads/main") return { object: { sha: base } };
    if (endpoint === "git/commits/" + base) return { tree: { sha: "original" } };
    if (endpoint === "git/trees") {
      equal(body.base_tree, "original");
      deepEqual(body.tree, [{ path: "deputy/" + path, type: "blob", mode: "100644", content: "tested contents" }]);
      return { sha: "tested" };
    }
    if (endpoint === "git/commits") {
      deepEqual(body.parents, [base]);
      equal(body.tree, "tested");
      return { sha: "change" };
    }
    if (endpoint === "git/refs") {
      match(body.ref, /^refs\/heads\/deputy\/factory-[a-f0-9-]{36}$/);
      branch = body.ref.slice("refs/heads/".length);
      deepEqual(body, { ref: "refs/heads/" + branch, sha: "change" });
      return {};
    }
    if (endpoint === "pulls") {
      equal(body.draft, true);
      equal(body.title, "deputy: propose a reviewed change");
      equal(body.body.includes("tested contents"), false);
      equal(body.head, branch);
      equal(body.base, "main");
      throw new Error("publication receipt lost");
    }
    match(endpoint, /^pulls\?state=open/);
    return [{ number: 42, draft: true, head: { ref: branch, sha: "change" }, base: { ref: "main" } }];
  };
  equal(await publish(data, github), 42);
  await rejects(publish({ ...data, updated: [{ path, content: id }] }, github));
  await rejects(publish({ ...data, updated: [{ path: "../private", content: "bad" }] }, github));
  await rejects(publish({ ...data, base: "b".repeat(40) }, github), StaleBase);
  deepEqual(writes, ["git/trees", "git/commits", "git/refs", "pulls"]);
});
