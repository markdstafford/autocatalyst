---
created: 2026-12-28
last_updated: 2026-12-28
status: draft
issue: 279
specced_by: autocatalyst
---
# Enhancement: Restart a timed-out implementer session once

## Parent feature

[Producing-step implementer/reviewer convergence](feature-producing-step-convergence-loop.md) runs an implementer and reviewer in bounded rounds. This change extends the [existing Codex relaunch path](enhancement-wait-and-retry-when-a-temporary-outage-interrupts-a-run.md) for [reviewed spec authoring](enhancement-spec-author-convergence.md) and ordinary builds.

## What

When a Codex implementer in `spec.author` or ordinary `implementation.build` reaches its session limit, Autocatalyst can start one fresh session in the same workspace. It first confirms that the old process stopped and the run still owns the work. The new session checks the work already there before continuing. If the replacement also times out and stops safely, the run fails with `timeout`; explicit Resume keeps the workspace. Each Codex session timeout logs the last observed activity and its age.

## Why

The nine recorded build timeouts and three recorded spec timeouts all stopped implementers. All twelve runs continued after a person recovered them. One automatic restart removes that wait in eligible cases. The activity log shows where a session stopped without exposing what it was working on.

## User stories

- A spec owner can receive a reviewed draft without recovering a run after its first eligible author timeout.
- A build operator can let a replacement session continue from unfinished edits, including new files.
- An operator can see the last observed activity before a timeout and can use Resume if the run fails.

## Design changes

*(Not applicable — no UI changes.)*

## Technical changes

### Affected files

- `packages/codex-agent-adapter/src/{codex-app-server,codex-agent-adapter}.ts` — prove stop for eligible timeouts and log the last activity at the deadline.
- `packages/core/src/execution-run-unit-of-work.ts` — extend the guarded relaunch branch and add the restart note to the fresh handoff.
- `apps/control-plane/src/{server,reviewed-conversation}.ts` and internal execution-entry-point inputs — reuse and verify the original workspace, keeping the route, permissions, and result checks.
- `packages/execution/src/agent-orchestrator-runner.ts` — preserve timeout accounting if stop proof fails.

### Changes

**Deadline.** At `32271d6`, `codex-app-server.ts:watch` enforces the limit supplied from `profile.endpoint.requestTimeoutMs`, with the existing default. It emits `CodexSessionError('timeout', stage, 'session_timeout')` with loss recovery enabled and `ProviderConnectionError('timeout', ...)` otherwise. Loss recovery is enabled for reviewed spec capture and repair, not ordinary build. Give eligible build implementer timeouts the same typed error and awaited drain without enabling startup or transport-loss recovery for builds. The winning full deadline takes precedence over any buffered result; queued usage can still be collected. Keep cancellation precedence and all limits unchanged.

**One relaunch path.** In `execution-run-unit-of-work.ts`, extend the reviewed Codex loss branch to also accept a drained full timeout from a reviewed `spec.author` implementer or ordinary `implementation.build` implementer. Do not change relaunch eligibility for reviewers, repair or CI-repair dispatches, testing guides, docs, PR roles, or other providers. Each eligible loss, timeout restart, and no-submit fallback spends from the same `retriesUsed` counter for this role dispatch, round, and occurrence. `maxSessionRetries` stays unchanged: the default is two relaunches, or three launches total. Also track whether a timeout has spent a slot. A second timeout cannot restart, even with a slot left. With the default cap, reviewed spec sequences loss → timeout → success and timeout → loss → success can each use three launches, but never four. Ordinary build loss eligibility stays unchanged.

Record the previous attempt and settle its conversation before waiting. Require confirmed child exit and writer-group drain, or the existing supervised writer release proof for retained sessions. Sending a signal, closing a stream, or seeing only the parent exit is not proof. If stop or release cannot be proved, fail with `runner_close_failed` without launching. Use the existing 5-second delay for the first relaunch and 30 seconds for the second. Check cancellation and ownership of the same active occurrence before and after the delay and again before launch. Cancellation or loss of ownership prevents launch and must not publish a late failure.

