import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { consumeOwnerApproval, isOwnerChat, ownerApprovalResponse, requestOwnerApproval } from "../agent/lib/owner-approval";
import { ownerOnlyAuth } from "../agent/lib/ownerAuth";
import { getStore } from "../agent/lib/store";
import { approvedT3Write, requestT3Approval } from "../agent/lib/t3/account-approval";
import { saveMachine } from "../agent/lib/t3/machines";
import { ownerAuth, ownerCookie } from "../apps/web/lib/owner";
import { approveCall, pilotCall, pilotOwner, pilotResponder } from "./pilot-helpers";

const home = mkdtempSync(join(tmpdir(), "deputy-pilot-"));
const origin = "https://deputy.example";
const key = "test-token".repeat(4);
const tool = "personal_memory__change";
const input = { action: "save", text: "Prefer short answers" };
let store: ReturnType<typeof getStore> | undefined;

beforeEach(() => {
  vi.stubEnv("PUBLIC_BASE_URL", origin);
  vi.stubEnv("DEPUTY_STORE", "sqlite");
  vi.stubEnv("DEPUTY_STORE_DIR", home);
  vi.stubEnv("DEPUTY_OWNER_TOKEN", key);
  store = getStore();
});
afterEach(() => { vi.useRealTimers(); vi.unstubAllEnvs(); });
afterAll(() => { store?.sqlite?.close(); rmSync(home, { recursive: true, force: true }); });

function reply(ctx: ReturnType<typeof pilotCall>, principal: ReturnType<typeof pilotOwner>, interactionId = "i", decision: "approve" | "deny" = "approve") {
  return ownerApprovalResponse({
    session: { id: ctx.session.id, initiator: ctx.session.auth.initiator },
    request: { callId: ctx.callId, interactionId, toolName: ctx.toolName, toolInput: ctx.toolInput, principal: ctx.session.auth.current },
    response: { principal, decision },
  });
}

