import { decryptSecret, encryptSecret, randomToken, sha256 } from "./crypto";
import { diagnostic } from "./diagnostics";
import { readLiveReviewAlert, type ReviewAlert } from "./hub/live-review-status";
import { configuredOwnerScope } from "./owner-scope";
import { getStore, StoreConflictError, type Store } from "./store";

export type ModelProvider = "openai" | "anthropic";
type Selection = { provider: ModelProvider; model: string };
export type EnabledModel = Selection & { revision: string; enabledAt: number };
export type ModelSettingsStatus = {
  version: string;
  configured: Record<ModelProvider, boolean>;
  selection: Selection | null;
  enabled: boolean;
  alert?: ReviewAlert | null;
};

export type ModelSettingsRequest =
  | { action: "status" }
  | { action: "disable"; version: string }
  | { action: "save"; provider: ModelProvider; apiKey: string; version: string }
  | { action: "remove" | "test"; provider: ModelProvider; version: string }
  | { action: "select"; provider: ModelProvider; model: string; enabled: boolean; version: string };

export type ModelSettingsErrorCode =
  | "forbidden" | "invalid_request" | "invalid_key" | "invalid_model" | "missing_key"
  | "permission_denied" | "workspace_required"
  | "quota_exceeded" | "rate_limited" | "unavailable" | "changed" | "timeout";

export class ModelSettingsError extends Error {
  constructor(readonly code: ModelSettingsErrorCode, readonly retryAfterSeconds?: number) {
    super(code);
  }
}

// One compare-and-set binds the selection to its keys. Seal the entire policy as well as each
// provider credential so a status read never needs to open a key and changes can't be spliced in.
type Settings = {
  keys: Partial<Record<ModelProvider, string>>;
  selection: Selection | null;
  activation: { enabledAt: number; revision: string } | null;
};

function settingsKey() {
  const owner = configuredOwnerScope();
  if (!owner) throw new ModelSettingsError("forbidden");
  return `owner-models/v1/${owner}`;
}

async function readSettings(store: Store) {
  const key = settingsKey();
  const record = await store.get<string>(key);
  const settings: Settings = record
    ? JSON.parse(decryptSecret(record.value, key))
    : { keys: {}, selection: null, activation: null };
  return { key, version: record?.version, settings };
}

type Snapshot = Awaited<ReturnType<typeof readSettings>>;

// Keep storage IDs and the worker's activation revision private. Even the empty state is owner-specific.
function publicVersion({ key, version }: Snapshot) {
  return sha256(JSON.stringify([key, version]));
}

function status(store: Store, snapshot: Snapshot): ModelSettingsStatus {
  const { keys, selection, activation } = snapshot.settings;
  const alert = activation && readLiveReviewAlert(store, configuredOwnerScope("railway"), activation.revision);
  return {
    version: publicVersion(snapshot),
    configured: { openai: Boolean(keys.openai), anthropic: Boolean(keys.anthropic) },
    selection: selection && { provider: selection.provider, model: selection.model },
    enabled: Boolean(selection && activation && keys[selection.provider]),
    ...(alert && { alert }),
  };
}

export async function getModelSettings(store = getStore()): Promise<ModelSettingsStatus> {
  return status(store, await readSettings(store));
}

export async function getEnabledModel(store?: Store): Promise<EnabledModel | null> {
  if (!configuredOwnerScope()) return null;
  const { settings: { keys, selection, activation } } = await readSettings(store ?? getStore());
  return selection && activation && keys[selection.provider] ? { ...selection, ...activation } : null;
}

function isProviderKey(provider: ModelProvider, value: string) {
  // Anthropic developer keys may be personal, service-account or legacy workspace keys.
  // Keep Compliance (api01), admin, subscription and other providers' credentials out.
  return provider === "anthropic"
    ? /^sk-ant-(?:usr|svc|api(?!01-)\d{2})-[\w-]{16,512}$/.test(value)
    : /^sk-(?!(?:ant|or|admin)-)[\w-]{16,512}$/.test(value);
}

function textModel(provider: ModelProvider, id: unknown): id is string {
  if (typeof id !== "string" || !/^[a-z0-9][a-z0-9._-]{1,127}$/.test(id) || id.includes("sk-")) return false;
  if (/(?:^|[-_.])(?:audio|image|realtime|transcribe|tts|embedding|moderation|video|search|computer-use)(?:[-_.]|$)/.test(id)) return false;
  return provider === "anthropic" ? /^claude-[a-z0-9]/.test(id) : /^(?:gpt-\d|o\d)/.test(id);
}

