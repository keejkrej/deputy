import type { ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { SCRATCH_PROJECT_ID } from "../agent/lib/t3/account-contract";
import {
  accessFailure,
  deviceStatus,
  dispatchIntent,
  hasGrant,
  modeName,
  projectHelp,
  projectIssue,
  projectRequest,
  remainingTime,
  resultRequest,
  signOutWarning,
  threadHref,
  type DisplayHost,
  type SignedIn,
} from "../apps/web/app/dashboard/t3-connect-state";
import { createGrantReturn, createLaunchIntents } from "../apps/web/app/dashboard/t3-launch-intents";
import { T3_PROMPT_LIMIT, type T3ConnectHost } from "../apps/web/lib/t3-connect-api";

// Vitest runs at the agent root, outside Next's @/ path mapping.
vi.mock("@/components/ui/button", () => ({ Button: "button" }));
vi.mock("@/components/ui/textarea", () => ({ Textarea: "textarea" }));
vi.mock("@/lib/t3-connect-api", () => import("../apps/web/lib/t3-connect-api"));
vi.mock("@/lib/utils", () => import("../apps/web/lib/utils"));

const host: T3ConnectHost = { id: "mac_1", name: "MacBook", linkedAt: "2026-12-01T10:00:00Z", online: true, access: "approved" };
const account: SignedIn = { state: "signedIn", accountId: "owner", hosts: [host] };
const supervised: T3ConnectHost = { ...host, runtimeMode: "approval-required", grantId: crypto.randomUUID() };
const full: T3ConnectHost = { ...host, runtimeMode: "full-access", grantId: crypto.randomUUID() };
const project = { id: "repo:my.folder", name: "Repository", ready: true };
const projects = [project, { id: "other", name: "Unavailable", ready: false }];

async function grantMarkup(device: DisplayHost, canAuthorize = true) {
  type Props = { accountId: string; host: DisplayHost; disabled: boolean; canAuthorize: boolean };
  const { DeviceGrant } = await vi.importActual<{ DeviceGrant: (props: Props) => ReactElement }>(
    "../apps/web/app/dashboard/t3-hosts.tsx",
  );
  return renderToStaticMarkup(DeviceGrant({ accountId: account.accountId, host: device, disabled: false, canAuthorize }));
}

describe("T3 Connect owner dashboard", () => {
  it("distinguishes confirmed local sign-out from account and device revocation warnings", () => {
    expect(signOutWarning()).toBeUndefined();
    expect(signOutWarning(account)).toBeUndefined();
    expect(signOutWarning({ state: "signedOut" })).toBeUndefined();
    const issuer = signOutWarning({ state: "signedOut", accountRevocationPending: true });
    expect(issuer).toContain("signed out locally");
    expect(issuer).toContain("Check your T3 account");
    expect(issuer).not.toContain("Sharing & access");
    const device = signOutWarning({ state: "signedOut", revocationPending: true });
    expect(device).toContain("Sharing & access");
    expect(device).not.toContain("Check your T3 account");
    const both = signOutWarning({ state: "signedOut", accountRevocationPending: true, revocationPending: true });
    expect(both).toContain("Check your T3 account");
    expect(both).toContain("Sharing & access");
  });

  it("counts down without showing a stale or malformed sign-in code", () => {
    const expires = "2026-12-19T13:00:00.000Z";
    const end = Date.parse(expires);
    expect(remainingTime(expires, end - 60_001)).toBe("1:01");
    expect(remainingTime(expires, end - 1)).toBe("0:01");
    expect(remainingTime(expires, end)).toBeNull();
    expect(remainingTime(expires, end + 1)).toBeNull();
    expect(remainingTime("bad date", end)).toBeNull();
  });

  it("distinguishes passive discovery, approval, expiry, offline and revocation", () => {
    const expires = "2026-12-19T13:00:00Z";
    const end = Date.parse(expires);
    const approved = { ...host, online: null, grantExpiresAt: expires };
    expect(deviceStatus({ ...host, online: null, access: "unknown" })).toBe("Needs authorization");
    expect(deviceStatus({ ...host, online: false })).toBe("Offline");
    expect(deviceStatus({ ...host, access: "pending" })).toBe("Needs authorization");
    expect(deviceStatus({ ...host, access: "denied" })).toBe("Access denied");
    expect(deviceStatus(approved, end - 1)).toBe("Authorized");
    expect(hasGrant(approved, end - 1)).toBe(true);
    expect(deviceStatus(approved, end)).toBe("Access expired");
    expect(hasGrant(approved, end)).toBe(false);
    expect(hasGrant({ ...approved, grantExpiresAt: "invalid" })).toBe(false);
    expect(deviceStatus(host)).toBe("Ready");
  });

  it("binds dispatch to an approved directory entry even when discovery does not probe it", () => {
    const passive = { ...host, online: null };
    expect(dispatchIntent({ ...account, hosts: [passive] }, host, projects, project.id, "Test")).toMatchObject({
      action: "dispatch", accountId: account.accountId, hostId: host.id, linkedAt: host.linkedAt,
    });
    const expired = { ...host, grantExpiresAt: new Date(0).toISOString() };
    expect(dispatchIntent({ ...account, hosts: [expired] }, host, projects, project.id, "Test")).toBeUndefined();
  });

  it("offers one explicit Full access form, keeps supervised access visible and binds renewals", async () => {
    const fresh = { ...host, access: "unknown" as const };
    for (const device of [fresh, supervised, full]) {
      const html = await grantMarkup(device);
      expect(html.match(/<form /g)).toHaveLength(1);
      expect(html.match(/type="submit"/g)).toHaveLength(1);
      expect(html).toContain('method="post"');
      expect(html).toContain('action="/api/connectors/t3-connect/authorize"');
      expect(html).toContain('name="runtimeMode" value="full-access"');
      expect(html).not.toContain('value="approval-required"');
      expect(html).toContain(device === full ? "Renew Full access" : "Authorize Full access");
      expect(html).toContain("run commands and edit files without routine approvals");
      expect(html).toContain("Choose <strong>Full access</strong> on T3’s approval page");
      if (device.grantId) {
        expect(html).toContain(`name="grantId" value="${device.grantId}"`);
        expect(html).toContain(`>${modeName(device.runtimeMode)}</strong>`);
      } else {
        expect(html).not.toContain('name="grantId"');
      }
    }
    const local = await grantMarkup(full, false);
    expect(local).not.toContain("<form");
    expect(local).toContain("Sign in to Deputy");
    expect(await grantMarkup({ ...full, grantExpiresAt: new Date(0).toISOString() })).not.toContain('name="grantId"');
  });

  it("uses the exact saved grant for projects and dispatch with no implicit promotion", () => {
    expect(modeName()).toBe("Supervised");
    expect(modeName(full.runtimeMode)).toBe("Full access");
    expect(projectRequest(account.accountId, host)).toMatchObject({ runtimeMode: "approval-required" });
    expect(projectRequest(account.accountId, { ...full, grantId: undefined })).toBeUndefined();
    for (const device of [supervised, full]) {
      const current = { ...account, hosts: [device] };
      const binding = { runtimeMode: device.runtimeMode, grantId: device.grantId };
      expect(projectRequest(account.accountId, device)).toMatchObject(binding);
      expect(dispatchIntent(current, device, projects, project.id, "Try")).toMatchObject(binding);
      for (const stale of [host, { ...device, grantId: crypto.randomUUID() }, {
        ...device, runtimeMode: device === full ? supervised.runtimeMode : full.runtimeMode,
      }]) {
        expect(dispatchIntent(current, stale, projects, project.id, "Try")).toBeUndefined();
      }
    }
  });

  it("suspends just the affected device until refresh without guessing that a grant was revoked", async () => {
    const another = { ...host, id: "mac_2" };
    const active: SignedIn = { ...account, hosts: [full, another] };
    for (const issue of ["approval_required", "expired", "supervision_required", "mode_unavailable", "conflict", "denied", "not_found"]) {
      const current = accessFailure(active, full.id, issue);
      expect(current.hosts[0]).toEqual({ ...full, needsRefresh: true });
      expect(deviceStatus(current.hosts[0])).toBe("Refresh required");
      expect(dispatchIntent(current, full, projects, project.id, "Try")).toBeUndefined();
      expect(projectRequest(current.accountId, current.hosts[0])).toBeUndefined();
      expect(await grantMarkup(current.hosts[0])).not.toContain("<form");
      expect(current.hosts[1]).toBe(another);
    }
    expect(await grantMarkup(active.hosts[0])).toContain(`name="grantId" value="${full.grantId}"`);
    const offline = accessFailure(active, full.id, "offline");
    expect(deviceStatus(offline.hosts[0])).toBe("Offline");
    expect(dispatchIntent(offline, full, projects, project.id, "Try")).toBeUndefined();
    expect(projectRequest(offline.accountId, offline.hosts[0])).toMatchObject({ grantId: full.grantId });
    expect(accessFailure(active, host.id, "uncertain")).toEqual(active);
  });

  it("requires an explicit, reachable, approved environment and a ready project", () => {
    const prompt = "Review the latest changes";
    for (const change of [{ online: false }, { linkedAt: "2026-12-02T10:00:00Z" }, { access: "unknown" }, { access: "pending" }, { access: "denied" }] as const) {
      expect(dispatchIntent({ ...account, hosts: [{ ...host, ...change }] }, host, projects, project.id, prompt)).toBeUndefined();
    }
    for (const hostId of ["", "mac_2", "MacBook"]) {
      expect(dispatchIntent(account, { ...host, id: hostId }, projects, project.id, prompt)).toBeUndefined();
    }
    for (const projectId of ["", "other", "missing", SCRATCH_PROJECT_ID]) {
      expect(dispatchIntent(account, host, projects, projectId, prompt)).toBeUndefined();
    }
    for (const invalid of ["   ", "a\0b", "a".repeat(T3_PROMPT_LIMIT + 1)]) {
      expect(dispatchIntent(account, host, projects, project.id, invalid)).toBeUndefined();
    }
  });

  it("allows Scratch only when explicitly selected from the device's list", () => {
    const scratch = { ...project, id: SCRATCH_PROJECT_ID };
    expect(dispatchIntent(account, host, [scratch], "", "Test")).toBeUndefined();
    expect(dispatchIntent(account, host, [scratch], scratch.id, "Test")).toMatchObject({
      action: "dispatch", accountId: account.accountId, hostId: host.id, projectId: scratch.id, prompt: "Test",
    });
  });

  it("only prefills an empty, selected, ready Scratch and never submits the form", async () => {
    const scratch = { ...project, id: SCRATCH_PROJECT_ID };
    const setMessage = vi.fn<(update: (current: string) => string) => void>();
    type Props = { project?: typeof project; message: string; setMessage: typeof setMessage };
    type Button = ReactElement<{ type: string; children: string; onClick: () => void }>;
    const { ScratchTestPrompt } = await vi.importActual<{ ScratchTestPrompt: (props: Props) => Button | null }>(
      "../apps/web/app/dashboard/t3-hosts.tsx",
    );
    const render = (choice?: typeof project, message = "") => ScratchTestPrompt({ project: choice, message, setMessage });
    expect(render()).toBeNull();
    expect(render(project)).toBeNull();
    expect(render({ ...scratch, ready: false })).toBeNull();
    expect(render(scratch, " ")).toBeNull();
    const button = render(scratch)!;
    expect(button.props.type).toBe("button");
    expect(button.props.children).toBe("Use test prompt");
    expect(setMessage).not.toHaveBeenCalled();
    button.props.onClick();
    const update = setMessage.mock.calls[0][0];
    expect(update("")).toBe("Reply with READY. Do not use tools or change files.");
    expect(update("My prompt")).toBe("My prompt");
    expect(render(scratch, update(""))).toBeNull();
  });

  it("explains all readiness checks for mixed and unavailable project lists", () => {
    expect(projectHelp([])).toContain("Open a project");
    expect(projectHelp([project])).toBeUndefined();
    expect(projectIssue(project)).toBeUndefined();
    expect(projectIssue(projects[1])).toBe("Unavailable for this access level");
    expect(projectHelp(projects, "full-access")).toContain("supports Full access");
    for (const choices of [projects, [projects[1]]]) {
      const help = projectHelp(choices);
      expect(help).toContain("model is available");
      expect(help).toContain("supports supervised mode");
      expect(help).toContain("workspace settings");
      expect(help).not.toContain("setup scripts");
      expect(help).not.toContain("No default model");
    }
  });

  it("suggests only the relevant fix when the device supplies a readiness reason", () => {
    const workspace = { ...projects[1], reason: "workspace_unsupported" } as const;
    const provider = { ...projects[1], reason: "provider_unavailable" } as const;
    expect(projectIssue(workspace)).toBe("Check workspace");
    expect(projectHelp([project, workspace])).toContain("workspace settings");
    expect(projectHelp([workspace])).not.toContain("model");
    expect(projectIssue(provider)).toBe("Check provider");
    expect(projectHelp([provider])).toContain("supports supervised mode");
    expect(projectHelp([provider])).not.toContain("worktree");
    expect(projectHelp([workspace, provider])).toContain("workspace settings");
    expect(projectHelp([workspace, provider])).toContain("provider");
  });

  it("links only to the exact returned thread on its selected environment", () => {
    const thread = { threadId: "th-123", itemId: "item1", link: "t3-thread://v2/mac_1/th-123", status: "running" };
    expect(threadHref(host.id, thread)).toBe(thread.link);
    expect(threadHref("mac_2", thread)).toBeUndefined();
    const mcp = "mcp:launch:" + "a".repeat(64);
    const link = "t3-thread://v2/mac_1/" + mcp;
    expect(threadHref(host.id, { ...thread, threadId: mcp, link })).toBe(link);
    for (const id of ["..", ".", "a/b", "a?b", "a#b", "%2e%2e", "x".repeat(257)]) {
      expect(threadHref(host.id, { ...thread, threadId: id, link: "t3-thread://v2/mac_1/" + id })).toBeUndefined();
    }
    for (const link of ["https://example.invalid/", "javascript:alert(1)", thread.link + "?other", thread.link + "/extra"]) {
      expect(threadHref(host.id, { ...thread, link })).toBeUndefined();
    }
  });

  it("checks a receipt without sending a thread ID or reading from a changed target", () => {
    const thread = { threadId: "th-123", itemId: "itm_0123456789abcdef", link: "t3-thread://v2/mac_1/th-123", status: "running" };
    const launch = { accountId: account.accountId, host, thread };
    expect(resultRequest(account, launch)).toEqual({
      action: "result", accountId: account.accountId, hostId: host.id, linkedAt: host.linkedAt, itemId: thread.itemId,
    });
    expect(resultRequest({ state: "signedOut" }, launch)).toBeUndefined();
    expect(resultRequest({ ...account, accountId: "other" }, launch)).toBeUndefined();
    expect(resultRequest({ ...account, hosts: [] }, launch)).toBeUndefined();
    expect(resultRequest(account, { ...launch, thread: { ...thread, link: "https://example.invalid" } })).toBeUndefined();
    const fullLaunch = { ...launch, host: full, thread: { ...thread, runtimeMode: full.runtimeMode } };
    expect(resultRequest({ ...account, hosts: [full] }, fullLaunch)).toMatchObject({ itemId: thread.itemId });
    expect(resultRequest({ ...account, hosts: [full] }, { ...fullLaunch, thread })).toBeUndefined();
    expect(resultRequest({ ...account, hosts: [{ ...full, grantId: crypto.randomUUID() }] }, fullLaunch)).toBeUndefined();
    for (const change of [{ id: "another" }, { linkedAt: "2026-12-19T13:00:00Z" }, { access: "unknown" },
      { grantExpiresAt: new Date(0).toISOString() }, { online: false }] as const) {
      expect(resultRequest({ ...account, hosts: [{ ...host, ...change }] }, launch)).toBeUndefined();
    }
  });
});

describe("T3 launch retries", () => {
  const intent = dispatchIntent(account, host, projects, project.id, " Private task ")!;
  function tab() {
    let value: string | null = null;
    const store = {
      getItem: () => value,
      setItem: (_key: string, data: string) => { value = data; },
      removeItem: () => { value = null; },
    };
    return { remount: () => createLaunchIntents(() => store), store };
  }

  it("only resumes the explicitly approved directory entry once in the same tab", async () => {
    const { store } = tab();
    const origin = createGrantReturn(() => store);
    const resume = (current = account) => createGrantReturn(() => store).consume(current);
    expect(await resume()).toBeUndefined();
    await origin.remember(account.accountId, host);
    const raw = store.getItem()!;
    for (const part of [host.id, host.name, account.accountId, host.linkedAt]) expect(raw).not.toContain(part);
    expect(await resume({ ...account, hosts: [{ ...host, id: "another" }, host] })).toBe(host);
    expect(await resume()).toBeUndefined();
    for (const changed of [
      { ...account, accountId: "other" },
      { ...account, hosts: [{ ...host, linkedAt: "2026-12-01T11:00:00Z" }] },
      { ...account, hosts: [{ ...host, access: "unknown" as const }] },
      { ...account, hosts: [] },
    ]) {
      await origin.remember(account.accountId, host);
      expect(await resume(changed)).toBeUndefined();
    }
    await origin.remember(account.accountId, host);
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 11 * 60_000);
    try {
      expect(await resume()).toBeUndefined();
    } finally {
      clock.mockRestore();
    }
    const blocked = createGrantReturn(() => { throw new Error("storage denied"); });
    await blocked.remember(account.accountId, host);
    expect(await blocked.consume(account)).toBeUndefined();
  });

  it("resumes only a fresh verified Full grant, never a failed upgrade or unchanged renewal", async () => {
    const { store } = tab();
    const origin = createGrantReturn(() => store);
    for (const current of [supervised, full]) {
      await origin.remember(account.accountId, current, "full-access");
      expect(store.getItem()).not.toContain(current.grantId!);
      expect(await origin.consume({ ...account, hosts: [current] })).toBeUndefined();
      await origin.remember(account.accountId, current, "full-access");
      const granted = { ...full, grantId: crypto.randomUUID() };
      expect(await origin.consume({ ...account, hosts: [granted] })).toBe(granted);
      expect(await origin.consume({ ...account, hosts: [granted] })).toBeUndefined();
    }
  });

  it("preserves an uncertain launch ID after an upgrade or renewal without persisting the grant", async () => {
    const { remount, store } = tab();
    const pending = await remount().prepare({ ...intent, runtimeMode: supervised.runtimeMode, grantId: supervised.grantId });
    for (const grantId of [full.grantId!, crypto.randomUUID()]) {
      const attempt = await remount().prepare({ ...intent, runtimeMode: "full-access", grantId });
      expect(attempt.request).toMatchObject({ requestId: pending.request.requestId, runtimeMode: "full-access", grantId });
      expect(store.getItem()).not.toContain(grantId);
      expect(store.getItem()).not.toContain(supervised.grantId!);
      expect(store.getItem()).not.toContain(intent.prompt);
    }
  });

  it("saves only digests, UUIDs and expiry before launch, and restores interleaved intents", async () => {
    const { remount, store } = tab();
    const first = remount();
    const a = await first.prepare(intent);
    expect(a.saved).toBe(true);
    expect(a.request.prompt).toBe(" Private task ");
    const b = await first.prepare({ ...intent, prompt: "Another task" });
    expect(b.request.requestId).not.toBe(a.request.requestId);
    const raw = store.getItem()!;
    const records = JSON.parse(raw);
    expect(records).toHaveLength(2);
    for (const entry of records) {
      expect(Object.keys(entry).sort()).toEqual(["digest", "expiresAt", "requestId"]);
      expect(entry.digest).toMatch(/^[a-f0-9]{64}$/);
    }
    for (const text of [intent.accountId, intent.hostId, intent.linkedAt, intent.projectId, intent.prompt, b.request.prompt]) {
      expect(raw).not.toContain(text);
    }
    const restored = remount();
    expect((await restored.prepare(intent)).request).toEqual(a.request);
    restored.confirm(a.request.requestId);
    const afterLogin = remount();
    expect((await afterLogin.prepare({ ...intent, prompt: b.request.prompt })).request).toEqual(b.request);
    afterLogin.confirm(b.request.requestId);
    expect(store.getItem()).toBeNull();
    expect((await remount().prepare(intent)).request.requestId).not.toBe(a.request.requestId);
  });

  it("binds every ID to its account, host, project and exact prompt including whitespace", async () => {
    const { remount } = tab();
    const pending = remount();
    const variants = [intent, { ...intent, accountId: "new" }, { ...intent, hostId: "mac2" },
      { ...intent, linkedAt: "2026-12-02T12:00:00Z" }, { ...intent, projectId: "p2" }, { ...intent, prompt: "Other" }];
    const ids = await Promise.all(variants.map(async (task) => (await pending.prepare(task)).request.requestId));
    expect(new Set(ids).size).toBe(variants.length);
    const trimmed = dispatchIntent(account, host, projects, project.id, "Private task")!;
    expect((await remount().prepare(trimmed)).request.requestId).not.toBe(ids[0]);
    expect((await remount().prepare(intent)).request.requestId).toBe(ids[0]);
  });

  it("expires old entries, bounds the tab history and ignores invalid stored IDs", async () => {
    const { remount, store } = tab();
    const pending = remount();
    const first = (await pending.prepare(intent)).request.requestId;
    for (let n = 0; n < 16; n++) await pending.prepare({ ...intent, prompt: String(n) });
    expect(JSON.parse(store.getItem()!)).toHaveLength(16);
    const recent = (await remount().prepare(intent)).request.requestId;
    expect(recent).not.toBe(first);
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 31 * 60_000);
    try {
      expect((await remount().prepare(intent)).request.requestId).not.toBe(recent);
      expect(JSON.parse(store.getItem()!)).toHaveLength(1);
      const invalid = { ...JSON.parse(store.getItem()!)[0], requestId: "bad" };
      store.setItem("", JSON.stringify([invalid]));
      expect((await remount().prepare(intent)).request.requestId).toMatch(/^[a-f0-9-]{36}$/);
    } finally {
      clock.mockRestore();
    }
  });

  it("keeps retries in memory when session storage access or writes are blocked", async () => {
    const blocked = () => { throw new Error("storage denied"); };
    for (const store of [blocked, () => ({ getItem: () => null, setItem: blocked, removeItem: blocked })]) {
      const pending = createLaunchIntents(store);
      const first = await pending.prepare(intent);
      expect(first.saved).toBe(false);
      await pending.prepare({ ...intent, prompt: "Other" });
      expect((await pending.prepare(intent)).request).toEqual(first.request);
      pending.confirm(first.request.requestId);
      expect((await pending.prepare(intent)).request.requestId).not.toBe(first.request.requestId);
    }
  });
});
