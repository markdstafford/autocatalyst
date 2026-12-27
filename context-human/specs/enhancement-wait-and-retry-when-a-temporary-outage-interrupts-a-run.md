---
created: 2026-12-26
last_updated: 2026-12-27
status: approved
issue: 285
specced_by: autocatalyst
---
# Enhancement: Retry three short outages that have ended runs

## Parent feature

[Merge the target branch and verify before human review](feature-merge-the-target-branch-and-verify-before-human-review.md) integrates a candidate and checks it before review. This enhancement extends [host verification confirmation](enhancement-host-verification-confirmation.md) and [repair session retries](enhancement-repair-session-retries-and-candidate-verification.md). It also uses the existing session retry path for reviewed spec authoring.

## What

Retry an unavailable target fetch during integration for up to about 15 minutes. If setup fails before a native verification rerun starts its check, try setup twice more without running an extra check. If a Codex spec or repair session fails during startup or during its turn, relaunch that role and round under the existing limit unless the failure is known not to benefit from retry or a relaunch cannot be made safe. Each wait stays inside the current step and can be canceled.

## Why

An unreachable target branch, a failed installation before a check, and a lost model session have each stopped runs that could have continued. Retrying only the affected work avoids treating an outage as a code defect or spending another repair attempt.

## User stories

- An operator can let integration recover from a short target-fetch outage without retrying a missing branch or refused access.
- An operator can have a failed check rerun once even if its first setup fails, and see a setup-specific stop if setup never succeeds.
- An operator can let a Codex spec or repair session restart safely after a startup or turn failure and see where and why it failed if relaunches do not help.

