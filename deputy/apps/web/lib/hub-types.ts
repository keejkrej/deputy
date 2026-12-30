import type { BeeperStatus } from "../../../agent/lib/beeper/status";
import type { readLocalImapSummary } from "../../../agent/lib/hub";
import type { readMirrorStatus } from "../../../agent/lib/hub/mirror";

export type { BeeperAccount, BeeperStatus } from "../../../agent/lib/beeper/status";
export type { HubArea, HubConversation, HubMessage, HubPage, HubQuery, HubStatus } from "../../../agent/lib/hub";

export interface HubConnectors {
  beeper: BeeperStatus;
  allowRecent: boolean;
  gmail: { connected: boolean; label: string | null };
  mirror?: ReturnType<typeof readMirrorStatus> & { serverConfigured: boolean };
  lrz?: ReturnType<typeof readLocalImapSummary> & {
    status?: { state: "syncing" | "connected" | "partial" | "error"; checkedAt: string | null; skipped: number };
  };
}
