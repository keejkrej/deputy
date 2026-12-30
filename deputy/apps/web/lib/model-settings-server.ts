import { z } from "zod";

import { applyModelSettings, ModelSettingsError } from "../../../agent/lib/model-settings";
import { getStore, StoreConflictError } from "../../../agent/lib/store";
import { readSmallBody } from "./auth";
import { MODEL_SETTINGS_ENDPOINT, type ModelSettingsErrorCode, type ModelSettingsRequest, type ModelSettingsResponse } from "./model-settings-api";
import { hasOwnerSession, isTrustedOrigin } from "./owner";

const provider = z.enum(["openai", "anthropic"]);
const version = z.string().regex(/^[a-f0-9]{64}$/);
const MAX_BODY_BYTES = 4096;
const requestSchema = z.union([
  z.strictObject({ action: z.literal("status") }),
  z.strictObject({ action: z.literal("disable"), version }),
  z.strictObject({ action: z.literal("save"), provider, apiKey: z.string(), version }),
  z.strictObject({ action: z.enum(["test", "remove"]), provider, version }),
  z.strictObject({ action: z.literal("select"), provider, model: z.string(), enabled: z.boolean(), version }),
]);

const failures: Record<ModelSettingsErrorCode, [number, string]> = {
  forbidden: [403, "Sign in as the Deputy owner and try again."],
  invalid_request: [400, "Check the settings and try again."],
  invalid_key: [422, "Check the API key for this provider."],
  permission_denied: [422, "The provider denied access to the model list."],
  workspace_required: [422, "Use an Anthropic key scoped to one workspace."],
  invalid_model: [422, "Choose an available text model for this provider."],
  missing_key: [409, "Save an API key for this provider first."],
  quota_exceeded: [429, "Check the provider's API balance or spending limit."],
  rate_limited: [429, "The provider is rate limiting requests. Try again later."],
  changed: [409, "Model settings changed. Refresh and try again."],
  timeout: [504, "The provider did not respond in time."],
  unavailable: [503, "Model settings are unavailable. Try again later."],
};

function reply(body: ModelSettingsResponse, status = 200) {
  const headers = new Headers({ "cache-control": "private, no-store", "referrer-policy": "no-referrer" });
  if (!body.ok && body.retryAfterSeconds) headers.set("retry-after", String(body.retryAfterSeconds));
  return Response.json(body, { status, headers });
}

function failure(code: ModelSettingsErrorCode, status = failures[code][0], retryAfterSeconds?: number) {
  return reply({ ok: false, code, error: failures[code][1], retryAfterSeconds }, status);
}

export async function modelSettings(request: Request): Promise<Response> {
  if (request.method !== "POST") return failure("invalid_request", 405);
  const site = request.headers.get("sec-fetch-site");
  // No anonymous local development, bearer, or ingestion credential can manage a paid key.
  if (!hasOwnerSession(request.headers) || !isTrustedOrigin(request) || request.headers.has("authorization") ||
    request.headers.get("x-deputy-settings") !== "1" || (site !== null && site !== "same-origin")) return failure("forbidden");
  const url = new URL(request.url);
  if (url.pathname !== MODEL_SETTINGS_ENDPOINT || url.search || url.hash || !request.body) return failure("invalid_request");
  if (request.headers.has("content-encoding") ||
    !/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(request.headers.get("content-type") ?? "")) {
    return failure("invalid_request", 415);
  }
  const size = request.headers.get("content-length");
  if (size !== null && !/^\d+$/.test(size)) return failure("invalid_request");
  if (Number(size) > MAX_BODY_BYTES) return failure("invalid_request", 413);
  const text = await readSmallBody(request, MAX_BODY_BYTES).catch(() => null);
  if (text === null) return failure("invalid_request", 413);
  let input: ModelSettingsRequest;
  try {
    input = requestSchema.parse(JSON.parse(text));
  } catch {
    return failure("invalid_request");
  }
  try {
    return reply({ ok: true, ...await applyModelSettings(getStore(), input) });
  } catch (error) {
    if (error instanceof ModelSettingsError) return failure(error.code, undefined, error.retryAfterSeconds);
    if (error instanceof StoreConflictError) return failure("changed");
    return failure("unavailable");
  }
}
