import { z } from "zod";

// Shared by the server, browser and Android approval cards. No identifiers
// from the source, preview text or user-controlled channel names belong here.
export const hubExcerptInput = z.strictObject({
  candidate: z.string().regex(/^[0-9a-f]{32}$/),
  source: z.enum(["WhatsApp", "IMAP Inbox"]),
  area: z.enum(["work", "research", "projects", "personal"]),
  at: z.iso.datetime().max(32),
  messageCount: z.number().int().min(1).max(5),
  characterCount: z.number().int().min(1).max(1600),
  clipped: z.boolean(),
  provider: z.enum(["openai", "anthropic"]),
  model: z.string().regex(/^[a-z0-9][a-z0-9._-]{1,127}$/),
}).refine(({ provider, model }) => !model.includes("sk-") &&
  (provider === "anthropic" ? /^claude-[a-z0-9]/.test(model) : /^(?:gpt-\d|o\d)/.test(model)));

export type HubExcerptInput = z.infer<typeof hubExcerptInput>;
