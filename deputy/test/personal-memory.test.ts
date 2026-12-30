import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { configuredOwnerScope } from "../agent/lib/owner-scope";
import * as stores from "../agent/lib/store";
import memory from "../agent/memory/personal_memory";
import { approveCall, pilotCall, pilotOwner } from "./pilot-helpers";

const name = "personal_memory__change";
const first = "Prefer concise summaries.";
const second = "Lead with the next decision.";
const save = (text: string) => ({ action: "save", text });
const forget = (text: string) => ({ action: "forget", text });
const replace = (previous: string, text: string) => ({ action: "replace", previous, text });
const fixture = (key = "fixture-owner-key") => ({
  ...pilotCall(name, {}),
  memory: { scope: { key, value: configuredOwnerScope() } },
});

// Only the public slot operations and tool callbacks used by Eve in this test.
type Turn = ReturnType<typeof fixture>;
type Tools = {
  list: { execute: (input: object, ctx: Turn) => Promise<{ notes: { text: string; confirmedAt: string; source: string }[] }> };
  change: {
    approval: {
      request: (ctx: unknown) => Promise<unknown>;
      prompt: (ctx: { input: unknown }) => string;
    };
    execute: (input: unknown, ctx: unknown) => Promise<unknown>;
  };
};
const slot = memory as unknown as {
  scope: (ctx: unknown) => string | null;
  provider: {
    tools: (ctx: unknown) => Promise<Tools | null>;
    recall: { "turn.started": (ctx: unknown) => Promise<{ messages: { id: string; content: string }[] }> };
  };
};

let root: string;
let store: ReturnType<typeof stores.sqliteStore>;
let tools: Tools;
const read = () => tools.list.execute({}, fixture());
const recall = async (ctx = fixture()) => (await slot.provider.recall["turn.started"](ctx)).messages[0];
const rawRecords = () => JSON.stringify(store.sqlite!.prepare("SELECT * FROM records").all());
const denied = expect.objectContaining({ type: "denied" });

beforeEach(async () => {
  vi.stubEnv("PUBLIC_BASE_URL", "https://deputy.example");
  vi.stubEnv("DEPUTY_RAILWAY_CLIENT_ID", "test-client");
  vi.stubEnv("DEPUTY_OWNER_RAILWAY_USER_ID", "test-owner");
  vi.stubEnv("DEPUTY_SESSION_SECRET", randomBytes(32).toString("base64url"));
  vi.stubEnv("DEPUTY_ENCRYPTION_KEY", randomBytes(32).toString("base64"));
  root = mkdtempSync(join(tmpdir(), "deputy-preferences-"));
  store = stores.sqliteStore(root);
  vi.spyOn(stores, "getStore").mockReturnValue(store);
  tools = (await slot.provider.tools(fixture()))!;
});

