import {
  T3_PROMPT_LIMIT,
  type T3ConnectHost,
  type T3ConnectProject,
  type T3ConnectRequest,
  type T3ConnectStatus,
  type T3ConnectThread,
  type T3RuntimeMode,
} from "../../lib/t3-connect-api";
import { isT3ThreadLink } from "../../lib/t3-thread-link";

export type DisplayHost = T3ConnectHost & { needsRefresh?: true };
export type SignedIn = Omit<Extract<T3ConnectStatus, { state: "signedIn" }>, "hosts"> & { hosts: DisplayHost[] };
export type Pending = Extract<T3ConnectStatus, { state: "pending" }>;
export type Dispatch = Extract<T3ConnectRequest, { action: "dispatch" }>;
export type DispatchIntent = Omit<Dispatch, "requestId">;
export type Launch = { accountId: string; host: T3ConnectHost; thread: T3ConnectThread };
export type SelectedGrant = Pick<T3ConnectHost, "id" | "linkedAt" | "runtimeMode" | "grantId">;

export function modeName(mode?: T3RuntimeMode) {
  return mode === "full-access" ? "Full access" : "Supervised";
}

export function sameGrant(host: T3ConnectHost, selected?: SelectedGrant) {
  return host.id === selected?.id && host.linkedAt === selected.linkedAt && host.grantId === selected.grantId &&
    (host.runtimeMode ?? "approval-required") === (selected.runtimeMode ?? "approval-required");
}

export function signOutWarning(status?: T3ConnectStatus) {
  if (status?.state !== "signedOut" || !(status.accountRevocationPending || status.revocationPending)) return;
  const steps = ["Deputy signed out locally."];
  if (status.accountRevocationPending) {
    steps.push("T3 didn’t confirm account revocation. Check your T3 account and remove Deputy’s sign-in if it’s still active.");
  }
  if (status.revocationPending) {
    steps.push("Some device grants may still be active. Revoke Deputy’s access on those devices in T3 Code under Settings → Sharing & access.");
  }
  return steps.join(" ");
}

export function remainingTime(expiresAt: string, now: number): string | null {
  const seconds = Math.ceil((Date.parse(expiresAt) - now) / 1000);
  if (!Number.isFinite(seconds) || seconds <= 0) return null;
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}

export function hasGrant(host: DisplayHost, now = Date.now()) {
  return !host.needsRefresh && host.access === "approved" && (host.runtimeMode !== "full-access" || Boolean(host.grantId)) &&
    (!host.grantExpiresAt || Date.parse(host.grantExpiresAt) > now);
}

export function projectRequest(accountId: string, host: T3ConnectHost): Extract<T3ConnectRequest, { action: "projects" }> | undefined {
  if (!hasGrant(host)) return;
  return { action: "projects", accountId, hostId: host.id, linkedAt: host.linkedAt,
    runtimeMode: host.runtimeMode ?? "approval-required", grantId: host.grantId };
}

export function deviceStatus(host: DisplayHost, now = Date.now()) {
  if (host.needsRefresh) return "Refresh required";
  if (host.runtimeMode === "full-access" && !host.grantId) return "Owner sign-in required";
  if (host.grantExpiresAt && Date.parse(host.grantExpiresAt) <= now) return "Access expired";
  if (host.online === false) return "Offline";
  if (hasGrant(host, now)) return host.online ? "Ready" : "Authorized";
  return host.access === "denied" ? "Access denied" : "Needs authorization";
}

/** A missing project or denied operation does not prove that the grant was revoked.
 * Suspend this device until passive discovery confirms its current binding. */
export function accessFailure(account: SignedIn, hostId: string, issue: string): SignedIn {
  const hosts = account.hosts.map((host): DisplayHost => {
    if (host.id !== hostId) return host;
    switch (issue) {
      case "offline": return { ...host, online: false };
      case "conflict":
      case "mode_unavailable":
      case "expired":
      case "supervision_required":
      case "approval_required":
      case "denied":
      case "not_found": return { ...host, needsRefresh: true };
      default: return host;
    }
  });
  return { ...account, hosts };
}

export function projectIssue(project: T3ConnectProject) {
  if (project.ready) return;
  if (project.reason === "workspace_unsupported") return "Check workspace";
  if (project.reason === "provider_unavailable") return "Check provider";
  return "Unavailable for this access level";
}

export function projectHelp(projects: T3ConnectProject[], mode?: T3RuntimeMode) {
  if (!projects.length) return "Open a project in T3 Code, then select this device again.";
  const blocked = projects.filter((project) => !project.ready);
  if (!blocked.length) return;
  const tips = [];
  if (blocked.some((p) => p.reason !== "workspace_unsupported")) {
    tips.push(`Check that the model is available and the signed-in provider supports ${mode === "full-access" ? "Full access" : "supervised mode"}.`);
  }
  if (blocked.some((p) => p.reason !== "provider_unavailable")) {
    tips.push("Check the project’s workspace settings in T3 Code.");
  }
  return [...tips, "Then select this device again."].join(" ");
}

/** Never infer a host or project. Preserve the exact prompt for dispatch and retries. */
export function dispatchIntent(
  account: SignedIn,
  selected: SelectedGrant,
  projects: T3ConnectProject[],
  projectId: string,
  message: string,
): DispatchIntent | undefined {
  const host = account.hosts.find((candidate) => sameGrant(candidate, selected));
  if (!message.trim() || message.includes("\0") || message.length > T3_PROMPT_LIMIT || !host || host.online === false || !hasGrant(host) ||
      !projects.some((p) => p.id === projectId && p.ready)) return;
  return { action: "dispatch", accountId: account.accountId, hostId: host.id, linkedAt: host.linkedAt, projectId, prompt: message,
    runtimeMode: host.runtimeMode ?? "approval-required", grantId: host.grantId };
}

/** A launch may link only to its own host and thread. */
export function threadHref(hostId: string, thread: T3ConnectThread): string | undefined {
  if (isT3ThreadLink(thread.link, thread.threadId, hostId)) return thread.link;
}

/** Match both sides of a manual read to the launch, including the original device registration. */
export function resultRequest(status: T3ConnectStatus, launch: Launch): Extract<T3ConnectRequest, { action: "result" }> | undefined {
  const { accountId, host, thread } = launch;
  if (status.state !== "signedIn" || status.accountId !== accountId || !threadHref(host.id, thread)) return;
  if ((thread.runtimeMode ?? "approval-required") !== (host.runtimeMode ?? "approval-required")) return;
  const current = status.hosts.find((device) => sameGrant(device, host));
  if (!current || current.online === false || !hasGrant(current)) return;
  return { action: "result", accountId, hostId: host.id, linkedAt: host.linkedAt, itemId: thread.itemId };
}
