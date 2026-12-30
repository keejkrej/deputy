import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SessionAuthContext } from "eve/context";
import { expect, it, onTestFinished, vi } from "vitest";

import { sha256 } from "../agent/lib/crypto";
import { hubExcerptInput, type HubExcerptInput } from "../agent/lib/hub-excerpt-input";
import * as sources from "../agent/lib/hub-excerpt-source";
import { writeMirrorBatch } from "../agent/lib/hub/mirror";
import type { MirrorMessage } from "../agent/lib/hub/mirror-wire";
import * as settings from "../agent/lib/model-settings";
import { configuredOwnerScope } from "../agent/lib/owner-scope";
import { ownerOnlyAuth } from "../agent/lib/ownerAuth";
import { claimPhone, issueAndroidCode, phoneOwner, revokeAndroidSession } from "../agent/lib/phone";
import * as stores from "../agent/lib/store";
import tool from "../agent/tools/hub_excerpt";
import recent from "../agent/tools/hub_recent";
import { diagnosticRows } from "./diagnostic-rows";
import { pilotCall, pilotResponder } from "./pilot-helpers";

const name = "hub_excerpt";
const now = Date.parse("2026-03-15T12:00:00Z");
const at = new Date(now - 1000).toISOString();
const message: MirrorMessage = {
  source: "lrz", id: "lrz-" + "7".repeat(24), conversationKey: sha256("mail"), chatKind: "email",
  chatName: "Canary subject", sender: "Canary sender", text: "Canary sample https://example.test/hidden",
  occurredAt: at, receivedAt: at, truncated: false,
};
const model = { provider: "openai", model: "gpt-6-test", enabledAt: now - 60_000, revision: "model-revision" } as const;
const origin = "https://deputy.example";
const id = "ses_test";
const answer = { interactionId: "choice", optionId: "approve" };
const denied = expect.objectContaining({ type: "denied" });
const call = (input: HubExcerptInput, principal: SessionAuthContext) => {
  const ctx = pilotCall(name, input);
  ctx.session.auth.current = principal;
  ctx.session.turn = { id: "next", sequence: 2 };
  return ctx;
};
type Call = ReturnType<typeof call>;
type Auth = (body: unknown) => Promise<SessionAuthContext>;
const web: Auth = (body) => pilotResponder(id, body);
const ask = (principal: Auth) => principal({ message: "Show me the specific item." });
const excerpt = tool as unknown as {
  approval: {
    request: (ctx: unknown) => Promise<unknown>;
    response: (ctx: unknown) => Promise<{ status: "allowed" | "rejected" }>;
    prompt: (ctx: { input: HubExcerptInput }) => string;
  };
  execute: (input: unknown, ctx: unknown) => Promise<unknown>;
};
const overview = recent.execute as unknown as
  (input: object, ctx: unknown) => Promise<{ candidates: HubExcerptInput[] }>;

async function android(): Promise<Auth> {
  const owner = phoneOwner()!;
  const verifier = randomBytes(32).toString("base64url");
  const code = await issueAndroidCode(owner, createHash("sha256").update(verifier).digest("base64url"));
  const granted = await claimPhone(code, verifier, owner);
  if (!granted?.token) throw new Error("Missing test credential");
  return async (body) => {
    const principal = await ownerOnlyAuth()(new Request(origin + "/eve/v1/session/" + id, {
      method: "POST", headers: { authorization: "Bearer " + granted.token, "content-type": "application/json" },
      body: JSON.stringify(body),
    }));
    if (!principal) throw new Error("Missing test phone principal");
    return principal;
  };
}