**Workspace checks and failure reasons.** Apply the same checks before the delay and at the final check before launch, both for the timeout restart and for any later relaunch in the same dispatch. After stop is proved, fail an active, still-owned run with `workspace_held` if an existing hold applies. Otherwise fail with `workspace_unavailable` if a root is missing or replaced, the worktree or branch no longer matches, or the checks cannot establish that the original workspace is available and safe to use. Both are existing safe reasons. A confirmed hold takes precedence over failed identity proof. Neither outcome starts another session or changes the timed-out session's recorded outcome from `timeout`.

**Workspace and result custody.** The current retry calls the entry point again, which normally materializes the workspace again. Provisioning in `keep` mode leaves an expected-branch workspace intact and rejects the wrong branch, but it can create a missing workspace. Capture the existing reviewed workspace proof before the eligible session starts. Once a timeout causes a restart, every subsequent launch in that dispatch, including one prompted by loss, uses the two-root materialization of the timed-out session and checks against that same proof. Verify the repo and scratch instances, worktree, and branch. Do not call provisioning or re-create missing roots. Apply only the new attempt's prompt and result-file setup to the preserved workspace.

Keep HEAD, the index, tracked working changes, untracked files, and scratch files as they are. Do not reset, restore, clean, stash, check out, rerun integration, invoke Start over, or run repair rollback between attempts. Releasing the old conversation and reconciling private conversation storage must not delete repo or scratch contents. Ordinary build stays inside the same dispatch; its host commit follows a successful implementer result. Reviewed spec authoring stays read-only in Codex and captures its structured result in scratch. The rollback in ADR-022 applies to shared repair today: settlement restores the tracked baseline, removes attributable new files, or resets and recreates an unfinished repair merge. Leave repair unchanged. Keep earlier result files, but use the existing spec transport-retry suffix and build attempt-specific scratch path so those files cannot satisfy the new result contract. Normal validation, commit, and review still follow a valid result.

**Fresh handoff.** Use `freshAfterLoss` to bypass native conversation reuse. The old turn may have been submitted, so this is not a no-submit fallback. For the timeout restart and every later relaunch in that dispatch, build the prompt from the unchanged base and append the note below once via `freshHandoff`. The execution entry point adds it after the normal host context. Do not change the task, approved spec, feedback, or output contract.

> An earlier session timed out. Its work is still in this workspace. Inspect the current files, staged and unstaged changes, untracked files, and relevant scratch notes before continuing. Edits may be unfinished, and tests may not have run. Verify what is complete, run the checks needed for this turn, and return a new result using the current output contract. Do not treat earlier output as a completed result.

**Accounting and activity.** `CodexSessionError` extends `ProviderConnectionError`, so the runner already records a propagated `timeout` as outcome `timeout`. Keep the existing session recorder, duration, and observed usage, including usage buffered at the deadline. If drain fails on an eligible timeout, preserve the session outcome `timeout` while failing the run with `runner_close_failed`. Do not invent usage if none was observed.

In `codex-app-server.ts`, keep the last activity kind and monotonic timestamp per watch. Clear both at the start of each watch, including on a reused client.

| Value | Signal |
| --- | --- |
| `unknown` | No qualifying signal yet; report a null age. |
| `waiting_for_model` | Sending `turn/start`, a current-turn `agentMessage` or `reasoning` item starting or completing, or a current-turn command or file-change item completing. |
| `running_command` | A current-turn `commandExecution` item starts. |
| `editing_files` | A current-turn `fileChange` item starts. |

Use only accepted current-thread/current-turn notifications. Ignore duplicate notifications, unrelated turns, unknown items, and usage packets. This records the last observed signal, not proof of what the process is doing now. At the first winning full deadline, snapshot the kind and elapsed milliseconds before shutdown or late events can change them. Emit one `codex.adapter.session_timeout` warning through the adapter logger with run, step, and role correlation, `lastActivity`, and `lastActivityAgeMs`. Emit it even if drain fails or no restart is eligible. Include no commands, paths, prompts, output, or raw packets. Startup loss and cancellation are not full-deadline log events.