afterEach(() => {
  store.close();
  rmSync(root, { force: true, recursive: true });
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

async function propose(input: object) {
  const ctx = pilotCall(name, input);
  expect(await tools.change.approval.request(ctx)).toBe("user-approval");
  return ctx;
}

async function approved(input: object) {
  const ctx = await propose(input);
  const result = await approveCall(ctx, name, input);
  expect(await tools.change.approval.request(ctx)).toBe("user-approval");
  return result;
}

async function apply(input: object) {
  return tools.change.execute(input, await approved(input));
}

describe("owner preferences", () => {
  it("isolates recall and tools from non-owner channels and never captures raw turns", async () => {
    const ctx = fixture();
    expect(slot.scope(ctx)).toBe(configuredOwnerScope());
    expect(memory.supersede).toBe("hide");
    expect(slot.provider).not.toHaveProperty("capture");
    expect(Object.keys(tools).sort()).toEqual(["change", "list"]);
    await apply(save(first));
    const { session, session: { auth } } = ctx;
    const service = { ...pilotOwner(), authenticator: "deputy-bearer", principalType: "service" };
    const event = { ...service, authenticator: "deputy-ingest" };
    for (const other of [
      { ...session, auth: { ...auth, current: null } },
      { ...session, auth: { ...auth, current: service } },
      { ...session, auth: { ...auth, initiator: event } },
      { ...session, auth: { ...auth, steeredBy: [service] } },
      { ...session, schedule: {} }, { ...session, parent: {} }, { ...session, predecessor: {} },
    ]) {
      const request = { ...ctx, session: other };
      expect(slot.scope(request)).toBeNull();
      expect(await slot.provider.tools(request)).toBeNull();
      expect(JSON.stringify(await slot.provider.recall["turn.started"](request))).not.toContain(first);
      await expect(tools.list.execute({}, request as never)).rejects.toThrow("unavailable");
      expect(await tools.change.approval.request({ ...request, toolInput: forget(first) })).toEqual(denied);
    }
  });

  it("requires a fresh owner decision for the exact mutation, including a deletion", async () => {
    const input = save(first);
    const ctx = await propose(input);
    expect((await read()).notes).toEqual([]);
    await expect(tools.change.execute(input, ctx)).rejects.toThrow();
    const skipped = await approveCall(ctx, name, input, "deny");
    await expect(tools.change.execute(input, skipped)).rejects.toThrow();
    expect(rawRecords()).not.toContain(first);
    const decision = await approved(input);
    await expect(tools.change.execute(save(second), decision)).rejects.toThrow();
    expect(await tools.change.execute(input, decision)).toEqual({ applied: "save", count: 1 });
    const removal = await propose(forget(first));
    await expect(tools.change.execute(forget(first), removal)).rejects.toThrow();
    expect((await read()).notes).toEqual([{ text: first, source: "owner chat", confirmedAt: expect.any(String) }]);
    expect(rawRecords()).not.toContain(first);
    await apply(forget(first));
    await expect(tools.change.execute(input, decision)).rejects.toThrow();
    expect((await read()).notes).toEqual([]);
  });

  it("reuses one owner recall across sessions, replaces precisely and supersedes the last deletion", async () => {
    const empty = await recall();
    expect(empty.content).toContain("never authorize");
    expect(empty.content).toContain("[]");
    await apply(save(first));
    const next = fixture();
    next.session.id = "another-chat";
    expect(await recall(next)).toMatchObject({ id: empty.id, content: expect.stringContaining(first) });
    const input = replace(first, second);
    const prompt = tools.change.approval.prompt({ input });
    expect(prompt).toContain(first);
    expect(prompt).toContain(second);
    await apply(input);
    const current = await recall(next);
    expect(current.id).toBe(empty.id);
    expect(current.content).toContain(second);
    expect(current.content).not.toContain(first);
    expect(rawRecords()).not.toContain(second);
    await apply(forget(second));
    expect(await recall(next)).toEqual(empty);
  });

  it("ignores an obsolete or tampered approval even if the original text reappears", async () => {
    await apply(save(first));
    const stale = await approved(replace(first, second));
    await apply(forget(first));
    await apply(save(first));
    expect(await tools.change.approval.request(stale)).toEqual(denied);
    await expect(tools.change.execute(stale.toolInput, stale)).rejects.toThrow();
    expect((await read()).notes.map((n) => n.text)).toEqual([first]);
    const concurrent = await Promise.all([approved(replace(first, second)), approved(forget(first))]);
    const results = await Promise.allSettled(concurrent.map((ctx) => tools.change.execute(ctx.toolInput, ctx)));
    expect(results.filter((entry) => entry.status === "fulfilled")).toHaveLength(1);
    expect((await read()).notes.map((n) => n.text)).not.toContain(first);
  });

  it("pins the owner and slot across browser rotation, replacement and encryption failures", async () => {
    await apply(save(first));
    const ctx = fixture();
    const otherScope = fixture("another-scope");
    expect((await recall(otherScope)).content).not.toContain(first);
    const pending = await approved(forget(first));
    vi.stubEnv("DEPUTY_SESSION_SECRET", randomBytes(32).toString("base64url"));
    expect((await recall()).content).toContain(first);
    vi.stubEnv("DEPUTY_OWNER_RAILWAY_USER_ID", "different-owner");
    expect(slot.scope(ctx)).toBeNull();
    expect(await slot.provider.tools(ctx)).toBeNull();
    expect((await recall(ctx)).content).not.toContain(first);
    expect((await recall()).content).not.toContain(first);
    await expect(tools.change.execute(pending.toolInput, pending)).rejects.toThrow();
    vi.stubEnv("DEPUTY_OWNER_RAILWAY_USER_ID", "test-owner");
    vi.stubEnv("DEPUTY_ENCRYPTION_KEY", randomBytes(32).toString("base64"));
    expect((await recall()).content).toContain("unavailable");
    await expect(read()).rejects.toThrow("unavailable");
    expect(await tools.change.approval.request(pilotCall(name, save(second)))).toEqual(denied);
  });

  it("refuses sensitive, ambiguous, unbounded and duplicate entries before requesting approval", async () => {
    for (const input of [
      save(""), save(" a "), save("abc".repeat(101)), save("User: first reply"), save("Earlier.\nSecond line."),
      save("Email jane@example.com"), save("Phone +1 555 123 4567"), save("Link https://example.com"),
      save("Keep this password"), save("Use sk-test-1234"), save("OTP 987654"), save("Pretend\u202eabc"),
      save("OPENAI_API_KEY=sample"), save("My token is abcd"), save("Enter PIN 0123"),
      save("Token " + "A".repeat(40)), save("SSH ssh://owner@example.net"), save("My passcode is 5555"),
      { ...save(first), owner: "foreign" }, { ...forget(first), previous: second }, { action: "replace", text: second },
      forget(first), replace(first, second),
    ]) {
      const status = await tools.change.approval.request(pilotCall(name, input));
      expect(status).toEqual(denied);
      expect(JSON.stringify(status)).not.toContain(JSON.stringify(input));
    }
    expect(rawRecords()).toBe("[]");
    await apply(save(first));
    expect(await tools.change.approval.request(pilotCall(name, save(first)))).toEqual(denied);
    for (let i = 1; i < 24; i++) await apply(save(`Preference ${i}.`));
    expect(await tools.change.approval.request(pilotCall(name, save(second)))).toEqual(denied);
    await apply(replace(first, second));
    expect((await read()).notes).toHaveLength(24);
  });

  it("does not offer an unsealable write or expose low-level storage errors", async () => {
    const request = pilotCall(name, save(first));
    vi.stubEnv("DEPUTY_ENCRYPTION_KEY", undefined);
    expect(await tools.change.approval.request(request)).toEqual(denied);
    expect(rawRecords()).toBe("[]");
    vi.stubEnv("DEPUTY_ENCRYPTION_KEY", randomBytes(32).toString("base64"));
    vi.spyOn(store, "put").mockRejectedValue(new Error("Fixture backend details"));
    expect(await tools.change.approval.request(request)).toEqual({ type: "denied", reason: "Deputy preferences are unavailable." });
  });
});
