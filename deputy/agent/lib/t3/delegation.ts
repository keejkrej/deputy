import { z } from "zod";

// These are preferences, never a list of supported releases. A model or option
// is usable only when the selected T3 host advertises it on this request.
export const taskKind = z.enum(["routine", "normal", "complex"]);
export type TaskKind = z.infer<typeof taskKind>;
const effortLevel = z.enum(["minimal", "low", "medium", "high", "xhigh", "max", "ultra", "persistent", "ultrathink"]);
const identifier = z.string().min(1).max(200).regex(/^[A-Za-z0-9._:/@+~-]+$/);
const modelIdentity = z.object({ instanceId: identifier, model: identifier });
export const ownerSelection = modelIdentity.strict().extend({
  options: z.strictObject({
    reasoningEffort: effortLevel.optional(), effort: effortLevel.optional(), ultracode: z.boolean().optional(),
  }).optional(),
});
export const routing = z.strictObject({ taskKind: taskKind.optional(), preferred: ownerSelection.optional() });
export type Routing = z.infer<typeof routing>;
export const selectionSummary = modelIdentity.extend({
  effort: effortLevel.optional(), ultracode: z.boolean().optional(),
  limitation: z.enum(["ultracode_requires_full_access", "ultracode_unavailable", "effort_unavailable"]).optional(),
});
export type SelectionSummary = z.infer<typeof selectionSummary>;
export const savedModel = modelIdentity.extend({ options: z.unknown().nullish() });
type SavedModel = z.infer<typeof savedModel>;

export const provider = z.object({
  providerInstanceId: z.string().min(1), driverKind: z.string().min(1), displayName: z.string().nullable(),
  canRunChildTask: z.boolean(), constraints: z.array(z.string()), runtimeModes: z.array(z.string()).optional(),
  models: z.array(z.object({
    id: z.string().min(1), favorite: z.boolean().optional(),
    options: z.array(z.object({ id: z.string(), values: z.array(z.unknown()), default: z.unknown().optional() })).optional(),
  })),
  omittedModels: z.int().nonnegative().optional(),
  // The pinned MCP catalog reports eligibility, without usage data. If a
  // host also supplies T3 ServerProviderUsageLimits, use only its windows.
  usageLimits: z.object({
    checkedAt: z.iso.datetime({ offset: true }), unavailable: z.unknown().optional(), needsUsageAccess: z.boolean().optional(),
    windows: z.array(z.object({
      id: z.string(), usedPercent: z.number().min(0).max(100), resetsAt: z.iso.datetime({ offset: true }).optional(),
      modelIds: z.array(z.string()).optional(), providerIds: z.array(z.string()).optional(),
    })),
  }).optional(),
});
export type Provider = z.infer<typeof provider>;
export const capabilitiesResult = z.object({
  parentThreadId: z.string().nullable(), runtimeMode: z.string(), interactionMode: z.string(),
  providers: z.array(provider),
});
export const modelCatalog = z.object({
  models: z.array(modelIdentity.extend({
    driverKind: identifier, favorite: z.boolean(), efforts: z.array(effortLevel), defaultEffort: effortLevel.optional(),
    ultracode: z.boolean(),
  })).max(40),
  truncated: z.boolean(), recommended: selectionSummary.nullable(),
});
type Candidate = z.infer<typeof modelCatalog>["models"][number];
type Catalog = (search?: string) => Promise<Provider[]>;

export function eligible(p: Provider, mode: string) {
  return p.canRunChildTask && !p.constraints.length && (p.runtimeModes === undefined || p.runtimeModes.includes(mode));
}

function effortKey(driver: string) {
  if (driver === "codex") return "reasoningEffort";
  if (driver === "claudeAgent") return "effort";
}

