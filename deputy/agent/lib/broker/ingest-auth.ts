/** Kept dependency-free so the Railway entrypoint can validate configuration before serving. */
export const SOURCE_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;

// Dedicated manual token, signed callbacks or trusted connectors, never an extra webhook.
const RESERVED = new Set(["manual", "slack", "t3", "whatsapp", "beeper"]);

export function parseIngestTokens(env: Readonly<Record<string, string | undefined>> = process.env): ReadonlyMap<string, string> {
  const tokens = new Map<string, string>();
  const used = new Set([env.DEPUTY_OWNER_TOKEN, env.DEPUTY_SESSION_SECRET, env.DEPUTY_ENCRYPTION_KEY]);
  function register(name: string, value: unknown) {
    if (typeof value !== "string" || value.length < 32 || /\s/.test(value)) {
      throw new Error("Every configured event token must have at least 32 characters and no whitespace");
    }
    if (used.has(value)) throw new Error("Each event source needs a unique token separate from the owner, session and encryption secrets");
    tokens.set(name, value);
    used.add(value);
  }

  // Manual intake has a dedicated token. Never accept an override in the extra map.
  if (env.DEPUTY_INGEST_TOKEN_MANUAL) register("manual", env.DEPUTY_INGEST_TOKEN_MANUAL);
  if (env.DEPUTY_INGEST_TOKENS) {
    let extra: unknown;
    try {
      extra = JSON.parse(env.DEPUTY_INGEST_TOKENS);
    } catch {
      throw new Error("DEPUTY_INGEST_TOKENS must be a JSON object of source names and tokens");
    }
    if (!extra || typeof extra !== "object" || Array.isArray(extra)) {
      throw new Error("DEPUTY_INGEST_TOKENS must be a JSON object of source names and tokens");
    }
    for (const [name, value] of Object.entries(extra)) {
      if (RESERVED.has(name) || !SOURCE_PATTERN.test(name)) {
        throw new Error("DEPUTY_INGEST_TOKENS contains a reserved or invalid source name");
      }
      register(name, value);
    }
  }
  return tokens;
}

export function ingestToken(source: string): string | null {
  try {
    return parseIngestTokens().get(source) ?? null;
  } catch {
    return null;
  }
}
