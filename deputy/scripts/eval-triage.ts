import { accessSync, constants, lstatSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";

import { channels, classify, modelEligible, type Channel, type ChatKind } from "../agent/lib/hub/classifier.ts";

const id = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const channel = z.enum(channels);
const example = z.strictObject({ id, kind: z.enum(["dm", "group"]), text: z.string().max(100_000) });
const prediction = z.strictObject({ id, channel });
const ownerLabel = z.strictObject({ id, channel, provenance: z.literal("owner") });
const reference = z.union([
  ownerLabel,
  z.strictObject({ id, channel, provenance: z.literal("consensus") }),
  z.strictObject({ id, channel: z.null(), provenance: z.literal("unresolved") }),
]);

// Only our own diagnostics may reach stderr. Parser, filesystem and model errors can contain private input.
class EvaluationError extends Error {}

function readRows<T extends { id: string }>(source: string, path: string, schema: z.ZodType<T>) {
  const rows = new Map<string, T>();
  let line = 0;
  try {
    if (!lstatSync(path).isFile()) throw new Error();
    const text = new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(path));
    const lines = text.split(/\r?\n/);
    if (lines.at(-1) === "") lines.pop();
    for (const raw of lines) {
      line++;
      const row = schema.parse(JSON.parse(raw));
      // These schemas are flat. Outside JSON strings, each colon marks one property,
      // including duplicates that JSON.parse collapsed after decoding escaped keys.
      const properties = raw.replace(/"(?:\\.|[^"\\])*"/gu, "").split(":").length - 1;
      if (properties !== Object.keys(row).length) {
        throw new EvaluationError(`Duplicate property in ${source} on line ${line}.`);
      }
      if (rows.has(row.id)) throw new EvaluationError(`Duplicate ID in ${source} on line ${line}.`);
      rows.set(row.id, row);
    }
  } catch (error) {
    if (error instanceof EvaluationError) throw error;
    throw new EvaluationError(line ? `Invalid ${source} on line ${line}.` : `Cannot read ${source}.`);
  }
  return rows;
}

type Trial = { kind: ChatKind; text: string; expected: Channel; predicted: Channel };

// Each group contributes one vote, split evenly if duplicate inputs had different predictions.
function metrics(groups: Trial[][]) {
  const counts = () => Object.fromEntries(channels.map((name) => [name, 0])) as Record<Channel, number>;
  const confusion = Object.fromEntries(channels.map((name) => [name, counts()]));
  for (const group of groups) {
    const votes = counts();
    for (const { predicted } of group) votes[predicted]++;
    for (const name of channels) confusion[group[0].expected][name] += votes[name] / group.length;
  }
  let correct = 0;
  const f1 = [];
  for (const name of channels) {
    const hits = confusion[name][name];
    correct += hits;
    const support = channels.reduce((n, other) => n + confusion[name][other] + confusion[other][name], 0);
    if (support) f1.push(2 * hits / support);
  }
  const scored = groups.length;
  return {
    scored, correct, accuracy: scored ? correct / scored : null,
    macroF1: f1.length ? f1.reduce((a, b) => a + b) / f1.length : null, confusion,
  };
}

function uniqueMetrics(trials: Trial[]) {
  const groups = new Map<string, Trial[]>();
  for (const trial of trials) {
    const key = trial.kind + ":" + trial.text.normalize("NFC").trim().toLowerCase().replace(/\s+/gu, " ");
    const group = groups.get(key);
    if (group) group.push(trial);
    else groups.set(key, [trial]);
  }
  const consistent = [...groups.values()].filter((group) => group.every((row) => row.expected === group[0].expected));
  const { scored, accuracy, macroF1 } = metrics(consistent);
  return { scored, conflicts: groups.size - scored, accuracy, macroF1 };
}

