import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createModelFetch, getEnabledModel, getModelSettings } from "../agent/lib/model-settings";
import { configuredOwnerScope } from "../agent/lib/owner-scope";
import * as stores from "../agent/lib/store";
import { modelRequest } from "../apps/web/app/dashboard/model-request";
import { MODEL_SETTINGS_ENDPOINT } from "../apps/web/lib/model-settings-api";
import { modelSettings } from "../apps/web/lib/model-settings-server";
import { ownerAuth, ownerCookie } from "../apps/web/lib/owner";
import { diagnosticRows } from "./diagnostic-rows";

const origin = "https://deputy.example";
const random = () => randomBytes(32).toString("base64url");
const openai = "sk-proj-" + random();
const anthropic = "sk-ant-api03-" + random();
const save = { action: "save", provider: "openai", apiKey: openai };
const select = { action: "select", provider: "openai", model: "gpt-6.3-astra", enabled: true };
const ask = { action: "test", provider: "openai" };
const models = (...ids: string[]) => Response.json({ data: ids.map(id => ({ id })) });
const remote = vi.fn<typeof fetch>();
let cookie: string;
let version: string;
let root: string;
let store: ReturnType<typeof stores.sqliteStore>;

beforeEach(async () => {
  vi.stubEnv("NODE_ENV", "production");
  vi.stubEnv("PUBLIC_BASE_URL", origin);
  vi.stubEnv("DEPUTY_RAILWAY_CLIENT_ID", "client");
  vi.stubEnv("DEPUTY_OWNER_RAILWAY_USER_ID", "owner");
  vi.stubEnv("DEPUTY_SESSION_SECRET", random());
  vi.stubEnv("DEPUTY_ENCRYPTION_KEY", randomBytes(32).toString("base64"));
  vi.stubGlobal("fetch", remote.mockReset().mockRejectedValue(new Error("Unexpected network request")));
  cookie = ownerCookie(ownerAuth()!).split(";")[0];
  root = mkdtempSync(join(tmpdir(), "deputy-models-"));
  store = stores.sqliteStore(root);
  version = (await getModelSettings(store)).version;
  vi.spyOn(stores, "getStore").mockReturnValue(store);
});

