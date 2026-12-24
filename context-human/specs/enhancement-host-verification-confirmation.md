---
created: 2026-12-24
last_updated: 2026-12-24
status: complete
issue: 277
specced_by: autocatalyst
---
# Enhancement: Confirm host verification failures before repair

## Parent feature

[Merge the target branch and verify before human review](feature-merge-the-target-branch-and-verify-before-human-review.md) runs declared commands on the integrated candidate before review or publication. This enhancement changes native execution in that feature and its use by the [repair workflow](feature-repair-workflow.md) and [build guidance pauses](enhancement-builder-loopback-and-pause-verification.md).

## What

Each Autocatalyst project limits how many of its native verifications run at once on a machine. The default is one. Runs at the limit wait without using a dispatch slot or starting a command timer. Rerun each eligible failed check command once on the same commit, and keep the output of both attempts. Any setup or check timeout stops verification, preserves the output collected so far, and starts no AI repair. At a stopped verification gate, **Resume** can verify again without an AI edit, subject to the usual integration and workspace checks.

## Why

Across 19 runs in the issue sample, host load caused six failed passes, five of which timed out. Five further passes failed on flaky tests. Seven runs made no repair edits after load or flaky failures but spent about 85 million input tokens and 2.4 hours trying. The goal is to avoid those repairs while keeping the first failure visible and leaving codebases unchanged for Autocatalyst, as required by [ADR-035](../adrs/adr-035-codebases-do-not-know-about-autocatalyst.md).

## User stories

- A project operator can set its native verification limit without changing the codebase or other projects' capacity.
- A run operator can see which runs in the project are verifying and cancel a wait without stopping them.
- A reviewer can see both attempts at a failed command, even if the second passed.
- A run operator can inspect a timeout's partial output and verify again without asking a model to edit the candidate.
- A host operator can identify a place that needs inspection and clear it only after proving the prior verification stopped.

## Design changes