**Scope.** No persisted wait, scheduler, restart recovery for waits, sign-in pause, API or UI surface, setting, table, or column. Other Git and GitHub reads, push and PR confirmation, legacy PR repair, CI reruns (#282), the #284 pause, and operator Resume stay unchanged. No project changes are required (ADR-035). Disconnected-time accounting is out of scope; existing command and full session limits stay unchanged.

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

The run list and detail keep the current step and status. Do not add a waiting badge, countdown, filter, or action. Existing verification evidence shows the first failed check, the latest attempt-2 setup result, and the attempt-2 check as **not run** if setup never succeeds. Repair Activity shows each lost launch and its safe reason. The existing failure surface and structured logs distinguish target unavailability, rerun setup failure, and Codex session loss. Cancel uses the existing action.

## Technical changes

### Affected files

*(Populated during tech specs stage — list files that will change and why)*

- `apps/control-plane/src/publication-git.ts`, `packages/core/src/pr-publication.ts`, and `packages/core/src/orchestrator.ts` — return a safe cause for a failed integration fetch and retry only in the integration-step path.
- `apps/control-plane/src/native-verification.ts`, `packages/core/src/build-pause-verification.ts`, and `packages/execution/src/failure-reasons.ts` — retry only native attempt-2 setup. Allowlist `verification_rerun_setup_failed` in both the public failure reasons and the build-pause executor reasons.
- `packages/codex-agent-adapter/src/{codex-app-server,codex-agent-adapter}.ts`, `packages/core/src/{execution-run-unit-of-work,convergence-engine}.ts`, and `packages/execution/src/failure-reasons.ts` — classify startup and turn failures without masking startup loss as a sandbox refusal, prove process stop, use existing relaunch limits, and allowlist `codex_session_lost`. Use the existing reviewed-conversation preparation and settlement path for a fresh spec relaunch; change its wiring only where needed to prove release or select a fresh turn.
- `packages/core/src/{reviewed-role-dispatcher,repair-lane}.ts` — add `session_lost` to the shared repair failure type and strict saved evidence schema. Use the existing repair Activity projection. No repair repository change.

### Changes

*(Added by tech specs stage — frame as delta on the parent feature's tech spec)*

#### Current behavior and constraints

Checked at `6110516`. The leased Git path drops stderr, and `integrate` usually returns `target_unverified` when fetch fails without a live process hold. The orchestrator stops ordinary integration as `verification_target_unavailable`; exact-candidate integration has its own refusal. `readTarget` and `readSource` also conflate errors with absence, but neither changes here. Native verification reserves attempt 2 before setup and can currently return `failed` for that setup failure, which can feed repair.

Codex collapses several startup failures, closure, non-completed turns and refused requests into `process_launch_failed`. For a project that opts into sandbox network access or local binding, the app-server also substitutes `AgentSandboxPolicyUnsupportedError` for errors opening the connection and for most errors before submission. This can report a transport loss as a sandbox refusal. In the reported spec incident, failure came 18.1 seconds after launch configuration without `skills_delivered`. The adapter emits that event only after `turn/start` succeeds; the trace does not prove exactly which startup request failed or whether it reached the subprocess. The owner reports a 1.8-second median and 12.3-second maximum for startup across 767 successful launches. In the repair incident, failure came 14.5 seconds after skills delivery, after five tool calls and two model requests; the trace cannot distinguish closure from a failed turn. Cover both paths rather than assuming either diagnosis.

Reviewed spec capture forces a read-only sandbox. The execution unit of work already retries transient provider failures in memory. The repair convergence path owns its own two relaunches, with a launch guard and rollback. Production disables legacy admission; do not change `pr-repair-worker.ts`, `pr-ci-repair.ts` or `pr-ci-repair-repository.ts`.

Use abortable in-step delays with injected monotonic time and sleep for tests. Keep the dispatch slot throughout; retries never requeue for a slot. Release the integration lease during fetch backoff. Native setup backoff may hold its verification lease and place, and repair backoff retains the existing writer reservation. Do not persist timers or retry budgets. A process restart follows existing interruption and recovery behavior and does not resume these waits.

#### Target fetch during integration

1. Retry only the remote fetch inside `integrate` when called from `implementation.integrate_before_build`, `implementation.integrate`, or `pr.integrate`, including repair placements of those steps. Use a small loop at the orchestrator's `slot.integrate` call, with a typed fetch cause returned only for failure before target pinning or merge. Other callers do not opt in. Do not retry a local pinned-target check, failure to resolve an already fetched ref, candidate failure, merge, conflict, or publication read.
2. Inspect bounded C-locale diagnostics in memory at the leased fetch boundary. Map explicit missing ref to `target_missing`; authentication or permission refusal, including HTTP 401/403 and inaccessible repository, to `access_refused`. Stop immediately on either, or on trust or local configuration failure. Retry known DNS failures (`dns_unavailable`), reset/refusal (`connection_unavailable`), timeout (`fetch_timeout`), and HTTP 408/429/500/502/503/504 (`remote_unavailable`). A cleanly exited remote fetch with an unrecognized nonzero result gets `fetch_unknown`, with at most two additional calls attributable to unknown failures across the integration. This tolerates unmapped transport messages without keeping a misconfigured run busy for 15 minutes. Cancellation, output overflow and unproved process or workspace state are not unknown transient failures.
3. Delay 5, 10, 20, 40, 80, then 120 seconds after successive failed calls; keep 120 seconds for later delays. Use a 15-minute monotonic admission window from the first fetch start, including time spent fetching and waiting. If the next delay reaches the deadline, stop at the deadline without fetching. Do not start a fetch at or after the deadline, including after lease acquisition and preflight. An admitted command keeps its existing timeout and bounded cleanup, so settlement can extend slightly beyond the window. There is no separate six-try cap for known outages.
4. Before sleeping, prove the fetch group stopped, delete the temporary ref under the integration lease, then release the lease. If cleanup or release cannot be proved, use the existing workspace hold path. If the caller did not supply a source SHA, retain the original verified SHA from the failed integration call. After sleeping, check cancellation and occurrence ownership, then use normal integration admission and verify that same source. Apply existing target pin, exact-candidate and merge checks unchanged. Never repeat a successful pin or merge. Exhaustion retains the caller's target-unavailable or exact-candidate refusal and records the last safe fetch cause and number of tries. A fetch outage supplies no repair handoff.

#### Native rerun setup

Keep the existing attempt-2 reservation after a qualifying first check failure. If attempt-2 setup exits normally nonzero, retry only once process stop, unchanged tracked state, log persistence and scratch cleanup are proved. Do not infer why a project command failed. Wait 30 seconds after the first setup failure and 120 seconds after the next. Recheck cancellation, executor authorization and custody before each launch. Each try gets a fresh checkout of the same candidate and fresh HOME, temp and cache directories, under the existing lease and place. After setup passes, run the attempt-2 check once in that checkout. Do not run attempt 1 again or recreate the reservation.

Keep the existing `(commandIndex, attempt, phase)` rows. Update the one setup row with the current or latest completed try and its protected log reference. Record a safe retry ordinal in logs, not extra phase rows. Leave the check `not_run` until the normal check launch. If all three setups fail, return `blocked` with `verification_rerun_setup_failed`, a failed setup row and a `not_run` check. Preserve the exact reason through public failure sanitization and the build-pause diagnostics allowlist. Never turn that setup result into `verification_failed` or a repair handoff. Timeout, cancellation, abnormal exit, output limits and custody failures do not retry; retain existing timeout, cancellation and technical hold handling. Initial setup and ordinary check outcomes are unchanged.

#### Codex startup and turn failures

For reviewed `spec.author` and repair only, default to retrying Codex startup and turn failures that currently become `process_launch_failed` or are masked by the sandbox opt-in error described below, unless positive evidence identifies a non-retryable cause. Cover launch, initialize, account, thread, submit and active turn. This includes an unexplained startup RPC refusal, an unanswered startup request, unexpected transport closure, and an owned `turn/completed` with status `failed`, even without a recognized error kind. A refused account RPC without an auth diagnosis is not the same as a confirmed sign-in problem. Do not treat another thread's event or a completed, accepted result as a failed launch. Do not globally make the generic failure code retryable.

- **Unanswered startup:** For these two dispatch paths, bound app-server startup from launch or activation of a retained client through a valid `turn/start` acknowledgment at 30 seconds. This covers initialize, account, thread and submission requests. A startup deadline is retryable only if it fires before the existing full session deadline. Do not extend or reset the full timer when startup succeeds. If cancellation or the full timer fires first, or at the same time, it takes precedence. The existing binary version probe keeps its own limit. A missing executable or an affirmative version mismatch is permanent; an unexplained probe failure is not an affirmative mismatch.
- **Sandbox opt-in:** Remove the blanket replacement of errors at app-server open and before turn submission. Use a permanent sandbox or configuration reason only for a positive finding: local runtime or policy validation fails, a returned configuration or granted permission fails the requested-policy checks, or the pinned protocol explicitly refuses that configuration or sandbox. An unanswered `configRequirements/read` or `config/read` is not a positive finding. An unexplained RPC refusal is not one either, even if the request carried sandbox settings. Failed open, unanswered requests and broken transport keep their actual startup stage and kind, and stay eligible for the same bounded relaunch as without the opt-in. Keep typed authentication, conversation-resume and cancellation outcomes distinct. Reapply the same requested sandbox and run all existing policy checks on each launch; never retry with weaker permissions or treat missing policy evidence as acceptance.
- **Do not relaunch:** Stop on missing or unsupported executable, known sign-in or account failure, positively identified configuration or sandbox refusal, cancellation, full session timeout, or an explicit permanent turn error. Decode permanent errors from Codex CLI 0.171.0's generated protocol, using the owned turn's `error.codexErrorInfo`, not message text. Use pinned fixtures for permanent variants such as `usageLimitExceeded`, `contextWindowExceeded`, `unauthorized`, `badRequest` and any exact sandbox or policy-denial variant the pinned protocol defines. Confirm wire names and shapes from those bindings rather than inferring from executable strings. A missing or unknown error kind on a failed turn remains eligible. The two-relaunch cap bounds the cost of retrying an unknown.
- **Safe signal:** Record a stage from `launch`, `initialize`, `account`, `thread`, `submit`, or `active_turn` and a kind from `spawn_failed`, `startup_no_reply`, `request_refused`, `transport_closed`, `transport_error`, `turn_failed`, `invalid_protocol`, `runtime_missing`, `unsupported_version`, `auth_refused`, `configuration_refused`, `sandbox_refused`, `permanent_turn_error`, `session_timeout`, `canceled`, `stop_unproved`, or `unknown`. Use `codex_session_lost` for eligible startup and turn failures. Keep specific terminal reasons for known exclusions. Preserve the first specific failure if a close follows it, and keep typed evidence through adapter mapping and the pre-terminal wrapper.
- **Prove stop before relaunch:** EOF, an unanswered request and sending a kill signal do not prove stop. A reported failed turn is not proof that the app-server exited. Close the failed resource. For retained launches require the supervised writer to finish and release its fence; for fresh launches require confirmed exit and writer drain. Where there is no supervisor, use a dedicated process group on supported hosts and require it to be gone within bounded shutdown. If stop cannot be proved, report `stop_unproved` and take the existing hold or stop path. In repair, use the existing rollback and launch guard; do not relaunch if the workspace or absence of external side effects cannot be established under existing host and sandbox restrictions.

**Spec.** Relaunch the same role and round in the reviewed read-only sandbox. Use the existing in-memory counter: wait 5 seconds before the first relaunch and 30 seconds after it fails before the second. Settle the failed dispatch, discard the old conversation resource and use a fresh session with the existing transport-retry result-file suffix. Reuse host-owned inputs and accepted feedback, not partial output. An unanswered `turn/start` may have been submitted; do not label it a proved no-submit fallback. Any eligible fallback shares the same cap. Recheck ownership and cancellation before launch. If the last launch is lost, stop as `codex_session_lost`.

**Repair.** Return a drained eligible failure as `RepairSessionFailure` with `kind: 'session_lost'` and `reason: 'codex_session_lost'`. Store those values in existing session-failure evidence with role, round and retry ordinal. Extend `repairSessionFailureEvidenceSchema` so the existing Activity projection retains the records; keep stage and detailed kind in structured logs. Use the convergence engine's existing two relaunches per role and round, with the same 5- and 30-second delays. Do not also retry in the unit of work. Finish rollback before sleeping and re-run the launch guard afterward. Preserve host-committed rounds and unresolved review obligations. If relaunches run out, use the existing `repair_session_retries_exhausted` path with `codex_session_lost` as its last cause, including existing last-candidate handling when applicable. Do not change Resume routing, `operator_resume`, refund rules or the stored ordinal. The outage and relaunches do not admit another code attempt; the existing operator Resume policy may still restrict later automatic attempts. Build and other model steps do not gain this retry; Claude behavior is unchanged.

#### Diagnostics and tests

Use existing structured logs with run/step correlation, safe operation or stage/kind, retry count and delay, bounded numeric exit code when observed, and an allowlisted signal or turn-status category. Map unrecognized values to `unknown`. Do not log stderr, raw RPC errors or output, paths, URLs, account names, credentials, or arbitrary provider strings. Keep existing protected verification log access.

Use a fake clock and abortable sleep in production-path tests, scripted Git/Codex process events, pinned protocol fixtures, and native verification fixtures. Assert fetch, check, session launch and repair counts. Exercise hung children, lingering writers, failed rollback and cancellation. Use sensitive sentinels to test logs and safe reason mapping. No live providers or real delays.

#### Contract wording for owner approval

The owner approved both passages below on 2026-12-26. The existing no-automatic-paid-retry rule remains on the adapter; the appended text describes the host's separate authority. Copy both passages verbatim; leave other concepts, ADRs and frozen specs unchanged.

**`context-human/concepts/workflow.md`, `build` is the closing implementation step:** Append:

> When a host check fails, Autocatalyst can run it once more. If setup for that rerun fails, Autocatalyst tries setup up to two more times. If setup still fails, the run stops and reports the setup failure. It doesn't rerun the check or start a repair.

**`context-human/adrs/adr-022-addendum-codex-app-server-transport.md`, Decision:** Leave the existing **Process lifecycle** bullet intact. Append this text to that bullet:

> Autocatalyst, not the adapter, can start a new session, up to its existing relaunch limit. It first confirms that the old process has stopped and rolls back any uncommitted edits.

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
- [ ] **Story: Relaunch a failed Codex session safely**
  - [ ] **Task: Classify startup and turn failures and prove shutdown**
    - **Description**: Carry safe stages and causes through the app-server and adapter. Bound unanswered startup, remove blanket sandbox error substitution, and distinguish retryable loss from explicit permanent failures using pinned protocol fixtures.
    - **Acceptance criteria**:
      - [ ] An unanswered initialize request hits the startup-only bound, and an unexplained refusal during account or thread setup maps to `codex_session_lost`. Mid-turn closure and an owned `failed` turn with an unknown cause also qualify after drain.
      - [ ] With sandbox opt-in enabled, a failed open or initialize preserves its startup cause, and loss during a sandbox configuration read does not become a sandbox refusal. An explicit incompatible configuration or refused permission keeps its permanent reason.
      - [ ] At least one pinned permanent turn error, missing executable, version mismatch, sign-in failure and configuration or sandbox refusal do not qualify. Cancellation and the full session deadline take precedence over startup retry. An uncleared process cannot produce retryable evidence.
      - [ ] Safe stage, kind and numeric exit or allowlisted signal evidence survive error mapping without leaking diagnostic sentinels.
    - **Dependencies**: None
  - [ ] **Task: Relaunch spec and repair roles within existing limits**
    - **Description**: Use existing counters with 5- and 30-second delays, fresh results and rollback guards. Save `session_lost` and `codex_session_lost` in validated repair evidence.
    - **Acceptance criteria**:
      - [ ] Initialize failure, account or thread failure, mid-turn process closure, and a turn reported as `failed` each have a fixture followed by success in the same role and round. A repair with tool calls proves rollback before the next launch. Failed rollback and an uncleared writer permit no relaunch.
      - [ ] In a repair with sandbox network access or local binding opted in, a startup loss logs its true stage and kind and relaunches with the same sandbox policy. With the same opt-in, a proved sandbox refusal stops without a second launch or a weaker-policy fallback.
      - [ ] Repeated loss produces three launches total. Each lost repair launch appears in Activity; exhaustion keeps `repair_session_retries_exhausted` and the last safe cause, without another repair ordinal or CI admission. Existing last-candidate and Resume behavior is unchanged.
      - [ ] Cancel during either delay prevents the next launch. Build and other model steps do not gain the retry.
    - **Dependencies**: Task: Classify startup and turn failures and prove shutdown
  - [ ] **Task: Verify the scoped change and copy approved wording**
    - **Description**: Run focused production-path tests, copy the owner-approved workflow and ADR additions, and update durable agent navigation notes.
    - **Acceptance criteria**:
      - [ ] The three retry paths are covered with injected time and no live delays. No new schema, UI, endpoint, setting, repair repository or legacy repair change is present.
      - [ ] Both approved passages appear verbatim in their named files, with the original ADR bullet intact. Existing CI and #284 behavior is unchanged.
    - **Dependencies**: Task: Retry only integration fetches; Task: Retry only attempt-2 setup; Task: Relaunch spec and repair roles within existing limits
