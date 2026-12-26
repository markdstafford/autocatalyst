---
created: 2026-12-26
last_updated: 2026-12-26
status: draft
issue: 285
specced_by: autocatalyst
---
# Enhancement: Retry three short outages that have ended runs

## Parent feature

[Merge the target branch and verify before human review](feature-merge-the-target-branch-and-verify-before-human-review.md) integrates a candidate and checks it before review. This enhancement extends [host verification confirmation](enhancement-host-verification-confirmation.md) and [repair session retries](enhancement-repair-session-retries-and-candidate-verification.md). It also uses the existing session retry path for reviewed spec authoring.

## What

Retry an unavailable target fetch during integration for up to about 15 minutes. If setup fails before a native verification rerun starts its check, try setup twice more without running an extra check. If Codex drops an active spec or repair session, relaunch that role and round under the existing limit once it is safe to do so. Each wait stays inside the current step and can be canceled.

## Why

An unreachable target branch, a failed installation before a check, and a lost model session have each stopped runs that could have continued. Retrying only the affected work avoids treating an outage as a code defect or spending another repair attempt.

## User stories

- An operator can let integration recover from a short target-fetch outage without retrying a missing branch or refused access.
- An operator can have a failed check rerun once even if its first setup fails, and see a setup-specific stop if setup never succeeds.
- An operator can let a lost Codex spec or repair turn restart safely and see where and why it stopped if relaunches fail.

