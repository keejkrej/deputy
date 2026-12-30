import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const deps = vi.hoisted(() => ({
  store: undefined as unknown,
  probeMachines: vi.fn(),
  checkMachineHealth: vi.fn(),
  sweepExpiredEvents: vi.fn(),
}));
vi.mock("../agent/lib/store", async (importOriginal) => ({ ...(await importOriginal<object>()), getStore: () => deps.store }));
vi.mock("../agent/lib/t3/health", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  probeMachines: deps.probeMachines,
  checkMachineHealth: deps.checkMachineHealth,
}));
vi.mock("../agent/lib/broker/broker", async (importOriginal) => ({ ...(await importOriginal<object>()), sweepExpiredEvents: deps.sweepExpiredEvents }));

import machineHealth from "../agent/schedules/machine-health";
import type { Store } from "../agent/lib/store";
import { tempStore } from "./helpers";

describe("machine-health schedule", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    deps.store = tempStore();
    vi.useFakeTimers({ now: new Date("2026-12-17T07:00:00Z"), toFake: ["Date"] }); // 08:00 Berlin: daily check due
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("runs the daily token check and the store sweep even when the probe fails", async () => {
    deps.probeMachines.mockRejectedValueOnce(new Error("store unavailable"));
    deps.checkMachineHealth.mockResolvedValueOnce([]);
    deps.sweepExpiredEvents.mockResolvedValueOnce({});
    await (machineHealth as unknown as { run: () => Promise<void> }).run();
    expect(console.error).toHaveBeenCalledWith("machine-probe failed", "store unavailable");
    expect(deps.checkMachineHealth).toHaveBeenCalledTimes(1);
    expect(deps.sweepExpiredEvents).toHaveBeenCalledTimes(1);
    expect((await (deps.store as Store).get("machine-health/daily"))?.value).toMatchObject({ date: "2026-12-17" });
  });

  it("marks the day done before the sweep, so a sweep killed mid-run doesn't repeat the daily check", async () => {
    deps.probeMachines.mockResolvedValue([]);
    deps.checkMachineHealth.mockResolvedValue([]);
    let markedBeforeSweep: unknown;
    deps.sweepExpiredEvents.mockImplementationOnce(async (store: Store) => {
      markedBeforeSweep = (await store.get("machine-health/daily"))?.value;
      return new Promise(() => undefined); // never settles: the function is killed here
    });
    void (machineHealth as unknown as { run: () => Promise<void> }).run();
    await vi.waitFor(() => expect(markedBeforeSweep).toMatchObject({ date: "2026-12-17" }));
    // The next 15-minute run the same day skips the daily work.
    await (machineHealth as unknown as { run: () => Promise<void> }).run();
    expect(deps.checkMachineHealth).toHaveBeenCalledTimes(1);
    expect(deps.sweepExpiredEvents).toHaveBeenCalledTimes(1);
  });

  it("marks the day done even when the sweep fails", async () => {
    deps.probeMachines.mockResolvedValueOnce([]);
    deps.checkMachineHealth.mockResolvedValueOnce([]);
    deps.sweepExpiredEvents.mockRejectedValueOnce(new Error("blob down"));
    await (machineHealth as unknown as { run: () => Promise<void> }).run();
    expect(console.error).toHaveBeenCalledWith("store-sweep failed", "blob down");
    expect((await (deps.store as Store).get("machine-health/daily"))?.value).toMatchObject({ date: "2026-12-17" });
  });
});
