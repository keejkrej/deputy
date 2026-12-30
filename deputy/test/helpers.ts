import { mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { DuplicateDeliveryError, type SessionStarter } from "../agent/lib/broker/broker";
import { parseCatalog } from "../agent/lib/broker/triggers";
import type { MemorySnapshot } from "../agent/lib/memory";
import { fileStore } from "../agent/lib/store";

const project = join(import.meta.dirname, "..");

export function readDir(dir: string): Record<string, string> {
  return Object.fromEntries(readdirSync(join(project, dir)).map((name) => [name, readFileSync(join(project, dir, name), "utf8")]));
}

/** The shipped triggers and prompts, plus any overrides. */
export function shippedFiles(extra: { triggers?: Record<string, string>; prompts?: Record<string, string> } = {}) {
  return {
    triggers: { ...readDir("triggers"), ...extra.triggers },
    prompts: { ...readDir("prompts"), ...extra.prompts },
  };
}

/** Parsed with an explicit environment (default: none), so the developer's shell can't change results. */
export function shippedCatalog(extra?: Parameters<typeof shippedFiles>[0], env: Record<string, string | undefined> = {}) {
  return parseCatalog(shippedFiles(extra), env);
}

export function tempStore() {
  return fileStore(mkdtempSync(join(tmpdir(), "deputy-test-")));
}

export const memory: MemorySnapshot = {
  createdAt: "2026-12-17T00:00:00.000Z",
  commit: null,
  files: {
    "devices/desk1/repos/sample__project.md": "# sample/project\nExample project. Check the README.",
    "devices/desk1/preferences.md": "# Preferences\nVerify for real.",
    "profile/README.md": "# Profile\nWorks with T3 Code on several machines.",
  },
};

/** Records sends. Like eve, a reused idempotency key is ignored; with `confirm` that throws. */
export function recordingStarter() {
  const calls: { address: string; message: string; idempotencyKey: string; title: string; confirm?: boolean; awaitTurnMs?: number }[] = [];
  const seen = new Map<string, string>();
  const keys = new Set<string>();
  const startSession: SessionStarter = async (address, message, options) => {
    calls.push({ address, message, ...options });
    const duplicate = keys.has(options.idempotencyKey);
    keys.add(options.idempotencyKey);
    if (duplicate && options.confirm) throw new DuplicateDeliveryError(options.idempotencyKey, "ignored");
    const existing = seen.get(address);
    if (existing) return existing;
    const id = `ses_${seen.size + 1}`;
    seen.set(address, id);
    return id;
  };
  return { calls, startSession };
}

/** An eve `ctx.session` as tools and approval policies see it. */
export function fakeSession(kind: "owner" | "ingest" | "schedule" | "app" | "anonymous" | "anonymous-principal") {
  const owner = { authenticator: "oidc", principalId: "https://oidc.vercel.com/sample:owner", principalType: "service", attributes: {} };
  const ingest = { authenticator: "deputy-ingest", principalId: "ingest:manual", principalType: "service", attributes: {} };
  const app = { authenticator: "app", principalId: "eve:app", principalType: "runtime", attributes: {} };
  // eve's `none()` principal: an object with principalType "anonymous", not null.
  const anonymousPrincipal = { authenticator: "none", principalId: "anonymous", principalType: "anonymous", attributes: {} };
  const auth = { owner, ingest, schedule: owner, app, anonymous: null, "anonymous-principal": anonymousPrincipal }[kind];
  return {
    id: "ses_test",
    auth: { current: auth, initiator: kind === "app" ? ingest : auth },
    turn: { id: "turn_1", sequence: 1 },
    ...(kind === "schedule" ? { schedule: { id: "follow-up" } } : {}),
  };
}

/** The `ctx` an eve tool's `execute` and `approval` get, enough for this app's tools. */
export function fakeToolContext(kind: Parameters<typeof fakeSession>[0], toolName: string, toolInput?: unknown) {
  return { session: fakeSession(kind), callId: "call_1", toolName, toolInput, abortSignal: new AbortController().signal } as never;
}