async function openApple() {
  // The shipped helper uses extensionless TS imports. Resolve them in memory, without building or starting the hub.
  try {
    if (process.cwd() !== join(import.meta.dirname, "..")) throw new Error();
    accessSync("generated/apple-triage", constants.X_OK);
    const { build } = await import("esbuild");
    const { outputFiles } = await build({
      entryPoints: ["agent/lib/hub/apple-triage.ts"], bundle: true, platform: "node", format: "esm",
      write: false, logLevel: "silent",
    });
    const module: typeof import("../agent/lib/hub/apple-triage") =
      await import("data:text/javascript;base64," + Buffer.from(outputFiles[0].contents).toString("base64"));
    process.env.DEPUTY_APPLE_TRIAGE = "1";
    const helper = module.createAppleTriage();
    if (helper) return helper;
  } catch { /* Do not expose build or subprocess diagnostics. */ }
  throw new EvaluationError("Apple triage unavailable. Run from deputy/ with the local helper installed.");
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true, options: {
      labels: { type: "string" }, predictions: { type: "string" },
      "owner-only": { type: "boolean" }, apple: { type: "boolean" },
    },
  });
  if (positionals.length !== 1 || !positionals[0] || values.labels === "" || values.predictions === "" ||
      (values.apple && values.predictions)) throw new EvaluationError("Specify one dataset and at most one classifier.");
  const cases = readRows("cases", join(positionals[0], "cases.jsonl"), example);
  if (!cases.size) throw new EvaluationError("Empty case set.");
  const references = readRows("references", join(positionals[0], "references.jsonl"), reference);
  const predictions = values.predictions ? readRows("predictions", values.predictions, prediction) : null;
  for (const rows of [references, predictions]) {
    if (rows && (rows.size !== cases.size || [...rows.keys()].some((key) => !cases.has(key)))) {
      throw new EvaluationError("References and any predictions must each cover exactly the case IDs.");
    }
  }
  if (values.labels) {
    for (const [key, row] of readRows("owner labels", values.labels, ownerLabel)) {
      if (!cases.has(key)) throw new EvaluationError("Unknown ID in owner labels.");
      references.set(key, row);
    }
  }

  const provenance = { owner: 0, consensus: 0, unresolved: 0 };
  const total = { dm: 0, group: 0 };
  const trials: Trial[] = [];
  const apple = values.apple ? await openApple() : null;
  let attempted = 0, refused = 0;
  try {
    for (const { id, kind, text } of cases.values()) {
      const ref = references.get(id)!;
      total[kind]++;
      provenance[ref.provenance]++;
      if (ref.channel === null || (values["owner-only"] && ref.provenance !== "owner")) continue;
      let predicted = predictions ? predictions.get(id)!.channel : classify(text, kind).channel;
      // Match the local listener's pending-message gate. A refusal keeps the rules decision.
      if (apple && predicted === "review" && modelEligible(text, kind) && text.trim().split(/\s+/u).length >= 3) {
        attempted++;
        const result = await apple.classify(text, kind).catch(() => {
          throw new EvaluationError("Apple triage unavailable. No score was produced.");
        });
        if (result === null) refused++;
        else predicted = result;
      }
      trials.push({ kind, text, expected: ref.channel, predicted });
    }
  } finally {
    apple?.close();
  }
  function byKind(kind: ChatKind) {
    const rows = trials.filter((row) => row.kind === kind);
    const { scored, correct, accuracy, macroF1 } = metrics(rows.map((row) => [row]));
    return { total: total[kind], scored, correct, accuracy, macroF1, unique: uniqueMetrics(rows) };
  }
  console.log(JSON.stringify({
    classifier: predictions ? "predictions" : attempted ? "rules+apple" : "rules",
    ...(apple && { apple: { attempted, refused } }),
    ownerOnly: Boolean(values["owner-only"]), total: cases.size, provenance, coverage: trials.length / cases.size,
    ...metrics(trials.map((row) => [row])), byKind: { dm: byKind("dm"), group: byKind("group") },
    unique: uniqueMetrics(trials),
  }, null, 2));
}

main().catch((error) => {
  console.error("Triage evaluation failed.", error instanceof EvaluationError ? error.message : "Check the command and inputs.");
  process.exitCode = 1;
});
