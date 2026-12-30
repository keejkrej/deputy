import type { ModelProvider, ModelSettingsStatus } from "./model-settings";

/** Suggested only when the owner's key lists this exact API ID. */
export const DEPUTY_DEFAULT_MODELS = { openai: "gpt-6.3-astra", anthropic: "claude-opus-5-6" } as const;
export const DEPUTY_DEFAULT_EFFORT = "low";

export function modelAfterTest(
  provider: ModelProvider, models: readonly string[], current: string, saved: ModelSettingsStatus["selection"],
) {
  const preferred = current || (saved ? saved.provider === provider ? saved.model : "" : DEPUTY_DEFAULT_MODELS[provider]);
  return models.includes(preferred) ? preferred : "";
}
