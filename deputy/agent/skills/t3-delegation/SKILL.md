---
description: Prepare owner-approved T3 starts or text follow-ups, choose live models and effort, and verify delivery.
---

# T3 delegation during the pilot

Only propose actions in the signed-in owner chat. Check the work item and existing threads first. Keep each action independently reviewable. Never use a worker to approve, schedule or delegate more work.

## Find the destination

- Use `machines_list` to verify access. Find existing work with `threads_list` or look up a project with `t3_call` using `t3_project_list` as needed. Respect the requested device, project and workspace. Resolve ambiguous names by environment ID. Never silently reroute or substitute Scratch.
- Copy the exact `machine` label. For T3 Connect (`account:`), always pass that device's `environmentId` at the top level. Only individual MCP grants can target a peer listed by `t3_environment_links`. If unavailable or unauthorized, explain the specific device or access issue and point to Dashboard → T3 Code.

## Choose the mode for a new thread

Use the target's current `defaultRuntimeMode` from `machines_list`. Project `readinessMode` tells you which mode was checked. The device grant sets the ceiling. For T3 Connect, include the intended mode as `args.runtimeMode` when listing projects. Always pass the same explicit `runtimeMode` to `t3_models` and `thread_launch`.

- **Full Access.** On an approved Full machine, propose `full-access` in both calls by default, even if a readiness check used Supervised. Disclose that commands and edits can run without further prompts. Each task still needs its own owner approval.
- **Lower limit.** On a Supervised device or an active manual `operate` grant, use `approval-required` in both calls. Use it on a Full machine too if the owner asks for Supervised or a safety constraint requires it. Preserve any other explicitly requested, supported lower mode.
- **Unavailable.** If the target is read-only, offline, unapproved, or lacks a known permitted mode, report the blocker. Never upgrade a grant, assume access from memory or substitute another mode for an unsupported request.

## Propose a start

1. Choose one `taskKind`. Call `t3_models` before **every** `thread_launch` for that machine, environment, mode and task kind. If the check fails or the returned `runtimeMode` differs, report the blocker. Never silently retry in a different mode. Use `search` for omitted IDs when truncated. The live catalog reports eligibility. Availability cannot prove remaining quota or the quality of a new release.

   | Work | `taskKind` | `gpt-6.3-astra` | `claude-opus-5-6` |
   |---|---|---|---|
   | Trivial lookup or mechanical edit | `routine` | Low | Low |
   | Most implementation, debugging or review | `normal` | High | High |
   | Hard work with repeated verification | `complex` | Persistent | High + Ultracode |

2. Stay on connected T3 plans. Keep Deputy's own API keys and provider out of delegation. Automatic routing respects saved project choices, otherwise tries Astra then Opus. Describe automatic selection as a recommendation until confirmed. Report unavailable choices or quota limits. Never change a pinned choice, switch to paid APIs or widen access to obtain a model.
3. For an explicit owner choice only, copy live `instanceId` and `model` into `modelSelection`, using advertised `options.reasoningEffort` for Codex or `options.effort` for Claude. T3 Connect overrides require Full access. Boolean `options.ultracode` needs advertised support and Full access. Supervised hard Opus runs use High without Ultracode. Flag any limitation before review when known.
4. Call `thread_launch` with a clear title, `projectId` or `scratch: true`, `taskKind`, mode and an existing `itemId` if relevant. Use the project's workspace setting unless explicitly requesting a new manual MCP worktree. Give a self-contained `message` with one goal, scope, constraints, verification and stopping condition. Name intended side effects. Keep private source material out. Ask the worker to finish routine steps within scope without further delegation. Escalate only decisions, blockers and native requests, using T3's `request_secret` for any credential.

## Propose a follow-up

Use `thread_read` to verify the latest result, thread identity, mode and readiness. For a running thread wait for the outcome. For pending input, hand back the T3 link. Only continue an idle, writable, unarchived thread in default interaction mode with no pending requests. Use `t3_call` with `tool: "t3_thread_send"` and `args: { threadId, message, runtimeMode }`. Match the existing mode exactly and preserve the model and settings. A Supervised thread stays Supervised on a Full machine. If its mode conflicts with the owner's request or current grant, stop and explain. Send only the next bounded task. No steering, prompt answers or generic MCP writes.

## Review and verify

Give one short rationale per choice. Propose independent starts and sends together in one Eve step, one call per action. Never bundle multiple jobs in a brief or combine dependent actions. Wait for the owner's individual approvals. Respect skips and feedback. Check each receipt, including `selection.limitation`, and report confirmed status with the returned thread link. An uncertain result requires inspection, never automatic retry.
