import { createRemoteJWKSet, jwtVerify } from "jose";
import { z } from "zod";

// Pin the issuer's discovery metadata, never a URL supplied by the caller.
const issuer = "https://token.actions.githubusercontent.com";
const keys = createRemoteJWKSet(new URL("/.well-known/jwks", issuer));
const workflow = "keejkrej/deputy/.github/workflows/deputy-factory.yml@refs/heads/main";
const identity = z.object({
  repository: z.literal("keejkrej/deputy"),
  repository_id: z.literal("1517878870"),
  repository_owner_id: z.literal("86006170"),
  repository_visibility: z.literal("public"),
  sub: z.literal("repo:keejkrej@86006170/deputy@1517878870:ref:refs/heads/main"),
  ref: z.literal("refs/heads/main"),
  event_name: z.enum(["schedule", "workflow_dispatch"]),
  runner_environment: z.literal("github-hosted"),
  workflow_ref: z.literal(workflow),
  job_workflow_ref: z.literal(workflow).optional(),
  sha: z.string().regex(/^[0-9a-f]{40}$/),
  workflow_sha: z.string(),
  job_workflow_sha: z.string().optional(),
  run_id: z.string().regex(/^[1-9]\d{0,19}$/),
  run_attempt: z.string().regex(/^[1-9]\d{0,8}$/),
});

// Pin GitHub's immutable subject. A run can obtain a fresh
// short-lived token for every step, but cannot take over a different run's job.
export async function githubFactoryRun(headers: Headers): Promise<string | null> {
  const authorization = headers.get("authorization");
  if (!authorization?.startsWith("Bearer ") || authorization.length > 16_384) return null;
  try {
    const { payload } = await jwtVerify(authorization.slice(7), keys, {
      issuer, audience: "deputy-factory", algorithms: ["RS256"], maxTokenAge: "5m",
      requiredClaims: ["sub", "exp", "iat"],
    });
    const job = identity.parse(payload);
    if (job.workflow_sha !== job.sha || (job.job_workflow_sha !== undefined && job.job_workflow_sha !== job.sha)) return null;
    return `${job.run_id}:${job.run_attempt}:${job.sha}`;
  } catch {
    return null;
  }
}
