import { randomBytes } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";

import { getItem, updateItem } from "../agent/lib/items";
import { dailyCheckDue } from "../agent/schedules/machine-health";
import { checkMachineHealth, MAX_PROBES, PROBE_PREFIX, probeMachines, type ProbeHistory, type ToolCaller } from "../agent/lib/t3/health";
import { forgetMachine, saveMachine, sealToken, type Machine } from "../agent/lib/t3/machines";
import { tempStore } from "./helpers";

beforeAll(() => {
  process.env.DEPUTY_ENCRYPTION_KEY = randomBytes(32).toString("base64");
});

const now = new Date("2026-12-17T07:30:00Z");
const machine = (label: string, daysLeft: number, status: Machine["status"] = "active"): Machine => ({
  label,
  mcpUrl: `https://prod-${label.padEnd(16, "0")}.t3coderelay.com/mcp`,
  tokenEnc: sealToken(label, "t"),
  expiresAt: new Date(now.getTime() + daysLeft * 86_400_000).toISOString(),
  scope: "orchestration:read",
  accessLevel: "read-only",
  status,
  connectedAt: "2026-12-01T00:00:00Z",
});

describe("machine health", () => {
  it("raises one waiting_owner item per expiring or rejected token without starting OAuth", async () => {
    const store = tempStore();
    await saveMachine(store, machine("fresh", 20));
    await saveMachine(store, machine("expiring", 3));
    await saveMachine(store, machine("revoked", 20, "needs_reauth"));
    const { results: first } = await checkMachineHealth(store, now);
    expect(first.map((r) => [r.label, r.created])).toEqual([["expiring", true], ["revoked", true]]);
    const item = (await getItem(store, first[0]!.itemId))!;
    expect(item).toMatchObject({ status: "waiting_owner", notify: "interrupt", trigger: "machine-health" });
    expect(item.title).toContain("expires in 3 days");
    expect(item.history.at(-1)!.note).toContain("/dashboard#t3");
    expect(await store.list("oauth-states/")).toEqual([]);

    const { results: second } = await checkMachineHealth(store, now);
    expect(second.every((r) => !r.created)).toBe(true);
    expect((await getItem(store, first[0]!.itemId))!.history).toEqual(item.history);

    await updateItem(store, first[0]!.itemId, { status: "done" });
    const { results: third } = await checkMachineHealth(store, now);
    expect((await getItem(store, first[0]!.itemId))!.status).toBe("done");
    expect(third.map(({ label }) => label)).toEqual(["revoked"]);
  });

  it("closes open health items once the machine is re-approved or forgotten", async () => {
    const store = tempStore();
    await saveMachine(store, machine("expiring", 3));
    await saveMachine(store, machine("revoked", 20, "needs_reauth"));
    const { results } = await checkMachineHealth(store, now);
    expect(results).toHaveLength(2);

    await saveMachine(store, { ...machine("expiring", 30), connectedAt: "2026-12-17T07:00:00Z" }); // re-approved
    await forgetMachine(store, "revoked");
    const after = await checkMachineHealth(store, now);
    expect(after.results).toEqual([]);
    expect(after.closed.sort()).toEqual(results.map((r) => r.itemId).sort());
    for (const r of results) expect((await getItem(store, r.itemId))!.status).toBe("done");
  });
});

describe("machine probes", () => {
  it("records one probe per machine with links, latency and errors, keeping the last 96", async () => {
    const store = tempStore();
    await saveMachine(store, machine("up", 20));
    await saveMachine(store, machine("down", 20));
    await saveMachine(store, machine("revoked", 20, "needs_reauth"));
    const calls: string[] = [];
    const call: ToolCaller = async (_store, label, tool) => {
      calls.push(`${label}:${tool}`);
      if (label === "down") throw new Error("fetch failed");
      return { isError: false, result: { environmentId: "env-up", links: [{ environmentId: "env-2", label: "linked", status: "expired", access: "full-access" }] } };
    };
    for (let run = 0; run < MAX_PROBES + 2; run++) await probeMachines(store, call, () => now);
    const up = (await store.get<ProbeHistory>(`${PROBE_PREFIX}up`))!.value;
    expect(up.probes).toHaveLength(MAX_PROBES);
    expect(up.probes[0]).toMatchObject({ at: now.toISOString(), ok: true, links: [{ label: "linked", status: "expired" }] });
    expect(up.probes[0]!.latencyMs).toBeGreaterThanOrEqual(0);
    expect((await store.get<ProbeHistory>(`${PROBE_PREFIX}down`))!.value.probes.at(-1)).toMatchObject({ ok: false, error: "fetch failed", links: [] });
    expect((await store.get<ProbeHistory>(`${PROBE_PREFIX}revoked`))!.value.probes.at(-1)).toMatchObject({ ok: false, error: "token needs_reauth" });
    expect(calls.some((entry) => entry.startsWith("revoked"))).toBe(false); // no call with a token known to be bad
  });

  it("runs the daily token check once per local day, from 07:30 Berlin time", async () => {
    const store = tempStore();
    expect(await dailyCheckDue(store, new Date("2026-12-17T06:15:00Z"))).toBe(false); // 07:15 Berlin
    expect(await dailyCheckDue(store, new Date("2026-12-17T06:30:00Z"))).toBe(true); // 07:30
    await store.put("machine-health/daily", { date: "2026-12-17" });
    expect(await dailyCheckDue(store, new Date("2026-12-17T12:00:00Z"))).toBe(false);
    expect(await dailyCheckDue(store, new Date("2026-12-18T06:45:00Z"))).toBe(true); // next day, a late run
  });
});
