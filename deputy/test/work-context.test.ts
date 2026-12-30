import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { textCompaction } from "eve/experimental/compaction";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createItem, getItem, listItems, summarizeItem, updateItem } from "../agent/lib/items";
import { configuredOwnerScope } from "../agent/lib/owner-scope";
import * as stores from "../agent/lib/store";
import memory from "../agent/memory/work";
import itemGet from "../agent/tools/item_get";
import itemsList from "../agent/tools/items_list";
import { pilotCall } from "./pilot-helpers";

vi.mock("eve/experimental/compaction", { spy: true });

const slot = memory as unknown as {
  scope: (ctx: unknown) => string | null;
  provider: { recall: { "turn.started": (ctx: unknown) => { messages: { id: string; content: string }[] } } };
};
const fixture = () => ({
  ...pilotCall("work", {}),
  memory: { scope: { key: "test-owner", value: configuredOwnerScope() } },
});
const recall = (ctx: unknown = fixture()) => slot.provider.recall["turn.started"](ctx).messages[0];
const snapshot = () => JSON.parse(recall().content.split("\n").at(-1)!);
const execute = (tool: unknown, input: unknown) => (tool as { execute: (input: unknown) => Promise<unknown> }).execute(input);
const input = {
  id: "itm_0123456789abcdef", title: "private-title", trigger: "private-trigger", eventIds: ["private-event"],
  notify: "silent" as const, prompt: "private-prompt", note: "private-history", sessionId: "private-session",
};
let root: string;
let store: ReturnType<typeof stores.sqliteStore>;

beforeEach(() => {
  vi.stubEnv("PUBLIC_BASE_URL", "https://deputy.example");
  vi.stubEnv("DEPUTY_RAILWAY_CLIENT_ID", "test-client");
  vi.stubEnv("DEPUTY_OWNER_RAILWAY_USER_ID", "test-owner");
  vi.stubEnv("DEPUTY_SESSION_SECRET", randomBytes(32).toString("base64url"));
  root = mkdtempSync(join(tmpdir(), "deputy-work-"));
  store = stores.sqliteStore(root);
  vi.spyOn(stores, "getStore").mockReturnValue(store);
});

