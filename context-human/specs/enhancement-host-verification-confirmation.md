---
created: 2026-12-24
last_updated: 2026-12-24
status: draft
issue: 277
specced_by: autocatalyst
---
# Enhancement: Confirm host verification failures before repair

## Parent feature

[Merge the target branch and verify before human review](feature-merge-the-target-branch-and-verify-before-human-review.md) runs declared checks on an exact integrated candidate before review or publication. This enhancement changes native execution in that feature and its use by the [repair workflow](feature-repair-workflow.md) and [build guidance pauses](enhancement-builder-loopback-and-pause-verification.md).

## What

Serialize native verification on a host across services running under the same OS account. Show other runs what they are waiting for without charging the wait to a command. Rerun each eligible failed check command once on the same commit before starting AI repair. Keep the first result even when the rerun passes. A timeout without a reliably named test failure stops without repair; at a stopped verification gate, **Resume** can verify the same eligible commit. Keep existing publication target handling and the direct repair path for proven non-timeout setup failures, tracked changes, output-cap stops and signal deaths.

## Why

Across 19 runs in the issue sample, host load caused six failed passes, five of which timed out. Five more passes failed on flaky tests. Seven runs made no repair edits after load or flaky failures but spent about 85 million input tokens and 2.4 hours trying. The goal is to avoid those repairs without letting a successful rerun hide the first failure.

## User stories

- A run operator can see which run holds the host and cancel a wait without stopping the holder.
- A reviewer can see each failed check alongside its rerun, including when publication reuses a passing result.
- A run operator can inspect partial timeout output and recheck the same eligible commit without asking a model to edit it.
- A host operator can identify an unsafe hold and clear it only after proving the previous verification stopped.

## Design changes

