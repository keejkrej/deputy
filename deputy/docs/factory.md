# Operating the feedback factory

Follow [Cloud factory setup](../README.md#cloud-factory-setup-and-limits) first. On Railway the web and Eve processes need the same owner, SQLite volume and environment settings. **Dashboard → Feedback → Agent conversation** shows the private handoffs. The code and draft PR are public.

## Control new starts

With `DEPUTY_CLOUD_FACTORY=1`, set `DEPUTY_FACTORY_DISPATCH` on both processes.

| Value | Admit explicit requests and repair Board | Start triage | Claim a GitHub runner job |
| --- | --- | --- | --- |
| `paused` or an unrecognized value | Yes | No | No |
| `triage` | Yes | Yes | No |
| `active` or unset | Yes | Yes | Yes |

Changing this setting leaves current jobs running. They can still use the model, publish a draft and confirm a receipt. Turning off `DEPUTY_CLOUD_FACTORY` also stops admission, reconciliation and the workflow API, including receipt delivery. Disable the GitHub workflow separately to stop polling. T3 always requires a separate owner-approved request in chat.

Eve checks each minute. Board selects ready tasks and gates review on both implementation and tests. The SQLite ledger records the winning claim, run identity and daily slot in one transaction. Each UTC day allows five triage starts and five runner claims, including explicit retries. A newly queued report can wait for the next available slot. The GitHub workflow checks every ten minutes and can be delayed.

## Upgrading an existing queue

1. Drain running jobs and stop all writers before switching versions. Older versions ignore `DEPUTY_FACTORY_DISPATCH`. Follow [Storage and recovery](../README.md#storage) to snapshot the **entire Railway volume** at one point in time, including the ledger and Board in `/data/deputy`, Eve sessions in `/data/workflow` and credentials in `/data/t3-connect`. Keep the encryption key separately. Avoid overlapping old and new workers.
2. Start the new version with dispatch set to `paused`. The minute sweep restores interrupted explicit submissions and migrates pending jobs in batches of 25. An existing triage result counts as complete. Saved observations, closed reports, T3 reservations and uncertain attempts stay out of automatic dispatch. Legacy holders retain their original deadlines.
3. Compare the private board with the pre-upgrade report list and GitHub runs. Check that eligible reports retain their status, prior handoffs appear once and new claims remain at zero. Allow enough sweeps to cover the queue and address any repeated recovery errors. Run the workflow with **self_test** checked to verify identity and offline checks without claiming feedback.
4. Set `triage` only when ready to spend model credits. Verify one eligible report moves to ready or asks for more detail and that no runner claims it. Set `active` when ready for public drafts. Verify independent review and the draft link before closing a report.

## Interrupted work and rollback

A lost confirmation can be replayed by the same authenticated workflow run, attempt and revision for the same report and PR number. If the private Board is unavailable, the ledger retains the receipt and the next repair restores the handoff. A timeout alone cannot establish whether a draft exists. Check the original GitHub run, draft PRs and `deputy/factory-*` branches before dismissing an uncertain publication.

Prefer fixing forward. Older code cannot display all migrated history and can dispatch from outdated ledger state. If you must roll back, follow [whole-volume recovery](../README.md#storage).

1. Set dispatch to `paused`, drain and verify existing work, then turn off `DEPUTY_CLOUD_FACTORY`. Stop all writers and preserve a fresh snapshot of the entire volume.
2. Restore the complete pre-upgrade snapshot in isolation with compatible Deputy and Eve versions. Keep cloud work disabled on the older service. Never rewind the ledger or Board alone. Approval receipts, event IDs, digest acknowledgements and Slack retries must stay in sync with Eve sessions.
3. Before reconnecting production credentials or enabling schedules, compare both snapshots and reconcile intervening work with the original providers. Check feedback, model usage, GitHub runs and draft receipts, as well as T3 approvals and launches, incoming events, digest deliveries and Slack sends. Resolve uncertain outcomes before replaying anything. After cutover, check health, owner login, current items, sessions and connectors.