*(Added by design specs stage — delta on the parent feature's design spec.)*

```mermaid
flowchart TD
    A[Open run Activity] --> B{Native verification}
    B -->|Project at limit| C[Waiting to verify: show visible holders and any inspection notice]
    C -->|Place available and custody proved| D[Run the recorded candidate]
    B -->|Place available| D
    D -->|Eligible check exits nonzero| E[Rerun the same check once]
    E -->|Passes| F[Continue; retain both attempts]
    E -->|Fails again| G[Show both results; existing repair policy applies]
    D -->|A phase times out| H[Timed out: keep partial output; no repair]
    E -->|A phase times out| H
    H -->|Verification gate| I[Resume without an AI edit]
    H -->|Build pause| J[Show result with the pending question]
```

- **Waiting to verify:** Show when the wait began and link to the holding runs the viewer can open. If none are visible, still show that the project has no available place. Show when someone needs to inspect the machine and link to the host procedure. Keep **Cancel run** available.
- **Command evidence:** Show attempt numbers and separate output links for each phase and attempt. Mark a phase interrupted by service stop **Interrupted**, and a timeout **Timed out**. Show **Passed after rerun** only on a successful original occurrence with a check that passed on a later attempt. A reused pass keeps its existing label and link to the original evidence. Log expiry does not remove the summary or available tail.
- **Timeout and Resume:** Keep the timed-out phase and its partial output visible, including both attempts if the second timed out. At a gate, explain how to use **Resume** without an edit and show the candidate that is actually verified. A build pause attaches the result to its guidance question. If the timeout recurs, inspect the output and address the host or codebase problem through an existing authorized path rather than repeatedly resuming or bypassing verification.

## Technical changes

### Affected files

*(Populated during tech specs stage.)*

- `packages/api-contract/src/project.ts`, `packages/core/src/{project,domain-repositories,routes}.ts`, and `packages/persistence/src/{schema,domain-repositories}.ts` with a Drizzle migration — store and validate the limit and expose it through existing project routes.
- `apps/control-plane/src/{server,verification-deployment,native-verification,verification-host-files,verification-lease,publication-git}.ts` — wire project-place admission and process custody to the native executor while keeping checkout and publication guards. Add the place implementation alongside `verification-lease.ts`.
- `packages/core/src/{orchestrator,run-verification,build-pause-verification,run-recovery,control-plane-service,repair-prompt-evidence}.ts` and `packages/persistence/src/repair-lane-repository.ts` — park and restore occurrences, settle verification, match attempt evidence and Resume without an edit.
- `packages/api-contract/src/{verification-activity,convergence,openapi}.ts`, `packages/sdk/src/client.ts`, and `apps/web/src/runs/` — expose waiting and attempt evidence, select logs and render results.
- `context-agent/wiki/{project-verification,code-map}.md` and `context-agent/decisions/` — document host operation and durable implementation decisions. Copy the approved wording below into the five listed concept files. Leave ADR-035, its index row and rule 7 in `AGENTS.md` unchanged.

### Changes

*(Added by tech specs stage — delta on the parent feature's tech spec.)*

#### Baseline and scope

Confirmed against `6ba2866` and the authoring checkout. `native-verification.ts` takes `autocatalyst-verification-active` in the run's Git admin directory; a held lease returns `blocked` with a hold, without waiting. `publication-git.ts` uses the same lease to detect checkout use. `verification-lease.ts` retains a live owner or group, an unreadable record, or an inspection-required record. Native owners lack a start token; the VM launcher records one. A native command group can outlive a service crash and its in-process timer. `runPhase` streams output, keeps the tail and records `termination: timeout`; today a cleaned-up timeout is treated as a failure eligible for a handoff.

`verifyBuildPause` settles an executing journal found on restart as `verification_interrupted`. `server.ts` defaults to two dispatch slots and the dispatcher holds a slot across the dispatched call. `safePhases` and the log reader currently identify a row by command index and phase only. Ordinary verification uses the recorded integration and candidate; publication already handles target movement through its own refresh path. Exact-reviewed candidates and repair last-checks retain their stronger pins.

Apply this enhancement to native `implementation.verify`, `pr.verify`, their repair and last-candidate placements, and native build-pause diagnostics. Skips, reused evidence, integration without native execution, VM verification and hosted CI checks do not take a place. Keep VM qualification, publication refresh, CI repairs and repair limits unchanged. Out of scope: a limit shared between projects, an AI assessment of a pass that needed a rerun (#280), asking a person before stopping long work (#279), setup optimization, exclusive checkout writers (#270), a general queue or scheduler, and an outside lock interface. This design uses the existing dispatcher and needs no new scheduler, priorities, worker pool or waiter ordering.

#### Project setting and admission

Expose `nativeVerificationConcurrency`, an integer from **1 through 20**, default **1**, on the existing Project resource. An authorized project editor sets it with `PATCH /v1/projects/{id}` (for example `{"nativeVerificationConcurrency":4}`); omission preserves the value. Accept it optionally on create and return the effective value on create, read, list and update. Reject null, strings, fractions and out-of-range values with the existing 400 validation response. Keep current project and tenant authorization and do not change native execution opt-in. The setting belongs to the Autocatalyst project, not its verification declaration, the workflow snapshot or the codebase.

Add one `projects.native_verification_concurrency` SQLite integer column, `NOT NULL DEFAULT 1`, with a check for integer values from 1 to 20. Existing rows read as 1. Update the Drizzle schema, repository mapping, project service and strict request and response schemas with the same range. The Project row already owns live native execution settings, but there is no existing general settings field for this scalar; do not change the format or digest of the verification declaration, add a settings table, or add a place counter. Use existing Project endpoint authorization, conflict and error handling; no new route. The dispatcher's independent limit still applies to all dispatched work. To use a higher project limit, an operator may also need a higher `--run-concurrency`.

On Linux and macOS, use `<account home>/.autocatalyst-native-verification/<project ID>/<place number>/`. Get the effective account's home and UID from Node `os.userInfo()`, not `HOME`, configuration or a working directory. Use the server-resolved canonical project ID, validate it as `proj_` followed by a UUID before constructing a path, and use canonical decimal place numbers 1–20. Create missing directories as the service account with mode `0700`; verify the home path and lease directories are local, private where service-owned, and not symlink substitutions. Do not replace an invalid path automatically. No administrator setup is needed. Before the first upgraded start, stop older native-capable services and prove their verification processes, including orphans, have stopped. Do not run older and newer native executors together. Validate the root at startup and admission. An unavailable or unsafe root blocks native launch with `verification_host_lock_unavailable` while leaving unrelated work and VM verification available. An unreadable owner record in a valid place is an inspection hold for that place.

Services on the same machine coordinating one project must use its same stored project ID, OS account, local home and host process namespace. Separate databases have different project IDs and do not coordinate. Different service accounts and machines do not coordinate. Projects do not wait for each other's places. Two heavy projects can overlap and slow each other down; that is accepted.

Read the live limit on each admission, including wakeups. Try usable place numbers in ascending order, using the filesystem claim below. Reducing the limit does not revoke a grant or move an owner. Places above the new limit are no longer eligible for new claims; occupied ones still count until released or cleared. If occupancy is already at or above the new limit, no new verification starts. For example, lowering from four to two while only place 4 is occupied allows one new claim, in place 1 or 2. An inspection hold consumes one place until safely cleared; it affects no other project.

To make a limit update and next admission agree across service processes, use a short existing SQLite write transaction for the live project read, the bounded scan of `active` paths across all 20 place numbers, and the exclusive `mkdir` claim. That claim, against the limit read in the transaction, is the admission point. Count entries only from this scan; do not maintain a counter or semaphore. Treat ambiguous paths as occupied. Reconcile stale records and probe processes outside the transaction; keep command work, record fsync, waits and teardown outside it. Where there is no eligible place, release the transaction immediately and park through the existing dispatcher. The transaction only orders the limit write and claim; the place record, not the transaction, owns execution. A claim without a published record consumes the place but cannot launch work. A crash there follows the unreadable-record procedure.

#### Place ownership, crash, and clearance

Each numbered place has its own `active` directory, owner record and retired generations. Use atomic Node `fs.mkdir` without `recursive` to acquire `active`; `EEXIST` grants nothing. The winner durably writes a bounded owner record using exclusive temporary files, atomic rename and fsync before granting work. Record project, run and occurrence IDs, fresh generation, owner PID and OS start identity, boot identity, the private checkout binding, and the released group's ID, leader start identity and boot-relative monotonic deadline when present. Use bounded no-follow reads. Only the owner updates the active record. Observers derive the orphan and overdue state from records and process probes, without rewriting a potentially replaced pathname.

On release or reclaim, move `active` to `retired-<observed-generation>` within that place, after proving stop and revalidating identity. Keep the destination nonempty until all services that might have observed it are stopped. An inode recheck alone is not enough: if one process retires generation G and acquires its successor while another is paused before rename, the second rename to `retired-G` fails because Linux and macOS do not replace a nonempty directory. A failed rename grants nothing; discard the observation and reread. Never retry with a different retirement name or delete `active` on that path. Use the same retirement protocol for normal release. Prune retired records only during service downtime after stale operations cannot resume. No native dependency or advisory-lock helper.

Take the project place before the run's Git-directory checkout lease. Preserve the checkout lease and publication guard. Use the existing gated-launch pattern for verifier subprocesses, including pack and checkout preparation: persist group identity and the deadline in the place and checkout records before granting execution. On a required write failure close the gate without starting the subprocess. Do not clear a group until its stop is proved, or release a place before verifier work has drained and the checkout lease disposition is known. If scratch deletion fails but process stop and checkout release are proved, block the run without holding the place. Use start identities for new native checkout records and handle legacy records conservatively, without changing VM and integration lease behavior.

Do not wait for a place with a checkout or integration lease held. If checkout or integration custody prevents launch, release the place and return the existing local result rather than waiting with the place. Integration and publication do not take project places. This creates no cycle and grants no checkout write authority; a future #270 writer must not wait for a place while holding its own writer lease. Native commands remain trusted and must not daemonize or detach workers. Any indication of escaped workers requires proof of their stop before reuse.

| Place state | Admission and clearance |
| --- | --- |
| Owner and group proved gone; no inspection flag | Retire the recorded generation and make the place eligible. A record with no released group is safe to reclaim from a proved dead owner because every launch requires a recorded grant. An ordinary record from a proved previous boot can also be retired. |
| Owner dead; group still present before deadline | Hold the place and poll for proven exit. The recorded deadline survives restart. |
| Orphan still present at deadline, overdue live holder, or group identity or absence unproved | Hold the place and show inspection instructions. The deadline and normal termination grace are not permission to launch. Do not signal from a stale numeric PID or group ID. |
| Owner PID reused | A different start or boot identity is not the owner. Retire only if group stop is proved and no inspection flag is set. Unknown identity is not proof of death. |
| `inspectionRequired`, unreadable record, or ambiguous cleanup | Hold that place for inspection across restart. An owner record that is not yet published grants nothing to a second service. Other places and projects retain their own eligibility. |

**Operator clearance:** Identify the project and numbered place in host diagnostics. Stop all native-capable services that can use that place. Inspect the place record, matching checkout lease and service logs. Verify identity before signaling and prove the prior verifier processes stopped, including any escaped workers. If inspection cannot establish stop, use a confirmed reboot with native execution kept off until inspection. Confirm the checkout is idle and clean at the expected commit before clearing a checkout hold; otherwise leave that checkout held. Only then archive the inspected `active` directory with services stopped. Do not remove another place or the project directory. Preserve output and evidence. On restart, open waiters return to admission; stopped gates require Resume. There is no remote force-unlock or release based only on elapsed time.

#### Waiting, cancellation, and restart

```mermaid
sequenceDiagram
    participant D as Existing dispatcher
    participant S as RunStep checkpoint
    participant P as Project places
    participant V as Native verifier
    D->>P: Try current project limit and lowest eligible place
    alt No eligible place
        D->>S: Save waiting intent and holder state
        Note over D,S: Return slot; probe outside dispatcher
    else Place granted
        D->>D: Recheck recorded candidate, custody and authority
        D->>S: Save executing intent
        D->>V: Acquire checkout lease and verify
        V->>S: Save attempt evidence and rerun reservations
        V->>P: Release after process and checkout cleanup
        D->>S: Settle the occurrence
    end
```

Keep waiting and executing intents and per-command rerun reservations in existing RunStep checkpoint JSON, including the build-pause journal. Bind them to the project, occurrence, candidate, declaration, executor and applicable integration, approval and repair pins. On contention record waiting and return the slot without advancing the workflow. A service-local one-second probe outside dispatch updates holder evidence and readmits eligible still-open waiters through the existing dispatcher. It reserves no place or slot. The first eligible contender to win a claim goes next; there is no FIFO. Command budgets start at launch, not when the run begins waiting.

After the wait, recheck the open occurrence, clean checkout at the recorded candidate, integration receipt, project binding, live authorization and executor. Recheck applicable custody before launch, rerun and settlement. Ordinary implementation and PR admission add no live-tip lookup. The existing publication path handles later refresh. Park before a non-replayable execution claim, or relinquish only an unstarted temporary claim under the occurrence guard; hold no writer or workspace lease while parked. Keep the build-pause convergence checkpoint and question.

Cancel via the existing run action; invalidate the wakeup and leave other runs' places alone. If cancellation races admission, launch nothing or use the existing abort and drain. Shut down probes without erasing wait intents. On startup, restore still-open waits on the same occurrence, without replaying an agent turn. Settle an executing native intent as `blocked` with `verification_interrupted`, retaining reservations and evidence without a repair handoff. This includes interruption after a rerun was reserved and before it launched, or after a phase exited but before guarded settlement. Never replay a started phase or resume an interrupted verification in place. Reconcile place custody independently of RunStep state.

#### Rerun choice and cost

Choose the **whole failed check command**. In the 15 measured non-timeout passes, repeating the failed command would add about **60 minutes** across six one-off failures (6 × 10 minutes) and **126 minutes** across nine real failures (9 × 14 minutes), or about **186 minutes** of check time before checkout and setup. The sample does not measure later failures exposed by a passing rerun.

A targeted retry through an extra command supplied for Autocatalyst is out of scope under [ADR-035](../adrs/adr-035-codebases-do-not-know-about-autocatalyst.md).

Rerun the same declared check even when no setup is declared. Use a fresh disposable checkout of the same commit and fresh home, temp and cache directories. Reuse the host-created object pack, not the first attempt's checkout or generated files. Repeat that entry's setup if declared. If the rerun passes, continue with the next entry. Hold both leases throughout. Each check can run at most twice per occurrence with its own full time limit at each launch. The extra work is bounded by one fresh checkout, optional setup and check per declared entry.

#### Failure decisions and timeouts

Reserve one automatic rerun **per declared check command**, keyed by the command index in the pinned declaration. Save the initial failure and reservation before preparing attempt 2. A passing rerun does not consume a later command's allowance. Keep existing custody and safety checks, including tracked-state checks on termination; cancellation and unresolved cleanup still use the existing lifecycle and hold rules. For retry eligibility use the command's exit and time-limit result after these checks. Output is retained diagnostic evidence.

| Result | First attempt for this command | Rerun for this command |
| --- | --- | --- |
| Check exits normally with a nonzero code, with clean tracked state and proved custody and cleanup | Reserve and rerun this entry | Write one guarded repair handoff at a gate with both failed check results |
| Setup or check reaches its time limit | Stop as `verification_timeout`, keep partial output, no rerun or repair | Same stop; keep both results. The initial failure does not admit repair |
| Proven non-timeout setup failure, tracked mutation, output-cap stop or signal death not caused by timeout, cancellation or unproved cleanup | Keep the existing direct repair path at a gate if stop, custody and evidence are sound; do not rerun | Keep direct repair for the actual failed phase, including failed rerun setup. Include that command's first failure as context, not as confirmation of a second check |
| Unproved process stop, cleanup, log persistence, evidence or custody | Technical block; inspect where required. No rerun or repair. A log write error is not an output-cap stop | Same |
| Run canceled or service interrupted | Existing cancellation or guarded interruption; no repair | Same; no replay |
| Check passes | Continue | Keep both attempts and continue; a later eligible failure gets its own rerun |

Timeout never creates a repair handoff, even if the saved output contains a test failure or a separate finding. Preserve the timeout evidence and any required cleanup hold. A cleanup hold must be cleared before Resume. Native build-pause diagnostics use the same rules, attach their result to the pending question and never write a repair handoff.

#### Resume and target custody

Reuse **Resume** through `POST /v1/runs/{id}/recover` with the existing request (`mode: resume`; omitted mode uses policy defaults). For `verification_timeout`, `verification_interrupted`, or `verification_host_lock_unavailable` after correcting the path, use the authoritative stopped occurrence and its clean retained branch. Do not accept a client-selected SHA. Keep usual review, Docs, repair and publication guards. Open a fresh verification occurrence, bypass pass reuse for the recheck and give each command a fresh allowance.

- Ordinary implementation rechecks the recorded candidate with its matching integration receipt. A changed live tip alone does not invalidate the receipt. If the receipt no longer applies, retain existing branch-preserving integration recovery where permitted.
- Ordinary PR Resume keeps today's `pr.integrate` route and uses the retained run branch. If integration preserves the candidate, verify the same commit. If the target moved, existing guarded integration may produce a new candidate; record the actual target and SHA through existing Activity. This is not a same-commit result.
- An eligible stopped repair recheck keeps its ordinal, last-check and review context. Use existing guarded post-edit integration if required without an edit merely to recheck. If a pin forbids movement or branch, hold clearance or publication custody cannot be proved, return the existing applicable `409` refusal. Do not substitute an unauthorized candidate or Start over.

Resume itself starts no model and spends no additional repair attempt. A new eligible failure can subsequently invoke existing repair policy. Keep other recovery, including merge conflicts and CI repairs, unchanged.

#### Attempt records and API

- **Phase list:** Keep the existing `phases` list. Add optional positive safe integer `attempt`; missing means `1`. Keep each tuple `(commandIndex, stage phase, normalized attempt)` unique and order by command index, attempt, then setup before check. Increase the list bound from 40 to 80, fitting 20 commands with two phases and two attempts each. Do not put a maximum of 2 on the attempt number in the wire contract; the executor, not the format, enforces one rerun. A failed initial check and a passing rerun both remain in the list, unchanged by later settlement. Store no separate rerun list or pass classification. The private reservation remains in the checkpoint and is not an attempt-result projection. Validate each row against the pinned declaration and reject ambiguous duplicate tuples. Add `interrupted` to phase `status`; leave `termination` unchanged. On restart convert only unsettled running rows to `interrupted`, preserving their log keys and marking incomplete output partial. Keep completed and unstarted rows. Record phase intent and its log key before launch; finalize logs before using them to settle outcomes.
- **Effective result:** For each command, use its highest recorded attempt as a group. To pass, every required phase for that attempt must pass. A failed or interrupted attempt 2 setup cannot fall back to attempt 1's check. Missing required phases or inconsistent rows cannot certify a pass. Initial failures remain historical diagnostics when a later attempt passes. Keep existing `passed` and `reused` outcomes and custody checks. Derive **Passed after rerun** from a successful original occurrence with a passing check at an attempt greater than 1. A reused pass keeps the existing label and source link. No AI assessment is added.
- **Wait projection:** In `GET /v1/runs/{id}/steps`, an open wait carries `waiting: { since, state, runIds }` on its native verification activity, with `outcome: running`. `since` is UTC; `state` is `busy` or `inspection_required`. `runIds` lists distinct holder runs in place order, including grandfathered places, filtered by whether the viewer may read each run. It can be empty. Show inspection state when such a place contributes to unavailable capacity, even if its owner cannot be identified. Strip internal IDs and host details from generic checkpoint output. Omit `waiting` when execution starts or the occurrence settles; use existing Activity invalidation.
- **Log route:** `GET /v1/runs/{id}/steps/{stepId}/verification-logs/{commandIndex}` accepts `phase=setup|check` (default `check`) and numeric `attempt` (positive safe integer, default `1`). The query uses a decimal integer at the HTTP boundary; reject malformed values with `400`. Select exactly the requested tuple; old URLs still read attempt 1. Keep the existing 200 text attachment with `no-store` and `nosniff`, existing `401`/`403` policy errors, `404` for absent resources or no recorded log, `410` for a recorded log that expired, and sanitized `5xx` for unexpected I/O. Never use a caller-provided key or path or select another attempt on a miss. SDK's existing call shape remains usable; add the numeric attempt as the trailing optional argument.
- **Handoff:** Keep the existing primary failed-phase field with its attempt number. For a repeated failure, attach that command's initial failed check to the primary rerun result in one guarded handoff. For a direct failure during a rerun, the actual failed phase is primary; include the first check as context. Old handoffs without an attempt mean 1. Validate both results against the occurrence, command, phase, attempt and recorded log identity. Both repair roles get labeled results within current redaction and prompt limits. Preserve summaries or available tails when logs are missing or too large. Earlier recovered failures do not create extra repair handoffs.

#### Attempt readers and writers

| Reader or writer | Required behavior |
| --- | --- |
| `native-verification.ts` and `run-verification.ts` progress helpers | Seed attempt 1 using the existing declaration order; append attempt 2 for the reserved command. Update only the row for the phase being executed. Keep original logs and evidence. `recordVerificationExecution` may still detect that work began but must not infer a pass. VM writers keep their existing single attempt. |
| `build-pause-verification.ts`: `safePhases`, `verifyBuildPause`, `buildPauseDiagnostics` | Normalize the attempt and validate per tuple instead of discarding distinct attempts as duplicates. Replace `every`-row pass and `some`-row failure checks with effective command results. Preserve all rows for Activity; in bounded diagnostics label attempts and distinguish earlier failures from the final result, including timeout and partial output. |
| `orchestrator.ts`: verification settlement, interrupted recovery and recovery evidence links | Resolve the primary failed phase from the effective failing command or explicit executor stop, never the first historical failed row. Bind its initial result where appropriate. Interruption changes only unsettled rows. Tool and prompt log references include the numeric attempt. Keep verification reuse and attestation tied to the settled outcome and existing receipt. |
| `run-verification.ts`: `repairHandoff`, `verificationSatisfied` and checkpoint validation | Match handoff rows by the full tuple and log identity, defaulting old records to 1. Historical failures cannot invalidate a valid settled pass or satisfy a handoff for a different attempt. Only existing certifying outcomes satisfy a gate. |
| `repair-prompt-evidence.ts` and repair prompt consumers | Validate and deduplicate by occurrence, command, phase and attempt. Read and label the two results for the authoritative failing command; do not mistake a prior command's passing rerun or earlier failed phase for the repair trigger. |
| `control-plane-service.ts`, `routes.ts`, project verification activity schema and SDK | Keep all rows in step and build-pause projections. Cancellation changes only running rows and removes waiting state. Select log by full tuple; parse absent attempt as 1. Preserve authorized holder filtering, safe log reads and consistent OpenAPI and SDK validation. |
| `verification-evidence.tsx`, `use-run-detail.ts`, Activity and gate views | Key React rows by command, phase and attempt. Forward the attempt to log reads, label timeout and interrupted partial output correctly, derive the original pass label from attempts and keep the existing reused-pass label and source link. |

#### Approved contract wording

The build must copy the following passages word for word. Keep point-in-time specs and ADRs unchanged. Returning an unstarted wait to admission is not recovery of a failed run under ADR-015. The technical API and storage changes above do not require changes to the existing recovery shape.

`context-human/concepts/orchestrator.md`, **Concurrency**, append:

> Each project sets how many of its native verifications can run at once on a machine. The default is one. Other runs in that project wait. A waiting run doesn't use a dispatch slot or lock its workspace.

`context-human/concepts/orchestrator.md`, **Recovery**, append:

> If a run was waiting to verify when the service stopped, it goes back to waiting when the service starts. The service doesn't restart a verification that had already begun.

`context-human/concepts/hitl.md`, **Recovery is explicit**, replace “The service does not re-dispatch it on load.” with:

> The service does not restart interrupted work on load. A run that was only waiting to verify goes back to waiting.

`context-human/concepts/run.md`, **Resume and recovery policy**, replace “Nothing re-dispatches on its own: recovery is an explicit operator action (`hitl`).” with:

> Only an operator can recover a failed run (`hitl`). A run that was waiting to verify hasn't failed, so it goes back to waiting on load.

In the same section, replace “Every recovery is operator-initiated; there is no automatic re-dispatch.” with:

> An operator starts every recovery. If native verification timed out or was interrupted, Resume verifies the run again without an AI edit. The usual integration and workspace checks still apply.

`context-human/concepts/run-detail.md`, **Activity**, append after the CI repair wait paragraph:

> If a command runs more than once, Activity shows the output of each attempt. It uses these labels for native verification:
>
> - **Waiting to verify:** the project is at its limit. Activity links to the runs that are verifying, if the viewer can open them, and says when someone needs to inspect the machine.
> - **Timed out:** a command reached its time limit.
> - **Interrupted:** the service stopped while a command was running.
> - **Passed after rerun:** verification passed, but at least one command needed more than one attempt.

`context-human/concepts/api.md`, **Reads and streaming**, append under the run steps read:

> Native verification reports when a run is `waiting`. Its result lists every attempt at each command, numbered from 1, so a command that failed and then passed shows both. A command that was running when the service stopped is `interrupted`. Each attempt has its own log.

`context-human/concepts/api.md`, **Operator actions and feedback**, append:

> If native verification timed out or was interrupted, Resume can verify the run again without an AI edit. The usual integration and workspace checks still apply.

#### Observability and testing

Log bounded acquisition, wait, timeout, inspection and rerun transitions with project, place, occurrence and command index where applicable. Keep raw output in run evidence, not service telemetry. Notify on transition to inspection, not every probe. Document offline retirement pruning; an inspection hold reduces that project's capacity until the affected place is safe. Independent projects may still compete for machine resources.

Use private roots, a controllable clock, identity seams and small neutral commands with explicit barriers. In real two-process tests pause a contender after it validates a dead generation and before rename; let the other retire and replace it, then prove the stale rename cannot move the successor. Also test the normal release race. Exercise project PATCH, concurrent admission and a limit decrease while higher places remain held. Verify independent projects, VM bypass, unrelated dispatch, cancellation, and restart while waiting and rerunning. Use exit status and timeout fixtures, including a timeout whose partial output contains a failed test and a normal failure whose rerun times out. Round-trip old and new phase rows through schema, API, OpenAPI and SDK. No external services, administrator access, AI calls or load-dependent sleeps.

## Task list

*(Added by task decomposition stage. Planning only; no implementation is authorized by this list.)*

- [ ] **Story: Admit native verification within each project's limit**
  - [ ] **Task: Store and expose the project limit**
    - **Description**: Add the Project column, schema, mapping and validation on existing routes. Keep the limit live and outside the pinned declaration.
    - **Acceptance criteria**:
      - [ ] Existing projects and omitted create values use 1. An authorized PATCH sets 1–20; omitted values preserve the setting; invalid values return 400. OpenAPI and SDK expose the same contract.
      - [ ] The next admission sees a committed setting change. The setting does not grant native authorization or change CI or VM policy.
    - **Dependencies**: None.
  - [ ] **Task: Claim and reconcile numbered project places**
    - **Description**: Implement the validated OS-account path, bounded admission scan and generation-safe Node claim and retirement. Preserve the checkout lease and launch guard.
    - **Acceptance criteria**:
      - [ ] With limit 1, only one run holds a place; with a higher limit that many can hold places, subject to dispatch capacity. Another project's places are independent. Lowering the limit preserves running grants, counts occupied higher places and prevents excess admissions.
      - [ ] Two real processes cannot retire a successor through a stale generation. A dead group frees its place; a running orphan retains it; a hung, unreadable or inspection-required place affects only its project's capacity. Reused PIDs do not grant unsafe release or signaling.
      - [ ] Root validation fails closed before launch without administrator setup. Launch-gate crashes do not allow unrecorded execution or overlapping use of a place.
    - **Dependencies**: Task: Store and expose the project limit.
  - [ ] **Task: Park and restore project waiters**
    - **Description**: Save waiting intent, release dispatch capacity, and readmit through the existing dispatcher after candidate and authorization checks.
    - **Acceptance criteria**:
      - [ ] Two default-limit arrivals run in turn with full command budgets. Unrelated work and a VM verification can proceed while a native waiter is parked and a place is held.
      - [ ] Waiting gates and build pauses return to waiting on restart without replaying work. Canceling a waiter neither launches it nor disturbs holders. Workspace leases are not held while parked.
      - [ ] Changed candidate, authorization or applicable exact pins prevent unsafe launch. Ordinary PR wakeup adds no live-tip read or publication refresh route.
    - **Dependencies**: Task: Claim and reconcile numbered project places.
- [ ] **Story: Confirm failed checks and stop on timeout**
  - [ ] **Task: Execute one whole-command rerun per eligible failure**
    - **Description**: Persist the first result and per-index reservation, prepare a fresh checkout and declared setup, and settle by the failure table.
    - **Acceptance criteria**:
      - [ ] A one-off failure passes on rerun, preserves its output and spends no repair attempt. A later failed command gets its own rerun; each command runs at most twice.
      - [ ] Setup, check and rerun timeouts retain partial output as `verification_timeout` and never start another automatic attempt or repair, including when output contains a failed test. A build pause shows the result with the pending question.
      - [ ] Proven direct-repair failures retain their current path. Cleanup uncertainty and cancellation cannot admit repair. Restart during a rerun preserves evidence without replay or pass certification.
    - **Dependencies**: Task: Park and restore project waiters.
  - [ ] **Task: Settle repair evidence and stopped Resume**
    - **Description**: Match the terminal command's exact attempts for repair and use existing recovery and integration for a stopped verification.
    - **Acceptance criteria**:
      - [ ] A repeated eligible failure admits one repair with both results from that command, not a previously recovered command. An initial failure followed by a timeout admits none.
      - [ ] Eligible Resume verifies the same commit without an edit or ordinal charge when custody permits. Ordinary PR Resume retains `pr.integrate` and records the actual candidate if the target moved. Exact pins and stopped repair context remain guarded; CI and VM recovery are unchanged.
    - **Dependencies**: Task: Execute one whole-command rerun per eligible failure.
- [ ] **Story: Show waiting, timeout and each attempt**
  - [ ] **Task: Project attempt evidence and select exact logs**
    - **Description**: Update the listed readers, wire schema and SDK for numbered rows, waiting evidence and numeric log selection.
    - **Acceptance criteria**:
      - [ ] The last attempt determines each command's result, while all rows remain visible. Legacy rows and log URLs select attempt 1. Multiple commands and interrupted rows round-trip without overwriting or selecting another attempt; the wire shape allows positive attempt numbers beyond 2.
      - [ ] Waiting shows only authorized holder runs and retains inspection state. Activity derives **Passed after rerun** from evidence; reused passes keep their existing label and link. No stored pass classification or AI assessment is added.
    - **Dependencies**: Task: Execute one whole-command rerun per eligible failure.
  - [ ] **Task: Document project limits and safe clearance**
    - **Description**: Add the host procedure, maintain agent context, and put the approved wording into the five concept files verbatim.
    - **Acceptance criteria**:
      - [ ] The procedure explains the project setting, separate dispatcher limit, account cutover, and how to prove process stop before clearing one place. The operator can distinguish wait, inspection, timeout and interruption.
      - [ ] The five concept files match the approved wording exactly. ADR-035, its index entry and rule 7 in AGENTS.md remain unchanged.
    - **Dependencies**: Task: Project attempt evidence and select exact logs; Task: Settle repair evidence and stopped Resume.
