import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished } from "vitest";

const cases = [
  { id: "case_a", kind: "dm", text: "Thanks!" },
  { id: "case_b", kind: "dm", text: "  THANKS! " },
  { id: "case_c", kind: "group", text: "Thanks!" },
  { id: "case_d", kind: "group", text: "Can you check this?" },
  { id: "case_e", kind: "group", text: "Private synthetic marker" },
];
const references = [
  { id: "case_e", channel: null, provenance: "unresolved" },
  { id: "case_d", channel: "requests", provenance: "consensus" },
  { id: "case_c", channel: "review", provenance: "consensus" },
  { id: "case_b", channel: "social", provenance: "consensus" },
  { id: "case_a", channel: "social", provenance: "consensus" },
];

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "deputy-eval-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  function write(name: string, rows: unknown[]) {
    const file = join(dir, name + ".jsonl");
    writeFileSync(file, rows.map((row) => JSON.stringify(row) + "\n").join(""), { mode: 0o600 });
    return file;
  }
  write("cases", cases);
  write("references", references);
  function run(...args: string[]) {
    return spawnSync(process.execPath, ["scripts/eval-triage.ts", dir, ...args], {
      encoding: "utf8", env: { DEPUTY_APPLE_TRIAGE: "1" },
    });
  }
  function report(...args: string[]) {
    const result = run(...args);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stderr).toBe("");
    expect(result.stdout).not.toMatch(/case_|Private synthetic marker|Thanks|check this/i);
    return JSON.parse(result.stdout);
  }
  return { dir, write, run, report };
}

it("scores the shipped rules by ID, excludes unresolved labels and separates groups from DMs", () => {
  const { report } = fixture();
  const score = report();
  expect(score).toMatchObject({
    classifier: "rules", total: 5, scored: 4, coverage: 0.8, correct: 3, accuracy: 0.75,
    provenance: { owner: 0, consensus: 4, unresolved: 1 },
    confusion: { social: { social: 2 }, review: { social: 1 }, requests: { requests: 1 } },
    byKind: { dm: { total: 2, scored: 2, accuracy: 1 }, group: { total: 3, scored: 2, accuracy: 0.5 } },
    unique: { scored: 3, conflicts: 0 },
  });
  expect(score.macroF1).toBeCloseTo((1 + 0.8 + 0) / 3);
  expect(score.unique.accuracy).toBeCloseTo(2 / 3);
  expect(report("--owner-only")).toMatchObject({
    scored: 0, coverage: 0, accuracy: null, macroF1: null, unique: { scored: 0, accuracy: null },
  });
});

it("applies independent owner overrides and flags conflicting labels on repeated inputs", () => {
  const { write, report } = fixture();
  const labels = write("owner", [
    { id: "case_b", channel: "updates", provenance: "owner" },
    { id: "case_e", channel: "review", provenance: "owner" },
  ]);
  expect(report("--labels", labels)).toMatchObject({
    scored: 5, correct: 3, provenance: { owner: 2, consensus: 3, unresolved: 0 },
    unique: { scored: 3, conflicts: 1 },
  });
  expect(report("--labels", labels, "--owner-only")).toMatchObject({
    scored: 2, coverage: 0.4, correct: 1, accuracy: 0.5, unique: { scored: 2, conflicts: 0 },
  });
});

it("joins independent predictions by ID and gives repeated inputs equal total weight", () => {
  const { write, report } = fixture();
  const predictions = write("predictions", [
    { id: "case_e", channel: "plans" }, { id: "case_c", channel: "review" },
    { id: "case_d", channel: "requests" }, { id: "case_a", channel: "social" },
    { id: "case_b", channel: "review" },
  ]);
  const score = report("--predictions", predictions);
  expect(score).toMatchObject({
    classifier: "predictions", scored: 4, correct: 3, confusion: { social: { social: 1, review: 1 } },
    unique: { scored: 3, conflicts: 0 },
  });
  expect(score.unique.accuracy).toBeCloseTo(2.5 / 3);
});

it("refuses to load an Apple helper from an unrelated working directory", () => {
  const { dir } = fixture();
  const result = spawnSync(process.execPath, [join(process.cwd(), "scripts/eval-triage.ts"), dir, "--apple"], {
    cwd: dir, encoding: "utf8", env: {},
  });
  expect(result.status).toBe(1);
  expect(result.stderr).toMatch(/Apple triage unavailable/);
  expect(result.stdout).toBe("");
});

it("rejects duplicate JSON keys, including escaped spellings, and accepts punctuation inside text", () => {
  const { write, run, report } = fixture();
  write("cases", [{ ...cases[0], text: 'He said "key": "value" at 10:30 \\o/' }, ...cases.slice(1)]);
  expect(report().scored).toBe(4);
  const file = write("references", []);
  for (const duplicate of ['"channel":"secret",', '"proven\\u0061nce":"secret",']) {
    const lines = references.map((row) => JSON.stringify(row));
    lines[1] = "{" + duplicate + lines[1].slice(1);
    writeFileSync(file, lines.join("\n"));
    const result = run();
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toMatch(/Duplicate property in references on line 2/);
    expect(result.stderr).not.toContain("secret");
  }
});

it("rejects malformed, ambiguous or incomplete inputs without echoing paths, IDs or content", () => {
  const { run, write } = fixture();
  function rejects(...args: string[]) {
    const result = run(...args);
    expect(result.status).toBe(1);
    expect(result.stdout).toBe("");
    expect(result.stderr).toMatch(/triage/i);
    expect(result.stderr).not.toMatch(/case_|synthetic|secret|thanks|check this|deputy-eval-|\n\s+at /i);
  }
  const labels = write("secret", [{ id: "case_a", channel: "social" }]);
  rejects("--predictions", labels);
  rejects("--predictions", labels, "--apple");
  const all = write("both", cases.map(({ id }) => ({ id, channel: "review" })));
  rejects("--predictions", all, "--labels", all);
  rejects("--labels", all);
  rejects("--labels", write("secret", [{ id: "case_secret", channel: "review", provenance: "owner" }]));
  rejects("--labels", write("secret", [{ id: "case_a", channel: "secret", provenance: "owner" }]));
  rejects("--labels", write("secret", [references[1]]));
  write("references", references.slice(1));
  rejects();
  write("references", [{ ...references[0], channel: "review" }, ...references.slice(1)]);
  rejects();
  write("references", [...references, references[0]]);
  rejects();
  write("references", references);
  write("cases", [{ ...cases[0], prediction: "social" }, ...cases.slice(1)]);
  rejects();
  write("cases", [{ ...cases[0], id: "secret id" }, ...cases.slice(1)]);
  rejects();
  writeFileSync(write("cases", []), '{"text":"Private synthetic marker"');
  rejects();
});