async function fixture() {
  vi.useFakeTimers({ toFake: ["Date"], now });
  vi.stubEnv("NODE_ENV", "production");
  vi.stubEnv("RAILWAY_SERVICE_ID", "service");
  vi.stubEnv("RAILWAY_ENVIRONMENT_NAME", "production");
  vi.stubEnv("PUBLIC_BASE_URL", origin);
  vi.stubEnv("DEPUTY_RAILWAY_CLIENT_ID", "fixture");
  vi.stubEnv("DEPUTY_OWNER_RAILWAY_USER_ID", "owner");
  vi.stubEnv("DEPUTY_SESSION_SECRET", randomBytes(32).toString("base64url"));
  vi.stubEnv("DEPUTY_ENCRYPTION_KEY", randomBytes(32).toString("base64"));
  const owner = configuredOwnerScope("railway")!;
  vi.stubEnv("DEPUTY_HUB_SYNC_OWNER_SHA256", owner);
  vi.stubEnv("DEPUTY_HUB_SYNC_SHA256", sha256("fixture"));
  const root = mkdtempSync(join(tmpdir(), "deputy-excerpt-"));
  const store = stores.sqliteStore(root);
  vi.spyOn(stores, "getStore").mockReturnValue(store);
  const enabled = vi.spyOn(settings, "getEnabledModel").mockResolvedValue(model);
  const network = vi.fn().mockRejectedValue(new Error("No live network in excerpt tests"));
  vi.stubGlobal("fetch", network);
  onTestFinished(() => {
    store.close();
    rmSync(root, { recursive: true, force: true });
    vi.restoreAllMocks();
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
    expect(network).not.toHaveBeenCalled();
  });
  const primary = (sessionId: string) => store.put("primary-chat/v1/" + owner, { sessionHash: sha256(sessionId) });
  await primary(id);
  const mirror = (mail = message) => writeMirrorBatch(store, owner,
    { version: 1, snapshotAt: new Date().toISOString(), messages: [mail] });
  mirror();
  const offer = async (client = web) => {
    const ctx = pilotCall("hub_recent", {});
    ctx.session.auth.current = await ask(client);
    const result = await overview({}, ctx);
    expect(result.candidates).toHaveLength(1);
    expect(JSON.stringify(result)).not.toMatch(/canary|example\.test|hidden|lrz-|model-revision/i);
    return result.candidates[0];
  };
  const propose = async (client = web, choice?: HubExcerptInput) => {
    const ctx = call(choice ?? await offer(client), await ask(client));
    expect(await excerpt.approval.request(ctx)).toBe("user-approval");
    return ctx;
  };
  return { offer, store, propose, enabled, primary, mirror };
}

async function respond(ctx: Call, principal: SessionAuthContext, decision: "approve" | "deny" = "approve") {
  return (await excerpt.approval.response({
    session: { id, turn: ctx.session.turn, initiator: ctx.session.auth.initiator },
    request: { interactionId: answer.interactionId, principal: ctx.session.auth.current,
      toolName: name, toolInput: ctx.toolInput, callId: ctx.callId },
    response: { principal, decision },
  })).status;
}
async function approve(ctx: Call, client = web) {
  const responder = await client({ answers: [answer] });
  expect(await respond(ctx, responder)).toBe("allowed");
  return { ...ctx, approval: { responder } };
}

it.each(["web", "android"])("shows metadata only, then shares one bounded result across clients from %s", async (from) => {
  const { propose, store } = await fixture();
  const rows = diagnosticRows();
  const phone = await android();
  const ctx = await propose(from === "web" ? web : phone);
  const input = ctx.toolInput;
  expect(hubExcerptInput.parse(input)).toMatchObject({
    source: "IMAP Inbox", area: "research", at, provider: model.provider, model: model.model,
    messageCount: 1, characterCount: Array.from("Canary sample [link]").length, clipped: true,
  });
  expect(excerpt.approval.prompt({ input })).toContain("stays in your chat");
  expect(excerpt.approval.prompt({ input })).not.toContain(input.candidate);
  await expect(excerpt.execute(input, ctx)).rejects.toThrow("unavailable");
  const approved = await approve(ctx, from === "web" ? phone : web);
  expect(await excerpt.approval.request(approved)).toBe("user-approval");
  const attempts = await Promise.allSettled([excerpt.execute(input, approved), excerpt.execute(input, approved)]);
  expect(attempts.filter((a) => a.status === "fulfilled")).toEqual([{
    status: "fulfilled", value: expect.objectContaining({ shared: true, untrustedExcerpt: "Canary sample [link]" }),
  }]);
  expect(JSON.stringify(attempts)).not.toMatch(/example\.test|hidden|canary subject|canary sender|candidate/i);
  const events = rows.filter((row) => row.event === "hub.excerpt");
  expect(events).toEqual(expect.arrayContaining([
    expect.objectContaining({ phase: "request", status: "policy_passed" }),
    expect.objectContaining({ phase: "response", status: "approved" }),
    expect.objectContaining({ phase: "execute", status: "denied" }),
  ]));
  expect(events.filter((row) => row.status === "policy_passed")).toHaveLength(2);
  expect(events.filter((row) => row.status === "approved")).toHaveLength(1);
  expect(events.filter((row) => "sharedMessages" in row)).toMatchObject([{
    phase: "execute", status: "shared", sharedMessages: 1, sharedCharacters: input.characterCount, clipped: true,
  }]);
  const owner = configuredOwnerScope("railway");
  const ref = "t-" + sha256(JSON.stringify(["debug-v2", owner, ctx.session.id, ctx.session.turn.id])).slice(0, 12);
  const alias = "c-" + sha256(JSON.stringify(["debug-call-v2", owner, ctx.session.id, ctx.callId])).slice(0, 12);
  for (const event of events) expect(event).toMatchObject({ ref, call: alias });
  const log = JSON.stringify(rows);
  expect(log).not.toMatch(/canary|example\.test|model-revision|IMAP Inbox|research|gpt-6-test|2026-/i);
  for (const value of [ctx.session.id, ctx.callId, input.candidate, message.conversationKey]) expect(log).not.toContain(value);
  const records = JSON.stringify(store.sqlite!.prepare("SELECT key, value FROM records").all());
  expect(records).not.toMatch(/canary|example\.test|model-revision|lrz-|hidden/i);
  expect(records).not.toContain(input.candidate);
  expect(await excerpt.approval.request(approved)).toEqual(denied);
});

