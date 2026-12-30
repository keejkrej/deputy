# Diagnose a Deputy turn

Use the deployment logs for a service you operate. Start with the approximate UTC time, the symptom and the affected feature. Keep the investigation within the owner's authorization.

## Locate the deployment

1. Confirm the project, environment and service in Railway. Open the logs for the deployment active at the time of the incident.
2. Filter for `deputy.diagnostic.v1`. The app writes [structured events](../agent/lib/diagnostics.ts) with a limited set of fields. Other logs, including vendor errors, may contain sensitive data. Keep them private.
3. Check the `startup` event. A verified [release record](../scripts/release-build.mjs) identifies the source revision and digest of the staged application inputs. It excludes private memory. Investigate a dirty, unknown or mismatched revision before attributing behavior to a commit.
4. Narrow the time range and group events by turn and call references when available. Model setup and background events can lack a turn reference. Missing events can also mean the log window was truncated.

## Read the evidence

| Symptom | What to check |
| --- | --- |
| Slow response | Compare `durationMs`, including approval pauses, with optional `executionMs` on `call.settled`. Overlapping timings cannot be added together. |
| Model error | Check `model.call.settled`, `model.retried`, `model.failure` and nearby `model.settings` events. Confirm the selected model and paid-use status in the private dashboard. |
| Missing Hub result | Compare matched, inspected, skipped and offered counts on `hub.recent`. Check `hub.excerpt` for the actual sharing outcome. Search counts alone do not establish consent. |
| T3 launch | An `interaction.opened` event means a prompt was shown. A confirmed `t3.write` can be a cached receipt. Check the corresponding run in T3 and subsequent `t3.observed` events before considering a retry. Each launch and follow-up needs approval. |
| Cloud feedback | Check **Feedback → Agent conversation** and the corresponding Actions run. A successful scheduled check may have found no work. If publication was interrupted, [check for an existing draft](../README.md#cloud-factory-setup-and-limits) first. |

## Reproduce and report

Use an isolated checkout of the verified revision with synthetic fixtures and no production credentials. From `deputy/` with Node 26, run the focused tests for the affected feature. For example, to check diagnostics and Hub lookups:

```sh
npm ci
npm run assets
./node_modules/.bin/vitest run test/diagnostics.test.ts test/hub-recent.test.ts
```

Record the expected and observed behavior, a minimal synthetic example, the affected code version and the tests that passed or failed. Distinguish confirmed results from open questions. Public bug reports and PRs must omit private service addresses, deployment and session identifiers, transcripts, raw logs, credentials and database copies.