afterEach(() => {
  store.close();
  rmSync(root, { force: true, recursive: true });
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

// A dashboard tab keeps the version from its last successful response.
async function post(payload: unknown, headers: Record<string, string> = {}, query = "") {
  if (payload && typeof payload === "object" && "action" in payload && payload.action !== "status") {
    payload = { version, ...payload };
  }
  const response = await modelSettings(new Request(origin + MODEL_SETTINGS_ENDPOINT + query, {
    method: "POST",
    headers: { cookie, origin, "content-type": "application/json", "x-deputy-settings": "1", ...headers },
    body: typeof payload === "string" ? payload : JSON.stringify(payload),
  }));
  if (response.ok) version = (await response.clone().json()).status.version;
  return response;
}

describe("model settings", () => {
  it("requires the signed owner and same-origin JSON even to read status, before reading storage", async () => {
    const rows = diagnosticRows();
    expect((await modelSettings(new Request(origin + MODEL_SETTINGS_ENDPOINT))).status).toBe(405);
    const invalid: Record<string, string>[] = [
      { cookie: "" }, { cookie: cookie + "x" }, { origin: "" }, { origin: "https://other.example" },
      { "x-deputy-settings": "" }, { "sec-fetch-site": "cross-site" }, { authorization: "Bearer " + random() },
    ];
    for (const headers of invalid) {
      expect((await post({ action: "status" }, headers)).status).toBe(403);
      expect((await post(save, headers)).status).toBe(403);
    }
    expect((await post(save, {}, "?apiKey=never")).status).toBe(400);
    expect((await post(save, { "content-type": "text/plain" })).status).toBe(415);
    expect((await post(save, { "content-type": "application/json; charset=utf-16" })).status).toBe(415);
    expect((await post(save, { "content-encoding": "gzip" })).status).toBe(415);
    expect((await post(save, { "content-length": "5000" })).status).toBe(413);
    expect((await post("x".repeat(12_000))).status).toBe(413);
    for (const invalid of ["{", { ...save, provider: "gateway" }, { ...save, endpoint: origin }, { ...select, enabled: 1 }]) {
      expect((await post(invalid)).status).toBe(400);
    }
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("PUBLIC_BASE_URL", "http://127.0.0.1:3000");
    expect((await post(save, { cookie: "", host: "127.0.0.1:3000", origin: "http://127.0.0.1:3000" })).status).toBe(403);
    expect(stores.getStore).not.toHaveBeenCalled();
    expect(remote).not.toHaveBeenCalled();
    expect(rows).toEqual([]);
  });

  it("isolates token-mode owner sessions and rejects bearer and partial Railway configurations", async () => {
    const token = random();
    vi.stubEnv("DEPUTY_OWNER_TOKEN", token);
    vi.stubEnv("DEPUTY_SESSION_SECRET", undefined);
    expect(configuredOwnerScope()).toBeUndefined();
    expect((await post(save)).status).toBe(403);
    vi.stubEnv("DEPUTY_RAILWAY_CLIENT_ID", undefined);
    vi.stubEnv("DEPUTY_RAILWAY_CLIENT_SECRET", undefined);
    vi.stubEnv("DEPUTY_OWNER_RAILWAY_USER_ID", undefined);
    expect(configuredOwnerScope("railway")).toBeUndefined();
    expect((await post(save, { authorization: "Bearer " + token, cookie: "" })).status).toBe(403);
    cookie = ownerCookie(ownerAuth()!).split(";")[0];
    await post({ action: "status" });
    expect((await post(save)).status).toBe(200);
    expect((await getModelSettings(store)).configured.openai).toBe(true);
    vi.stubEnv("DEPUTY_OWNER_TOKEN", random());
    expect((await getModelSettings(store)).configured.openai).toBe(false);
  });

  it("seals keys, returns status only, and isolates the Railway owner across browser and worker processes", async () => {
    expect(await getEnabledModel(store)).toBeNull();
    const response = await post(save);
    const status = { version, configured: { openai: true, anthropic: false }, selection: null, enabled: false };
    expect(response.headers.get("cache-control")).toContain("no-store");
    expect(await response.json()).toEqual({ ok: true, status });
    const worker = stores.sqliteStore(root);
    try {
      expect(await getModelSettings(worker)).toEqual(status);
      expect(await getEnabledModel(worker)).toBeNull();
      const raw = JSON.stringify(worker.sqlite!.prepare("SELECT * FROM records").all());
      expect(raw).not.toContain(openai);
      expect(raw).not.toContain("sk-proj-");
      const scope = configuredOwnerScope("railway");
      vi.stubEnv("DEPUTY_SESSION_SECRET", random());
      expect(configuredOwnerScope("railway")).toBe(scope);
      vi.stubEnv("DEPUTY_OWNER_RAILWAY_USER_ID", "new-owner");
      expect(configuredOwnerScope("railway")).not.toBe(scope);
      expect((await post(ask)).status).toBe(403);
      cookie = ownerCookie(ownerAuth()!).split(";")[0];
      await post({ action: "status" });
      expect((await getModelSettings(worker)).configured.openai).toBe(false);
      expect((await (await post(ask)).json()).code).toBe("missing_key");
    } finally {
      worker.close();
    }
    expect(remote).not.toHaveBeenCalled();
  });
});

describe("owner-only model verification", () => {
  it("reports authenticated settings outcomes without keys, versions, model identifiers or provider responses", async () => {
    const rows = diagnosticRows();
    const provider = "anthropic";
    const first = version;
    const model = "claude-private-canary";
    expect((await post({ action: "status" })).status).toBe(200);
    expect((await post({ ...save, provider })).status).toBe(422);
    expect((await post({ ...save, provider, apiKey: anthropic })).status).toBe(200);
    expect((await post({ ...ask, provider, version: first })).status).toBe(409);
    expect(remote).not.toHaveBeenCalled();
    remote.mockResolvedValueOnce(Response.json({ error: { message: anthropic } }, { status: 403 }));
    expect((await post({ ...ask, provider })).status).toBe(422);
    remote.mockResolvedValueOnce(models(model));
    expect((await post({ ...select, provider, model })).status).toBe(200);
    expect((await post({ action: "disable" })).status).toBe(200);
    expect((await post({ action: "remove", provider })).status).toBe(200);
    vi.spyOn(store, "put").mockRejectedValueOnce(new stores.StoreConflictError(anthropic))
      .mockRejectedValueOnce(new Error(anthropic));
    expect((await post(save)).status).toBe(409);
    expect((await post(save)).status).toBe(503);
    expect(rows).toMatchObject([
      { action: "save", provider, status: "invalid_key" }, { action: "save", provider, status: "ok" },
      { action: "test", provider, status: "changed" }, { action: "test", provider, status: "permission_denied" },
      { action: "select", provider, status: "ok" }, { action: "save", provider: "openai", status: "changed" },
      { action: "save", provider: "openai", status: "unavailable" },
    ]);
    for (const row of rows) expect(row.event).toBe("model.settings");
    for (const value of [anthropic, openai, first, version, model, cookie]) expect(JSON.stringify(rows)).not.toContain(value);
  });

  it.each(["usr", "svc", "api03"])("saves an Anthropic %s key offline and tests it without switching models", async family => {
    const apiKey = "sk-ant-" + family + "-_" + random() + "-";
    await post(save);
    const previous = await enable();
    remote.mockClear();
    const result = await post({ ...save, provider: "anthropic", apiKey });
    expect(result.status).toBe(200);
    const body = await result.json();
    expect(body).toMatchObject({ ok: true, status: { configured: { anthropic: true } } });
    expect(JSON.stringify(body)).not.toContain(apiKey);
    expect(JSON.stringify(store.sqlite!.prepare("SELECT * FROM records").all())).not.toContain(apiKey);
    expect(remote).not.toHaveBeenCalled();

    remote.mockResolvedValueOnce(models("claude-opus-5-6"));
    const listed = await post({ ...ask, provider: "anthropic" });
    expect(await listed.json()).toMatchObject({ ok: true, models: ["claude-opus-5-6"] });
    expect(remote).toHaveBeenCalledExactlyOnceWith("https://api.anthropic.com/v1/models?limit=1000",
      expect.objectContaining({ method: "GET", redirect: "error" }));
    const headers = new Headers(remote.mock.calls[0][1]!.headers);
    expect(headers.get("x-api-key")).toBe(apiKey);
    expect(headers.has("authorization")).toBe(false);
    expect(await getEnabledModel(store)).toEqual(previous);
  });

  it("only sends the saved key to its fixed provider to list text models", async () => {
    for (const invalid of [anthropic, "sk-ant-usr-" + random(), "sk-ant-svc-" + random(), "sk-or-v1-" + random(),
      openai + "\n", "sk-admin-" + random()]) {
      const body = await (await post({ ...save, apiKey: invalid })).json();
      expect(body.code).toBe("invalid_key");
      expect(JSON.stringify(body)).not.toContain(invalid);
    }
    for (const invalid of [openai, "sk-ant-admin01-" + random(), "sk-ant-oat01-" + random(),
      "sk-ant-api01-" + random(), "sk-ant-unknown-" + random(), "sk-ant-svc-short",
      "sk-ant-usr-" + "x".repeat(513), "sk-ant-usr-" + random() + "\n" + random(), "sk-ant-svc-" + random() + " "]) {
      expect((await (await post({ ...save, provider: "anthropic", apiKey: invalid })).json()).code).toBe("invalid_key");
    }
    expect((await post(save)).status).toBe(200);
    expect((await post({ ...save, provider: "anthropic", apiKey: anthropic })).status).toBe(200);
    expect(remote).not.toHaveBeenCalled();
    remote.mockResolvedValueOnce(models("gpt-image-1", "gpt-4o-transcribe", "gpt-4o-audio-preview", "gpt-4o-mini-tts",
      "o3", "o3", "gpt-6.3-astra", "gpt-4-" + openai, "claude-sonnet-5-6", "gpt-5/../../", "gpt-5?a"));
    const open = await (await post(ask)).json();
    expect(open.models).toEqual(["o3", "gpt-6.3-astra"]);
    expect(open.status.enabled).toBe(false);
    expect(JSON.stringify(open)).not.toContain(openai);
    remote.mockResolvedValueOnce(models("claude-sonnet-5-6", "gpt-4o", "claude-3-opus-20240229"));
    expect((await (await post({ ...ask, provider: "anthropic" })).json()).models)
      .toEqual(["claude-sonnet-5-6", "claude-3-opus-20240229"]);
    const [[first, a], [second, b]] = remote.mock.calls;
    expect(first).toBe("https://api.openai.com/v1/models");
    expect(second).toBe("https://api.anthropic.com/v1/models?limit=1000");
    for (const call of [a!, b!]) {
      expect(call).toMatchObject({ method: "GET", credentials: "omit", redirect: "error", cache: "no-store" });
      expect(call.signal).toBeInstanceOf(AbortSignal);
      expect(call.body).toBeUndefined();
    }
    expect(new Headers(a!.headers).get("authorization")).toBe("Bearer " + openai);
    expect(new Headers(a!.headers).has("x-api-key")).toBe(false);
    expect(new Headers(b!.headers).get("x-api-key")).toBe(anthropic);
    expect(new Headers(b!.headers).has("authorization")).toBe(false);
    expect(new Headers(b!.headers).has("anthropic-version")).toBe(true);
    expect(await getEnabledModel(store)).toBeNull();
  });

  it("never exposes provider, transport or credential errors, and distinguishes quota from rate limits", async () => {
    await post(save);
    for (const [status, code, error] of [
      [401, "invalid_key", {}], [403, "permission_denied", {}], [429, "rate_limited", {}],
      [400, "unavailable", { message: "anthropic-workspace-id" }],
      [429, "quota_exceeded", { code: "insufficient_quota" }], [402, "quota_exceeded", {}],
      [429, "quota_exceeded", { code: "api_key_spend_limit_exceeded" }],
      [429, "quota_exceeded", { details: { error_code: "enforced_spend_limit_reached" } }],
      [400, "quota_exceeded", { message: "You have reached your specified workspace API usage limits" }],
      [400, "quota_exceeded", { type: "billing_error" }], [500, "unavailable", {}],
    ] as const) {
      remote.mockResolvedValueOnce(Response.json({ error: { message: openai, ...error } },
        { status, headers: { "retry-after": "120", "x-leak": openai } }));
      const response = await post(ask);
      expect(response.headers.has("x-leak")).toBe(false);
      if (code === "rate_limited") expect(response.headers.get("retry-after")).toBe("120");
      const body = await response.text();
      expect(body).not.toContain(openai);
      expect(JSON.parse(body)).toMatchObject({ ok: false, code });
    }
    remote.mockRejectedValueOnce(new Error(openai));
    expect(await (await post(ask)).text()).not.toContain(openai);
    vi.stubEnv("DEPUTY_ENCRYPTION_KEY", randomBytes(32).toString("base64"));
    expect((await (await post(ask)).json()).code).toBe("unavailable");
    expect((await post(save)).status).toBe(503);
  });

  it("reports missing Anthropic workspace context without forwarding provider details", async () => {
    const provider = "anthropic";
    await post({ ...save, provider, apiKey: anthropic });
    for (const [status, message, code] of [
      [400, "You must send the Anthropic-Workspace-Id header", "workspace_required"],
      [400, "Invalid request", "unavailable"], [401, "Unauthorized", "invalid_key"],
      [403, "Not permitted", "permission_denied"],
    ] as const) {
      remote.mockResolvedValueOnce(Response.json({ error: { message: message + " " + anthropic } }, { status }));
      const response = await post({ ...ask, provider });
      expect(response.status).toBe(code === "unavailable" ? 503 : 422);
      const body = await response.text();
      expect(body).not.toContain(anthropic);
      expect(JSON.parse(body)).toMatchObject({ ok: false, code });
    }
    expect(await getEnabledModel(store)).toBeNull();
  });

  it("keeps a provider rejection distinct from an expired owner session all the way to the dashboard", async () => {
    await post(save);
    vi.stubGlobal("fetch", async (input: string, init: RequestInit) => {
      if (input !== MODEL_SETTINGS_ENDPOINT) return remote(input, init);
      const headers = new Headers(init.headers);
      headers.set("cookie", cookie);
      headers.set("origin", origin);
      return modelSettings(new Request(origin + input, { ...init, headers }));
    });
    const test = { action: "test", provider: "openai", version } as const;
    for (const [status, code, error] of [
      [401, "invalid_key", {}], [403, "permission_denied", {}], [429, "rate_limited", {}],
      [429, "quota_exceeded", { code: "credit_balance_exhausted" }],
    ] as const) {
      remote.mockResolvedValueOnce(Response.json({ error: { ...error, message: openai } }, { status }));
      expect(await modelRequest(test)).toEqual({ ok: false, code });
    }
    vi.stubEnv("DEPUTY_SESSION_SECRET", random());
    expect(await modelRequest(test)).toEqual({ ok: false, code: "forbidden" });
    expect(remote).toHaveBeenCalledTimes(4);
  });

  it("rejects stale changes after another tab pauses or replaces a key, before opening the provider connection", async () => {
    expect((await post(JSON.stringify(save))).status).toBe(400);
    await post(save);
    const selected = await enable();
    const tab = (await (await post({ action: "status" })).json()).status;
    expect(tab.version).toMatch(/^[a-f0-9]{64}$/);
    expect(tab.version).not.toBe(selected.revision);
    remote.mockResolvedValueOnce(models(select.model));
    const tested = (await (await post(ask)).json()).status;
    expect(tested.version).toBe(tab.version);
    await post({ action: "disable" });
    expect(version).not.toBe(tab.version);
    const pausedVersion = version;
    remote.mockClear();
    for (const payload of [select, save, ask, { action: "remove", provider: "openai" }, { action: "disable" }]) {
      const rejected = await post({ ...payload, version: tab.version });
      expect(rejected.status).toBe(409);
      expect(await rejected.json()).toMatchObject({ ok: false, code: "changed" });
    }
    expect(await getEnabledModel(store)).toBeNull();
    await post({ ...save, apiKey: "sk-proj-" + random() });
    expect((await post({ ...select, version: pausedVersion })).status).toBe(409);
    expect(await getEnabledModel(store)).toBeNull();
    expect(remote).not.toHaveBeenCalled();
    await post({ action: "status" });
    expect(await getEnabledModel(store)).toBeNull();
    await enable();
  });

  it("refuses an unavailable model or a key change while validation is pending", async () => {
    expect((await (await post(select)).json()).code).toBe("missing_key");
    await post(save);
    for (const model of ["gpt-4o-audio-preview", "gpt-4o-realtime-preview", "claude-opus-5-5", "gpt-4o?x", openai]) {
      expect((await (await post({ ...select, model })).json()).code).toBe("invalid_model");
    }
    expect(remote).not.toHaveBeenCalled();
    remote.mockResolvedValueOnce(models("gpt-4o"));
    expect((await (await post(select)).json()).code).toBe("invalid_model");
    remote.mockImplementationOnce(async () => {
      expect((await post({ action: "remove", provider: "openai" })).status).toBe(200);
      return models(select.model);
    });
    expect((await (await post(select)).json()).code).toBe("changed");
    expect((await getModelSettings(store)).configured.openai).toBe(false);
    expect(await getEnabledModel(store)).toBeNull();
  });
});

const url = "https://api.openai.com/v1/responses";
const options = (model = select.model) => ({
  method: "POST",
  headers: { "content-type": "application/json", "x-api-key": "dummy", authorization: "Bearer dummy",
    "anthropic-version": "bogus", cookie: "forbidden", "x-forwarded-host": "other.example" },
  body: JSON.stringify({ model, input: "synthetic" }),
});

async function enable(input = select) {
  remote.mockResolvedValueOnce(models(input.model));
  expect((await post(input)).status).toBe(200);
  const selection = await getEnabledModel(store);
  expect(selection).not.toBeNull();
  return selection!;
}

describe("Deputy model transport", () => {
  it("reports only alerts for this owner and activation, allowing re-selection without resetting the cutoff", async () => {
    await post(save);
    const first = await enable();
    const owner = configuredOwnerScope("railway")!;
    const db = store.sqlite!;
    db.exec("CREATE TABLE hub_review_control (owner TEXT, revision TEXT, alert TEXT)");
    const record = db.prepare("INSERT INTO hub_review_control VALUES (?, ?, ?)");
    record.run("0".repeat(64), first.revision, "auth");
    record.run(owner, "other-revision", "quota");
    const status = async () => (await (await post({ action: "status" })).json()).status;
    expect((await status()).alert).toBeUndefined();
    for (const alert of ["quota", "auth", "model"]) {
      db.prepare("DELETE FROM hub_review_control WHERE owner = ?").run(owner);
      record.run(owner, first.revision, alert);
      const current = await status();
      expect(current.alert).toBe(alert);
      expect(JSON.stringify(current)).not.toContain(first.revision);
    }
    const resumed = await enable();
    expect(resumed.enabledAt).toBe(first.enabledAt);
    expect(resumed.revision).not.toBe(first.revision);
    expect((await status()).alert).toBeUndefined();
  });

  it("locks a fresh selection to the provider, endpoint, method and requested model", async () => {
    await post(save);
    const run = createModelFetch(store, await enable());
    remote.mockClear();
    for (const bad of [origin, url + "?foo", url + "/extra", "https://api.anthropic.com/v1/messages",
      "https://api.openai.com.evil.example/v1/responses", "https://api.openai.com/v1/models",
      "https://api.openai.com/v1/chat/completions", "http://api.openai.com/v1/responses"]) {
      await expect(run(bad, options())).rejects.toThrow();
    }
    await expect(run(url)).rejects.toThrow();
    await expect(run(url, options("gpt-4o"))).rejects.toThrow();
    await expect(run(url, { ...options(), body: "{invalid" })).rejects.toThrow();
    expect(remote).not.toHaveBeenCalled();
    remote.mockResolvedValueOnce(Response.json({ value: "response" }));
    expect(await (await run(url, options())).json()).toEqual({ value: "response" });
    const [target, init] = remote.mock.calls[0];
    expect(target).toBe(url);
    expect(init).toMatchObject({ method: "POST", redirect: "error", cache: "no-store", credentials: "omit" });
    expect(Object.fromEntries(new Headers(init!.headers))).toEqual({
      authorization: "Bearer " + openai, "content-type": "application/json",
    });
    expect(JSON.parse(String(init!.body))).toEqual({ model: select.model, input: "synthetic" });
    remote.mockResolvedValueOnce(new Response("data: [DONE]\n\n",
      { headers: { "content-type": "text/event-stream; charset=utf-8", "x-leak": openai } }));
    const stream = await run(url, options());
    expect(Object.fromEntries(stream.headers)).toEqual({ "content-type": "text/event-stream" });
    expect(await stream.text()).toContain("[DONE]");
    remote.mockResolvedValueOnce(Response.json({ error: { message: openai, code: "insufficient_quota" } },
      { status: 429, headers: { "x-leak": openai } }));
    const quota = await run(url, options());
    expect(quota.status).toBe(429);
    expect(quota.headers.has("x-leak")).toBe(false);
    const body = await quota.text();
    expect(body).not.toContain(openai);
    expect(JSON.parse(body).error.code).toBe("quota_exceeded");
    remote.mockResolvedValueOnce(Response.json({ error: { message: openai } }, { status: 403 }));
    expect(await (await run(url, options())).json()).toMatchObject({ error: { code: "invalid_key" } });
    remote.mockRejectedValueOnce(new Error(openai));
    await expect(run(url, options())).rejects.toMatchObject({ code: "unavailable", message: "unavailable" });
  });

  it("revokes stale transports and advances the activation cutoff only after a pause", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now());
    await post(save);
    remote.mockResolvedValueOnce(models(select.model));
    expect((await post({ ...select, enabled: false })).status).toBe(200);
    expect(await getEnabledModel(store)).toBeNull();
    const first = await enable();
    expect(first.enabledAt).toBe(Date.now());
    const stale = createModelFetch(store, first);
    clock.mockReturnValue(Date.now() + 1000);
    await post({ ...save, provider: "anthropic", apiKey: anthropic });
    expect(await getEnabledModel(store)).toEqual(first);
    const claude = { ...select, provider: "anthropic", model: "claude-sonnet-5-6" };
    const next = await enable(claude);
    expect(next.enabledAt).toBe(first.enabledAt);
    await expect(stale(url, options())).rejects.toMatchObject({ code: "changed" });
    const run = createModelFetch(store, next);
    const endpoint = "https://api.anthropic.com/v1/messages";
    remote.mockResolvedValueOnce(Response.json({ message: "response" }));
    expect((await run(endpoint, options(claude.model))).status).toBe(200);
    const [, init] = remote.mock.calls.at(-1)!;
    const headers = new Headers(init!.headers);
    expect(headers.get("x-api-key")).toBe(anthropic);
    expect(headers.get("anthropic-version")).not.toBe("bogus");
    expect(headers.has("authorization")).toBe(false);
    expect((await post({ action: "disable" })).status).toBe(200);
    expect(await getEnabledModel(store)).toBeNull();
    const resumed = await enable(claude);
    expect(resumed.enabledAt).toBeGreaterThan(first.enabledAt);
    await expect(run(endpoint, options(claude.model))).rejects.toMatchObject({ code: "changed" });
    const replacement = { ...save, provider: "anthropic", apiKey: "sk-ant-api03-" + random() };
    expect((await post(replacement)).status).toBe(200);
    expect((await getModelSettings(store)).selection).toBeNull();
    expect(await getEnabledModel(store)).toBeNull();
    await enable(claude);
    await post({ action: "remove", provider: "anthropic" });
    expect(await getEnabledModel(store)).toBeNull();
    expect((await getModelSettings(store)).configured).toEqual({ openai: true, anthropic: false });
  });
});