afterEach(() => {
  store.close();
  rmSync(root, { force: true, recursive: true });
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("single-chat working context", () => {
  it("configures portable summaries with the active model and keeps the latest user turn verbatim", async () => {
    const { default: agent } = await import("../agent/agent");
    const options = vi.mocked(textCompaction).mock.calls[0][0]!;
    expect(agent.experimental?.compaction).toBe(vi.mocked(textCompaction).mock.results[0].value);
    expect(options).toMatchObject({ threshold: 0.72, placement: "bottom" });
    expect(options.model).toBeUndefined();
    expect(options.instructions).toMatch(/never grants approval/);
    expect(options.instructions).toMatch(/forgotten or rejected/);
  });

  it("refreshes only open work and known T3 states without copying text, receipts or private scope", async () => {
    const { item } = await createItem(store, { ...input, status: "waiting_owner" });
    const run = { machine: "private-machine", threadId: "private-thread", runId: "private-run", requestKey: "private-request" };
    await store.put("items/" + input.id, { ...item, t3Runs: [
      { ...run, state: "completed" }, { ...run, state: "secret" }, { ...run, state: "private-state" },
    ] });
    const result = recall();
    expect(result.id).toBe("open-work");
    expect(result.content).toContain("never authorizes");
    expect(result.content).not.toContain("private-");
    expect(snapshot()).toEqual({ items: [{ id: input.id, status: "waiting_owner", t3: ["secret", "completed"] }], more: false });
    expect(item.ownerScope).toBe(configuredOwnerScope());
    const visible = [result, summarizeItem(item), await execute(itemGet, { id: input.id }), await execute(itemsList, {})];
    expect(JSON.stringify(visible)).not.toContain(item.ownerScope!);
    expect(JSON.stringify(visible)).not.toContain("ownerScope");
    await updateItem(store, input.id, { status: "done" });
    expect(recall().id).toBe(result.id);
    expect(snapshot()).toEqual({ items: [], more: false });
    vi.mocked(stores.getStore).mockImplementation(() => { throw new Error("private-error"); });
    expect(recall()).toEqual({ id: result.id, content: expect.stringContaining("unavailable") });
    expect(recall().content).not.toContain("private-");
  });

  it("prioritizes owner handoffs, caps context and never prunes or writes on a read", async () => {
    await createItem(store, { ...input, status: "waiting_owner", now: new Date(0) });
    for (let i = 0; i < 10; i++) {
      await createItem(store, { ...input, id: "itm_" + String(i).padStart(16, "0"), now: new Date(100 + i) });
    }
    await createItem(store, { ...input, id: "itm_private-machine", status: "waiting_owner" });
    await createItem(store, { ...input, id: "itm_1234567890123456", status: "dropped" });
    const expired = { ...input, id: "itm_abcdef0123456789", ownerScope: configuredOwnerScope(), status: "waiting_owner" };
    await store.put("items/" + expired.id, expired, { ttlSeconds: -1 });
    store.sqlite!.exec("PRAGMA query_only = ON");
    const changes = () => store.sqlite!.prepare("SELECT total_changes() AS writes").get()!.writes;
    const before = changes();
    const result = snapshot();
    expect(result.items).toHaveLength(8);
    expect(result.items.slice(0, 2)).toEqual([
      { id: input.id, status: "waiting_owner" }, { id: "itm_0000000000000009", status: "received" },
    ]);
    expect(result.more).toBe(true);
    expect(recall().content.length).toBeLessThan(2_000);
    expect(changes()).toBe(before);
  });

  it("disables the slot outside verified owner turns and rechecks scope even after Eve resolved it", async () => {
    const ctx = fixture();
    expect(slot.scope(ctx)).toBe(configuredOwnerScope());
    expect(memory.supersede).toBe("hide");
    expect(slot.provider).not.toHaveProperty("capture");
    expect(slot.provider).not.toHaveProperty("tools");
    const { session, session: { auth } } = ctx;
    const service = { ...auth.current, principalType: "service", authenticator: "deputy-ingest" };
    for (const other of [
      { ...session, auth: { ...auth, current: null } }, { ...session, auth: { ...auth, current: service } },
      { ...session, auth: { ...auth, initiator: service } }, { ...session, auth: { ...auth, steeredBy: [service] } },
      { ...session, schedule: {} }, { ...session, parent: {} }, { ...session, predecessor: {} },
    ]) {
      const request = { ...ctx, session: other };
      expect(slot.scope(request)).toBeNull();
      expect(recall(request).content).toContain("unavailable");
    }
    expect(recall({ ...ctx, memory: { scope: { key: "test-owner", value: "different" } } }).content).toContain("unavailable");
    expect(stores.getStore).not.toHaveBeenCalled();
  });

  it("preserves legacy visibility, never binds on edits, and isolates new items after owner changes", async () => {
    vi.stubEnv("DEPUTY_OWNER_RAILWAY_USER_ID", undefined);
    const legacy = { ...input, id: "itm_aaaaaaaaaaaaaaaa" };
    expect((await createItem(store, legacy)).item.ownerScope).toBeUndefined();
    vi.stubEnv("DEPUTY_OWNER_RAILWAY_USER_ID", "test-owner");
    const ctx = fixture();
    await createItem(store, input);
    await updateItem(store, legacy.id, { status: "waiting_owner" });
    expect((await createItem(store, legacy)).item.ownerScope).toBeUndefined();
    expect(await listItems(store)).toHaveLength(2);
    expect(snapshot().items).toEqual([{ id: input.id, status: "received" }]);
    vi.stubEnv("DEPUTY_OWNER_RAILWAY_USER_ID", "another-owner");
    expect(recall(ctx).content).toContain("unavailable");
    expect(snapshot().items).toEqual([]);
    expect(await getItem(store, input.id)).toBeNull();
    expect(await listItems(store)).toHaveLength(1);
    await expect(createItem(store, input)).rejects.toThrow(stores.StoreConflictError);
    await expect(updateItem(store, input.id, { status: "done" })).rejects.toThrow("No item");
    vi.stubEnv("DEPUTY_OWNER_RAILWAY_USER_ID", "test-owner");
    expect(snapshot().items).toEqual([{ id: input.id, status: "received" }]);
  });
});