**Scope.** No persisted wait, scheduler, restart recovery for waits, sign-in pause, API or UI surface, setting, table, or column. Other Git and GitHub reads, push and PR confirmation, legacy PR repair, CI reruns (#282), and the #284 pause stay unchanged. No project changes are required (ADR-035). Disconnected-time accounting is out of scope; existing command and turn limits stay unchanged.

## Design changes

*(Added by design specs stage — frame as delta on the parent feature's design spec)*

```mermaid
flowchart TD
    A[Current step encounters a covered failure] --> B{Safe to retry and within limit?}
    B -->|Yes| C[Wait inside the current step]
    C -->|Cancel| D[Existing cancellation]
    C -->|Delay ends| E[Retry only the affected work]
    E -->|Success| F[Continue the run]
    E -->|Failure| B
    B -->|No| G[Settle through the existing stop path]
```

The run list and detail keep the current step and status. Do not add a waiting badge, countdown, filter, or action. Existing verification evidence shows the first failed check, the latest attempt-2 setup result, and the attempt-2 check as **not run** if setup never succeeds. Repair Activity shows each lost launch and its safe reason. The existing failure surface and structured logs distinguish target unavailability, rerun setup failure, and lost Codex session. Cancel uses the existing action. Resume remains an operator action on a failed run, not a new provider pause.

## Technical changes

### Affected files

*(Populated during tech specs stage — list files that will change and why)*

- `apps/control-plane/src/publication-git.ts`, `packages/core/src/pr-publication.ts`, and `packages/core/src/orchestrator.ts` — return a safe cause for a failed integration fetch and retry only in the integration-step path.
- `apps/control-plane/src/native-verification.ts`, `packages/core/src/build-pause-verification.ts`, and `packages/execution/src/failure-reasons.ts` — retry only native attempt-2 setup. Allowlist `verification_rerun_setup_failed` in both the public failure reasons and the build-pause executor reasons.
- `packages/codex-agent-adapter/src/{codex-app-server,codex-agent-adapter}.ts`, `packages/core/src/{execution-run-unit-of-work,convergence-engine}.ts`, and `packages/execution/src/failure-reasons.ts` — distinguish a drained Codex loss, route it through existing relaunch limits, and allowlist `codex_session_lost`. Use the existing reviewed-conversation preparation and settlement path for a fresh spec relaunch; change its wiring only where needed to prove release or select a fresh turn.
- `packages/core/src/{reviewed-role-dispatcher,repair-lane}.ts` — add `session_lost` to the shared repair failure type and strict saved evidence schema. `packages/persistence/src/repair-lane-repository.ts` — preserve the current attempt's Resume policy on a safely settled Codex loss without changing ordinal or budget accounting. Use the existing repair Activity projection.

### Changes

*(Added by tech specs stage — frame as delta on the parent feature's tech spec)*

#### Current behavior and constraints

Checked at `8b6ed081`. The leased Git path drops stderr, and `integrate` usually returns `target_unverified` when fetch fails without a live process hold. The orchestrator stops ordinary integration as `verification_target_unavailable`; exact-candidate integration has its own refusal. `readTarget` and `readSource` also conflate errors with absence, but neither changes here. Native verification reserves attempt 2 before setup and can currently return `failed` for that setup failure, which can feed repair.

Codex collapses closure, non-completed turns and refused requests into `process_launch_failed`. The reported losses were after submission, including one after tool use. Reviewed spec capture forces a read-only sandbox. The execution unit of work already retries transient provider failures in memory. The repair convergence path owns its own two relaunches, with a launch guard and rollback. The orchestrator recognizes `repair_session_retries_exhausted` for last-candidate verification and last-cause recording; the repair store also uses it to choose where Resume goes. Production disables legacy admission. Do not change `pr-repair-worker.ts`, `pr-ci-repair.ts` or `pr-ci-repair-repository.ts`.

Use abortable in-step delays with injected monotonic time and sleep for tests. Keep the dispatch slot throughout; retries never requeue for a slot. Release the integration lease during fetch backoff. Native setup backoff may hold its verification lease and place, and repair backoff retains the existing writer reservation. Do not persist timers or retry budgets. A process restart follows existing interruption and recovery behavior and does not resume these waits.

#### Target fetch during integration

1. Retry only the remote fetch inside `integrate` when called from `implementation.integrate_before_build`, `implementation.integrate`, or `pr.integrate`, including repair placements of those steps. Use a small loop at the orchestrator's `slot.integrate` call, with a typed fetch cause returned only for failure before target pinning or merge. Other callers do not opt in. Do not retry a local pinned-target check, failure to resolve an already fetched ref, candidate failure, merge, conflict, or publication read.
2. Inspect bounded C-locale diagnostics in memory at the leased fetch boundary. Map explicit missing ref to `target_missing`; authentication or permission refusal, including HTTP 401/403 and inaccessible repository, to `access_refused`. Stop immediately on either, or on trust or local configuration failure. Retry known DNS failures (`dns_unavailable`), reset/refusal (`connection_unavailable`), timeout (`fetch_timeout`), and HTTP 408/429/500/502/503/504 (`remote_unavailable`). A cleanly exited remote fetch with an unrecognized nonzero result gets `fetch_unknown`, with at most two additional calls attributable to unknown failures across the integration. This tolerates unmapped transport messages without keeping a misconfigured run busy for 15 minutes. Cancellation, output overflow and unproved process or workspace state are not unknown transient failures.
3. Delay 5, 10, 20, 40, 80, then 120 seconds after successive failed calls; keep 120 seconds for later delays. Use a 15-minute monotonic admission window from the first fetch start, including time spent fetching and waiting. If the next delay reaches the deadline, stop at the deadline without fetching. Do not start a fetch at or after the deadline, including after lease acquisition and preflight. An admitted command keeps its existing timeout and bounded cleanup, so settlement can extend slightly beyond the window. There is no separate six-try cap for known outages.
4. Before sleeping, prove the fetch group stopped, delete the temporary ref under the integration lease, then release the lease. If cleanup or release cannot be proved, use the existing workspace hold path. If the caller did not supply a source SHA, retain the original verified SHA from the failed integration call. After sleeping, check cancellation and occurrence ownership, then use normal integration admission and verify that same source. Apply existing target pin, exact-candidate and merge checks unchanged. Never repeat a successful pin or merge. Exhaustion retains the caller's target-unavailable or exact-candidate refusal and records the last safe fetch cause and number of tries. A fetch outage supplies no repair handoff.

#### Native rerun setup

Keep the existing attempt-2 reservation after a qualifying first check failure. If attempt-2 setup exits normally nonzero, retry only once process stop, unchanged tracked state, log persistence and scratch cleanup are proved. Do not infer why a project command failed. Wait 30 seconds after the first setup failure and 120 seconds after the next. Recheck cancellation, executor authorization and custody before each launch. Each try gets a fresh checkout of the same candidate and fresh HOME, temp and cache directories, under the existing lease and place. After setup passes, run the attempt-2 check once in that checkout. Do not run attempt 1 again or recreate the reservation.

Keep the existing `(commandIndex, attempt, phase)` rows. Update the one setup row with the current or latest completed try and its protected log reference. Record a safe retry ordinal in logs, not extra phase rows. Leave the check `not_run` until the normal check launch. If all three setups fail, return `blocked` with `verification_rerun_setup_failed`, a failed setup row and a `not_run` check. Preserve the exact reason through public failure sanitization and the build-pause diagnostics allowlist. Never turn that setup result into `verification_failed` or a repair handoff. Timeout, cancellation, abnormal exit, output limits and custody failures do not retry; retain existing timeout, cancellation and technical hold handling. Initial setup and ordinary check outcomes are unchanged.

#### Lost Codex session

Give app-server failures a safe stage (`launch`, `initialize`, `account`, `thread`, `submit`, or `active_turn`) and kind (`spawn_failed`, `transport_closed`, `transport_error`, `turn_failed`, `request_refused`, `invalid_protocol`, `timeout`, or `stop_unproved`). A child close or broken stdio after submission and before a usable terminal result qualifies as session loss unless a more specific failure is already known. This includes closure before the `turn/start` acknowledgment and after tool calls. A received non-completed turn is not a transport loss just because its status is not `completed`. Missing or unsupported binaries, sign-in or configuration refusal, RPC refusal, protocol failure, cancellation and timeout are not eligible for this retry.

EOF and sending a kill signal do not prove stop. For retained launches, require the supervised writer to finish and release its fence. For fresh launches, wait for confirmed exit and writer drain; where there is no supervisor, use a dedicated process group on supported hosts and require it to be gone within bounded shutdown. If stop cannot be proved, return `stop_unproved` and do not relaunch. Keep the more specific cause if closure follows another fault. Carry typed loss evidence through adapter mapping and the pre-terminal wrapper; do not reclassify generic `process_launch_failed` as transient.

- **Spec:** Enable this retry only for reviewed `spec.author` under the read-only sandbox. Relaunch the same role and round on the existing counter after 2 s and 4 s. Settle the failed dispatch, discard the lost resource, and prepare a fresh session with the existing transport-retry result-file suffix. For retained or live history, prove release before preparing the next turn; do not mark the interrupted session as unsubmitted. Use host-owned inputs and accepted feedback, not the partial output. Recheck ownership and cancellation before starting. If the last launch is lost, stop as `codex_session_lost`.
- **Repair:** Pass a drained loss as `RepairSessionFailure` with `kind: 'session_lost'` and `reason: 'codex_session_lost'`. Store that pair for each lost launch in existing session failure evidence, with its role, round and retry ordinal. Extend `repairSessionFailureEvidenceSchema` so the existing Activity projection retains these entries and their reason; keep stage and transport details in structured logs. Use the convergence engine's existing two relaunches per role and round, after 2 s and 4 s for this cause. The unit of work does not run another retry loop for repair. Settle and roll back first, then wait, then re-run the launch guard. Keep host-committed rounds and review obligations. Do not relaunch if rollback, custody or absence of external side effects cannot be established under existing host and sandbox restrictions. Build and other model steps are not newly eligible; Claude is unchanged.

#### Repair exhaustion and Resume

Keep `repair_session_retries_exhausted` as the repair directive when the last eligible relaunch is lost. Record `codex_session_lost` as `lastSessionReason`, carried into the existing `lastReason` or session last-check record; do not replace the top-level repair directive. If rollback is clean and an earlier candidate qualifies under the existing rules, keep the guarded last check of that candidate with `stop: 'session'`. Preserve review obligations and the existing result handling: the check may allow a qualified candidate to continue, leave it stopped for review, or yield genuine code-failure evidence. The lost session itself is not code-failure evidence. Without an eligible candidate, stop directly. If drain or rollback is unproved, retain the existing hold path, with no relaunch or last check.

When an eligible stopped repair is resumed after a safely settled Codex loss, use the same lane, ordinal and retained candidate. Resume at the lane's `before` integration placement, then return to repair editing; a past converged edit or a last-check pass must not route this Resume straight to verification. Carry forward unresolved review obligations. Recognize the narrow case from the stopped record: `repair_session_retries_exhausted` with last cause `codex_session_lost`, or a session last check carrying those same reason and cause that stopped without an authoritative new code failure. Retain the existing authorization, workspace and PR guards. An explicit native verification recheck still uses its existing verify-first route.

For that Codex-loss Resume, retain the stored `operator_resume` value instead of setting it to true. This leaves remaining automatic attempts available if they were available before the loss. It does not undo a prior operator-directed restriction. For example, after a clean Codex-loss stop on ordinary attempt 1 of 3, Resume reuses attempt 1 and a later eligible code failure can admit attempt 2. Other stop reasons keep their existing Resume policies. The store counts the original admission before the edit and has no refund operation. Do not decrement counters or delete observations. The loss, relaunches and Resume use no additional repair ordinal or CI admission; only normal code outcomes can spend remaining attempts.

#### Diagnostics and tests

Use existing structured logs with run/step correlation, safe operation or stage/kind, retry count and delay, bounded numeric exit code when observed, and an allowlisted signal or turn-status category. Map unrecognized values to `unknown`. Do not log stderr, raw RPC errors or output, paths, URLs, account names, credentials, or arbitrary provider strings. Keep existing protected verification log access.

Use a fake clock and abortable sleep in production-path tests, scripted Git/Codex process events, and native verification fixtures. Assert fetch, check, session launch and repair counts. Exercise hung children, lingering writers, failed rollback and cancellation. Use sensitive sentinels to test logs and safe reason mapping. No live providers or real delays.

#### Contract wording for owner approval

Approve the workflow passage and the narrow ADR clarification before build. The ADR-022 addendum is still proposed and its current “no automatic paid retry” sentence could forbid this host relaunch. Do not start build until the owner approves the exception below. The adapter still never retries a paid turn on its own. Copy both passages verbatim; leave other concepts, ADRs and frozen specs unchanged.

**`context-human/concepts/workflow.md`, `build` is the closing implementation step:** Append:

> A failed host check can run once more. If setup for that rerun fails before the check starts, Autocatalyst can retry setup twice. If setup still fails, the run stops without running the check again or starting a repair for the setup failure.

**`context-human/adrs/adr-022-addendum-codex-app-server-transport.md`, Decision:** Replace the **Process lifecycle** bullet with:

> - **Process lifecycle:** The adapter owns subprocess spawn and teardown behind `launchCodexSession`. Cancellation, timeout, abnormal exit and protocol failure end the session with safe diagnostics. The adapter does not automatically retry paid work. After a submitted spec or repair turn loses its transport, the orchestrator may start a fresh session within the existing two-relaunch limit. It must first prove that the old process stopped and that any uncommitted edits were safely rolled back. Cancellation, timeout, authentication, configuration and protocol failures do not qualify for this relaunch.

## Task list

*(Added by task decomposition stage)*

- [ ] **Story: Continue after a target-fetch outage**
  - [ ] **Task: Retry only integration fetches**
    - **Description**: Report safe leased-fetch outcomes, clean up before backoff, and apply the bounded retry at the integration-step caller.
    - **Acceptance criteria**:
      - [ ] A transient fetch failure then success continues the same step with existing SHA and merge guards. Missing ref and refused access cause one fetch only; unknown failures allow at most two extra calls attributable to them.
      - [ ] An always-unavailable target reaches the roughly 15-minute limit, starts no fetch at or after expiry, and logs its safe cause. Cancel during the delay starts no further fetch. No temporary ref or integration lease survives into the delay.
    - **Dependencies**: None
- [ ] **Story: Preserve the one host check rerun**
  - [ ] **Task: Retry only attempt-2 setup**
    - **Description**: Add two fresh-scratch setup tries and allowlist the blocked reason in public failure sanitization and build-pause diagnostics.
    - **Acceptance criteria**:
      - [ ] Setup failure then success starts one rerun check. Three failed setups leave the check `not_run`, surface `verification_rerun_setup_failed` without a generic fallback, and create no repair handoff or admission.
      - [ ] Cancel during backoff launches nothing else. Timeout and unsafe cleanup do not retry. Initial-attempt and CI rules are unchanged.
    - **Dependencies**: None
- [ ] **Story: Relaunch a lost Codex session safely**
  - [ ] **Task: Classify Codex loss and prove shutdown**
    - **Description**: Separate post-submit loss from turn and request failures, and prove writer drain before returning retryable loss evidence.
    - **Acceptance criteria**:
      - [ ] Fixtures distinguish mid-turn closure, failed turn, refused request, missing or unsupported binary, sign-in and cancellation. Safe exit or signal evidence survives mapping without leaking sentinels.
      - [ ] A still-running process or writer cannot produce retryable loss evidence.
    - **Dependencies**: None
  - [ ] **Task: Relaunch spec and repair roles within existing limits**
    - **Description**: Use the existing counters, fresh results and rollback guards. Save the `session_lost` kind and `codex_session_lost` reason in validated repair evidence.
    - **Acceptance criteria**:
      - [ ] A submitted spec turn and a repair turn lost after tool use both recover on the same role and round. A failed rollback or uncleared writer yields no relaunch. Cancel during either backoff prevents the next launch.
      - [ ] A loss on every launch produces three launches total, and each lost repair launch appears in Activity with `codex_session_lost`. No extra repair ordinal or CI admission is charged. Build and other model steps do not gain the retry.
    - **Dependencies**: Task: Classify Codex loss and prove shutdown
  - [ ] **Task: Preserve last-check and Resume behavior after Codex loss**
    - **Description**: Keep `repair_session_retries_exhausted` and its safe cause. Use the existing last-candidate check and narrowly preserve `operator_resume` for clean Codex-loss Resume.
    - **Acceptance criteria**:
      - [ ] Exhaust a later round after an earlier host commit. Clean rollback preserves the exact earlier candidate, schedules the existing session last check, and retains the `codex_session_lost` cause. A required review is not bypassed. Without an eligible candidate, the repair stops directly with the same exhaustion reason and cause.
      - [ ] After either a direct clean stop or a session last-check stop without a new code failure, Resume uses the same ordinal and returns through pre-edit integration to repair, even when an earlier edit converged. An eligible code failure after resuming ordinary attempt 1 of 3 can admit attempt 2 without increasing the cap; a previously operator-directed attempt keeps its restriction.
    - **Dependencies**: Task: Relaunch spec and repair roles within existing limits
  - [ ] **Task: Verify the scoped change and copy approved wording**
    - **Description**: Run focused production-path tests, copy the owner-approved workflow and ADR passages, and update durable agent navigation notes.
    - **Acceptance criteria**:
      - [ ] The three retry paths are covered with injected time and no live delays. No new schema, UI, endpoint, setting or legacy repair change is present.
      - [ ] The approved passages appear verbatim in their named files. Existing CI and #284 behavior is unchanged.
    - **Dependencies**: Task: Retry only integration fetches; Task: Retry only attempt-2 setup; Task: Preserve last-check and Resume behavior after Codex loss
