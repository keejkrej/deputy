import { parse as parseYaml } from "yaml";
import { z } from "zod";

import { ENRICHERS } from "./enrich";
import type { Envelope } from "./envelope";
import { templateVariables } from "./render";

/**
 * A value read from an environment variable when the catalog loads, so data that must not live
 * in git (e.g. other people's email addresses) can still drive a trigger. `in` splits it on commas.
 * Unset or empty (and no `default`): the condition is disabled and never matches.
 */
const EnvRef = z
  .object({
    env: z.string().regex(/^[A-Z][A-Z0-9_]{0,63}$/, "env must be an UPPER_SNAKE_CASE variable name"),
    default: z.string().optional(),
  })
  .strict();
type EnvRef = z.infer<typeof EnvRef>;

/** One condition on an envelope field (dot path, e.g. `subject` or `data.calendar`). */
const Condition = z
  .object({
    field: z.string().min(1),
    equals: z.union([z.string(), z.number(), z.boolean()]).optional(),
    in: z.union([z.array(z.union([z.string(), z.number()])).min(1), EnvRef]).optional(),
    contains: z.string().optional(),
    /** A JavaScript regex; a leading `(?i)` (or `(?is)`, …) is read as flags. */
    regex: z.union([z.string(), EnvRef]).optional(),
    /** Regex flags, e.g. `i`. */
    flags: z.string().regex(/^[imsu]*$/).optional(),
    /** Case-insensitive equals/in/contains. */
    ignoreCase: z.boolean().optional(),
  })
  .strict()
  .refine(
    (condition) =>
      [condition.equals, condition.in, condition.contains, condition.regex].filter(
        (operand) => operand !== undefined,
      ).length === 1,
    { message: "A condition needs exactly one of equals, in, contains, regex" },
  );
type ConditionFile = z.infer<typeof Condition>;

type MatchFile = ConditionFile | { all: MatchFile[] } | { any: MatchFile[] };
const MatchFile: z.ZodType<MatchFile> = z.lazy(() =>
  z.union([
    z.object({ all: z.array(MatchFile).min(1) }).strict(),
    z.object({ any: z.array(MatchFile).min(1) }).strict(),
    Condition,
  ]),
);

/** A condition with its environment references resolved (what matching uses). */
export interface Condition {
  readonly field: string;
  readonly equals?: string | number | boolean;
  readonly in?: readonly (string | number)[];
  readonly contains?: string;
  readonly regex?: string;
  readonly flags?: string;
  readonly ignoreCase?: boolean;
  /** The variable the operand came from; its value is never shown (dry-run prints only a count). */
  readonly env?: string;
  /** Set when the variable is unset or empty: the condition never matches. */
  readonly disabled?: true;
  /** The variable is unset and the trigger file's `default` applies (shown in dry-run). */
  readonly envDefault?: true;
}
export type Match = Condition | { readonly all: readonly Match[] } | { readonly any: readonly Match[] };

/** Per-trigger prompt limits (defaults: 4,000 chars per string, 60,000 in all). */
const RenderLimits = z
  .object({
    max_string_chars: z.number().int().min(100).max(200_000).optional(),
    budget_chars: z.number().int().min(1_000).max(250_000).optional(),
  })
  .strict();

const OneOrMany = z.union([z.string().min(1), z.array(z.string().min(1)).min(1)]);

export const Deliver = z.union([
  z.literal("immediate"),
  z.literal("digest"),
  z.object({ batch: z.number().int().min(1).max(1_440) }).strict(),
]);
export type Deliver = z.infer<typeof Deliver>;

export const Notify = z.enum(["silent", "digest", "once", "interrupt"]);
export type Notify = z.infer<typeof Notify>;

const TriggerFile = z
  .object({
    name: z.string().regex(/^[a-z0-9][a-z0-9-]*$/),
    description: z.string().optional(),
    on: z.object({ source: OneOrMany, type: OneOrMany.optional() }).strict(),
    match: MatchFile.optional(),
    enrich: z.array(z.string()).optional(),
    render: RenderLimits.optional(),
    deliver: Deliver,
    notify: Notify.default("once"),
    prompt: z.string().regex(/^[a-z0-9][a-z0-9-]*\.md$/),
  })
  .strict();

export interface Trigger {
  readonly file: string;
  readonly name: string;
  readonly description?: string;
  readonly sources: readonly string[];
  readonly types?: readonly string[];
  readonly match?: Match;
  readonly enrich: readonly string[];
  readonly deliver: Deliver;
  readonly notify: Notify;
  readonly prompt: string;
  readonly render?: { readonly maxStringChars?: number; readonly budgetChars?: number };
}

export interface Catalog {
  /** Sorted by file name; the first matching trigger wins. */
  readonly triggers: readonly Trigger[];
  readonly prompts: Readonly<Record<string, string>>;
}

/** Variables a trigger prompt may use. */
export const TRIGGER_PROMPT_VARIABLES = ["events", "count", "trigger", "item_id", "notify", "now"];