**Failure and restart.** If a full timeout has no restart left and stop is proved, fail with `timeout`. Failed-run retention keeps the workspace. Explicit `resume` uses `keep` on the run branch and returns to the stopped step; the default Recover action can still choose Start over. The wait and counters are in memory. A service restart during the delay does not resume that pending author or build dispatch. Startup reconciliation leaves a present workspace alone and may reconstruct a missing one from the run branch, but cannot restore uncommitted files from a missing workspace. Leave startup and operator recovery behavior unchanged. No saved wait, new pause, API change, setting, or database change is required. Early warnings, same-conversation resume, per-step limits, and changes to verification, CI, Git, or VM deadlines are out of scope.

### Contract wording for owner approval

Only these contract passages change. The owner must approve the wording before build.

- `context-human/adrs/adr-022-addendum-codex-app-server-transport.md`, **Process lifecycle**: Replace the last two sentences with: “Autocatalyst, not the adapter, starts any replacement session. It first confirms that the previous process and its writers have stopped. The replacement counts against the existing relaunch limit. A reviewed Codex spec author or ordinary build implementer can restart once after a timeout. The new session keeps the workspace edits. The repair lane still restores its baseline before relaunching a failed edit session.”
- `context-human/concepts/run.md`, **Resume and recovery policy**: Replace “If the run fails because of a timeout or an interruption, Resume verifies the same commit again without an AI edit.” with: “If native verification fails because of a timeout or interruption, Resume verifies the same commit again without an AI edit. After an AI author or build timeout fails the run, explicit Resume returns to the stopped step and keeps the existing workspace.”

## Task list

- [ ] **Story: Continue after a timed-out implementer**
  - [ ] **Task: Extend the guarded relaunch**
    - **Description**: Route a proved Codex deadline stop into the existing relaunch branch. Share the counter and preserve workspace identity, cancellation, and occurrence checks. Use a fresh conversation with the restart note.
    - **Acceptance criteria**:
      - [ ] Temporary Git workspaces prove that a build and a reviewed spec can each time out once, then succeed on the same branch and roots. Staged, unstaged, untracked, and scratch changes survive byte-for-byte up to the next launch. Seed the spec fixture's repo changes from the host without widening its sandbox.
      - [ ] In timeout → loss → success, both relaunches use the original roots without provisioning, and each fresh prompt contains exactly one restart note. Neither relaunch can accept an earlier result file. Repeat with a root replaced before the third launch: no third session starts, and the run fails with `workspace_unavailable`.
      - [ ] Two drained timeouts fail with `timeout`; explicit Resume redispatches with the retained edits. Test loss → timeout and timeout → loss with the default cap and with no shared slot left. Ordinary build loss and excluded roles retain their existing retry behavior.
      - [ ] Before the delay and at the final launch check, a missing, replaced, or unverified workspace prevents launch and fails the run with `workspace_unavailable`; a confirmed hold prevents launch and fails it with `workspace_held`. In each case, the original session outcome remains `timeout`.
      - [ ] Unproved writer stop or release prevents launch and fails the run with `runner_close_failed`. Cancellation during the delay and stale ownership prevent launch and late failure. Use an injected clock and sleep with no real delays.
    - **Dependencies**: None
  - [ ] **Task: Record timeout activity and session evidence**
    - **Description**: Track safe activity signals at the Codex wire boundary and record the winning deadline separately from writer settlement.
    - **Acceptance criteria**:
      - [ ] Scripted wire events, fake timers, and an injected monotonic clock cover every activity value, exact age, no qualifying events, and reset on a reused client. Duplicate, foreign, and late events cannot change the logged snapshot.
      - [ ] Each winning full deadline emits one safe activity warning, including when stop is unproved. Startup loss and cancellation emit none. Sentinel commands, paths, and output do not appear in the timeout record.
      - [ ] The original attempt keeps outcome `timeout`, duration, and observed usage independently of any replacement. Missing usage remains unavailable, and unproved stop cannot become retryable.
    - **Dependencies**: Task: Extend the guarded relaunch
  - [ ] **Task: Update the approved contracts and code map**
    - **Description**: Apply the approved wording and record the runtime wiring in agent context.
    - **Acceptance criteria**:
      - [ ] Both human-owned passage edits match the wording approved before build. The code map identifies the timeout detector, stop proof, shared relaunch, and workspace guard.
    - **Dependencies**: Task: Extend the guarded relaunch; Task: Record timeout activity and session evidence
