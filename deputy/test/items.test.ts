import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { CLOSED_ITEM_TTL_SECONDS, createItem, createOpenItem, updateItem } from "../agent/lib/items";
import { fileStore } from "../agent/lib/store";
import { tempStore } from "./helpers";

describe("item retention", () => {
  it("gives closed items a TTL and clears it when they reopen", async () => {
    const root = mkdtempSync(join(tmpdir(), "deputy-items-"));
    const store = fileStore(root);
    const now = new Date("2026-12-17T10:00:00Z");
    const raw = () => JSON.parse((JSON.parse(readFileSync(join(root, "items", "itm_t.json"), "utf8")) as { body: string }).body) as { expiresAt?: number };
    await createItem(store, { id: "itm_t", title: "t", trigger: "agent", eventIds: [], notify: "once", now });
    expect(raw().expiresAt).toBeUndefined();

    await updateItem(store, "itm_t", { status: "done" }, now);
    expect(raw().expiresAt! - Date.now()).toBeGreaterThanOrEqual((CLOSED_ITEM_TTL_SECONDS - 60) * 1000);

    await updateItem(store, "itm_t", { status: "received", note: "reopened" }, now);
    expect(raw().expiresAt).toBeUndefined();
  });
});

describe("createOpenItem", () => {
  const input = { id: "itm_same", title: "Renew the domain", trigger: "agent", eventIds: [], notify: "once" as const };

  it("returns the open item for a repeat, but never a closed one", async () => {
    const store = tempStore();
    const first = await createOpenItem(store, input);
    expect(first).toMatchObject({ created: true, item: { id: "itm_same" } });
    expect(await createOpenItem(store, input)).toMatchObject({ created: false, item: { id: "itm_same" } });

    await updateItem(store, "itm_same", { status: "done" });
    const second = await createOpenItem(store, input);
    expect(second.created).toBe(true);
    expect(second.item.id).not.toBe("itm_same");
    expect(second.item.status).toBe("received");
    // A retry of the same call lands on the same new item.
    expect(await createOpenItem(store, input)).toMatchObject({ created: false, item: { id: second.item.id } });

    await updateItem(store, second.item.id, { status: "dropped" });
    const third = await createOpenItem(store, input);
    expect(third.created).toBe(true);
    expect([input.id, second.item.id]).not.toContain(third.item.id);
  });
});
