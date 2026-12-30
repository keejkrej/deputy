import { sha256 } from "../crypto";
import { createItem, getItem, listItems, OPEN_STATUSES, updateItem } from "../items";
import { updateRecord, type Store } from "../store";
import { clip } from "../text";
import { listMachines, machineSummary } from "./machines";

export const WARN_DAYS = 5;

/**
 * One warning per expiring or rejected grant. Only a signed-in dashboard request
 * starts authorization. Close warnings once the owner renews or forgets the grant.
 */
export async function checkMachineHealth(store: Store, now = new Date()) {
  const results: { label: string; itemId: string; created: boolean }[] = [];
  const failed: { label: string; error: string }[] = [];
  const stillDue = new Set<string>();
  for (const machine of await listMachines(store)) {
    const summary = machineSummary(machine, now);
    const due = machine.status === "needs_reauth" || summary.daysLeft < WARN_DAYS;
    if (!due) continue;
    const id = `itm_machine_${machine.label}_${sha256(`${machine.expiresAt}\n${machine.connectedAt}`).slice(0, 10)}`;
    stillDue.add(id);
    try {
      const existing = await getItem(store, id);
      if (existing && !OPEN_STATUSES.includes(existing.status)) continue; // the owner closed it
      const reason =
        summary.status === "active" ? `token expires in ${summary.daysLeft} days (${machine.expiresAt})` : `token is ${summary.status}`;
      const { created, item } = await createItem(store, {
        id,
        title: `Re-approve machine ${machine.label}: ${reason}`,
        trigger: "machine-health",
        eventIds: [],
        status: "waiting_owner",
        notify: "interrupt",
        note: `Renew access for ${machine.label} in the signed-in web dashboard at /dashboard#t3.`,
        now,
      });
      results.push({ label: machine.label, itemId: id, created });
    } catch (error) {
      failed.push({ label: machine.label, error: (error as Error).message });
    }
  }

  const closed: string[] = [];
  for (const item of await listItems(store, OPEN_STATUSES)) {
    if (item.trigger !== "machine-health" || stillDue.has(item.id)) continue;
    await updateItem(store, item.id, { status: "done", note: "machine re-approved or forgotten; closed by the health check", system: true }, now);
    closed.push(item.id);
  }
  return { results, closed, failed };
}

// ---------------------------------------------------------------------------
// Reachability probes (every 15 minutes, shown on the dashboard)

export const PROBE_PREFIX = "machine-probes/";
/** About one day of 15-minute probes per machine. */
export const MAX_PROBES = 96;

export interface MachineProbe {
  readonly at: string;
  readonly ok: boolean;
  readonly latencyMs: number;
  readonly error?: string;
  /** Linked environments as the machine saw them (`t3_environment_links`). */
  readonly links: readonly { readonly label: string; readonly status: string }[];
}

export interface ProbeHistory {
  readonly label: string;
  readonly probes: readonly MachineProbe[];
}

export type ToolCaller = (store: Store, label: string, tool: string, args: Record<string, unknown>) => Promise<{ isError: boolean; result: unknown }>;

function probeLinks(result: unknown): MachineProbe["links"] {
  const links = (result as { links?: unknown } | null)?.links;
  if (!Array.isArray(links)) return [];
  return links.slice(0, 20).map((link: { label?: unknown; status?: unknown }) => ({
    label: typeof link?.label === "string" ? link.label.slice(0, 64) : "?",
    status: typeof link?.status === "string" ? link.status.slice(0, 32) : "unknown",
  }));
}

/**
 * One cheap `t3_environment_links` call per machine; the result is appended to its probe
 * history (last MAX_PROBES). Machines that need re-approval or expired are recorded without a
 * call. A 401 marks the machine `needs_reauth` as any call does.
 */
export async function probeMachines(store: Store, call: ToolCaller, now = () => new Date()) {
  const results: { label: string; ok: boolean }[] = [];
  for (const machine of await listMachines(store)) {
    const summary = machineSummary(machine, now());
    const started = Date.now();
    let probe: MachineProbe;
    if (summary.status !== "active") {
      probe = { at: now().toISOString(), ok: false, latencyMs: 0, error: `token ${summary.status}`, links: [] };
    } else {
      try {
        const { isError, result } = await call(store, machine.label, "t3_environment_links", {});
        probe = {
          at: now().toISOString(),
          ok: !isError,
          latencyMs: Date.now() - started,
          ...(isError ? { error: clip(typeof result === "string" ? result : JSON.stringify(result), 200) } : {}),
          links: isError ? [] : probeLinks(result),
        };
      } catch (error) {
        probe = { at: now().toISOString(), ok: false, latencyMs: Date.now() - started, error: clip((error as Error).message, 200), links: [] };
      }
    }
    await updateRecord<ProbeHistory>(store, `${PROBE_PREFIX}${machine.label}`, (current) => ({
      label: machine.label,
      probes: [...(current?.probes ?? []), probe].slice(-MAX_PROBES),
    }));
    results.push({ label: machine.label, ok: probe.ok });
  }
  return results;
}
