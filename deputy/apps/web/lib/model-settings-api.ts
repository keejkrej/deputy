import type { ModelSettingsErrorCode, ModelSettingsStatus } from "../../../agent/lib/model-settings";

export type { ModelProvider, ModelSettingsErrorCode, ModelSettingsRequest, ModelSettingsStatus } from "../../../agent/lib/model-settings";
export const MODEL_SETTINGS_ENDPOINT = "/api/model-settings";

export type ModelSettingsResponse =
  | { ok: true; status: ModelSettingsStatus; models?: string[] }
  | { ok: false; code: ModelSettingsErrorCode; error: string; retryAfterSeconds?: number };