*(Added by design specs stage — delta on the parent feature's design spec.)*

```mermaid
flowchart TD
    A[Open run Activity] --> B{Native verification status}
    B -->|Waiting| C[See holder or inspection notice; optionally cancel]
    B -->|Eligible check failure| D[See the initial result and that check's rerun]
    D -->|Passes| E[Continue to the next check]
    D -->|Confirmed failure| F[See both results; existing repair policy applies]
    B -->|Direct repair failure| G[See failed phase; existing repair policy applies]
    B -->|Inconclusive stop at gate| H[Inspect evidence and choose Resume]
```

- **Activity:** Show **Waiting for host verification**, when the wait began, and a holder link if the viewer may read the holding run. Otherwise show **Another run holds host verification**. For an uncertain or overdue holder, show **Host inspection required** and link to the host procedure. Keep **Cancel run** available while waiting.
- **Verification evidence:** For each affected command, keep the first failed check visible with separate **Initial check** and **Rerun** output links and a rerun setup row when present. Label interrupted phases **Interrupted**, not **Failed** or **Canceled**. Show **Passed after rerun** on a successful occurrence that needed any rerun and **Reused pass after rerun** on reuse, with a link to the original. A passing rerun does not prove flakiness; log expiry does not remove the summary or available tail.
- **Timeout and Resume:** Show **Timed out — no named test failure** and **Partial output**. Explain that **Resume** rechecks the same commit when eligible and uses existing branch-preserving integration if the placement needs a newer target. Show the route actually taken. A diagnostic build pause still opens the pending guidance question and has no verification Resume action. If an unnamed timeout repeats, inspect the output and reproduce the check outside the repair loop. Correct host or runner problems before trying again; route a candidate defect through a human-owned change or an existing authorized revision path. Do not bypass verification or edit a pinned branch out of band.

## Technical changes

### Affected files

*(Populated during tech specs stage.)*

- `apps/control-plane/src/{server,verification-deployment,native-verification,verification-host-files,verification-lease,publication-git}.ts` — native admission, host process custody and existing checkout and publication guards. Add a host lease module alongside `verification-lease.ts`.
- `packages/core/src/{orchestrator,run-verification,build-pause-verification,run-recovery,control-plane-service,repair-prompt-evidence,routes}.ts` and `packages/persistence/src/repair-lane-repository.ts` — park and restore occurrences, validate evidence and settle repair or Resume.
- `packages/api-contract/src/{verification-activity,convergence,openapi}.ts`, `packages/sdk/src/client.ts`, and `apps/web/src/runs/` — wait and phase evidence, attempt-specific logs, and Activity and gate rendering.
- `context-agent/wiki/{project-verification,code-map}.md` and `context-agent/decisions/` — record cutover, hold clearance, lock ordering and occurrence custody. Human-owned wording below requires approval before build.

### Changes

*(Added by tech specs stage — delta on the parent feature's tech spec.)*

#### Baseline and scope

Confirmed against `6ba2866` and the authoring checkout. `native-verification.ts` takes `autocatalyst-verification-active` in the run's Git admin directory. Contention returns `blocked` with a hold, without waiting. `publication-git.ts` reads that lease to detect checkout use. `verification-lease.ts` retains a live owner or group, an unreadable record or an inspection-required record. The native owner lacks a start token; the VM launcher records one. A native command group can outlive the control plane and its in-process timeout. `runPhase` streams output and keeps the tail with `termination: timeout`; after successful cleanup the verification slot currently treats timeout as a failure eligible for repair.

`verifyBuildPause` settles an interrupted executing journal as `verification_interrupted`. The dispatcher holds a slot across the dispatched call and defaults to two slots. Build-pause `safePhases` accepts one row per phase and command index; the log route selects by that pair. The strict phase wire schema currently lacks `namedFailure` and `interrupted`. Ordinary implementation and PR verification use the recorded integration receipt, not the live target tip, at launch. Publication already handles movement through its existing refresh path. Exact-reviewed candidates and repair last-checks have stronger pins.

Keep existing REST, occurrence, authorization and persistence foundations (ADR-005/006/007, ADR-009, ADR-015, ADR-019 and ADR-025). Apply this enhancement to native execution at `implementation.verify`, `pr.verify`, their repair and last-candidate variants, and native build-pause diagnostics. Skips, reuse, integration without native execution, VM verification and hosted CI checks do not acquire the host lease. Keep [VM deployment and qualification](enhancement-run-declared-verification-in-an-os-sandbox.md), CI repair admission, publication refresh accounting and repair limits unchanged. No setup optimization, exclusive checkout writers (#270), new scheduler, priorities, worker pool or lock interface for outside programs.

#### Host lease path and cutover

Add a host lease; do not move the checkout lease. On Linux and macOS use `<account home>/.autocatalyst-native-verification`. Get the effective service account's home and UID from Node's `os.userInfo()`, which uses the OS account record. Do not use `HOME`, a service setting, the working directory or a fallback path. Create the leaf directory as the service account with mode `0700` if absent. Before use, verify the account home and its path are not symlink substitutions, and verify the leaf is a private directory owned by the effective UID, not a symlink, on a local filesystem. Do not repair permissions or replace an invalid path automatically.

Two services sharing the OS host, process namespace, account and its home share the lease even if they serve different projects, tenants, workspaces or databases. Services running under different accounts are **not coordinated**. Separate hosts have independent leases. Co-located native services that need serialization must run under the same account in the same host process namespace with the same local home. Native execution remains trusted, not sandboxed.

No administrator setup is required for an existing eligible service account. Before the first upgraded start, stop all older native-capable services and prove their verification processes, including orphans, have stopped. Resolve any existing checkout hold under the current inspection procedure. Do not mix binaries that honor the host lease with binaries that ignore it. At startup, try to create and validate the directory and report sanitized preflight status; recheck on native admission. If the root cannot be created or fails validation, block native launch with `verification_host_lock_unavailable` and show the path requirements. Keep the server, unrelated work and VM verification available. After correcting the directory, Resume can recheck an eligible stopped gate. An unreadable owner record in an otherwise valid lock root is an inspection hold, not a reason to recreate the root. Inject private roots, clock and identity probes through internal test dependencies only; two-process tests share one private root and do not touch a live service's lock.

#### Node locking protocol and ownership

Use only Node filesystem operations on the same local filesystem: exclusive `mkdir` to acquire and atomic directory `rename` to retire. No advisory-lock helper or native dependency. The host lease uses a fixed `active` directory beneath the root. A single `fs.mkdir` without `recursive` grants ownership; `EEXIST` means no grant. The winner writes a nonempty, bounded owner record with a fresh, never-reused generation. Write via an exclusive temporary file and atomic rename within `active`, fsync the record and directories, then grant work. A missing or unreadable record is never permission to take over; it may mean another service is still publishing its claim or that the claimant died before writing it. If it persists, follow the inspection procedure. No child may execute before the required records are durable.

For release and reclaim alike, move `active` to `retired-<generation>`, where the destination comes from the **observed owner generation**, not a new nonce chosen by the reclaimer. Retire only after proving stop and revalidating the observed record and directory identity. Keep the retired directory nonempty and do not delete, empty or replace it while any participating service may still have observed that generation. A pre-rename identity check alone is not sufficient: if reclaimer A checks generation G and pauses, reclaimer B can retire G and acquire a successor. A's later rename to `retired-G` must fail because Linux and macOS cannot replace a nonempty directory with another directory. A then discards its observation and rereads `active`; it never retries G at a different destination or deletes `active`. Missing source or an occupied destination also grant nothing: only winning a new exclusive `mkdir` can grant ownership. The owner uses this same retirement path, so normal release cannot bypass the protection. Keep these small records until all participating services are stopped and no stale rename can remain, then prune retired directories as part of host maintenance. Never prune live. If any file identity or persistence check fails, block rather than weakening the protocol.

The record holds run and occurrence IDs, generation, acquisition time, owner PID and OS start token, boot identity, and the released group's ID, leader start token and boot-relative monotonic deadline when present. Keep the checkout binding private. Use bounded no-follow reads. Check boot and start identities as well as process presence; an unknown identity is not proof of death. Only the current owner updates the active record. Observers derive orphan and overdue inspection states from the record and process probes; they do not rewrite an active owner record by path after inspecting it. A readable owner record with no released group is safe to reclaim from a proved dead owner because a child must have a recorded grant before it can execute.

Acquire the host lease before the Git-directory checkout lease. After admission, track verifier-owned subprocesses, including pack and checkout preparation. Use the existing gated-launch pattern: persist group identity and the operation bound in the host and checkout records before granting execution. If either required write fails, close the gate without granting the child. Read-only candidate and admission probes are not verifier work. Do not clear a group until stop is proved or release the host lease before verifier work drains and checkout disposition is known. Scratch deletion failure alone blocks the run without holding the host once process stop and checkout release are proved. Add start-identity validation for new native checkout records; retain conservative handling of older records and unchanged VM and integration lease behavior.

Never wait for checkout or integration custody while holding the host lease. If a local hold or failed custody check prevents launch, release the host and return the existing local result. Integration and publication do not take the host lease; publication still uses the checkout guard. A parked run holds neither workspace lease. This ordering creates no cycle and gives no new checkout write authority. A future #270 writer guard must not wait on the host while held. Native commands must not daemonize or detach workers; evidence of an escaped worker or any other unproved stop requires inspection.

| State | Admission and clearance |
| --- | --- |
| Owner and group proved gone, no inspection flag | Retire that generation and try exclusive acquisition. A valid ordinary record from a proved earlier boot can also be retired. |
| Owner gone; group still present before deadline | Keep the lease, show that the previous verification is draining, and poll for proven exit. The recorded deadline survives restart. |
| Orphan persists at deadline, or group identity or absence is unproved | Keep the lease and show host inspection instructions. Never signal an orphan automatically based on a numeric PID or group ID. |
| Owner PID reused | A mismatched start or boot token is not the recorded owner. Reclaim only with proof the recorded group stopped and no inspection flag. |
| Explicit `inspectionRequired`, unreadable record or ambiguous cleanup | Hold for inspection across restart. If a live holder is overdue beyond the recorded phase deadline and termination grace, show the same operator procedure; time alone never authorizes launch. |

**Operator clearance:** Stop all native-capable services sharing the lease. Inspect the host owner record, service logs and matching checkout lease; host logs identify the run even if a waiting tenant cannot view it. Verify identity before signaling and prove all earlier verifier processes stopped, including escaped workers. If records cannot establish stop, confirm a host reboot with native execution kept off until inspection. Confirm the checkout is idle and clean at the expected commit before clearing any checkout hold; otherwise leave that checkout held. Once host process stop is proved, archive the inspected active record while services are stopped. Preserve run evidence and logs. Open waiters return to admission at restart; stopped gates still require Resume. No remote force-unlock or time-based deletion.

#### Waiting, cancellation, and restart

```mermaid
sequenceDiagram
    participant D as Existing dispatcher
    participant S as RunStep checkpoint
    participant L as Host lease
    participant V as Native verifier
    D->>L: Try once in the dispatch slot
    alt Held
        D->>S: Save waiting intent and holder state
        Note over D,S: Return slot; probe outside dispatcher
    else Acquired
        D->>D: Recheck candidate, custody and authority
        D->>S: Save executing intent
        D->>V: Acquire checkout lease and run pinned work
        V->>S: Save phase evidence and command rerun reservations
        V->>L: Release after process and checkout cleanup
        D->>S: Settle the exact occurrence
    end
```

Store waiting and executing intents and per-command rerun reservations in existing RunStep checkpoint JSON, including the build-pause journal. Bind them to the occurrence, candidate, declaration, executor and applicable integration, approval and repair pins. On contention save `waiting` and return the slot without advancing the workflow or marking execution started. Keep per-run deduplication. A one-second service-local availability probe outside dispatch updates changed holder evidence and readmits still-owned waiters through the existing dispatcher. It reserves neither a slot nor the lease. The first eligible contender to win exclusive acquisition in a dispatch slot goes next; no FIFO or starvation guarantee. No command timeout runs during the wait.

After the wait recheck the open occurrence, clean branch at the recorded candidate, recorded integration binding, workspace custody, pinned declaration, live authorization and executor. Recheck applicable authority and custody before launch, before rerun and at settlement. Park before any non-replayable execution claim, or relinquish only an unstarted temporary claim under the occurrence guard without keeping writer custody or allocating a repair attempt. Preserve build-pause convergence and the pending question.

Cancel through the existing run action, unregister the waiter and invalidate wakeups. If cancel races a grant, launch nothing or use existing abort and drain. Do not signal another run's holder. Shut down probes without erasing wait intents. On startup restore still-open unstarted waiters; do not classify them as interrupted verification or interrupted repair edits. Settle an executing native intent found after restart as `blocked` / `verification_interrupted` without a repair handoff, even if a reserved rerun had not launched or had exited before guarded settlement. Preserve reservations and available evidence; never replay a started attempt or resume the interrupted pass in place. Reconcile the host lease independently of RunStep state.

#### Target binding and Resume

Ordinary `implementation.verify` and `pr.verify` use the current integration receipt and recorded candidate. Do not introduce a live target lookup at wakeup or before launch. A PR waiter may verify a candidate that later needs refreshing; this is already possible without a wait. Leave automatic target refresh, its accounting and the resulting integration and verification to the existing publication path. Keep existing stronger checks for exact-reviewed candidates, repair last-checks and other exact pins. No new workflow edge or Activity state for target movement during a wait.

Reuse **Resume** and `POST /v1/runs/{id}/recover` with the existing request (`mode: resume`; omitted mode uses policy defaults). For `verification_timeout_unconfirmed`, `verification_interrupted`, or `verification_host_lock_unavailable` after the directory is corrected, use the authoritative stopped occurrence, not a client-selected SHA. Require the clean retained branch and existing review, Docs, repair and publication custody. Recheck authority and the recorded candidate again after a wait. Recheck as follows:

- An ordinary implementation recheck uses the recorded candidate and the matching integration receipt; a newer live target alone does not invalidate that receipt. If the receipt no longer applies, retain the existing branch-preserving integration recovery where permitted.
- An ordinary stopped PR verification keeps today's `pr.integrate` Resume route. Start from the retained, pinned run branch. When the target has not moved and integration preserves the candidate, run fresh verification of that same SHA rather than reusing evidence. If the target moved, use the existing guarded integration result and show the resulting target and candidate in the existing Activity entries. That is a new candidate check, not a same-commit result.
- An eligible stopped repair recheck keeps its existing ordinal, last-check and review context. Use existing guarded post-edit integration when required, without starting an edit merely to recheck. If an exact pin forbids movement, or required branch, ownership, hold clearance or publication evidence cannot be proved, refuse recovery with `409` and the existing applicable custody reason. Never adopt an unauthorized candidate or substitute Start over.

A fresh verification occurrence has new per-command allowances. Resume does not itself start a model or charge another repair ordinal; a newly confirmed or directly repairable failure can subsequently invoke existing policy. Other failures, conflicts and CI repairs keep their current recovery.

#### Rerun choice and cost

| Option | Added check time for one-off failures | Added check time for real failures | Trade-off |
| --- | --- | --- | --- |
| Whole failed check command | 6 × about 10 minutes ≈ 60 minutes | 9 × about 14 minutes ≈ 126 minutes | About 186 minutes across the 15 measured non-timeout passes if each measured failure qualifies, plus checkout and any setup. Repeats the actual command without test identifiers. The sample does not measure later failures exposed by a passing rerun. |
| Only named failed tests through an optional project-declared command | Six targeted runs if supported throughout; full-check fallback costs about 10 minutes per unsupported case, up to 60 minutes | Nine targeted runs if supported throughout; full-check fallback costs about 14 minutes per unsupported case, up to 126 minutes | Targeted times were not measured. A targeted pass may miss order, interaction or load failures and requires stable selection and a safe argument protocol. |

Choose the **whole failed check command**, including when the project declares no targeted command or reporting wrapper. For each rerun use a fresh disposable checkout of the same commit and fresh home, temp and cache directories. Reuse the host-created object pack, not the original checkout or its generated files. Repeat the entry's declared setup if present, then its check. If it passes, continue with the next entry rather than repeating earlier entries. Hold both leases throughout. Per verification occurrence, each declared check entry can run at most twice, with its normal timeout per launch; the maximum extra work is one checkout, optional setup and check per declared entry.

#### Failure decisions and named timeouts

Allow one automatic rerun **per declared check command**, identified by command index in the pinned declaration. Persist the initial failure and the reservation for that index under the occurrence guard before retry preparation. A passing rerun does not use another command's allowance. Process, checkout, evidence and authorization safety checks and cancellation take precedence. Check tracked state even on termination. A disposable checkout mutation does not authorize work through a dirty or held live checkout.

| Result | Initial attempt for this command | Rerun for this command |
| --- | --- | --- |
| Check exits normally with a nonzero code and clean tracked state, or times out with a valid named failure and otherwise clean custody | Reserve and rerun this entry | Confirm the failed command. Write one guarded repair handoff at a gate with both results; do not claim the same individual test failed twice |
| Setup timeout or check timeout without usable named failure evidence | Block with `verification_timeout_unconfirmed`, keep partial output and write no handoff | Same block, retaining both attempts. The first failure alone does not admit repair |
| Proven non-timeout setup failure, tracked mutation, actual output cap, or signal death not caused by cancel, timeout or unproved cleanup | Preserve direct repair at a gate when stop, custody, cleanup and evidence are sound. Do not rerun | Preserve direct repair for that phase, including failed rerun setup. Include the first failed check as context, not as confirmation of a second check |
| Unproved process stop, cleanup, log persistence, evidence or custody | Technical block and inspection where required. No rerun or handoff. A log write error is not an output-cap stop | Same |
| Run canceled or executing service interrupted | Existing cancel or guarded interruption without repair | Same; no replay or further rerun for that command |
| Check passes | Continue | Retain both attempts and continue. A later eligible failure gets its own rerun. Mark a fully successful occurrence that used any rerun `passedAfterRerun: true` |

An unconfirmed timeout takes precedence over output-cap or mutation findings for repair admission. A timeout with a marker but tracked mutation is a technical block without rerun or repair. Unproved cleanup always blocks. Native build-pause diagnostics use the same lock, per-command retry and evidence rules but always settle into the pending guidance question and never write a repair handoff.

A project may wrap its check to emit a complete stdout line `AUTOCATALYST_TEST_FAILURE ` followed by a JSON object with exactly one `id` string. Require a nonblank ID of at most 256 UTF-8 bytes and no control characters. Accept complete newline-terminated reports from this check's stdout, including across chunks, collected before timeout within existing output bounds. Ignore setup, stderr, previous logs, incomplete, invalid and late records. Use a bounded line reader and retain at most 20 distinct names for classification. Set host-derived `namedFailure: true` when a valid report exists; omit otherwise. Keep the report in bounded output and never use the ID in commands, paths or instructions. No declaration schema or VM protocol change.

#### Evidence, API, and repair handoffs

- **Records and phase schema:** Extend RunStep JSON and the build-pause journal; no table, column, backfill or new workflow step. Keep `phases` as initial evidence in declaration order, at most 40 rows. Add optional `reruns: Array<{ commandIndex, phases }>` in declaration order, at most 20 entries, with unique command indices and at most one setup and one check row per entry. A private reservation keyed by command index is written before retry preparation, even when no second phase starts. Validate initial and rerun phase identity independently against the pin. In strict `phaseEvidenceSchema`, add optional literal `namedFailure: true` and `interrupted` to `status`; leave `termination` unchanged. At service interruption, change unsettled `running` rows to `interrupted`, keep their log keys, and mark incomplete output `partial: true`. Preserve completed rows and leave unstarted ones `not_run`. Do not invent exit codes or treat interruption as failure, cancellation or pass. Timeout output is partial. Record the phase intent and log key before launch and finalize logs before relying on them. Older records without the additions keep their meaning.
- **Pass and reuse:** Keep existing `passed` and `reused` outcomes. A successful occurrence that needed one or more reruns sets `passedAfterRerun: true`. Copy it and the direct `reusedFromStepId` on reuse. Keep the distinction in summaries and attestation readers without altering candidate, target, declaration, executor or approval matching. Waiters, diagnostic results and blocked occurrences cannot satisfy a gate.
- **Wait projection:** `GET /v1/runs/{id}/steps` reports open waiters as `outcome: running` with optional `hostWait: { since, state, holderRunId? }`, where `since` is UTC and `state` is `busy` or `inspection_required`. Expose the holder ID only to viewers authorized to read it; do not leak it through generic checkpoint data. Omit the wait projection from executing and settled results. Use existing Activity invalidation.
- **Log contract:** `GET /v1/runs/{id}/steps/{stepId}/verification-logs/{commandIndex}?phase=setup|check&attempt=initial|rerun`. Default to `phase=check` and `attempt=initial`. Preserve old URLs and SDK calls. Select the exact command index, phase and attempt in the owned occurrence. Reuse links to the original logs. Keep `200` text attachment with `no-store` and `nosniff`, `400` for invalid selectors, existing `401`/`403` auth failures, `404` for missing, out-of-scope or unrecorded logs, `410` for an expired recorded log, and sanitized `5xx` for unexpected I/O. Never accept a caller-supplied filename or key or substitute another command's or attempt's log.
- **Handoff:** For a repeated failure, write one guarded `verification_failed` handoff bound to the two results for that command. Earlier passing reruns remain visible in Activity and do not become repair triggers. For a direct failure, preserve the primary failed-phase field and attach that command's earlier failure if the direct failure came from its rerun. Old handoffs stay readable. Deduplicate by occurrence, command index, phase and attempt, and give both repair roles the relevant labeled results. Keep existing sanitization and prompt limits; include summaries or available tails when logs expire or do not fit. An inconclusive stop writes no handoff and charges no new repair attempt; already-spent attempts are not refunded.

#### Contract wording for owner approval

Approve these passages before build. The point-in-time parent stays frozen. This enhancement supersedes its concurrent native execution rule and qualifies its fail-fast repair rule. It preserves direct repair for proven non-timeout setup, mutation, output-cap and signal failures. ADR-015 is unchanged: readmitting an open waiter does not recover a failed run or replay a started command.

- `context-human/concepts/orchestrator.md`, **Concurrency**, append: “Native verification is serialized per host and service account. Waiters hold no dispatch slot or workspace lease.” Under **Recovery**, append: “An open verification that was only waiting returns to admission on load. Started verification is not replayed.”
- `context-human/concepts/hitl.md`, **Recovery is explicit**, replace “The service does not re-dispatch it on load.” with: “The service does not replay interrupted work on load. An open native verification that was only waiting returns to admission.”
- `context-human/concepts/run.md`, **Resume and recovery policy**, replace “Nothing re-dispatches on its own: recovery is an explicit operator action (`hitl`).” with: “Recovering a failed run is an explicit operator action (`hitl`). An open verification waiting for the host lease returns to admission on load.” Replace “Every recovery is operator-initiated; there is no automatic re-dispatch.” with: “Every recovery is operator-initiated. Resume from an eligible native verification stop rechecks the recorded candidate without an edit, subject to the existing integration and custody rules.”
- `context-human/concepts/run-detail.md`, **Activity**, append after the CI repair wait paragraph: “Native verification shows its host wait, an authorized holder link and any inspection notice. Each check's initial and rerun output is shown separately. Interrupted phases are labeled Interrupted. Passing results distinguish Passed after rerun and Reused pass after rerun; reuse links to the original evidence.”
- `context-human/concepts/api.md`, **Reads and streaming**, append under the run steps read: “Native verification can report `hostWait`, command-indexed `reruns`, and `passedAfterRerun: true`. Phase evidence can include `namedFailure: true` or `status: interrupted`. Verification logs accept `attempt=initial|rerun` (default `initial`) for the selected command and phase.” Under **Operator actions and feedback**, append: “Resume can recheck an eligible stopped native verification without an edit, subject to existing integration and custody rules.”
- Apply the detailed wire additions in `packages/api-contract/src/verification-activity.ts` and `packages/api-contract/src/openapi.ts`. No recovery request or response shape, ADR or database contract change.

#### Observability, testing, and risks

Log bounded wait, acquisition, directory validation failure, orphan, inspection, command rerun and timeout transitions with occurrence ID, command index and duration when applicable. No raw output in service telemetry; notify on transition to inspection, not every probe. Retained generation records are small but accumulate until safe offline pruning. An ordinary PR check may complete and then need the existing publication refresh. A passing rerun can hide a timing bug if any reader drops the first evidence.

Use private roots, controllable clocks, injected identity probes and explicit barriers with neutral commands. Exercise real process, Git, SQLite and route boundaries without administrator access, external services, model calls or CPU-dependent sleeps. In the two-process reclaim test, pause one real process after it validates a dead generation and before rename; let a second retire it and acquire a successor, then prove the first cannot rename the successor or launch. Use the same schedule against normal owner release. Cover restart while waiting and rerunning, cancellation, VM and unrelated dispatch, and old-record, OpenAPI and SDK parsing for both new phase values. Cover a later command receiving its own rerun after an earlier rerun passes. Verify ordinary PR wakeup performs no live-tip lookup and the existing publication and stopped-Resume routes still handle movement.

## Task list

*(Added by task decomposition stage. Planning only; no implementation is authorized by this list.)*

- [ ] **Story: Serialize native verification without blocking dispatch**
  - [ ] **Task: Implement the account-local host lease**
    - **Description**: Resolve the OS account home, validate and create the private root, and implement generation-safe acquire, release and reclaim with Node filesystem operations. Keep checkout custody intact.
    - **Acceptance criteria**:
      - [ ] A valid service account starts native verification without administrator setup; different `HOME` values do not split the lock. An unsafe or uncreatable root blocks before launch with `verification_host_lock_unavailable`; VM and unrelated work still run.
      - [ ] A deterministic two-real-process race proves a stale reclaim cannot move or replace a successor after another process retires the dead generation. The same invariant holds when the owner releases normally.
      - [ ] A dead owner and gone group can be reclaimed; a live orphan blocks until proved gone; a hung orphan requires inspection. PID reuse and unreadable or inspection-required state cannot release or signal unsafely. A crash before launch permission cannot run an unrecorded command.
    - **Dependencies**: None.
  - [ ] **Task: Park and restore verification admission**
    - **Description**: Persist open wait intents, yield dispatch capacity, and readmit the same occurrence with fresh candidate, custody and authorization checks.
    - **Acceptance criteria**:
      - [ ] Two simultaneous arrivals serialize with full command budgets; unrelated work and VM verification proceed under the default dispatch limit while a native run waits.
      - [ ] Waiting gates and build pauses survive restart without replaying or becoming interrupted. Canceling a waiter neither launches it nor disturbs the holder.
      - [ ] Ordinary PR wakeup does not query the live target or route to integration. A subsequent target move is handled by the existing publication refresh path. Changed candidate, authority or applicable exact pins still block unsafe launch.
    - **Dependencies**: Task: Implement the account-local host lease.
- [ ] **Story: Confirm each eligible failed command once**
  - [ ] **Task: Reserve and run a clean rerun per command**
    - **Description**: Parse the marker, apply the failure table, and save initial evidence and a reservation by pinned command index before fresh checkout and setup.
    - **Acceptance criteria**:
      - [ ] A one-off failure passes on its rerun with both logs retained and no repair charge. A later command may also rerun; if that later failure repeats, the eligible handoff uses its own two results. No command runs more than twice in one occurrence.
      - [ ] A named timeout can receive its command's rerun. Unnamed or setup timeouts retain partial output without repair. Invalid, incomplete and late markers do not qualify, and an unnamed rerun timeout cannot confirm the first result.
      - [ ] Proven non-timeout setup, mutation, cap and signal failures retain direct repair without rerun. Log I/O failure, unproved cleanup and cancel create no handoff. A restart after reservation or during rerun keeps evidence without replay, unproved pass or repair.
    - **Dependencies**: Task: Park and restore verification admission.
  - [ ] **Task: Settle repair and recheck stopped verification on Resume**
    - **Description**: Pass the relevant command's evidence to both repair roles and reuse existing Resume and guarded integration routes without starting an edit merely to recheck.
    - **Acceptance criteria**:
      - [ ] A repeated eligible failure admits one repair under the existing cap; both roles receive the paired results, not a different command's earlier rerun. Direct and diagnostic outcomes retain their respective behavior.
      - [ ] Eligible Resume verifies the same recorded commit without an edit or additional ordinal charge when custody permits. Ordinary PR Resume retains `pr.integrate` when the target moves; ordinary implementation Resume does not change its candidate merely because the live tip moved.
      - [ ] Stopped repair rechecks preserve ordinal and review context. Exact-pin, branch and publication refusals do not silently substitute a commit. CI and VM recovery remain unchanged.
    - **Dependencies**: Task: Reserve and run a clean rerun per command.
- [ ] **Story: Make waits, interruptions and reruns visible**
  - [ ] **Task: Expose multi-command evidence and attempt logs**
    - **Description**: Extend the strict phase schema, steps projection, OpenAPI and SDK, and resolve logs by occurrence, command, phase and attempt.
    - **Acceptance criteria**:
      - [ ] Several commands' reruns round-trip independently. Old rows still parse; initial and rerun rows with `namedFailure: true` or `status: interrupted` round-trip through API and SDK and match OpenAPI. Interrupted partial logs remain addressable.
      - [ ] Legacy log URLs select the initial attempt. Invalid, absent, foreign or expired logs follow the specified outcomes without substituting another command or attempt.
      - [ ] Original and reused passing receipts retain the rerun flag. Unauthorized holder IDs and private host records are not exposed.
    - **Dependencies**: Task: Reserve and run a clean rerun per command.
  - [ ] **Task: Show operator states and document safe clearance**
    - **Description**: Update Activity and gate views and the host runbook. Record durable implementation decisions and the code map in agent context and apply only approved human-owned wording.
    - **Acceptance criteria**:
      - [ ] Activity updates live, shows authorized holder or inspection state, and distinguishes interrupted phases, initial and rerun logs, passing reruns and reuse.
      - [ ] The runbook covers account-local cutover, failed directory validation, PID reuse and offline retirement cleanup. It requires proof of process stop before clearing a hold and gives guidance for recurrent unnamed timeouts without bypassing verification.
    - **Dependencies**: Task: Expose multi-command evidence and attempt logs; Task: Settle repair and recheck stopped verification on Resume.