it("requires a real subsequent owner message, a genuine result and an unchanged description", async () => {
  const { offer } = await fixture();
  const input = await offer();
  const ctx = call(input, await ask(web));
  const read = vi.spyOn(sources, "loadHubExcerpt");
  const same = { type: "denied", reason: expect.stringContaining("Show the counts") };
  for (const turn of [{ id: "turn_1", sequence: 1 }, { id: "retry", sequence: 1 }, { id: "turn_1", sequence: 2 }])
    expect(await excerpt.approval.request({ ...ctx, session: { ...ctx.session, turn } })).toEqual(same);
  expect(await excerpt.approval.request(call(input, await web({ answers: [answer] })))).toEqual(same);
  expect(await excerpt.approval.request({ ...ctx, toolInput: { ...input, candidate: "0".repeat(32) } })).toEqual(denied);
  expect(read).not.toHaveBeenCalled();
  for (const patch of [{ area: "work" }, { messageCount: 2 }, { clipped: false }, { source: "Gmail" },
    { at: new Date().toISOString() }, { model: "gpt-7-test" }, { subject: "Not permitted" }]) {
    expect(await excerpt.approval.request({ ...ctx, toolInput: { ...input, ...patch } })).toEqual(denied);
  }
  for (const patch of [{ id: "foreign" }, { schedule: {} }, { parent: {} }, { predecessor: {} },
    { auth: { ...ctx.session.auth, steeredBy: [ctx.session.auth.current] } },
    { auth: { ...ctx.session.auth, current: { ...ctx.session.auth.current, principalType: "service" } } }])
    expect(await excerpt.approval.request({ ...ctx, session: { ...ctx.session, ...patch } })).toEqual(denied);
  expect(await excerpt.approval.request(ctx)).toBe("user-approval");
});

it("refuses typed and compound answers, honors a standalone Skip and never reuses a skipped offer", async () => {
  const { propose } = await fixture();
  const ctx = await propose();
  const rows = diagnosticRows();
  for (const body of [{ message: "1" }, { message: "approve", deputyAnswerCount: "1" },
    { answers: [answer, { interactionId: "other", optionId: "deny" }] },
    { answers: [answer, { interactionId: "other", text: "not an approval" }] },
    { answers: [{ ...answer, interactionId: "other" }] }])
    expect(await respond(ctx, await web(body))).toBe("rejected");
  const skipped = await web({ answers: [{ ...answer, optionId: "deny" }] });
  expect(await respond(ctx, skipped, "deny")).toBe("allowed");
  expect(rows.at(-1)).toMatchObject({ event: "hub.excerpt", phase: "response", status: "denied" });
  expect(await respond(ctx, await web({ answers: [answer] }))).toBe("rejected");
  expect(rows.at(-1)).toMatchObject({ phase: "response", status: "rejected" });
  const subsequent = { ...ctx.session, turn: { id: "third", sequence: 3 } };
  expect(await excerpt.approval.request({ ...ctx, session: subsequent, callId: randomUUID() })).toEqual(denied);
  await expect(excerpt.execute(ctx.toolInput, { ...ctx, approval: { responder: skipped } })).rejects.toThrow();
  expect(rows.some((row) => "sharedMessages" in row)).toBe(false);
});