/** Prompts the schedules use, with the variables each may use. */
export const SYSTEM_PROMPTS: Readonly<Record<string, readonly string[]>> = {
  "digest.md": ["date", "events", "open_items", "now"],
  "follow-up.md": ["item", "item_id", "now"],
};

export class CatalogError extends Error {
  constructor(problems: string[]) {
    super(`Invalid triggers:\n- ${problems.join("\n- ")}`);
    this.name = "CatalogError";
  }
}

/**
 * Parses and cross-checks every trigger and prompt, resolving environment references from `env`.
 * Throws one error listing every problem.
 */
export function parseCatalog(
  files: {
    triggers: Record<string, string>;
    prompts: Record<string, string>;
  },
  env: Readonly<Record<string, string | undefined>> = process.env,
): Catalog {
  const problems: string[] = [];
  const triggers: Trigger[] = [];

  for (const [promptFile, allowed] of Object.entries(SYSTEM_PROMPTS)) {
    const text = files.prompts[promptFile];
    if (text === undefined) problems.push(`prompts/${promptFile} is missing`);
    else checkVariables(`prompts/${promptFile}`, text, allowed, problems);
  }

  for (const [file, text] of Object.entries(files.triggers).sort(([a], [b]) => a.localeCompare(b))) {
    let raw: unknown;
    try {
      raw = parseYaml(text);
    } catch (error) {
      problems.push(`${file}: YAML: ${(error as Error).message}`);
      continue;
    }
    const parsed = TriggerFile.safeParse(raw);
    if (!parsed.success) {
      problems.push(`${file}: ${z.prettifyError(parsed.error).replaceAll("\n", " ")}`);
      continue;
    }
    const definition = parsed.data;
    const stem = file.replace(/\.ya?ml$/, "");
    if (definition.name !== stem) problems.push(`${file}: name "${definition.name}" must match the file name`);
    const prompt = files.prompts[definition.prompt];
    if (prompt === undefined) problems.push(`${file}: prompt prompts/${definition.prompt} does not exist`);
    else checkVariables(`prompts/${definition.prompt}`, prompt, TRIGGER_PROMPT_VARIABLES, problems);
    for (const enricher of definition.enrich ?? []) {
      if (!(enricher in ENRICHERS)) {
        problems.push(`${file}: unknown enricher "${enricher}" (known: ${Object.keys(ENRICHERS).join(", ")})`);
      }
    }
    const match = definition.match ? resolveMatch(file, definition.match, env, problems) : undefined;
    triggers.push({
      file,
      name: definition.name,
      ...(definition.description === undefined ? {} : { description: definition.description }),
      sources: [definition.on.source].flat(),
      ...(definition.on.type === undefined ? {} : { types: [definition.on.type].flat() }),
      ...(match === undefined ? {} : { match }),
      enrich: definition.enrich ?? [],
      deliver: definition.deliver,
      notify: definition.notify,
      prompt: definition.prompt,
      ...(definition.render
        ? {
            render: {
              ...(definition.render.max_string_chars === undefined ? {} : { maxStringChars: definition.render.max_string_chars }),
              ...(definition.render.budget_chars === undefined ? {} : { budgetChars: definition.render.budget_chars }),
            },
          }
        : {}),
    });
  }

  if (problems.length > 0) throw new CatalogError(problems);
  return { triggers, prompts: files.prompts };
}

function checkVariables(label: string, template: string, allowed: readonly string[], problems: string[]) {
  for (const name of templateVariables(template)) {
    if (!allowed.includes(name)) {
      problems.push(`${label}: unknown variable {{${name}}} (allowed: ${allowed.join(", ")})`);
    }
  }
}

/** A leading inline-flags group such as `(?i)` or `(?is)`, which JavaScript regexes lack. */
const INLINE_FLAGS = /^\(\?([imsu]+)\)/;

/** Splits `(?i)pattern` into the pattern and its flags (merged with explicit `flags`). */
export function regexParts(source: string, flags = ""): { pattern: string; flags: string } {
  const inline = INLINE_FLAGS.exec(source);
  const merged = new Set([...flags, ...(inline?.[1] ?? "")]);
  return { pattern: inline ? source.slice(inline[0].length) : source, flags: [...merged].join("") };
}

const MAX_ENV_LIST = 100;

function envValue(ref: EnvRef, env: Readonly<Record<string, string | undefined>>): string | undefined {
  const value = env[ref.env]?.trim();
  return value ? value : ref.default;
}

