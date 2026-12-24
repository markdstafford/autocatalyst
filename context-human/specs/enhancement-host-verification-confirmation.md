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

Run only one native verification at a time per machine. Show other runs what they are waiting for without charging the wait to a command. If the target moves while ordinary PR verification is waiting, keep the run branch and return automatically to guarded PR integration. Rerun an eligible failed check once on the same commit before starting AI repair, and retain the first result even when the rerun passes. A timeout without a reliably named test failure stops without repair; at a stopped verification gate, **Resume** can recheck the same eligible commit. Keep direct repair for proven non-timeout setup failures, tracked changes, output-cap stops and signal deaths.

## Why

Across 19 runs in the issue sample, host load caused six failed passes, five of which timed out. Five more passes failed on flaky tests. Seven runs made no repair edits after load or flaky failures but spent about 85 million input tokens and 2.4 hours trying. The goal is to avoid those repairs without letting a passing rerun hide the first failure or making routine target movement require an operator.

## User stories

- A run operator can see which run holds the host and cancel a wait without stopping the holder.
- A reviewer can distinguish a first-pass success from a pass after a failure, including when publication reuses the result.
- A run operator can inspect partial timeout output and recheck the same eligible commit without asking a model to edit it.
- A run operator can see when ordinary PR verification automatically refreshes a moved target and which candidate it verifies next.
- A host operator can identify an unsafe hold and release it only after proving the previous verification stopped.

## Design changes