it("admits a single offer under racing proposals and retries a concurrent unrelated preference write", async () => {
  const { offer, store, enabled } = await fixture();
  const first = call(await offer(), await ask(web));
  const second = call(await offer(), await ask(web));
  enabled.mockImplementationOnce(async () => {
    await store.put("preferences/fixture", { version: 1 });
    return model;
  });
  const results = await Promise.all([excerpt.approval.request(first), excerpt.approval.request(second)]);
  expect(results).toEqual(expect.arrayContaining(["user-approval", denied]));
  const winner = results[0] === "user-approval" ? first : second;
  expect(await excerpt.approval.request(winner)).toBe("user-approval");
  expect(await excerpt.approval.request({ ...winner, callId: randomUUID() })).toEqual(denied);
});

it.each(["owner", "operator", "sync", "primary", "expiry", "model", "activation", "revision", "pause", "edit", "archive"])(
  "blocks %s drift at decision and execution", async (drift) => {
    const { propose, enabled, primary, mirror } = await fixture();
    const ctx = await propose();
    const approved = await approve(ctx);
    const responder = approved.approval.responder;
    const rows = diagnosticRows();
    switch (drift) {
      case "owner": vi.stubEnv("DEPUTY_OWNER_RAILWAY_USER_ID", "different"); break;
      case "operator": vi.stubEnv("DEPUTY_HUB_SYNC_OWNER_SHA256", ""); break;
      case "sync": vi.stubEnv("DEPUTY_HUB_SYNC_SHA256", sha256("replacement")); break;
      case "primary": await primary("different"); break;
      case "expiry": vi.setSystemTime(now + 600_000); break;
      case "model": enabled.mockResolvedValue({ ...model, provider: "anthropic", model: "claude-5-test" }); break;
      case "activation": enabled.mockResolvedValue({ ...model, enabledAt: model.enabledAt + 1 }); break;
      case "revision": enabled.mockResolvedValue({ ...model, revision: "replacement" }); break;
      case "pause": enabled.mockResolvedValue(null); break;
      case "edit": vi.setSystemTime(now + 100); mirror({ ...message, text: message.text.replace("sample", "edited") }); break;
      case "archive": vi.setSystemTime(now + 100); mirror({ ...message, quiet: true }); break;
    }
    expect(await respond(ctx, responder)).toBe("rejected");
    expect(await excerpt.approval.request(ctx)).toEqual(denied);
    await expect(excerpt.execute(ctx.toolInput, approved)).rejects.toThrow("unavailable");
    const status = drift === "expiry" ? "expired_or_missing" : drift === "pause" ? "unconfigured" :
      ["owner", "operator", "primary"].includes(drift) ? "denied" : "changed";
    expect(rows).toMatchObject(["response", "request", "execute"].map((phase) => ({ phase, status })));
    expect(rows.some((row) => "sharedMessages" in row)).toBe(false);
  },
);

it.each(["origin", "request", "response"])("rechecks the Android grant used for %s", async (stage) => {
  const { offer, propose } = await fixture();
  const phone = await android();
  const input = await offer(stage === "origin" ? phone : web);
  const ctx = await propose(stage === "request" ? phone : web, input);
  const approved = await approve(ctx, stage === "response" ? phone : web);
  await revokeAndroidSession(phoneOwner()!);
  await expect(excerpt.execute(input, approved)).rejects.toThrow("unavailable");
});

it("spends before release and rechecks content without leaking exception details or permitting retry", async () => {
  const { propose } = await fixture();
  const ctx = await approve(await propose());
  const read = sources.loadHubExcerpt;
  vi.spyOn(sources, "loadHubExcerpt").mockImplementationOnce(read)
    .mockImplementationOnce(async (locator) => ({ ...(await read(locator))!, text: "New malicious message" }));
  await expect(excerpt.execute(ctx.toolInput, ctx)).rejects.toThrow("This excerpt is unavailable");
  await expect(excerpt.execute(ctx.toolInput, ctx)).rejects.toThrow("This excerpt is unavailable");
});

it("rechecks wall-clock expiry of an Android approval after the final model read", async () => {
  const { propose, enabled } = await fixture();
  vi.setSystemTime(now - 30 * 86_400_000 + 500);
  const phone = await android();
  vi.setSystemTime(now);
  const ctx = await approve(await propose(), phone);
  enabled.mockResolvedValueOnce(model).mockImplementationOnce(async () => {
    vi.setSystemTime(now + 501);
    return model;
  });
  await expect(excerpt.execute(ctx.toolInput, ctx)).rejects.toThrow("unavailable");
});
