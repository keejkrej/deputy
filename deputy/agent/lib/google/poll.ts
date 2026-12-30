import { ingest, type BrokerDeps } from "../broker/broker";
import type { IncomingEvent } from "../broker/envelope";
import { sha256 } from "../crypto";
import { StoreConflictError } from "../store";
import { pollCalendar } from "./calendar";
import { pollGmail } from "./gmail";
import { getGoogleGrant, googleConfigured, GoogleError, googleReader, type GoogleDeps, type GoogleRead,
  type GoogleGrant, type GoogleService } from "./oauth";
import { pollKey, type PollStatus } from "./status";

export interface PollContext<Cursor> {
  now: Date;
  read: GoogleRead;
  cursor?: Cursor;
  lastPolledAt?: string;
  /** Checkpoint a partially processed interval. Never report success until every page is ingested. */
  checkpoint(cursor: Cursor): Promise<void>;
  received(id: string): Promise<boolean>;
  emit(event: IncomingEvent & { id: string }): Promise<void>;
}

interface PollState<Cursor> extends PollStatus {
  cursor?: Cursor;
}

type Deps = GoogleDeps & BrokerDeps;

async function poll<Cursor>(
  deps: Deps, grant: GoogleGrant, service: GoogleService,
  run: (ctx: PollContext<Cursor>) => Promise<{ cursor?: Cursor; complete: boolean; at?: string }>,
) {
  const now = deps.now?.() ?? new Date();
  const key = pollKey(service, grant.account);
  const previous = await deps.store.get<PollState<Cursor>>(key);
  let state = previous?.value ?? {};
  let version = previous?.version;
  let accepted = 0;
  // Full recovery scans can revisit messages and meetings long after the broker's seven-day
  // dedupe window. Retain only a one-way digest of the account and event ID, never its contents.
  const receipt = (id: string) => `google-receipts/${service}/${sha256(`${grant.account}\n${id}`)}`;
  const received = async (id: string) => (await deps.store.get(receipt(id))) !== null;
  async function save(next: PollState<Cursor>) {
    version = await deps.store.put(key, next, version ? { ifVersion: version } : { ifAbsent: true });
    state = next;
  }
  try {
    const result = await run({
      now, cursor: state.cursor, lastPolledAt: state.lastPolledAt,
      read: googleReader(deps, grant),
      checkpoint: (cursor) => save({ ...state, cursor }),
      received,
      async emit(event) {
        if (await received(event.id)) return;
        const active = await getGoogleGrant(deps.store);
        if (active?.id !== grant.id || active.status !== "active") throw new GoogleError("Google connection changed.");
        const account = grant.account.slice(0, 16);
        const delivery = await ingest(service, { ...event, id: `${account}:${event.id}`, data: { ...event.data, account } }, deps);
        await deps.store.put(receipt(event.id), true);
        if (delivery.status === "accepted") accepted++;
      },
    });
    await save({
      cursor: result.cursor,
      lastPolledAt: result.complete ? result.at ?? now.toISOString() : state.lastPolledAt,
    });
    return { accepted, complete: result.complete };
  } catch (error) {
    if (error instanceof StoreConflictError && error.key === key) return { accepted, complete: false };
    const message = error instanceof GoogleError ? error.message : "The Google poll failed. It will retry next run.";
    await save({ ...state, error: message });
    return { accepted, complete: false, error: message };
  }
}

/** One worker, one grant. Errors in one API must not prevent the other service from catching up. */
export async function runGooglePoll(deps: Deps) {
  const grant = await getGoogleGrant(deps.store);
  if (!grant || grant.status !== "active" || !googleConfigured()) return { skipped: true };
  const calendar = grant.services.includes("calendar") ? await poll(deps, grant, "calendar", pollCalendar) : undefined;
  const gmail = grant.services.includes("gmail") ? await poll(deps, grant, "gmail", pollGmail) : undefined;
  return { calendar, gmail };
}
