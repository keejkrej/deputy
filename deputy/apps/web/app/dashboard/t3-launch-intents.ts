import type { Dispatch, DispatchIntent, SignedIn } from "./t3-connect-state";
import type { T3RuntimeMode } from "../../lib/t3-connect-api";

type TabStore = {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
};
type Entry = { digest: string; requestId: string; expiresAt: number };

const key = "deputy.t3.pending.v1";
const ttl = 30 * 60_000;
const limit = 16;

async function digestOf(parts: string[]) {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(parts)));
  return Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** Restore only the device the owner authorized in this tab, never one named by the URL. */
export function createGrantReturn(store: () => TabStore) {
  const returnKey = "deputy.t3.approval.v1";
  const lifetime = 10 * 60_000;
  return {
    async remember(accountId: string, host: SignedIn["hosts"][number], mode: T3RuntimeMode = "approval-required") {
      try {
        store().removeItem(returnKey);
        const digest = await digestOf([accountId, host.id, host.linkedAt, mode]);
        const previous = host.grantId && await digestOf([host.grantId]);
        store().setItem(returnKey, JSON.stringify({ digest, previous, expiresAt: Date.now() + lifetime }));
      } catch {
        // Authorization still works. The owner can select their device again on return.
      }
    },
    async consume(account: SignedIn) {
      try {
        const raw = store().getItem(returnKey);
        store().removeItem(returnKey);
        if (!raw || raw.length > 256) return;
        const { digest, previous, expiresAt } = JSON.parse(raw);
        const now = Date.now();
        if (!Number.isSafeInteger(expiresAt) || expiresAt <= now || expiresAt > now + lifetime) return;
        for (const host of account.hosts) {
          if (host.access !== "approved" || (host.runtimeMode === "full-access" && !host.grantId)) continue;
          if (digest !== await digestOf([account.accountId, host.id, host.linkedAt, host.runtimeMode ?? "approval-required"])) continue;
          if (previous && (!host.grantId || previous === await digestOf([host.grantId]))) return;
          return host;
        }
      } catch {
        return;
      }
    },
  };
}

function restore(store: () => TabStore): Entry[] {
  try {
    const raw = store().getItem(key);
    if (!raw || raw.length > 4096) return [];
    const items: unknown = JSON.parse(raw);
    if (!Array.isArray(items)) return [];
    const now = Date.now();
    return items.slice(-limit).flatMap((entry) => {
      const { digest, requestId, expiresAt } = entry ?? {};
      if (typeof digest !== "string" || !/^[0-9a-f]{64}$/.test(digest) ||
          typeof requestId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(requestId) ||
          !Number.isSafeInteger(expiresAt) || expiresAt <= now || expiresAt > now + ttl) return [];
      return [{ digest, requestId, expiresAt }];
    });
  } catch {
    return [];
  }
}

/** Tab-local, lazy and memory-backed when the browser denies session storage.
 * Never persist a prompt, identity, code or provider credential. */
export function createLaunchIntents(store: () => TabStore) {
  let pending: Entry[] | undefined;
  function save(entries: Entry[]) {
    pending = entries.slice(-limit);
    try {
      if (pending.length) store().setItem(key, JSON.stringify(pending));
      else store().removeItem(key);
      return true;
    } catch {
      return false;
    }
  }

  return {
    async prepare(intent: DispatchIntent) {
      // Reauthorization must not turn a lost response into a second launch. The receipt
      // on the server checks the original mode and grant before accepting this UUID.
      const digest = await digestOf([intent.accountId, intent.hostId, intent.linkedAt, intent.projectId, intent.prompt]);
      const now = Date.now();
      const live = (pending ?? restore(store)).filter((entry) => entry.expiresAt > now);
      const requestId = live.find((entry) => entry.digest === digest)?.requestId ?? crypto.randomUUID();
      const saved = save([...live.filter((entry) => entry.digest !== digest), { digest, requestId, expiresAt: now + ttl }]);
      const request: Dispatch = { ...intent, requestId };
      return { request, saved };
    },
    confirm(requestId: string) {
      save((pending ?? restore(store)).filter((entry) => entry.requestId !== requestId && entry.expiresAt > Date.now()));
    },
  };
}
