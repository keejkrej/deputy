import type { AccountGrantSelection, AccountHost, AccountProject, AccountRuntimeMode, AccountState } from "../../../agent/lib/t3/account-contract";
import { ACCOUNT_LOOKUP_MS, DEVICE_OPERATION_MS, LAUNCH_LEASE_MS } from "../../../agent/lib/t3/account-timeouts";

/** Shared by the owner dashboard and its JSON endpoint. No transport credentials cross this boundary. */
export const T3_CONNECT_ENDPOINT = "/api/connectors/t3-connect";
export const T3_AUTHORIZE_ENDPOINT = `${T3_CONNECT_ENDPOINT}/authorize`;
export const T3_PROMPT_LIMIT = 16_000;

/** Only bare provider pages are linkable. The one-time user code is shown separately. */
export function isT3VerificationUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return ["https://clerk.t3.codes", "https://accounts.t3.codes", "https://app.t3.codes"].includes(url.origin) &&
      (value === url.origin || value.startsWith(url.origin + "/")) && !/[?#\\\s]/.test(value);
  } catch {
    return false;
  }
}

export type T3ConnectHost = AccountHost;
export type T3RuntimeMode = AccountRuntimeMode;
export type T3ConnectStatus = AccountState & { fullAccessAvailable?: false };
export type T3ConnectProject = AccountProject;
export type T3ConnectThread = {
  itemId: string;
  threadId: string;
  link: string;
  status: string;
  runtimeMode?: T3RuntimeMode;
};
export type T3ConnectResult = {
  status: string;
  waitingForInput: boolean;
  settled: boolean;
  answer?: string;
  truncated: boolean;
};

type Target = { accountId: string; hostId: string; linkedAt: string };
export type T3ConnectRequest =
  | { action: "status" | "start" | "poll" | "cancel" | "refresh" }
  | { action: "signOut"; accountId: string }
  | ({ action: "projects" } & Target & AccountGrantSelection)
  | ({ action: "result"; itemId: string } & Target)
  | ({ action: "dispatch"; projectId: string; prompt: string; requestId: string } & Target & AccountGrantSelection);

/** Leave time for the signed-in route to finish and return its receipt. */
export function t3RequestTimeoutMs(action: T3ConnectRequest["action"]) {
  const overhead = 10_000;
  // Both the owner route and the durable dispatcher verify the account.
  if (action === "dispatch") return 2 * ACCOUNT_LOOKUP_MS + LAUNCH_LEASE_MS + overhead;
  if (action === "projects" || action === "result") return ACCOUNT_LOOKUP_MS + DEVICE_OPERATION_MS + overhead;
  return ACCOUNT_LOOKUP_MS + overhead;
}

export type T3ConnectResponse =
  | {
    ok: true;
    status: T3ConnectStatus;
    projects?: T3ConnectProject[];
    scratch?: boolean;
    thread?: T3ConnectThread;
    result?: T3ConnectResult;
  }
  | { ok: false; code: string; error: string; retryAfterSeconds?: number };