*(Added by design specs stage — delta on the parent feature's design spec.)*

```mermaid
flowchart TD
    A[Open run Activity] --> B{Native verification status}
    B -->|Waiting| C[See holder or inspection notice; optionally cancel]
    C -->|Ordinary PR target moved; custody proved| J[Automatically integrate and show the resulting candidate]
    B -->|Eligible check failure| D[See first output and the one rerun]
    D -->|Passes| E[Continue; show Passed after rerun]
    D -->|Confirmed failure| F[Show both checks; existing repair policy applies]
    B -->|Direct repair failure| G[Show failed phase; existing repair policy applies]
    B -->|Inconclusive stop at gate| H[Inspect evidence and choose Resume]
    H -->|Recorded candidate still applies| I[Verify the same commit]
    H -->|Newer target required and allowed| J
```

- **Activity:** Show **Waiting for host verification**, when the wait began, and a holder link if the viewer may read that run. Otherwise show **Another run holds host verification**. For an uncertain or overdue holder, show **Host inspection required** and link to the host procedure. Keep **Cancel run** available. When an ordinary PR waiter returns to integration, close its card as **Not run — target moved; integrating again**. Do not show a failed run or a Resume prompt. The new integration and verification entries show the target and resulting candidate, not a recheck of the old commit.
- **Verification evidence:** Keep the first failed check visible in Activity and at the gate. Show separate **Initial check** and **Rerun** output links and a row for rerun setup when present. Show **Passed after rerun** or **Reused pass after rerun** with the original evidence linked on reuse. A rerun pass does not prove flakiness. If a phase was interrupted, label it **Interrupted** rather than **Failed** or **Canceled**. Log expiry does not remove the durable summary or available tail.
- **Genuine stops:** Show **Timed out — no named test failure** and **Partial output** for an unconfirmed timeout. If a later check failed after the rerun was used, identify that check as unconfirmed. For an eligible stopped gate, explain that **Resume** rechecks the same commit when it still applies or preserves the branch and integrates a newer target when allowed. Show the route actually taken. For unproved custody or an exact pin that forbids a move, explain what needs attention; do not suggest **Start over** as the default. Build-pause verification remains diagnostic and opens the pending guidance question without a verification Resume action.
- **Repeated inconclusive stops:** Inspect the output and reproduce the check outside the repair loop rather than repeatedly selecting **Resume**. Correct host load or runner configuration if it is the cause. If the candidate itself hangs, take the defect through a human-owned change or an existing authorized revision path; do not bypass verification or edit a pinned branch out of band. If an earlier flaky check repeatedly uses the rerun, inspect that check and the later failure separately. Another Resume opens a fresh verification pass, not permission to repair unconfirmed evidence.

## Technical changes

### Affected files

*(Populated during tech specs stage.)*

- `apps/control-plane/src/{server,verification-deployment,native-verification,verification-host-files,verification-lease,publication-git}.ts` — native preflight, host process custody and existing checkout and publication guards. Add a host lease module alongside `verification-lease.ts`.
- `packages/core/src/{orchestrator,run-verification,build-pause-verification,pr-publication,run-recovery,control-plane-service,repair-prompt-evidence,routes}.ts` and `packages/persistence/src/repair-lane-repository.ts` — park and restore occurrences, use the existing guarded PR refresh route, validate evidence and settle repair or Resume.
- `packages/api-contract/src/{verification-activity,convergence,openapi}.ts`, `packages/sdk/src/client.ts`, and `apps/web/src/runs/` — wait and phase evidence, attempt-specific log selection, and Activity, gate and recovery rendering.
- `context-agent/wiki/{project-verification,code-map}.md` and `context-agent/decisions/` — record deployment cutover, hold clearance, checkout ordering and occurrence custody. Human-owned contract wording below requires approval before build.

### Changes

*(Added by tech specs stage — delta on the parent feature's tech spec.)*

#### Baseline and scope

Confirmed against `6ba2866` and the authoring checkout. `native-verification.ts` takes `autocatalyst-verification-active` in the run's Git admin directory. Contention returns `blocked` with a hold, without waiting. `publication-git.ts` reads that lease to detect checkout use. `verification-lease.ts` retains a live owner or group, an unreadable record or an inspection-required record. The native owner record lacks a start token; the VM launcher records one. The native command group can outlive the control plane and its in-process timeout. `runPhase` streams output and keeps the tail with `termination: timeout`; after successful cleanup the verification slot currently treats timeout as a failure eligible for repair.

`verifyBuildPause` settles an interrupted executing journal as `verification_interrupted`. The dispatcher holds its slot across the dispatched call and defaults to two slots. Build-pause `safePhases` requires one row per phase and command index, and the log route selects by that pair. The phase wire schema is strict and currently has neither `namedFailure` nor an `interrupted` status. Ordinary implementation verification uses its integration receipt rather than comparing the live target tip. Ordinary PR verification does not currently check that live tip before launch; publication can refresh a moved target automatically. `run-workflows.ts` already maps `pr.verify` with `revise` to `pr.integrate`. Exact-reviewed and repair last-check placements have stronger pins.

Keep existing REST, occurrence, authorization and persistence foundations (ADR-005/006/007, ADR-009, ADR-015, ADR-019 and ADR-025). Apply this change to native execution at `implementation.verify`, `pr.verify`, their repair and last-candidate variants, and native build-pause diagnostics. Skips, reuse, integration without native execution, VM verification and hosted CI checks do not acquire the machine lease. Keep [VM deployment and qualification](enhancement-run-declared-verification-in-an-os-sandbox.md), CI repair admission and repair limits unchanged. No setup optimization, exclusive checkout writers (#270), new scheduler, priorities, worker pool or outside lock interface.

#### Host lease and deployment cutover

Add a machine lease; do not move the checkout lease. All native executors on one OS host share `/var/lib/autocatalyst/native-verification` on Linux or `/Library/Application Support/Autocatalyst/native-verification` on macOS. This holds across projects, tenants, workspaces, control-plane processes and databases. Different OS hosts have independent leases. Co-located native services must share the host process namespace, local filesystem path and service UID. Do not deploy native executors in isolated namespaces or with distinct lock roots. No temporary, network, workspace, project or service-local fallback.

**Breaking upgrade for existing native hosts:** The current non-root service account, including a workstation user's account, qualifies if it meets existing trusted-native policy and all co-located native services use its UID. No new account is required. Before upgrading:

1. Stop all older native-capable services. Prove their verification processes, including orphans, stopped and inspect any existing checkout holds. Do not mix binaries that honor the new lease with binaries that ignore it.
2. Create or verify administrator-controlled non-symlink ancestors without group or world write access. On the local filesystem provision the fixed leaf directory, mode `0700`, owned by the service UID. Provision an empty regular `mutex` file there, mode `0600`, owned by the same UID. Preserve that file and inode. Do not truncate or replace it to clear a hold.
3. Start the upgraded service as that account. Native preflight validates directory and mutex identity, ownership, permissions, local filesystem and support for host locking and process identity probes. Log the sanitized result at startup and recheck on native admission. If provisioning is missing or invalid, stop native verification before launch with `verification_host_lock_unavailable` and link to setup. Keep the service, unrelated work and VM verification available. An unreadable owner record in a valid directory requires inspection, not reprovisioning. After setup, **Resume** rechecks a stopped eligible gate without an edit, subject to the custody rules below.

Inject the lock root, clock and process-identity probes through an internal test seam. Production always uses the fixed root. Tests use temporary private roots, shared by the services only in multi-process tests. Tests need neither administrator access nor the live service lock.

#### Ownership, release, and inspection

Use a nonblocking kernel advisory lock on the stable mutex inode to serialize short owner-record operations on Linux and macOS. The durable owner record, not the mutex, owns the machine across verification. Atomically replace and fsync the bounded record before granting work. Check its generation under the mutex on update, recovery and release. Record run and occurrence IDs, random generation, acquisition time, owner PID and start identity, boot identity, and the released group's ID, leader start identity and boot-relative monotonic deadline when present. Keep the corresponding checkout binding private. Read without following symlinks. Do not expose private paths, process IDs or raw records through the run API.

Take the machine lease before the checkout lease. After admission, track verifier-owned subprocesses including pack and checkout preparation. Use the existing gated-launch pattern: persist group identity and the operation bound in the machine record and the corresponding checkout record before granting the child permission to execute. On a required write failure, close the gate without granting execution. Read-only admission and candidate probes are not verification work. Do not clear a group until its stop is proved, or release the machine before work has drained and checkout lease disposition is known. Scratch deletion failure alone blocks the run without holding the machine if process stop and checkout release are proved. Add start-identity validation for new native checkout records, handle legacy records conservatively, and leave VM and integration lease semantics unchanged.

Do not wait for checkout or integration custody while holding the machine lease. If a local hold or failed custody check prevents launch, release the machine and return the existing local result. Integration and publication do not take the machine lease; publication still uses the checkout guard. A waiter holds neither workspace lease. There is no cycle and the machine lease gives no checkout write authority. #270 may add a writer guard but must not wait on the machine while holding one. Native commands remain trusted, not sandboxed, and must not daemonize or detach workers. Evidence of an escaped worker or uncertainty about process stop requires inspection.

| State | Admission and clearance |
| --- | --- |
| Owner and group proved gone, no inspection flag | Retire the matching generation and admit a contender. A readable record with no group is safe only because no child may execute without a recorded grant. An ordinary record from a proved earlier boot can be retired. |
| Owner gone; group still present before deadline | Keep the lease; show that the previous verification is draining. Poll for proven exit. The recorded deadline survives restart. |
| Orphan persists at deadline, or group identity or absence cannot be proved | Require inspection; keep the lease. Never signal an orphan automatically based on its numeric PID or group ID. |
| Owner PID reused | A mismatched start or boot identity is not the recorded owner. Reclaim only when the group is proved gone and there is no inspection flag. Unknown identity does not mean dead. |
| Explicit `inspectionRequired`, unreadable record, or ambiguous cleanup | Hold for inspection across restart. Show an overdue notice and the inspection procedure if the live owner runs beyond the recorded deadline and normal five-second termination grace. Elapsed time is never permission to launch. |

**Operator clearance:** Stop all native-capable services sharing the lease. Inspect the machine record, service logs and corresponding Git-directory lease. Host logs identify the run and occurrence even when a waiting tenant cannot view them. Verify identity before signaling and prove all prior verification processes stopped, including escaped workers. If records cannot establish stop, use a confirmed host reboot and keep native execution off until inspection is complete. Check that the matching checkout is idle and clean at the expected commit before clearing its checkout hold; otherwise leave that checkout held. Once host process stop is proved, archive or remove only the inspected machine owner record while all services remain stopped. Preserve the mutex and logs. Restart services: open waiters return to admission; stopped occurrences still need authorized Resume. There is no remote force-unlock or time-based deletion.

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
        D->>D: Recheck candidate, target and authority
        alt Ordinary PR target moved and refresh allowed
            D->>L: Release unstarted grant
            D->>S: Close wait and revise to PR integration
        else Admitted
            D->>S: Save executing intent
            D->>V: Acquire checkout lease and run pinned work
            V->>S: Save evidence and any rerun intent
            V->>L: Release after process and checkout cleanup
            D->>S: Settle the exact occurrence
        end
    end
```

Store waiting and executing intents and the consumed rerun allowance in existing open RunStep checkpoint JSON, including the build-pause journal. Bind them to the occurrence, candidate, declaration, executor and applicable integration, approval and repair pins. On contention, record `waiting` and return the dispatch slot without advancing the workflow or marking execution started. Keep per-run deduplication. A one-second service-local availability probe outside the dispatch queue updates changed holder evidence and readmits still-owned waiters through the existing dispatcher. It reserves neither a slot nor the lease. First eligible contender to win the atomic claim in a dispatch slot goes next. No FIFO or starvation guarantee. Wait time does not count toward any command timeout.

Recheck the open occurrence, clean branch and candidate, target rule below, workspace custody, pinned declaration, live host authorization and executor after the wait. Recheck applicable authority and custody before launch, before rerun and at settlement. Do not adopt different checkout contents or an executor on wakeup. Park before any non-replayable execution claim; if needed, relinquish only an unstarted temporary claim under the occurrence guard without carrying writer ownership or allocating a repair attempt. Keep the build-pause convergence checkpoint and pending question.

Cancel through the existing run action, unregister the waiter and invalidate queued wakeups. If cancel races a grant, launch nothing or apply existing abort and drain. Do not signal another run's holder. On shutdown stop local probes without clearing waiting intents. On startup restore still-open unstarted waits, not interrupted executions or repair edits. Settle an executing native intent found after restart as `blocked` / `verification_interrupted` without a repair handoff, even if a reserved rerun had not launched or had exited before guarded settlement. Never replay either attempt in that occurrence. Reconcile the host lease separately; RunStep state is not proof of process stop.

#### Target binding, automatic refresh, and Resume

| Placement | Applicable target | Behavior when it moves |
| --- | --- | --- |
| Ordinary `implementation.verify` | The target in the matching integration receipt plus the clean retained candidate. Do not introduce a live-tip equality requirement. | A newer live tip alone does not prevent launch or same-commit Resume. If the receipt itself no longer applies, use existing branch-preserving `implementation.integrate` where custody permits. Publication still checks its own target. |
| Ordinary `pr.verify` | Compare an authoritative, read-only observation of the live target with the receipt when waking an unstarted waiter and when admitting an eligible stopped Resume. Keep normal branch, review, Docs, draft and published-head checks. | At wakeup, if movement and custody are proved and the existing publication refresh policy permits it, automatically return to `pr.integrate` without launching the stale candidate. On Resume of an already stopped eligible gate, use the same guarded integration path if the target moved. A missing or unproved ref is not evidence of movement. |
| Exact-reviewed candidate, repair last-check, or other stronger pin | Apply existing stronger target, candidate, review and publication checks. | Refresh only through an existing path permitted by those pins. If it is forbidden or custody is unproved, keep the stop and explain the controlling pin. Never relax it or silently substitute a candidate. |

**Automatic refresh of an unstarted ordinary PR wait:** Confirm the retained branch still holds the recorded candidate and all publication custody checks allow refresh. Drop any unstarted machine grant before integration; take no checkout lease and launch no verifier for the superseded occurrence. Atomically settle that occurrence and its wait intent with the existing host-owned `revise` edge from `pr.verify` to `pr.integrate`. Preserve the existing publication refresh source, review and Docs bindings and refresh limit; count this refresh against the existing publication epoch, not a separate budget. Carry the old candidate as the expected integration source; do not treat the observed target as verification evidence. Record the wait's old target, observed new target, and reason `verification_target_refresh` on the closed occurrence. Use existing `blocked` evidence outcome for that non-certifying occurrence, with a `revise` transition, not `fail`; render it as **Not run — target moved; integrating again**. No failed run, repair handoff, repair charge or operator recovery. Existing integration records the actual target and resulting candidate, and the next verification uses normal admission. Keep the late publication checks for movement after admission. If the existing refresh limit is exhausted, follow its existing stop policy. Cancel or stale occurrence races must not create a second transition.

**Explicit Resume from a stopped gate:** Keep `POST /v1/runs/{id}/recover` and the existing request (`mode: resume`; omitted mode keeps policy defaults). For `verification_timeout_unconfirmed`, `verification_rerun_budget_used`, `verification_interrupted`, or `verification_host_lock_unavailable` after provisioning, use the authoritative stopped occurrence and clean pinned candidate; no client-selected SHA. If same-commit custody holds, open a new verify occurrence, bypass pass reuse and give it its own one-rerun allowance. If inside a stopped repair lane, recheck on the same ordinal with its last-check and review context. Where a target refresh is permitted, use existing post-edit integration without an edit merely to refresh. If movement occurs again during a wait, apply the placement rule above. Required branch, ref, hold clearance, review or publication evidence that cannot be proved returns `409` at Resume, with an actionable reason. Keep existing recovery for other failures, conflicts and CI repairs. Resume itself neither starts a model nor charges a repair ordinal; a newly confirmed or direct-repair failure can subsequently invoke existing policy.

#### Rerun choice and cost

| Option | Added check time for one-off failures | Added check time for real failures | Trade-off |
| --- | --- | --- | --- |
| Whole failed check command | 6 × about 10 minutes ≈ 60 minutes | 9 × about 14 minutes ≈ 126 minutes | About 186 minutes across the 15 measured non-timeout passes if all qualify, plus checkout and any setup. Repeats the actual declared command without test identifiers. |
| Only named failed tests through an optional project-declared command | Six targeted runs if supported throughout; otherwise full-check fallback costs about 10 minutes per unsupported case, up to 60 minutes | Nine targeted runs if supported throughout; otherwise full-check fallback costs about 14 minutes per unsupported case, up to 126 minutes | Targeted times were not measured. A targeted pass may miss order, interaction or load failures and requires stable test selection and a safe argument protocol. |

Choose the **whole failed check command**, including for projects that declare no targeted command or reporting wrapper. Use a fresh disposable checkout of the same commit and fresh home, temp and cache directories. Reuse the exact host-created object pack, not the original checkout or its generated files. Repeat that entry's setup if present, then the same check. If it passes, continue with the next entry; do not repeat earlier entries. Hold both leases throughout and give each phase its declared timeout from launch. The cost comparison is check time, not a promise about total elapsed time or savings.

#### Failure decisions and named timeouts

Allow one automatic rerun **per verification occurrence**, not per entry. Save the original evidence and consume the allowance under the occurrence guard before retry preparation. Check tracked state even on a termination. Safety, custody and cancellation take precedence over the table. A disposable checkout mutation does not authorize work through a dirty or held run checkout. A marker cannot rescue a timeout with mutation or unsafe cleanup.

| Result | Initial pass | Rerun |
| --- | --- | --- |
| Check exits normally with a nonzero code and clean tracked state, or times out with a valid named failure and otherwise clean custody | Rerun that entry if the allowance is unused | Confirm the failed command; write one existing repair handoff at a gate with both check results. Do not assert that the same test failed twice |
| Setup timeout or check timeout without usable named failure evidence | Block with `verification_timeout_unconfirmed`, keep partial output, no handoff | Same block; keep both attempts. The first failure alone does not admit repair |
| Proven non-timeout setup failure, tracked mutation, actual output cap, or signal death not caused by cancel, timeout or unproved cleanup | Preserve existing direct repair at a gate when process stop, checkout custody, cleanup and evidence are sound. Do not rerun | Preserve direct repair for that phase, including failed rerun setup. Attach the first failed check as context, not as confirmation of a second check |
| Unproved process stop, cleanup, log persistence, evidence or custody | Technical block and inspection where required. No rerun or handoff. Log I/O failure is not an actual output cap | Same |
| Run canceled or executing service interrupted | Existing cancel or guarded interruption, no repair | Same; no replay or further automatic retry |
| Check passes | Continue | Continue and retain first failure. Mark a fully successful occurrence `passedAfterRerun: true` |

A later eligible check failure after a passing rerun stops as `verification_rerun_budget_used`; it cannot borrow the earlier check's confirmation. Later unconfirmed timeout or direct-repair failure still follows its own row. An unconfirmed timeout takes precedence over output-cap or mutation findings for repair admission. A timeout with a marker but tracked mutation is a technical block without a rerun or handoff; it is not a clean named timeout. Unproved cleanup always blocks.

A project may wrap its check to emit a complete stdout line `AUTOCATALYST_TEST_FAILURE ` followed by a JSON object with exactly one `id` string. Require a nonblank ID of at most 256 UTF-8 bytes and no control characters. Accept complete newline-terminated reports from the current check's own stdout, including across chunks, collected before the timeout and within existing output bounds. Ignore setup, stderr, previous logs, incomplete, invalid and late records. Use a bounded line reader and retain at most 20 distinct names for classification. Set the host-derived phase field `namedFailure: true` when a valid report exists; omit it otherwise. Keep reports in bounded output; do not use IDs in commands or paths or treat them as instructions. No declaration schema or VM protocol change. Native build-pause diagnostics follow the same lock, retry and evidence rules, but always settle into the pending guidance question and never produce a repair handoff.

#### Evidence, API, and repair handoffs

- **Records and phase schema:** Extend RunStep JSON and the build-pause journal; no table, column, backfill or new workflow step. Keep `phases` as initial evidence in declaration order, at most 40 rows. Add optional `rerun: { commandIndex, phases }` with at most one setup and one check at that index. Validate attempts independently against the pin. In the strict `phaseEvidenceSchema` add `namedFailure` as optional literal `true` and add `interrupted` to the `status` enum. Leave `termination` unchanged. On service interruption, map unsettled `running` phase rows to `interrupted`, preserve their log keys and mark retained incomplete output `partial: true`. Leave phases not started as `not_run` and completed phases unchanged. Use occurrence reason `verification_interrupted`; do not turn an interrupted phase into failure or cancellation, invent an exit code, or certify it. Timeout output is also partial. Record the phase intent and log key before launch; finalize logs before relying on them for settlement. Older records without these fields retain their meaning.
- **Pass and reuse:** Keep existing `passed` and `reused` outcomes. Require `passedAfterRerun: true` for a passing native occurrence after a successful rerun. Keep the flag and direct `reusedFromStepId` on reuse. Preserve this distinction in summaries and attestation readers without altering candidate, target, declaration, executor or approval matching. An unstarted refresh, diagnostic, waiter or blocked result cannot satisfy verification.
- **Wait projection:** `GET /v1/runs/{id}/steps` reports open waiters as `outcome: running` with optional `hostWait: { since, state, holderRunId? }`. `since` is UTC; `state` is `busy` or `inspection_required`. Include the holder ID only for an authorized viewer, including in generic checkpoint projections. Do not emit raw host records. Omit `hostWait` from executing and settled results. Publish the refresh reason and associated target evidence via Activity using the existing activity invalidation, not a new event type.
- **Log contract:** `GET /v1/runs/{id}/steps/{stepId}/verification-logs/{commandIndex}?phase=setup|check&attempt=initial|rerun`. Default to `phase=check` and `attempt=initial`. Preserve legacy URLs and SDK calls. Serve exactly the requested phase from that attempt in the owned occurrence. Reuse links to the original logs. Keep `200` text attachment with `no-store` and `nosniff`, `400` for invalid selectors, existing `401`/`403` auth failures, `404` for missing, out-of-scope or unrecorded logs, `410` for an expired recorded log, and sanitized `5xx` for unexpected I/O. Never accept a caller-supplied filename or log key or fall back to a different attempt.
- **Handoff:** For confirmed checks, write one guarded `verification_failed` handoff bound to both attempt records. For direct failures preserve the primary failed-phase field and attach the earlier failure if the direct failure occurred on the rerun. Old handoffs stay readable. Deduplicate by occurrence, attempt, index and phase and pass the appropriate primary result and both relevant records to both repair roles. Keep existing sanitization and prompt limits; include labeled summaries or available tails when logs expire or do not fit. Inconclusive stops and unstarted refreshes do not write a repair handoff or spend another repair attempt. Already-spent attempts are not refunded. Hosted CI triggers and repair caps stay unchanged.

#### Contract wording for owner approval

Approve these passages before build. Point-in-time specs stay frozen. This enhancement supersedes the parent's concurrent native execution rule and qualifies its fail-fast handoff rule for eligible check failures and unconfirmed timeouts. It preserves the non-timeout direct repair cases and automatic publication refresh on a proved target move. ADR-015 is unchanged: readmitting an unstarted waiter, or revising an open PR verification to integration, does not reopen a failed run, re-materialize it for recovery, or replay a started command. Recovery of a failed run still requires the operator.

- `context-human/concepts/orchestrator.md`, **Concurrency**, append: “Native project verification takes one machine-wide lease across projects and control-plane processes. A waiter holds no dispatch slot, checkout lease or integration lease. The existing dispatcher readmits the open occurrence after a host availability check. If an ordinary PR verification is still unstarted and its target moved, the service uses the existing guarded PR integration route automatically when custody and refresh policy permit.” Under **Recovery**, append: “On load, an open native verification that was only waiting for the machine lease returns to admission. This is not recovery of a failed run. An interrupted execution keeps its evidence and requires explicit Resume at a stopped gate.”
- `context-human/concepts/hitl.md`, **Recovery is explicit**, replace “The service does not re-dispatch it on load.” with: “The service does not replay interrupted agent work or started native verification on load. An open native verification that was only waiting for the host lease returns to admission on the same occurrence.”
- `context-human/concepts/run.md`, **Resume and recovery policy**, replace “Nothing re-dispatches on its own: recovery is an explicit operator action (`hitl`).” with: “Recovery of a failed run is an explicit operator action (`hitl`). An open native verification waiting for the machine lease returns to admission on load. An unstarted ordinary PR verification can return automatically to guarded integration if the target moved; that is a workflow transition, not recovery.” Replace “Every recovery is operator-initiated; there is no automatic re-dispatch.” with: “Every recovery of a failed run is operator-initiated. Resume from an eligible native verification stop rechecks the same pinned candidate without an edit when custody still applies. If the placement requires a newer target and its guards allow it, Resume keeps the branch and integrates before fresh verification. Otherwise it refuses the recheck.”
- `context-human/concepts/run-detail.md`, **Activity**, append after the CI repair wait paragraph: “An open native verification shows when it began waiting, links to the holder when the viewer can read it, and shows a host inspection notice when safe release is unproved. If an unstarted ordinary PR verification returns to integration because the target moved, Activity shows that it did not run and shows the target and candidate on the resulting integration. Initial and rerun evidence have separate output links. Interrupted phases are labeled Interrupted. A successful rerun is labeled Passed after rerun; a reused result is labeled Reused pass after rerun and links to the original evidence. At an eligible stopped gate, Activity explains whether Resume rechecks the same commit or keeps the branch and integrates a newer target.”
- `context-human/concepts/api.md`, **Reads and streaming**, add under the run steps read: “Native verification may report `hostWait` with `since`, `state` and an authorized `holderRunId`, separate `rerun` phase evidence, and `passedAfterRerun: true` on passing or reused evidence. A phase may include `namedFailure: true` for a validated current-check report, or have `status: interrupted` when it was running at service interruption. An unstarted PR target refresh records `verification_target_refresh` without certifying verification or failing the run. Reuse links to the original occurrence. Verification log reads accept `phase=setup|check` (default `check`) and `attempt=initial|rerun` (default `initial`), with unchanged run authorization and log retention.” Under **Operator actions and feedback**, add: “Resume through `POST /v1/runs/{id}/recover` can recheck an eligible stopped native verification without an edit. It uses the stopped occurrence's candidate unless the placement requires and permits branch-preserving integration. Resume returns `409` when required custody cannot be proved or the placement forbids the change.”
- Apply the wire changes in `packages/api-contract/src/verification-activity.ts` and `packages/api-contract/src/openapi.ts`, including the phase literal and enum addition on both initial and rerun rows. Document recovery in OpenAPI as: “Resume from an eligible native verification stop rechecks the same candidate or uses the placement's guarded branch-preserving integration route. Required custody or pin conflicts return 409.” No recovery shape, ADR or database contract change.

#### Observability, testing, and risks

Log bounded wait start/end, acquisition, preflight failure, orphan detection, inspection required, automatic target refresh, rerun reservation and outcome, and Resume route selection. Include occurrence, placement, duration and stable reason where applicable; no raw output in service telemetry. Notify on transition to inspection required, not every poll. Long native work still delays other native verifiers but must not consume their dispatch slots. A passing rerun may hide a timing bug if any reader drops its initial evidence.

Use an injected clock and identity probes, private lock roots, neutral commands and explicit barriers. Exercise real process, Git, SQLite and route boundaries without host administration, external services, model calls or CPU timing assumptions. Test process death before and after launch permission, waiting and rerun restarts, and cancellation. Test a target move during an ordinary PR wait and before explicit Resume, plus unchanged implementation behavior and exact-pin refusal. Include schema, OpenAPI and SDK round trips for old records and both new phase values, on initial and rerun rows. Verify that previous output stays readable and that an interrupted row cannot be interpreted as a failure, cancellation or pass.

## Task list

*(Added by task decomposition stage. Planning only; no implementation is authorized by this list.)*

- [ ] **Story: Serialize native verification without blocking dispatch**
  - [ ] **Task: Implement native preflight and the machine lease**
    - **Description**: Validate production provisioning, add isolated test roots, track process ownership, and keep checkout and publication custody intact.
    - **Acceptance criteria**:
      - [ ] Missing or unsafe provisioning stops native launch with `verification_host_lock_unavailable`. Provisioning followed by eligible Resume rechecks without an edit. VM verification and unrelated work remain available.
      - [ ] Two services cannot overlap native verifier work. A dead holder with no group is reclaimed; a live orphan blocks until proved gone; a hung orphan requires inspection. Reused PID, unreadable records and explicit holds cannot release or signal unsafely.
      - [ ] Launch-gate crash tests prove no unrecorded execution. Checkout contention leaves no waiter holding either workspace lease.
    - **Dependencies**: None.
  - [ ] **Task: Park and restore verification admission**
    - **Description**: Persist wait intent, yield the dispatch slot, and readmit the same occurrence through the existing dispatcher with live custody checks.
    - **Acceptance criteria**:
      - [ ] Simultaneous native arrivals verify in turn with full command budgets. Unrelated work and a VM verification proceed while a native run waits at the default dispatch limit.
      - [ ] Waiting gates and build pauses survive restart without creating an interruption or repeating the model turn. Cancel while waiting prevents launch and leaves the holder alone.
    - **Dependencies**: Task: Implement native preflight and the machine lease.
  - [ ] **Task: Refresh an unstarted PR verification when the target moves**
    - **Description**: Apply placement-specific target checks and use the guarded `pr.verify` to `pr.integrate` transition for proved movement at ordinary PR wakeup.
    - **Acceptance criteria**:
      - [ ] A moved target during an ordinary PR wait closes that verification without launch, releases any unstarted grant, and automatically integrates the retained branch. There is no failed run, Resume prompt or repair charge. Activity shows the refresh and the resulting target and candidate.
      - [ ] The same live-tip change alone does not invalidate an ordinary implementation wait. Unknown refs, unsafe branch changes, lost authority, forbidden exact pins and exhausted refresh budgets cannot trigger an unauthorized refresh or launch.
    - **Dependencies**: Task: Park and restore verification admission.
- [ ] **Story: Confirm eligible failures without dropping existing repair paths**
  - [ ] **Task: Classify failures and rerun one clean check**
    - **Description**: Parse the bounded marker, apply the decision table, and save the first failure and rerun reservation before fresh preparation.
    - **Acceptance criteria**:
      - [ ] A one-off failure passes on rerun, retains both logs and spends no repair attempt. A later eligible failure blocks once the rerun is used.
      - [ ] A named check timeout can use the rerun; unnamed or setup timeouts retain partial logs and cannot admit repair. Invalid, incomplete and late markers do not qualify, and an unnamed rerun timeout cannot confirm the first failure.
      - [ ] Proven non-timeout setup, mutation, cap and signal failures retain direct repair without rerun. Failed rerun setup retains first-check context. Log I/O failure, unknown cleanup and cancel create no handoff.
      - [ ] Restart after rerun reservation or during execution keeps evidence and cannot replay the attempt, certify a pass or admit repair.
    - **Dependencies**: Task: Park and restore verification admission.
  - [ ] **Task: Carry both results to repair and route stopped Resume**
    - **Description**: Bind the confirmed pair to one handoff and both repair roles. Reuse Resume for an eligible stopped gate without opening an edit merely to recheck or integrate.
    - **Acceptance criteria**:
      - [ ] Repeated eligible failure admits one repair under the existing cap; both roles see both results. Direct and diagnostic outcomes keep their distinct behavior.
      - [ ] Eligible same-commit Resume uses the recorded SHA, without a model or ordinal charge. A moved target before ordinary PR Resume uses guarded `pr.integrate` and keeps the branch. A newer live tip alone does not change the candidate for ordinary implementation Resume.
      - [ ] Stopped repair rechecks preserve ordinal and review context. Exact-pin, branch and publication custody refusals identify their cause without silently substituting a commit. CI and VM recovery are unchanged.
    - **Dependencies**: Task: Classify failures and rerun one clean check; Task: Refresh an unstarted PR verification when the target moves.
- [ ] **Story: Make waits, interruptions and confirmation results visible**
  - [ ] **Task: Expose attempt-specific evidence and logs**
    - **Description**: Extend the strict phase schema, Activity projection, OpenAPI and SDK. Resolve logs by occurrence, attempt and phase.
    - **Acceptance criteria**:
      - [ ] Old rows parse unchanged. Initial and rerun rows with `namedFailure: true` or `status: interrupted` round-trip through API and SDK validation and match generated OpenAPI. After restart, only unsettled running rows become interrupted; their retained partial logs remain addressable.
      - [ ] Old log URLs return the initial attempt. Invalid, absent, foreign and expired selections return the specified outcomes without fallback.
      - [ ] Original and reused passing receipts preserve the rerun flag. Unauthorized holder IDs and private host details are not projected.
    - **Dependencies**: Task: Classify failures and rerun one clean check; Task: Refresh an unstarted PR verification when the target moves.
  - [ ] **Task: Show operator states and document safe clearance**
    - **Description**: Update Activity, gate and recovery views and the host runbook. Record durable decisions and the code map in agent context and apply only approved human-owned wording.
    - **Acceptance criteria**:
      - [ ] Activity shows holder or inspection state live, labels an automatic refresh as unstarted rather than failed, and distinguishes interruption, initial and rerun output, passing reruns and reuse.
      - [ ] The UI distinguishes automatic refresh, same-commit Resume and branch-preserving Resume. It offers practical guidance for recurring inconclusive stops, not a bypass.
      - [ ] The host procedure covers breaking cutover, failed preflight, PID reuse and unreadable owner records, and requires proof of stop before clearing a hold.
    - **Dependencies**: Task: Expose attempt-specific evidence and logs; Task: Carry both results to repair and route stopped Resume.
