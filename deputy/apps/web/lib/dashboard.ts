import { DEFERRED_PREFIX, INBOX_PREFIX, type DeferredEvent, type InboxEntry } from "../../../agent/lib/broker/broker";
import { DIGEST_KEY, type Digest } from "../../../agent/lib/digest";
import { getGoogleStatus } from "../../../agent/lib/google/status";
import { countWaitingReviews } from "../../../agent/lib/hub/live-review-eligibility";
import { readLiveReviewAlert, readLiveReviewCounts, type ReviewAlert } from "../../../agent/lib/hub/live-review-status";
import { readMirrorStatus } from "../../../agent/lib/hub/mirror";
import { listItems, OPEN_STATUSES, trackedRuns, type Item, type ItemThread } from "../../../agent/lib/items";
import { getEnabledModel } from "../../../agent/lib/model-settings";
import { pinnedMirrorOwner } from "../../../agent/lib/owner-scope";
import { slackStatus } from "../../../agent/lib/slack/config";
import { mapLimit, type Store } from "../../../agent/lib/store";
import { PROBE_PREFIX, type MachineProbe, type ProbeHistory } from "../../../agent/lib/t3/health";
import { connectionId } from "../../../agent/lib/t3/event-webhook";
import { listMachines, machineSummary } from "../../../agent/lib/t3/machines";
import { isT3ThreadLink } from "./t3-thread-link";

/** Read only the dashboard's display fields. The store also holds private credentials and prompts. */
export const INBOX_SHOWN = 50;
type SlackHealth = { at: string; issue: "inbound" | "outbound" | null };
type DashboardItem = Pick<Item, "id" | "title" | "status" | "trigger" | "updatedAt" | "followUpAt" | "sessionId"> & {
  readonly note: string | null;
  readonly threads: readonly (ItemThread & { label?: string })[];
  readonly statusLabel: string;
};

export type DashboardHub = ReturnType<typeof readMirrorStatus> & {
  serverConfigured: boolean;
  reviews: ReturnType<typeof readLiveReviewCounts> & {
    waiting: number;
    modelState: "enabled" | "paused" | "disabled" | "unavailable";
    alert: ReviewAlert | null;
  };
};

export interface Dashboard {
  readonly now: string;
  readonly hub?: DashboardHub;
  readonly machines: readonly {
    readonly label: string;
    readonly connection: string;
    readonly status: string;
    readonly accessLevel: string;
    readonly daysLeft: number;
    readonly expiresAt: string;
    readonly lastProbe: Omit<MachineProbe, "error"> | null;
    readonly probesOk: number;
    readonly probes: number;
  }[];
  readonly google: Awaited<ReturnType<typeof getGoogleStatus>>;
  readonly slack: ReturnType<typeof slackStatus> & { health: SlackHealth | null };
  readonly digest: { queued: number; latest: Omit<Digest, "slack"> | null };
  readonly items: readonly DashboardItem[];
  readonly inbox: readonly InboxEntry[];
  readonly deferred: readonly {
    readonly id: string;
    readonly subject: string | null;
    readonly trigger: string;
    readonly enrichers: readonly string[];
    readonly dueAt: string;
    readonly failures: number;
  }[];
}

const values = async <T,>(store: Store, keys: readonly string[]) =>
  (await mapLimit(keys, (key) => store.get<T>(key))).flatMap((record) => (record ? [record.value] : []));

// Item notes and thread links may come from unattended sessions. Render notes as text and
// support both the raw URL and the Markdown-wrapped form T3 returns to some callers.
function threadLink(link: string | undefined, threadId: string, environmentId?: string): string | undefined {
  if (!link) return;
  const href = link.match(/^\[.*\]\(([^\s()]+)\)$/)?.[1] ?? link;
  if (isT3ThreadLink(href, threadId, environmentId)) return href;
  const url = URL.parse(href);
  if (url?.protocol === "https:" && !url.username && !url.password && ["https://app.t3.codes", "https://nightly.app.t3.codes"].includes(url.origin)) {
    return url.href;
  }
}