function exhausted(p: Provider, model: string) {
  const limits = p.usageLimits;
  if (!limits || limits.unavailable || limits.needsUsageAccess) return false;
  const now = Date.now();
  const checkedAt = Date.parse(limits.checkedAt);
  if (checkedAt > now) return false;
  // Mirror T3 planUsageWindows and windowLimitsModel. Extra credits do
  // not block a rolling plan and Claude can cap a single model family.
  const codexPlan = limits.windows.some(({ id }) => id === "primary" || id === "secondary");
  const claudePlan = limits.windows.some(({ id }) => id === "five_hour" || id === "seven_day");
  const applies = (id: string) => {
    if (p.driverKind === "codex") return id === "primary" || id === "secondary" || (id === "individual" && !codexPlan);
    if (p.driverKind !== "claudeAgent") return false;
    if (id.startsWith("seven_day_")) return model.toLowerCase().replace(/[^a-z0-9]+/g, "_").includes(id.slice("seven_day_".length));
    return id === "five_hour" || id === "seven_day" || (id === "monthly_spend" && !claudePlan);
  };
  return limits.windows.some((window) => window.usedPercent === 100
    && (window.resetsAt ? Date.parse(window.resetsAt) > now : now - checkedAt < 5 * 60_000)
    && (!window.modelIds || window.modelIds.includes(model))
    && (!window.providerIds || window.providerIds.includes(model.split("/")[0]))
    && applies(window.id));
}

function candidates(providers: Provider[]): Candidate[] {
  return providers.flatMap((p) => {
    const { providerInstanceId: instanceId, driverKind, models } = p;
    if (!identifier.safeParse(instanceId).success || !identifier.safeParse(driverKind).success) return [];
    return models.flatMap(({ id: model, favorite, options = [] }) => {
      if (!identifier.safeParse(model).success || exhausted(p, model)) return [];
      const descriptors = options.filter((o) => o.id === effortKey(driverKind));
      const descriptor = descriptors.length === 1 ? descriptors[0] : undefined;
      const efforts = effortLevel.options.filter((level) => descriptor?.values.includes(level));
      const defaultEffort = efforts.find((level) => level === descriptor?.default);
      const ultra = options.filter((o) => o.id === "ultracode");
      return [{
        instanceId, driverKind, model, favorite: Boolean(favorite), efforts,
        ...(defaultEffort ? { defaultEffort } : {}),
        ultracode: driverKind === "claudeAgent" && ultra.length === 1 && ultra[0].values.includes(true) && ultra[0].values.includes(false),
      }];
    });
  });
}

const preferredModels = [
  { driverKind: "codex", model: "gpt-6.3-astra" },
  { driverKind: "claudeAgent", model: "claude-opus-5-6" },
] as const;

function automaticRank(candidate: Candidate) {
  return preferredModels.findIndex(({ driverKind, model }) => candidate.driverKind === driverKind && candidate.model === model);
}

// T3 encodes saved settings as an array or a map. Extract only a specific
// advertised thinking preference. Never inherit provider permission settings.
function option(options: unknown, key: string): unknown {
  if (Array.isArray(options)) return options.find((entry) => entry?.id === key)?.value;
  return options && typeof options === "object" && Object.hasOwn(options, key)
    ? (options as Record<string, unknown>)[key] : undefined;
}

function choose(model: Candidate, kind: TaskKind, full: boolean, options?: unknown, explicit = false) {
  const { instanceId, driverKind, efforts } = model;
  const key = effortKey(driverKind);
  const preferred = key && option(options, key);
  const override = option(options, "ultracode");
  if (explicit && (["effort", "reasoningEffort"].some((id) => id !== key && option(options, id) !== undefined)
    || (override !== undefined && (!full || !model.ultracode)))) return null;
  const desired = kind === "routine" ? "low" : kind === "complex" && driverKind === "codex" ? "persistent" : "high";
  const effort = efforts.find((level) => level === (preferred === undefined || preferred === "default" ? desired : preferred));
  if (!effort && ((preferred !== undefined && preferred !== "default") || automaticRank(model) >= 0)) return null;
  const hardOpus = model.model === "claude-opus-5-6" && driverKind === "claudeAgent" && kind === "complex" && effort === "high";
  const ultracode = full && model.ultracode
    ? typeof override === "boolean" ? override : hardOpus ? true : undefined
    : undefined;
  const settings: Record<string, string | boolean> = { ...(effort && key ? { [key]: effort } : {}), ...(ultracode === undefined ? {} : { ultracode }) };
  const identity = { instanceId, model: model.model };
  const summary: SelectionSummary = { ...identity, ...(effort ? { effort } : {}), ...(ultracode === undefined ? {} : { ultracode }) };
  if (!effort) summary.limitation = "effort_unavailable";
  else if ((hardOpus || override === true) && ultracode === undefined)
    summary.limitation = full ? "ultracode_unavailable" : "ultracode_requires_full_access";
  return { selection: { ...identity, ...(Object.keys(settings).length ? { options: settings } : {}) }, summary };
}