function providerHeaders({ key, settings }: Snapshot, provider: ModelProvider, sdkHeaders?: Headers): Headers {
  const sealed = settings.keys[provider];
  if (!sealed) throw new ModelSettingsError("missing_key");
  const apiKey = decryptSecret(sealed, `${key}/${provider}`);
  if (!isProviderKey(provider, apiKey)) throw new ModelSettingsError("invalid_key");
  const headers = new Headers({ "content-type": "application/json" });
  if (provider === "openai") headers.set("authorization", "Bearer " + apiKey);
  else {
    headers.set("x-api-key", apiKey);
    headers.set("anthropic-version", "2023-06-01");
    // The SDK marks both on-demand summaries and later turns that reuse a signed summary.
    const compaction = "compact-2026-09-04";
    if (sdkHeaders?.get("anthropic-beta")?.split(",").some(flag => flag.trim() === compaction)) {
      headers.set("anthropic-beta", compaction);
    }
  }
  return headers;
}

const transport = { redirect: "error", credentials: "omit", cache: "no-store", referrerPolicy: "no-referrer" } as const;

const spendingLimits = new Set([
  "insufficient_quota", "billing_hard_limit_reached", "credit_balance_exhausted", "organization_spend_limit_exceeded",
  "project_spend_limit_exceeded", "api_key_spend_limit_exceeded", "organization_usage_limit_exceeded",
]);

async function providerFailure(response: Response, listingFor?: ModelProvider) {
  const detail = await response.json().catch(() => null);
  const error = detail?.error;
  const spendMessage = /credit balance is too low|^You have reached your specified (?:workspace )?API usage limits/i;
  if (response.status === 402 || spendingLimits.has(error?.code) || error?.type === "insufficient_quota" ||
    error?.type === "billing_error" || error?.details?.error_code === "enforced_spend_limit_reached" ||
    (typeof error?.message === "string" && spendMessage.test(error.message))) {
    return new ModelSettingsError("quota_exceeded");
  }
  if (response.status === 429) {
    const raw = response.headers.get("retry-after") ?? "";
    const seconds = /^\d+$/.test(raw) ? Number(raw) : Math.ceil((Date.parse(raw) - Date.now()) / 1000);
    return new ModelSettingsError("rate_limited", Number.isSafeInteger(seconds) && seconds > 0 ? seconds : undefined);
  }
  // The dashboard can distinguish denied discovery from invalid credentials. Inference
  // still treats both as an auth failure so background reviews pause without retrying.
  if (listingFor && response.status === 403) return new ModelSettingsError("permission_denied");
  if ([401, 403].includes(response.status)) return new ModelSettingsError("invalid_key");
  if (listingFor === "anthropic" && response.status === 400 &&
    typeof error?.message === "string" && /anthropic-workspace-id/i.test(error.message)) {
    return new ModelSettingsError("workspace_required");
  }
  if (response.status === 404 || error?.code === "model_not_found") return new ModelSettingsError("invalid_model");
  return new ModelSettingsError("unavailable");
}

/** Only an explicit owner test or selection may list models. No prompt or inference request. */
async function listModels(snapshot: Snapshot, provider: ModelProvider): Promise<string[]> {
  const url = provider === "openai" ? "https://api.openai.com/v1/models" : "https://api.anthropic.com/v1/models?limit=1000";
  const signal = AbortSignal.timeout(10_000);
  try {
    const response = await fetch(url, { ...transport, method: "GET", signal, headers: providerHeaders(snapshot, provider) });
    if (!response.ok) throw await providerFailure(response, provider);
    const { data } = await response.json();
    if (!Array.isArray(data)) throw new ModelSettingsError("unavailable");
    const models = data.map(model => model?.id).filter(id => textModel(provider, id));
    return [...new Set<string>(models)];
  } catch (error) {
    if (error instanceof ModelSettingsError) throw error;
    throw new ModelSettingsError(signal.aborted ? "timeout" : "unavailable");
  }
}