function dashboardItem(item: Item): DashboardItem {
  const { id, title, status, trigger, history, threads, updatedAt, followUpAt, sessionId } = item;
  const runs = trackedRuns(item);
  const review = runs.some((run) => run.state === "completed") &&
    runs.every((run) => !run.state || run.state === "running" || run.state === "completed");
  // Legacy health notes contain one-use OAuth links. Renewals are under T3.
  const note = trigger === "machine-health" ? null : history.slice().reverse().find((entry) =>
    entry.note !== "created" && !entry.note.startsWith("status ") && !/^thread \S+\/\S+$/.test(entry.note),
  )?.note ?? null;
  return {
    id, title, status, trigger, note, updatedAt,
    statusLabel: status === "waiting_owner" ? (review ? "Ready for review" : "Needs your input") : status,
    threads: threads.map(({ link, ...thread }, index) => {
      const tracked = runs.some((run) => run.machine === thread.machine && run.threadId === thread.threadId);
      const label = threads.length === 1 ? "Open in T3 Code" : `Open thread ${index + 1} in T3 Code`;
      return { ...thread, ...(tracked ? { label } : {}), link: threadLink(link, thread.threadId, thread.environmentId) };
    }),
    ...(followUpAt ? { followUpAt } : {}),
    ...(sessionId ? { sessionId } : {}),
  };
}

const mirrorOwner = () => /^[a-f0-9]{64}$/.test(process.env.DEPUTY_HUB_SYNC_SHA256 ?? "") && pinnedMirrorOwner();

/** Match the Hub connector's production and identity checks. This projection never
 * opens a provider connection or returns model identifiers, prompts or summaries. */
async function dashboardHub(store: Store): Promise<DashboardHub | undefined> {
  const owner = mirrorOwner();
  if (!owner || !store.sqlite) return;
  const model = await getEnabledModel(store).catch(() => undefined);
  if (mirrorOwner() !== owner) return;
  const waiting = model ? await countWaitingReviews(store, owner, model.enabledAt) : 0;
  if (mirrorOwner() !== owner) return;
  const alert = model ? readLiveReviewAlert(store, owner, model.revision) : null;
  return {
    ...readMirrorStatus(store, owner),
    serverConfigured: process.env.DEPUTY_BEEPER_SERVER_CONFIGURED === "1",
    reviews: {
      ...readLiveReviewCounts(store, owner),
      waiting,
      modelState: model === undefined ? "unavailable" : !model ? "disabled" : alert ? "paused" : "enabled",
      alert,
    },
  };
}

export async function loadDashboard(store: Store, now = new Date()): Promise<Dashboard> {
  const [machines, google, health, digestKeys, digest, open, inboxKeys, deferredKeys] = await Promise.all([
    listMachines(store),
    getGoogleStatus(store),
    store.get<SlackHealth>("slack/health"),
    store.list("queue/digest/"),
    store.get<Digest>(DIGEST_KEY),
    listItems(store, OPEN_STATUSES),
    store.list(INBOX_PREFIX),
    store.list(DEFERRED_PREFIX),
  ]);
  const histories = await values<ProbeHistory>(store, machines.map((machine) => `${PROBE_PREFIX}${machine.label}`));
  const historyOf = new Map(histories.map((history) => [history.label, history.probes]));
  // Inbox keys start with the time, so the newest sort last.
  const inbox = (await values<InboxEntry>(store, [...inboxKeys].sort().reverse().slice(0, INBOX_SHOWN))).sort((a, b) => b.at.localeCompare(a.at));
  const deferred = await values<DeferredEvent>(store, deferredKeys);
  const hub = await dashboardHub(store);
  const latest = digest?.value;
  const statusRank = (item: Item) => (item.status === "waiting_owner" ? 0 : 1);
  return {
    now: now.toISOString(),
    ...(hub && { hub }),
    machines: machines.map((machine) => {
      const probes = historyOf.get(machine.label) ?? [];
      const last = probes.at(-1);
      const { label, status, accessLevel, daysLeft, expiresAt } = machineSummary(machine, now);
      return {
        label, connection: connectionId(machine), status, accessLevel, daysLeft, expiresAt,
        lastProbe: last ? { at: last.at, ok: last.ok, latencyMs: last.latencyMs, links: last.links } : null,
        probesOk: probes.filter((probe) => probe.ok).length, probes: probes.length,
      };
    }),
    google,
    slack: { ...slackStatus(), health: health ? { at: health.value.at, issue: health.value.issue } : null },
    digest: {
      queued: digestKeys.length,
      latest: latest ? { date: latest.date, sessionId: latest.sessionId, events: latest.events, openItems: latest.openItems } : null,
    },
    items: [...open].sort((a, b) => statusRank(a) - statusRank(b) || b.updatedAt.localeCompare(a.updatedAt)).map(dashboardItem),
    inbox,
    deferred: deferred
      .map((record) => ({
        id: record.event.id,
        subject: record.event.subject ?? null,
        trigger: record.trigger,
        enrichers: record.pending.map((entry) => entry.name),
        dueAt: record.dueAt,
        failures: record.failures ?? 0,
      }))
      .sort((a, b) => a.dueAt.localeCompare(b.dueAt)),
  };
}
