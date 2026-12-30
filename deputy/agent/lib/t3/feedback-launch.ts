import { type Item, isLaunchedThread } from "../items";
import { configuredOwnerScope } from "../owner-scope";
import { type Store, updateRecord } from "../store";
import { AccountError } from "./account-contract";
import { LAUNCH_LEASE_MS } from "./account-timeouts";

// The ordinary per-command receipt protects retries of the same command.
// Two separately approved briefs can have different command IDs for one fix.
export async function withLaunchItem<T>(store: Store, id: string | undefined, command: string, launch: () => Promise<T>) {
  if (!id) return launch();
  const key = "items/" + id;
  const owner = configuredOwnerScope();
  const until = Date.now() + LAUNCH_LEASE_MS;
  let fresh = false;
  await updateRecord<Item>(store, key, (item) => {
    if (!item || (item.ownerScope !== undefined && item.ownerScope !== owner))
      throw new Error("No such item. Create it before dispatching.");
    if (item.trigger !== "factory") return;
    const pending = item.factoryLaunch;
    if (!owner || item.ownerScope !== owner || item.status !== "waiting_owner" || item.threads.some(isLaunchedThread) ||
        (pending && (pending.command !== command || pending.until > Date.now())))
      throw new Error("Check the existing feedback work before proposing a new thread.");
    fresh = !pending;
    return { ...item, factoryLaunch: { command, until } };
  });
  try {
    // Committing the confirmed thread clears the reservation in the same write.
    return await launch();
  } catch (error) {
    // A timeout, interrupted process or lost receipt might have reached T3.
    // Permit only a fresh approval for the same command after the lease.
    if (fresh && error instanceof AccountError && !["timeout", "uncertain", "unavailable"].includes(error.code)) {
      await updateRecord<Item>(store, key, (item) => {
        if (item?.factoryLaunch?.command === command && item.factoryLaunch.until === until)
          return { ...item, factoryLaunch: undefined };
      });
    }
    throw error;
  }
}
