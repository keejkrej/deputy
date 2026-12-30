import { randomBytes } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";

import { isUnauthorized } from "../agent/lib/t3/client";
import { getMachine, markNeedsReauth, saveMachine, sealToken, type Machine } from "../agent/lib/t3/machines";
import { tempStore } from "./helpers";

beforeAll(() => {
  process.env.DEPUTY_ENCRYPTION_KEY = randomBytes(32).toString("base64");
});

describe("isUnauthorized", () => {
  it("accepts only a real 401 or the SDK's UnauthorizedError", () => {
    expect(isUnauthorized(Object.assign(new Error("Streamable HTTP error: Error POSTing to endpoint"), { code: 401 }))).toBe(true);
    expect(isUnauthorized(Object.assign(new Error("x"), { name: "UnauthorizedError" }))).toBe(true);
    expect(isUnauthorized(new Error("thread says: unauthorized access to repo"))).toBe(false);
    expect(isUnauthorized(new Error("got 401 lines of output"))).toBe(false);
    expect(isUnauthorized(Object.assign(new Error("forbidden"), { code: 403 }))).toBe(false);
    expect(isUnauthorized("401")).toBe(false);
  });
});

describe("markNeedsReauth", () => {
  const machine = (token: string): Machine => ({
    label: "desk1",
    mcpUrl: "https://prod-0123456789abcdef.t3coderelay.com/mcp",
    tokenEnc: sealToken("desk1", token),
    expiresAt: "2027-01-16T00:00:00Z",
    scope: "orchestration:read",
    accessLevel: "read-only",
    status: "active",
    connectedAt: "2026-12-17T00:00:00Z",
  });

  it("leaves a machine alone when its token was replaced after the failing call read it", async () => {
    const store = tempStore();
    const old = machine("old");
    await saveMachine(store, old);
    await saveMachine(store, machine("new")); // the owner re-approved meanwhile
    await markNeedsReauth(store, "desk1", "401 from T3", old.tokenEnc);
    expect((await getMachine(store, "desk1"))!.status).toBe("active");

    const current = (await getMachine(store, "desk1"))!;
    await markNeedsReauth(store, "desk1", "401 from T3", current.tokenEnc);
    expect((await getMachine(store, "desk1"))!).toMatchObject({ status: "needs_reauth", lastError: "401 from T3" });
  });
});
