type Release = {
  revisionStatus: "verified" | "dirty" | "unknown";
  revision?: string;
  sourceDigest?: string;
};

/** Reconstruct the allowlist. Neither the manifest nor the environment is a log payload. */
export function releaseRecord(text?: string): Release {
  if (text && text.length <= 512) {
    try {
      const { revisionStatus, revision, sourceDigest } = JSON.parse(text);
      if (typeof sourceDigest === "string" && /^[0-9a-f]{64}$/.test(sourceDigest)) {
        if (revisionStatus === "verified" && typeof revision === "string" && /^[0-9a-f]{40}$/.test(revision)) {
          return { revisionStatus, revision, sourceDigest };
        }
        if (revisionStatus === "dirty" || revisionStatus === "unknown") return { revisionStatus, sourceDigest };
      }
    } catch {
      // Local builds and unreadable records must never be attributed to a commit.
    }
  }
  return { revisionStatus: "unknown" };
}

export function releaseFields(env: Readonly<Record<string, string | undefined>> = process.env) {
  const deploymentId = env.RAILWAY_DEPLOYMENT_ID;
  return {
    ...releaseRecord(env.DEPUTY_RELEASE),
    ...(deploymentId && /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(deploymentId) ? { deploymentId } : {}),
  };
}