describe("browser approval policy", () => {
  it("pins a supervised start to the exact manual connection and rejects Full on an operate-only grant", async () => {
    const host = {
      label: "test", mcpUrl: "https://t3.invalid", environmentId: "env_test", tokenEnc: "fixture",
      expiresAt: new Date(Date.now() + 60_000).toISOString(), scope: "orchestration:operate",
      accessLevel: "operate", status: "active", connectedAt: new Date().toISOString(),
    } as const;
    await saveMachine(getStore(), host);
    const launch = { machine: "Test", scratch: true, title: "Test", message: "Run tests" };
    const ctx = pilotCall("thread_launch", launch);
    expect(await requestT3Approval(ctx, { ...launch, runtimeMode: "full-access" }))
      .toMatchObject({ type: "denied" });
    expect(await requestT3Approval(ctx, launch)).toBe("user-approval");
    const approved = await approveCall(ctx, "thread_launch", launch);
    await saveMachine(getStore(), { ...host, tokenEnc: "rotated" });
    await expect(approvedT3Write(approved, launch)).rejects.toMatchObject({ code: "conflict" });
    expect(await requestT3Approval(ctx, launch)).toMatchObject({ type: "denied" });
  });

  it("only lets the configured owner propose actions from a live first-party conversation", async () => {
    const call = pilotCall(tool, input);
    const { session, session: { auth } } = call;
    const service = { ...pilotOwner(), authenticator: "deputy-bearer", principalType: "service" as const };
    for (const other of [
      { ...session, auth: { ...auth, current: service } },
      { ...session, auth: { ...auth, initiator: service } },
      { ...session, auth: { ...auth, current: null } },
      { ...session, auth: { ...auth, steeredBy: [service] } },
      { ...session, schedule: {} }, { ...session, parent: {} }, { ...session, predecessor: {} },
    ]) {
      expect(isOwnerChat(other)).toBe(false);
      expect(await requestOwnerApproval({ ...call, session: other }, tool, input)).toMatchObject({ type: "denied" });
    }
    expect(isOwnerChat(session)).toBe(true);
    vi.stubEnv("DEPUTY_OWNER_TOKEN", "different-token".repeat(4));
    expect(isOwnerChat(session)).toBe(false);
  });

  it("preserves the original HTTP body and never stores approval text or feedback", async () => {
    const note = "Please omit this example.";
    const body = JSON.stringify({ answers: [{ interactionId: "a", optionId: "deny", text: note }] });
    const headers = { origin, cookie: ownerCookie(ownerAuth()!).split(";")[0], "content-type": "application/json" };
    const request = new Request(origin + "/eve/v1/session/s", { method: "POST", headers, body });
    const user = await ownerOnlyAuth()(request);
    expect(await request.text()).toBe(body);
    expect(JSON.stringify(user)).not.toContain(note);
    expect(JSON.stringify(user)).not.toContain(key);
    const ctx = pilotCall(tool, input, "call1", "s");
    expect(await requestOwnerApproval(ctx, tool, input)).toBe("user-approval");
    expect(await reply(ctx, user!, "a", "deny")).toMatchObject({ status: "allowed" });
    await expect(consumeOwnerApproval({ ...ctx, approval: { responder: user! } }, tool, input)).rejects.toThrow();
    expect(JSON.stringify(getStore().sqlite!.prepare("SELECT * FROM records").all())).not.toContain(input.text);
  });

  it("refuses ambiguous, implicit, foreign and forged answers, then accepts the exact structured answer once", async () => {
    const ctx = pilotCall(tool, input);
    const answer = { interactionId: "i", optionId: "approve" };
    expect(await requestOwnerApproval(ctx, tool, input, "v1")).toBe("user-approval");
    for (const body of [
      { message: "1" }, { message: "approve" }, { message: "Approve", answers: [answer] },
      { answers: [{ ...answer, optionId: "deny" }] }, { answers: [{ ...answer, interactionId: "other" }] },
      { answers: [answer, answer] }, { answers: [answer, { ...answer, optionId: "deny" }] },
      { answers: [{ ...answer, text: "approved?" }] },
      { answers: [answer], clientContext: { pad: "x".repeat(300_000) } },
      { message: "1", clientContext: { answers: [answer] } },
    ]) {
      expect(await reply(ctx, await pilotResponder(ctx.session.id, body))).toMatchObject({ status: "rejected" });
    }
    expect(await reply(ctx, await pilotResponder("other", { answers: [answer] }))).toMatchObject({ status: "rejected" });
    await expect(consumeOwnerApproval({ ...ctx, approval: { responder: pilotOwner() } }, tool, input, "v1")).rejects.toThrow();
    const approved = await approveCall(ctx, tool, input);
    expect(await requestOwnerApproval(ctx, tool, input, "v1")).toBe("user-approval");
    expect(await requestOwnerApproval(ctx, tool, input, "v2")).toMatchObject({ type: "denied" });
    await expect(consumeOwnerApproval(approved, tool, input, "v2")).rejects.toThrow();
    await expect(consumeOwnerApproval(approved, tool, { ...input, text: "another" }, "v1")).rejects.toThrow();
    await expect(consumeOwnerApproval(approved, "other", input, "v1")).rejects.toThrow();
    await expect(consumeOwnerApproval({ ...approved, callId: "another" }, tool, input, "v1")).rejects.toThrow();
    const settled = await Promise.allSettled(Array.from({ length: 5 }, () => consumeOwnerApproval(approved, tool, input, "v1")));
    expect(settled.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(await requestOwnerApproval(ctx, tool, input, "v1")).toMatchObject({ type: "denied" });
  });

  it("honors only the selected notices in a batch, and refuses changed owner or expired responses", async () => {
    const a = pilotCall(tool, input);
    const b = pilotCall(tool, { ...input, text: "Skip this preference" });
    const responder = await pilotResponder(a.session.id, { answers: [
      { interactionId: "a", optionId: "approve" }, { interactionId: "b", optionId: "deny" },
    ] });
    expect(await requestOwnerApproval(a, tool, input)).toBe("user-approval");
    expect(await requestOwnerApproval(b, tool, b.toolInput)).toBe("user-approval");
    expect(await reply(b, responder, "b", "approve")).toMatchObject({ status: "rejected" });
    expect(await reply(a, responder, "a")).toMatchObject({ status: "allowed" });
    expect(await reply(b, responder, "b", "deny")).toMatchObject({ status: "allowed" });
    await expect(consumeOwnerApproval({ ...b, approval: { responder } }, tool, b.toolInput)).rejects.toThrow();
    vi.stubEnv("DEPUTY_OWNER_TOKEN", "other".repeat(8));
    await expect(consumeOwnerApproval({ ...a, approval: { responder } }, tool, input)).rejects.toThrow();
    vi.stubEnv("DEPUTY_OWNER_TOKEN", key);
    vi.useFakeTimers();
    vi.advanceTimersByTime(8 * 86_400_000);
    await expect(consumeOwnerApproval({ ...a, approval: { responder } }, tool, input)).rejects.toThrow();
  });
});
