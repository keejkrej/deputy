import { decryptSecret, encryptSecret, randomToken } from "../crypto";
import { StoreConflictError, updateRecord, type Store } from "../store";

/** A T3 Code environment the deputy can reach over MCP OAuth. */
export interface Machine {
  readonly label: string;
  readonly mcpUrl: string;
  /** The machine's own T3 environment id (linked machines have their own). */
  readonly environmentId?: string;
  /** AES-256-GCM sealed bearer token (AAD: `machine:<label>`). */
  readonly tokenEnc: string;
  readonly expiresAt: string;
  readonly scope: string;
  readonly accessLevel: "read-only" | "operate" | "full-access";
  readonly status: "active" | "needs_reauth";
  readonly connectedAt: string;
  readonly lastError?: string;
}

// Keep a unique generation across forget and reconnect. Two initial OAuth
// attempts can both have observed an empty label, even before either finished.
type MachineState = Machine | { readonly status: "forgotten"; readonly generation: string };

export const LABEL_PATTERN = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const key = (label: string) => `machines/${label}`;
const aad = (label: string) => `machine:${label}`;

export function assertLabel(label: string): void {
  if (!LABEL_PATTERN.test(label)) {
    throw new Error(`Invalid machine label "${label}": lowercase letters, digits, - and _, up to 32 chars`);
  }
}

/** T3 grants scopes per access level; operate-level grants don't tell supervised from auto. */
export function accessLevelFromScope(scope: string): Machine["accessLevel"] {
  const scopes = scope.split(/\s+/);
  if (scopes.includes("settings:write")) return "full-access";
  if (scopes.includes("orchestration:operate")) return "operate";
  return "read-only";
}

export function sealToken(label: string, token: string): string {
  return encryptSecret(token, aad(label));
}

export function openToken(machine: Machine): string {
  return decryptSecret(machine.tokenEnc, aad(machine.label));
}

export async function getMachineRecord(store: Store, label: string) {
  assertLabel(label);
  const record = await store.get<MachineState>(key(label));
  if (!record) return null;
  return { version: record.version, value: record.value.status === "forgotten" ? null : record.value };
}

export async function getMachine(store: Store, label: string): Promise<Machine | null> {
  return (await getMachineRecord(store, label))?.value ?? null;
}

export async function requireMachine(store: Store, label: string): Promise<Machine> {
  const machine = await getMachine(store, label);
  if (!machine) throw new Error(`No machine "${label}". Use machines_list or add it in the signed-in web dashboard at /dashboard#t3.`);
  return machine;
}

/**
 * Stores a machine. An existing label keeps its MCP URL: moving it to another URL needs
 * `replace: true`, which the owner confirms on the dashboard.
 */
export async function saveMachine(
  store: Store, machine: Machine, options: { readonly replace?: boolean; readonly previousVersion?: string | null } = {},
): Promise<void> {
  const existing = await getMachineRecord(store, machine.label);
  if (options.previousVersion !== undefined && (existing?.version ?? null) !== options.previousVersion) {
    throw new StoreConflictError(key(machine.label));
  }
  if (existing?.value && existing.value.mcpUrl !== machine.mcpUrl && options.replace !== true) {
    throw new MachineUrlChangeError(machine.label, existing.value.mcpUrl);
  }
  await store.put(key(machine.label), machine, existing ? { ifVersion: existing.version } : { ifAbsent: true });
}

export class MachineUrlChangeError extends Error {
  constructor(readonly label: string, readonly currentUrl: string) {
    super(`"${label}" is already connected to ${currentUrl}; replacing its MCP URL needs the owner's explicit replace: true`);
    this.name = "MachineUrlChangeError";
  }
}

export async function listMachines(store: Store): Promise<Machine[]> {
  const keys = await store.list("machines/");
  const machines = await Promise.all(keys.map(async (k) => (await store.get<MachineState>(k))?.value));
  return machines.filter((m): m is Machine => m !== undefined && m.status !== "forgotten").sort((a, b) => a.label.localeCompare(b.label));
}

export async function forgetMachine(store: Store, label: string, version?: string): Promise<boolean> {
  const existing = await getMachineRecord(store, label);
  if (!existing?.value || (version !== undefined && existing.version !== version)) return false;
  try {
    await store.put<MachineState>(key(label), { status: "forgotten", generation: randomToken() }, { ifVersion: existing.version });
    return true;
  } catch (error) {
    if (error instanceof StoreConflictError) return false;
    throw error;
  }
}

/** Marks the machine as needing re-approval, unless its token changed since `tokenEnc` was read. */
export async function markNeedsReauth(store: Store, label: string, reason: string, tokenEnc?: string): Promise<void> {
  await updateRecord<MachineState>(store, key(label), (current) =>
    current && current.status !== "forgotten" && (tokenEnc === undefined || current.tokenEnc === tokenEnc)
      ? { ...current, status: "needs_reauth", lastError: reason }
      : undefined,
  );
}

export function machineSummary(machine: Machine, now = new Date()) {
  const msLeft = Date.parse(machine.expiresAt) - now.getTime();
  const expired = msLeft <= 0;
  return {
    label: machine.label,
    status: expired ? "expired" : machine.status,
    accessLevel: machine.accessLevel,
    environmentId: machine.environmentId ?? null,
    mcpUrl: machine.mcpUrl,
    expiresAt: machine.expiresAt,
    daysLeft: Math.max(0, Math.floor(msLeft / 86_400_000)),
    lastError: machine.lastError ?? null,
  };
}
