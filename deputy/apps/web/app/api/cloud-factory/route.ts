import { z } from "zod";
import { implement, isCloudPath, plan, review } from "../../../../../agent/lib/cloud-models";
import { advanceCloud, claimCloud, cloudEnabled, readCloudClaim } from "../../../../../agent/lib/cloud-queue";
import { resolveDeputyModel } from "../../../../../agent/lib/deputy-model";
import { readSmallBody } from "../../../lib/auth";
import { githubFactoryRun } from "../../../lib/github-workflow";

const id = z.string().regex(/^itm_[0-9a-f]{16}$/);
const path = z.string().refine(isCloudPath);
const file = z.strictObject({ path, content: z.string().max(60_000) });
const input = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("ping") }),
  z.strictObject({ action: z.literal("claim") }),
  z.strictObject({ action: z.literal("plan"), id, paths: z.array(path).min(1).max(3_000)
    .refine(paths => paths.join("").length <= 150_000 && new Set(paths).size === paths.length) }),
  z.strictObject({ action: z.literal("implement"), id, files: z.array(file).min(1).max(10)
    .refine(files => files.reduce((total, f) => total + f.content.length, 0) <= 150_000) }),
  z.strictObject({ action: z.literal("review"), id, diff: z.string().min(1).max(100_000),
    passed: z.boolean(), tests: z.string().min(1).max(800) }),
  z.strictObject({ action: z.literal("published"), id, number: z.int().positive() }),
  z.strictObject({ action: z.literal("failure"), id, stage: z.enum(["plan", "implement", "test", "review", "publish", "stale"]) }),
]);

const headers = { "cache-control": "private, no-store" };
const ok = (body: object) => Response.json(body, { headers });
const reject = (status: number) => new Response(null, { status, headers });

function samePaths(expected: string[], actual: string[]) {
  return expected.length === actual.length && new Set(actual).size === actual.length &&
    actual.every(path => expected.includes(path));
}

// A model sees only the files it selected. The trusted workflow computes the
// diff from those edits and runs the checks outside the model's control.
async function processStep(run: string, step: z.infer<typeof input>) {
  if (step.action === "ping") {
    const modelReady = await resolveDeputyModel().then(() => true, () => false);
    return ok({ ok: true, modelReady });
  }
  if (step.action === "claim") return ok({ id: (await claimCloud(run))?.id ?? null });
  const { id } = step;
  // The receipt outlives the original lease. advanceCloud accepts only the
  // publishing holder or a replay of the exact committed run, report and PR.
  if (step.action === "published") {
    await advanceCloud(id, run, "publish", { phase: "draft", role: "Publisher", text: `Opened draft PR #${step.number} for your review.`,
      draftUrl: `https://github.com/keejkrej/deputy/pull/${step.number}` });
    return ok({ ok: true });
  }
  const job = await readCloudClaim(id, run);
  if (!job) return reject(409);
  const feedback = { title: job.title, details: job.details };
  const advance = (expected: Parameters<typeof advanceCloud>[2], update: Parameters<typeof advanceCloud>[3]) =>
    advanceCloud(id, run, expected, update);

  // Reserve each model call *before* awaiting it. A replay, even during an
  // earlier call, cannot charge another turn or skip the independent review.
  switch (step.action) {
    case "plan": {
      await advance("plan", { phase: "planning", role: "Coder", text: "Selecting relevant Deputy source files." });
      const { paths, message } = await plan({ ...feedback, summary: job.summary }, step.paths);
      await advance("planning", { phase: paths.length ? "implement" : "attention", role: "Coder", text: message, paths });
      return ok({ paths });
    }
    case "implement": {
      if (!samePaths(job.paths ?? [], step.files.map(f => f.path))) return reject(400);
      await advance("implement", { phase: "implementing", role: "Coder", text: "Preparing changes in the isolated checkout." });
      const { edits, message } = await implement({ ...feedback, summary: job.summary }, step.files);
      const paths = [...new Set(edits.map(e => e.path))];
      await advance("implementing", { phase: edits.length ? "review" : "attention", role: "Coder", text: message, paths });
      // Board details and agent handoffs stay on Railway. Only the exact
      // replacement operations belong in the public repository workflow.
      return ok({ edits: edits.map(({ path, before, after }) => ({ path, before, after })) });
    }
    case "review": {
      const paths = step.diff.split("\n").filter(line => line.startsWith("diff --git ")).map(line => {
        const match = /^diff --git [ab]\/(\S+) b\/(\S+)$/.exec(line);
        return match && match[1] === match[2] ? match[1] : "";
      });
      if (!paths.length || !samePaths(job.paths ?? [], paths)) return reject(400);
      if (!step.passed) {
        await advance("review", { phase: "attention", role: "Tests", text: "Isolated checks failed. No draft was opened." });
        return ok({ approved: false });
      }
      await advance("review", { phase: "reviewing", role: "Tests", text: "Isolated checks passed. Sending the diff for review." });
      const { approved, message } = await review(feedback, step.diff, step.tests);
      await advance("reviewing", { phase: approved ? "publish" : "attention", role: "Reviewer", text: message });
      return ok({ approved });
    }
    case "failure": {
      // Only a changed base detected before the first GitHub write is safe
      // to release. Other publication errors may have lost a successful response.
      if (step.stage === "stale") {
        await advance("publish", { phase: "attention", role: "Publisher", staleBase: true,
          text: "The main branch changed before publication. Retry to test against the latest version." });
      } else if (job.phase === "publish") {
        await advance("publish", { phase: "publish", role: "Publisher", text: "Check GitHub before retrying. Draft publication is unconfirmed." });
      } else {
        await advance(job.phase, { phase: "attention", role: "Deputy", text: `Cloud work stopped at the ${step.stage} step.` });
      }
      return ok({ ok: true });
    }
  }
}

export async function POST(request: Request) {
  if (!cloudEnabled()) return reject(404);
  if (request.headers.has("origin") || request.headers.has("cookie")) return reject(403);
  const run = await githubFactoryRun(request.headers);
  if (!run) return reject(403);
  if (request.headers.get("content-type") !== "application/json") return reject(415);
  const body = await readSmallBody(request, 1_000_000).catch(() => null);
  if (body === null) return reject(413);
  let step;
  try {
    step = input.parse(JSON.parse(body));
  } catch {
    return reject(400);
  }
  try {
    return await processStep(run, step);
  } catch {
    // Never echo source, provider errors or job metadata to workflow logs.
    return reject(409);
  }
}