function pick(models: Candidate[], kind: TaskKind, full: boolean) {
  let limited = null;
  for (const candidate of models) {
    if (automaticRank(candidate) < 0) continue;
    const choice = choose(candidate, kind, full);
    if (choice && !choice.summary.limitation) return choice;
    limited ??= choice;
  }
  return limited;
}

// Large catalogs include favorites and an abbreviated list. Probe exact IDs
// only on a truncated matching driver. A search cannot introduce a new host.
async function available(catalog: Catalog, providers: Provider[]) {
  const result = candidates(providers);
  for (const { driverKind, model } of preferredModels) {
    const missing = providers.filter((p) => p.driverKind === driverKind && p.omittedModels && !p.models.some((m) => m.id === model));
    if (!missing.length) continue;
    const hits = (await catalog(model)).filter((p) =>
      p.driverKind === driverKind && missing.some((source) => source.providerInstanceId === p.providerInstanceId && !exhausted(source, model)));
    result.push(...candidates(hits).filter((c) => c.model === model));
  }
  return result;
}

function order(a: Candidate, b: Candidate) {
  const rank = (c: Candidate) => automaticRank(c) < 0 ? preferredModels.length : automaticRank(c);
  return rank(a) - rank(b) || Number(b.favorite) - Number(a.favorite);
}

export async function visibleModels(catalog: Catalog, kind: TaskKind, full: boolean, search?: string) {
  const providers = await catalog(search);
  const models = (search ? candidates(providers) : await available(catalog, providers)).sort(order);
  return {
    models: models.slice(0, 40), truncated: models.length > 40 || providers.some((p) => Boolean(p.omittedModels)),
    recommended: pick(models, kind, full)?.summary ?? null,
  };
}

/** Sends continue a pinned thread without changing its existing effort. */
export async function lookupModel(catalog: Catalog, pin: SavedModel) {
  const source = (await catalog()).find((p) => p.providerInstanceId === pin.instanceId);
  if (!source || exhausted(source, pin.model)) return null;
  const find = (pool: Provider[]) => {
    const provider = pool.find((p) => p.providerInstanceId === pin.instanceId && p.driverKind === source.driverKind);
    const model = provider?.models.find((m) => m.id === pin.model);
    const match = provider && candidates([provider]).find((c) => c.model === pin.model);
    return match && model ? { match, options: model.options ?? [] } : null;
  };
  return find([source]) ?? (source.omittedModels ? find(await catalog(pin.model)) : null);
}

export async function resolveModel(catalog: Catalog, full: boolean, request: Routing = {}, saved?: SavedModel | null) {
  const kind = request.taskKind ?? "normal";
  const pin = request.preferred ?? saved;
  if (!pin) return pick((await available(catalog, await catalog())).sort(order), kind, full);
  const target = await lookupModel(catalog, pin);
  return target ? choose(target.match, kind, full, pin.options, Boolean(request.preferred)) : null;
}

// Manual MCP has long supported interactive, explicitly approved per-provider
// settings. Restrict those overrides to the model's actual choices. These
// descriptors never appear in the model catalog or get inherited by a job.
export async function manualOverride(catalog: Catalog, full: boolean, kind: TaskKind, pin: SavedModel) {
  const target = await lookupModel(catalog, pin);
  if (!target) return null;
  const choice = choose(target.match, kind, full, pin.options, true);
  if (!choice) return null;
  if (!pin.options) return choice;
  const options = z.record(identifier, z.union([z.string(), z.boolean()])).safeParse(pin.options);
  if (!options.success) return null;
  for (const [id, value] of Object.entries(options.data)) {
    const descriptors = target.options.filter((o) => o.id === id);
    if (descriptors.length !== 1 || !descriptors[0].values.includes(value)) return null;
  }
  choice.selection.options = { ...choice.selection.options, ...options.data };
  return choice;
}

export type Choice = NonNullable<Awaited<ReturnType<typeof resolveModel>>>;

/** A prior delivery with the same idempotency key may have a different model. */
export function matchesSelection(actual: unknown, choice: Choice) {
  const receipt = savedModel.safeParse(actual);
  if (!receipt.success || receipt.data.instanceId !== choice.selection.instanceId || receipt.data.model !== choice.selection.model)
    return false;
  if (option(receipt.data.options, "ultracode") === true && !choice.summary.ultracode) return false;
  return Object.entries(choice.selection.options ?? {}).every(([id, value]) => option(receipt.data.options, id) === value);
}