/** Called only by the authenticated owner settings route. Never expose as an agent tool. */
export async function applyModelSettings(store: Store, input: ModelSettingsRequest) {
  if (input.action !== "save" && input.action !== "test" && input.action !== "select") return apply(store, input);
  const { action, provider } = input;
  try {
    const result = await apply(store, input);
    diagnostic("model.settings", {}, { action, provider, status: "ok" });
    return result;
  } catch (error) {
    const status = error instanceof ModelSettingsError ? error.code : error instanceof StoreConflictError ? "changed" : "unavailable";
    diagnostic("model.settings", {}, { action, provider, status });
    throw error;
  }
}

async function apply(store: Store, input: ModelSettingsRequest) {
  const snapshot = await readSettings(store);
  const { key, version, settings } = snapshot;
  // A stale tab must not validate against a different key or silently undo a later pause.
  if (input.action !== "status" && input.version !== publicVersion(snapshot)) throw new ModelSettingsError("changed");
  switch (input.action) {
    case "status":
      return { status: status(store, snapshot) };
    case "test": {
      const models = await listModels(snapshot, input.provider);
      if ((await store.get(key))?.version !== version) throw new ModelSettingsError("changed");
      return { status: status(store, snapshot), models };
    }
    case "save":
    case "remove": {
      const { provider } = input;
      if (input.action === "save") {
        if (!isProviderKey(provider, input.apiKey)) throw new ModelSettingsError("invalid_key");
        settings.keys[provider] = encryptSecret(input.apiKey, `${key}/${provider}`);
      } else {
        delete settings.keys[provider];
      }
      if (provider === settings.selection?.provider) {
        settings.selection = null;
        settings.activation = null;
      }
      break;
    }
    case "select": {
      const { provider, model, enabled } = input;
      if (!textModel(provider, model) || !(await listModels(snapshot, provider)).includes(model)) {
        throw new ModelSettingsError("invalid_model");
      }
      settings.selection = { provider, model };
      settings.activation = enabled ? { enabledAt: settings.activation?.enabledAt ?? Date.now(), revision: randomToken() } : null;
      break;
    }
    case "disable":
      settings.activation = null;
      break;
  }
  // Do not retry stale owner intent against a different key or a concurrent pause.
  const written = await store.put(key, encryptSecret(JSON.stringify(settings), key), version ? { ifVersion: version } : { ifAbsent: true });
  return { status: status(store, { ...snapshot, version: written }) };
}

const generationEndpoints: Record<ModelProvider, string> = {
  openai: "https://api.openai.com/v1/responses",
  anthropic: "https://api.anthropic.com/v1/messages",
};

/** Give the SDK a non-secret placeholder. Only this transport opens a key, after confirming
 * the current policy on every send, including retries. No caller auth, cookies or overrides. */
export function createModelFetch(store: Store, { provider, model, revision }: EnabledModel): typeof fetch {
  return async (input, init) => {
    const timeout = AbortSignal.timeout(300_000);
    try {
      const request = new Request(input, init);
      if (request.method !== "POST" || generationEndpoints[provider] !== request.url ||
        request.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
        throw new ModelSettingsError("forbidden");
      }
      const body = await request.json();
      if (body?.model !== model) throw new ModelSettingsError("forbidden");
      const snapshot = await readSettings(store);
      const { selection, activation } = snapshot.settings;
      if (!activation || activation.revision !== revision || selection?.provider !== provider || selection.model !== model) {
        throw new ModelSettingsError("changed");
      }
      const response = await fetch(request.url, {
        ...transport, method: "POST", signal: AbortSignal.any([request.signal, timeout]),
        headers: providerHeaders(snapshot, provider, request.headers), body: JSON.stringify(body),
      });
      if (response.ok) {
        const stream = response.headers.get("content-type")?.split(";")[0].trim().toLowerCase() === "text/event-stream";
        const headers = { "content-type": stream ? "text/event-stream" : "application/json" };
        return new Response(response.body, { status: response.status, headers });
      }
      // Provider messages and debug headers can echo credentials. Only pass coarse status to the SDK.
      const { code, retryAfterSeconds } = await providerFailure(response);
      const headers = new Headers();
      if (retryAfterSeconds) headers.set("retry-after", String(retryAfterSeconds));
      return Response.json({ type: "error", error: { code, type: code, message: code } }, { status: response.status, headers });
    } catch (error) {
      if (error instanceof ModelSettingsError) throw error;
      throw new ModelSettingsError(timeout.aborted ? "timeout" : "unavailable");
    }
  };
}
