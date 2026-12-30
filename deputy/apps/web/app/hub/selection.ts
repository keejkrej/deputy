import type { BeeperAccount, BeeperStatus } from "../../lib/hub-types";

export type AccountDraft = { roster: string; ids: string[]; historyAccountIds?: string[] };
export const available = (account: BeeperAccount) => account.status === "connected" || account.status === "backfilling";
export const importable = (accounts: BeeperAccount[], selected: string[]) =>
  accounts.filter((account) => selected.includes(account.id) && !account.historyRequested);

/** Consent applies only to the exact accounts shown before the owner opted in. */
export function selectionFor(status: BeeperStatus, draft: AccountDraft | undefined, localHistory: boolean) {
  const { accounts, selectedAccountIds, roster } = status;
  const current = roster && draft?.roster === roster ? draft : undefined;
  const selected = (current?.ids ?? selectedAccountIds).filter((id) => accounts.some((account) => account.id === id));
  const added = selected.filter((id) => !selectedAccountIds.includes(id));
  const changed = selected.length !== selectedAccountIds.length || added.length > 0;
  const unavailable = accounts.some((account) => added.includes(account.id) && !available(account));
  const historyIds = localHistory ? importable(accounts, selected).map((account) => account.id) : [];
  const consent = current?.historyAccountIds;
  const include = historyIds.length > 0 && consent?.length === historyIds.length && historyIds.every((id) => consent.includes(id));
  const command = roster && selected.length && !unavailable && (changed || include)
    ? { action: "connect", roster, accountIds: selected, ...(include && { historyAccountIds: historyIds }) }
    : null;
  return { selected, historyIds, include, changed, command };
}