function resolveMatch(
  file: string,
  match: MatchFile,
  env: Readonly<Record<string, string | undefined>>,
  problems: string[],
): Match {
  if ("all" in match) return { all: match.all.map((child) => resolveMatch(file, child, env, problems)) };
  if ("any" in match) return { any: match.any.map((child) => resolveMatch(file, child, env, problems)) };
  const { in: inOperand, regex, ...rest } = match;
  let condition: Condition = { ...rest };
  if (inOperand !== undefined) {
    if (Array.isArray(inOperand)) condition = { ...condition, in: inOperand };
    else {
      const ref = inOperand as EnvRef;
      const values = (envValue(ref, env) ?? "").split(",").map((value) => value.trim()).filter(Boolean);
      if (values.length > MAX_ENV_LIST) problems.push(`${file}: ${ref.env} lists ${values.length} values (at most ${MAX_ENV_LIST})`);
      for (const value of values) {
        if (/\s/.test(value) || value.length > 320) problems.push(`${file}: ${ref.env} has an invalid entry (whitespace or over 320 chars)`);
      }
      condition = values.length > 0 ? { ...condition, in: values, env: ref.env } : { ...condition, env: ref.env, disabled: true };
    }
  }
  if (regex !== undefined) {
    const ref = typeof regex === "string" ? undefined : (regex as EnvRef);
    const source = ref ? envValue(ref, env) : (regex as string);
    const usedDefault = ref !== undefined && !env[ref.env]?.trim() && source !== undefined;
    if (source === undefined) {
      condition = { ...condition, env: ref?.env ?? "", disabled: true };
    } else {
      const parts = regexParts(source, match.flags);
      try {
        new RegExp(parts.pattern, parts.flags);
      } catch (error) {
        // Never echo a value that came from the environment.
        problems.push(`${file}: ${ref ? `regex from ${ref.env}` : `regex ${source}`}: ${(error as Error).message.replace(parts.pattern, "…")}`);
      }
      condition = {
        ...condition,
        regex: parts.pattern,
        ...(parts.flags ? { flags: parts.flags } : {}),
        ...(ref ? { env: ref.env } : {}),
        ...(usedDefault ? { envDefault: true as const } : {}),
      };
    }
  }
  return condition;
}

// ---------------------------------------------------------------------------
// Matching (pure, deterministic)

export function fieldValue(envelope: Envelope, path: string): unknown {
  let value: unknown = envelope;
  for (const segment of path.split(".")) {
    if (value === null || typeof value !== "object") return undefined;
    value = (value as Record<string, unknown>)[segment];
  }
  return value;
}

export function matches(envelope: Envelope, match: Match): boolean {
  if ("all" in match) return match.all.every((child) => matches(envelope, child));
  if ("any" in match) return match.any.some((child) => matches(envelope, child));
  return conditionHolds(fieldValue(envelope, match.field), match);
}

/** One line per condition, for dry-run output. Values from the environment are shown only as a count. */
export interface MatchExplanation {
  readonly result: boolean;
  readonly all?: readonly MatchExplanation[];
  readonly any?: readonly MatchExplanation[];
  readonly condition?: Readonly<Record<string, unknown>>;
}

export function explainMatch(envelope: Envelope, match: Match): MatchExplanation {
  if ("all" in match) {
    const all = match.all.map((child) => explainMatch(envelope, child));
    return { result: all.every((child) => child.result), all };
  }
  if ("any" in match) {
    const any = match.any.map((child) => explainMatch(envelope, child));
    return { result: any.some((child) => child.result), any };
  }
  const { env, disabled, envDefault, ...shown } = match;
  const condition: Record<string, unknown> = env
    ? {
        field: match.field,
        env,
        ...(disabled
          ? { disabled: true }
          : envDefault
            ? { regex: match.regex, ...(match.flags ? { flags: match.flags } : {}), default: true }
            : match.in
              ? { values: match.in.length }
              : { regex: "(from env)" }),
      }
    : shown;
  return { result: matches(envelope, match), condition };
}

function conditionHolds(value: unknown, condition: Condition): boolean {
  if (condition.disabled) return false;
  const fold = (input: unknown) =>
    condition.ignoreCase && typeof input === "string" ? input.toLowerCase() : input;
  const values = Array.isArray(value) ? value : [value];
  if (condition.equals !== undefined) return values.some((item) => fold(item) === fold(condition.equals));
  if (condition.in !== undefined) {
    const options = condition.in.map(fold);
    return values.some((item) => options.includes(fold(item) as string | number));
  }
  if (condition.contains !== undefined) {
    const needle = fold(condition.contains) as string;
    return values.some((item) => typeof item === "string" && (fold(item) as string).includes(needle));
  }
  if (condition.regex !== undefined) {
    const pattern = new RegExp(condition.regex, condition.flags);
    return values.some((item) => typeof item === "string" && pattern.test(item));
  }
  return false;
}

/** The first trigger (by file name) whose `on` and `match` accept the envelope. */
export function findTrigger(catalog: Catalog, envelope: Envelope): Trigger | null {
  for (const trigger of catalog.triggers) {
    if (!trigger.sources.includes(envelope.source)) continue;
    if (trigger.types && !trigger.types.includes(envelope.type)) continue;
    if (trigger.match && !matches(envelope, trigger.match)) continue;
    return trigger;
  }
  return null;
}
