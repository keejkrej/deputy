import {
  MODEL_SETTINGS_ENDPOINT, type ModelSettingsErrorCode, type ModelSettingsRequest, type ModelSettingsResponse,
} from "../../lib/model-settings-api";

export const modelErrors: Record<ModelSettingsErrorCode, string> = {
  forbidden: "Sign in to your hosted dashboard to manage Deputy’s API keys.",
  invalid_request: "Check the provider and key, then try again.",
  invalid_key: "Invalid API key. Check the saved key or replace it.",
  permission_denied: "Permission denied. Check that the key can list models.",
  workspace_required: "This key requires a workspace. Use an API key scoped to one workspace.",
  invalid_model: "That model isn’t available. Test the key again and choose another model.",
  missing_key: "Save a key for this provider first.",
  quota_exceeded: "The provider’s API quota is exhausted. Check the account’s usage limit or billing.",
  rate_limited: "Too many requests. Wait a moment and try again.",
  unavailable: "Couldn’t confirm the settings. Refresh before trying again.",
  changed: "These settings changed elsewhere. Refresh to see the latest selection.",
  timeout: "The request timed out. Refresh to check the current settings.",
};

type Result = Extract<ModelSettingsResponse, { ok: true }> | { ok: false; code: ModelSettingsErrorCode };

// Keep raw error text, request data and transport diagnostics out of component state.
export async function modelRequest(request: ModelSettingsRequest, signal?: AbortSignal): Promise<Result> {
  const timeout = AbortSignal.timeout(20_000);
  try {
    const response = await fetch(MODEL_SETTINGS_ENDPOINT, {
      method: "POST", cache: "no-store", credentials: "same-origin", redirect: "error",
      headers: { "content-type": "application/json", "x-deputy-settings": "1" },
      body: JSON.stringify(request), signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    if (response.status === 401 || response.status === 403) return { ok: false, code: "forbidden" };
    const result: ModelSettingsResponse = await response.json();
    if (response.ok && result.ok && result.status.version) return result;
    if (!result.ok && Object.hasOwn(modelErrors, result.code)) return { ok: false, code: result.code };
  } catch {
    if (timeout.aborted) return { ok: false, code: "timeout" };
  }
  return { ok: false, code: "unavailable" };
}
