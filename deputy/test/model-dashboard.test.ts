import { createElement, type ComponentType } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";

import { modelAfterTest } from "../agent/lib/deputy-model-default";
import { browserDestination, loginDestination } from "../apps/web/lib/login-destination";
import type { ModelProvider, ModelSettingsErrorCode, ModelSettingsRequest, ModelSettingsStatus } from "../apps/web/lib/model-settings-api";
import { modelErrors, modelRequest } from "../apps/web/app/dashboard/model-request";

vi.mock("@/lib/utils", () => import("../apps/web/lib/utils"));
vi.mock("@/components/ui/button", () => ({ Button: "button" }));
vi.mock("@/components/ui/input", () => ({ Input: "input" }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: vi.fn() }) }));

const version = "a".repeat(64);
const empty: ModelSettingsStatus = { version, configured: { openai: false, anthropic: false }, selection: null, enabled: false };
const active: ModelSettingsStatus = {
  version, configured: { openai: true, anthropic: true }, selection: { provider: "anthropic", model: "claude-example" }, enabled: true,
};

async function controls(status: ModelSettingsStatus, rejectedKey?: ModelProvider) {
  type Props = { status: ModelSettingsStatus; rejectedKey?: ModelProvider; runAction: () => void };
  const { ModelControls } = await vi.importActual<{ ModelControls: ComponentType<Props> }>("../apps/web/app/dashboard/model-settings.tsx");
  return renderToStaticMarkup(createElement(ModelControls, { status, rejectedKey, runAction: vi.fn() }));
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("Deputy model controls", () => {
  it("renders no cached owner controls before confirming the session", async () => {
    const { ModelSettings } = await vi.importActual<{ ModelSettings: ComponentType<{ active?: boolean }> }>("../apps/web/app/dashboard/model-settings.tsx");
    const html = renderToStaticMarkup(createElement(ModelSettings));
    expect(html).toContain("Checking model settings");
    expect(html).not.toMatch(/<input|Key saved|Enable paid|API_KEY|<h1|id="models"/);
    expect(renderToStaticMarkup(createElement(ModelSettings, { active: false }))).not.toMatch(/Checking|<input|Key saved/);
  });

  it("requests a fresh check when the Models pane, document or cached page returns, without polling", async () => {
    const { observeModelVisibility } = await vi.importActual<{
      observeModelVisibility(active: boolean, update: (visible: boolean) => void): () => void;
    }>("../apps/web/app/dashboard/model-settings.tsx");
    const page = new EventTarget();
    const tab = Object.assign(new EventTarget(), { hidden: false });
    vi.stubGlobal("window", page);
    vi.stubGlobal("document", tab);
    const update = vi.fn();
    const inactive = observeModelVisibility(false, update);
    tab.dispatchEvent(new Event("visibilitychange"));
    inactive();
    expect(update.mock.calls).toEqual([[false]]);
    const active = observeModelVisibility(true, update);
    tab.hidden = true;
    tab.dispatchEvent(new Event("visibilitychange"));
    tab.hidden = false;
    tab.dispatchEvent(new Event("visibilitychange"));
    page.dispatchEvent(new Event("pagehide"));
    page.dispatchEvent(new Event("pageshow"));
    page.dispatchEvent(new Event("pageshow"));
    active();
    page.dispatchEvent(new Event("pagehide"));
    expect(update.mock.calls).toEqual([[false], [true], [false], [true], [false], [true]]);
  });

  it("keeps feedback from a completed action only for the same verified settings", async () => {
    type Feedback = { version?: string; notice?: string; error?: ModelSettingsErrorCode };
    const { checkedModelFeedback } = await vi.importActual<{
      checkedModelFeedback(previous: Feedback, version: string): Feedback;
    }>("../apps/web/app/dashboard/model-settings.tsx");
    for (const result of [{ error: "invalid_key" }, { error: "quota_exceeded" }, { notice: "Key saved." }] as const) {
      const feedback = { ...result, version };
      expect(checkedModelFeedback(feedback, version)).toEqual(feedback);
      expect(checkedModelFeedback(feedback, "b".repeat(64))).toEqual({});
    }
    expect(checkedModelFeedback({ error: "forbidden" }, version)).toEqual({});
    expect(checkedModelFeedback({ error: "unavailable" }, version)).toEqual({});
  });

  it("explains a rejected Anthropic save beside that field without blaming the selected OpenAI key", async () => {
    const { modelFailureFeedback } = await vi.importActual<{
      modelFailureFeedback(request: ModelSettingsRequest, error: ModelSettingsErrorCode): { rejectedKey?: ModelProvider };
    }>("../apps/web/app/dashboard/model-settings.tsx");
    const feedback = modelFailureFeedback({
      action: "save", provider: "anthropic", apiKey: "synthetic-only", version,
    }, "invalid_key");
    expect(feedback).toEqual({ version, rejectedKey: "anthropic" });
    const html = await controls({
      ...active, configured: { openai: true, anthropic: false }, selection: { provider: "openai", model: "gpt-6.3-astra" },
    }, feedback.rejectedKey);
    expect(html).toContain("Active · OpenAI gpt-6.3-astra");
    expect(html).toContain("couldn’t save the Anthropic key");
    expect(html).toContain("Nothing was sent to Anthropic.");
    expect(html).toContain('aria-invalid="true"');
    expect(html).toContain('aria-describedby="anthropic-key-error"');
    expect(html).not.toMatch(/synthetic-only|Invalid API key|Replace the saved/);
    for (const error of ["invalid_key", "permission_denied", "workspace_required", "quota_exceeded", "rate_limited"] as const) {
      expect(modelFailureFeedback({ action: "test", provider: "anthropic", version }, error))
        .toEqual({ version, error, provider: "anthropic" });
    }
    expect(modelErrors.permission_denied).toContain("list models");
    expect(modelErrors.workspace_required).toContain("one workspace");
  });

  it("discards only the abandoned replacement's format error on cancel", async () => {
    type Feedback = { version: string; rejectedKey?: ModelProvider; error?: ModelSettingsErrorCode };
    const { cancelKeyFeedback } = await vi.importActual<{
      cancelKeyFeedback(previous: Feedback, provider: ModelProvider): Partial<Feedback>;
    }>("../apps/web/app/dashboard/model-settings.tsx");
    const rejected = { version, rejectedKey: "anthropic" } as const;
    expect(cancelKeyFeedback(rejected, "anthropic")).toEqual({});
    expect(cancelKeyFeedback(rejected, "openai")).toBe(rejected);
    const remoteError = { version, error: "permission_denied" } as const;
    expect(cancelKeyFeedback(remoteError, "anthropic")).toBe(remoteError);
  });

  it("refreshes the dashboard for committed edits, review alerts and expired owner state", async () => {
    const { shouldRefreshModelSummary } = await vi.importActual<{
      shouldRefreshModelSummary(previous?: ModelSettingsStatus, current?: ModelSettingsStatus, error?: ModelSettingsErrorCode): boolean;
    }>("../apps/web/app/dashboard/model-settings.tsx");
    expect(shouldRefreshModelSummary(undefined, active)).toBe(false);
    expect(shouldRefreshModelSummary(active, { ...active })).toBe(false);
    expect(shouldRefreshModelSummary(active, { ...active, version: "b".repeat(64) })).toBe(true);
    expect(shouldRefreshModelSummary(active, { ...empty, version: "c".repeat(64) })).toBe(true);
    for (const alert of ["quota", "auth", "model"] as const) {
      expect(shouldRefreshModelSummary(active, { ...active, alert })).toBe(true);
      expect(shouldRefreshModelSummary({ ...active, alert }, active)).toBe(true);
    }
    expect(shouldRefreshModelSummary(undefined, undefined, "forbidden")).toBe(true);
    expect(shouldRefreshModelSummary(active, undefined, "changed")).toBe(true);
    expect(shouldRefreshModelSummary(active, undefined, "timeout")).toBe(false);
    expect(shouldRefreshModelSummary(active, active, "invalid_key")).toBe(false);
  });

  it("preserves only the exact models fragment across login", () => {
    const target = "/dashboard#models";
    expect(browserDestination(new URL("https://example.test" + target))).toBe(target);
    expect(loginDestination(target)).toBe(target);
    expect(loginDestination(target + "?secret=example")).toBe("/dashboard");
    expect(loginDestination("https://example.test" + target)).toBe("/");
  });

  it("uses unnamed empty password inputs and offers no paid action before setup", async () => {
    const html = await controls(empty);
    for (const text of ["OpenAI", "Anthropic", "No key", "Save key", "Paused", "only by Deputy", "T3 agents use their existing connections"]) {
      expect(html).toContain(text);
    }
    const inputs = html.match(/<input\b[^>]*>/g)!;
    expect(inputs).toHaveLength(2);
    expect(inputs.find(input => input.includes('aria-label="OpenAI API key"'))).toContain('placeholder="OPENAI_API_KEY"');
    expect(inputs.find(input => input.includes('aria-label="Anthropic API key"'))).toContain('placeholder="ANTHROPIC_API_KEY"');
    for (const input of inputs) {
      expect(input).toContain('type="password"');
      expect(input).toContain('autoComplete="off"');
      expect(input).not.toMatch(/ (name|value)=/);
    }
    expect(html).not.toMatch(/Enable paid|Remove key|Replace key|Test key/);
  });

  it("shows stored key actions and distinguishes an active model from a paused selection", async () => {
    const html = await controls(active);
    for (const label of ["OpenAI", "Anthropic", "Test key", "Replace", "Remove", "claude-example", "Pause"]) {
      expect(html).toContain(label);
    }
    expect(html).not.toContain('type="password"');
    const paused = await controls({ ...active, enabled: false });
    expect(paused).toContain("Paused");
    expect(paused).toContain("Enable paid");
    expect(paused).not.toContain(">Pause<");
    for (const text of ["new WhatsApp", "IMAP mail", "Testing only lists models", "send replies or run tools"]) expect(paused).toContain(text);
  });

  it("suggests Astra or Opus Low only when listed and preserves explicit choices", async () => {
    const astra = "gpt-6.3-astra";
    const models = ["gpt-5.5", astra];
    expect(modelAfterTest("openai", models, "", null)).toBe(astra);
    expect(modelAfterTest("openai", ["gpt-5.5", "gpt-6-astra"], "", null)).toBe("");
    expect(modelAfterTest("openai", models, "gpt-5.5", null)).toBe("gpt-5.5");
    expect(modelAfterTest("openai", models, "", { provider: "openai", model: "gpt-5.5" })).toBe("gpt-5.5");
    expect(modelAfterTest("openai", models, "gpt-4.1", null)).toBe("");
    expect(modelAfterTest("openai", models, "", active.selection)).toBe("");
    const opus = "claude-opus-5-6";
    expect(modelAfterTest("anthropic", ["claude-example", opus], "", null)).toBe(opus);
    expect(modelAfterTest("anthropic", ["claude-example", opus], "", active.selection)).toBe("claude-example");
    expect(modelAfterTest("anthropic", ["claude-example"], "", null)).toBe("");
    expect(await controls({ ...active, selection: { provider: "anthropic", model: opus } })).toContain("Low reasoning effort");
    const html = await controls({ ...active, selection: { provider: "openai", model: astra }, enabled: false });
    expect(html).toContain("Low reasoning effort");
    expect(html).toContain("Enable paid use");
    expect(html).not.toContain(">Pause<");
  });

  it("explains blocked WhatsApp reviews and offers an explicit retry of the selected model", async () => {
    for (const alert of ["quota", "auth", "model"] as const) {
      const html = await controls({ ...active, alert });
      expect(html).toContain("WhatsApp reviews paused");
      expect(html).toContain("Resume reviews");
      expect(html).toContain(alert === "quota" ? "quota" : alert === "auth" ? "Check the active Anthropic key and its model permissions" : "another model");
      if (alert === "auth") expect(html).not.toContain("Invalid API key");
      expect(html).toContain(">Pause<");
    }
  });

  it("posts keys only to the same-origin settings endpoint and never sends an enable flag on save or test", async () => {
    const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ ok: true, status: empty }));
    const save = { action: "save", provider: "openai", apiKey: "synthetic-only", version } as const;
    await modelRequest(save);
    await modelRequest({ action: "test", provider: "openai", version });
    expect(fetch).toHaveBeenCalledTimes(2);
    const requests = fetch.mock.calls.map(([url, options]) => {
      expect(url).toBe("/api/model-settings");
      expect(options).toMatchObject({
        method: "POST", cache: "no-store", credentials: "same-origin", redirect: "error",
        headers: { "content-type": "application/json", "x-deputy-settings": "1" },
      });
      return JSON.parse(String(options?.body));
    });
    expect(requests).toEqual([save, { action: "test", provider: "openai", version }]);
  });

  it("discards error bodies and network diagnostics, preserving only actionable settings codes", async () => {
    const fetch = vi.spyOn(globalThis, "fetch");
    for (const code of ["forbidden", "invalid_key", "permission_denied", "workspace_required", "quota_exceeded", "missing_key", "invalid_model", "rate_limited"]) {
      fetch.mockResolvedValueOnce(Response.json({ ok: false, code, error: "synthetic-only" }, { status: 400 }));
      expect(await modelRequest({ action: "test", provider: "anthropic", version })).toEqual({ ok: false, code });
    }
    fetch.mockRejectedValueOnce(new Error("synthetic-only"));
    expect(await modelRequest({ action: "status" })).toEqual({ ok: false, code: "unavailable" });
  });
});
