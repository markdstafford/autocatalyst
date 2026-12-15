---
created: 2026-12-15
last_updated: 2026-12-15
status: approved
issue: 270
specced_by: autocatalyst
---
# Enhancement: Coordinate exclusive writers for each run checkout

## Parent feature

[Isolated per-run workspace](feature-isolated-per-run-workspace.md) gives each implementing run its own Git worktree and run branch. This enhancement makes write access exclusive within that checkout without serializing work on unrelated checkouts.

## What

A checkout covered by writer custody admits only one writer at a time. Host operations and writable agents use the same admission boundary. Autocatalyst does not admit the next writer or destructive cleanup until it can prove that the previous writer and its descendants have stopped or lost write access. A denied operation leaves the checkout unchanged and reports why it could not proceed.

## Why

The integration lease does not cover ordinary host commits. A completed provider turn or Session also does not establish that a provider process and its descendants have stopped writing. Starting another writer or removing the worktree on that basis can corrupt or discard work. #270 supplies the custody prerequisite for #233 without changing its approved scope or saved implementation.

## User stories

- A run operator can let a host commit or agent edit proceed without risking concurrent writes to the same checkout.
- A run operator can continue work on independent checkouts while one checkout is busy or held for inspection.
- A run operator can distinguish contention from uncertain custody and recover the same run and checkout when exact evidence is available.
- A run operator can cancel a run without allowing a late writer to race its final checkpoint or cleanup.

## Design changes

No new screen, control, or approval flow. Reuse existing run failure and recovery reporting, step results, and structured logs. Under custody enforcement, `checkout_writer_busy` means a verified current owner has the checkout; retry after it yields. `checkout_custody_unverified` means the service cannot establish safe custody; preserve the checkout and reconcile the evidence. `checkout_writer_unsupported` means the requested launch cannot meet the custody contract and was refused before write enablement. If an unsupported or unattributed writer may already have written to an enrolled checkout, return `checkout_custody_unverified` and retain the hold.

A checkout outside enforcement is **not covered**, not idle. Existing operations on it keep their current behavior, including the known late-write risk. Any caller that requires custody receives `checkout_custody_unverified` with the detail `not_enrolled` and cannot use the legacy path. Only a new, attributable checkout can enter enforcement under this spec; there is no in-place enrollment of legacy checkouts. Under enforcement, cancellation can end the workflow without making the checkout safe to reclaim. Authorized recovery can reconcile ownership of the original enrolled checkout, but cannot substitute a new branch, workspace, step, or finished Session for proof. There is no force-clear control.

## Technical changes

### Affected files

- `apps/control-plane/src/{server,run-workspace-git-port,publication-git,verification-lease}.ts` — compose the common boundary, guard both host Git ports and the spec filesystem, and reuse lease primitives without changing verification lease semantics.
- `apps/control-plane/src/{docs-git,native-verification,verification-vm,verification-host-files}.ts` — distinguish local, shared repository, scratch, and isolated effects; coordinate existing verification holds.
- `apps/control-plane/src/{reviewed-conversation,reviewed-live-conversations,native-history-launch}.ts` — bind fresh, in-memory, and retained launch decisions to custody. Consume supervisor evidence only for the exact reservation it covers.
- `packages/core/src/{orchestrator,execution-run-unit-of-work,spec-authoring-service,spec-approval-finalizer,spec-freeze,startup-workspace-reconciler,run-recovery}.ts` — pass operation identity and preserve typed holds through convergence, recovery, and replay. Reuse guarded records in `packages/persistence/src/domain-repositories.ts` and `agent-conversation-repository.ts` for workflow and attempt attribution.
- `packages/execution/src/{agent-orchestrator-runner,execution-entry-point,agent-provider-adapter,workspace}.ts`, `packages/execution/src/internal/workspace-*.ts`, and the registered Codex, Claude, and OpenAI agent adapters — cover effective write access at launch, reattach, shutdown, and workspace lifecycle seams. Adapter work beyond existing proof boundaries is conditional on review below.
- Existing package and control-plane suites in `.github/workflows/ci.yml`; update `context-agent/wiki/code-map.md` and record durable decisions during implementation. No new database table, endpoint, or workflow step.

### Changes

#### Scope and prerequisites

Follow the [workspace](../concepts/workspace.md) and [execution runtime](../concepts/execution-runtime.md) contracts and ADRs 003, 004, 020, and 021: a co-located host, shared Git repository, canonical run worktree and scratch root, and durable service state. Custody covers the worktree, real index, per-worktree Git admin state, run-owned refs even when written from the host clone, and destructive lifecycle operations on the enclosing run directory. Shared repository maintenance still needs its own coordination; a permit cannot authorize writes to another run's refs or admin state.

Stop at admission, release proof, and recovery of custody. No external-head adoption, adopted range, independent review, fresh exact-head evidence, or publishing changes. Preserve #263 loopback and its isolation policy. Live provider validation, production enrollment or legacy migration, service rollout or restart, and Mac test reservation are excluded. Restart tests replace disposable fixture processes only.

#### Production entry-point map

| Entry point | Current effects | Required change under enforcement |
| --- | --- | --- |
| Ordinary host Git: `createRunWorkspaceGitPort.commitFiles` and `captureCheckpointRef`; convergence and layered convergence | `status` can refresh the index before staging. Ordinary and path-only commits, verification rework's prepared commit and guarded branch update, and checkpoint `update-ref` mutate Git state. | Admit before the first possible mutation, including an index refresh. Hold through subprocess effects and preserve existing commit-effect receipts. |
| Specs: `createNodeWorkspaceFilesystem` and `createNodeWorkspaceGit` in `server.ts`; authoring, approval finalization, and freeze | `mkdir`/write and a separate `add`/commit can write files and verify staged bytes. Some writes stage a standalone draft; reviewed candidates can instead be scratch-only. | Guard both ports. Use one permit through the expected-checkout and bytes checks, write, and commit when they form one effect. Guard standalone draft writes separately. Keep containment and exact-bytes checks. |
| Integration and repair: `publication-git.ts` and repair lanes in `orchestrator.ts` | `integrate` pins/fetches and merges. Retained conflicts can admit a repair agent. `commitRepairEdits`, `prepareRepairCleanup`, `completeRepairMerge`, `resetRepairMerge`, and `abortRepairMerge` mutate checkout or run Git state. | Share admission for these local effects. Retain exact branch, source, target, and edit checks. A repair reservation excludes outsiders while the provider writes but grants no concurrent host write authority. Commit, reset, or abort only after matching proof and a guarded handback. Losing an in-memory reservation is not proof. Keep remote and publication behavior unchanged; account for local ref and helper effects separately from remote-only calls. |
| Docs: `createDocsGit.prepare`, `prepareHuman`, `apply`; `orchestrator.reconcileDocsOperation` | The provider proposes edits under read-only policy. Preparation uses a temporary index but writes shared Git objects. Apply moves the run ref and changes the real index and files; startup may replay it. | Guard checkout-dependent prepare/apply effects and retain the guarded Docs operation receipt. A temporary index is not the real index. Reconcile custody before replay. |
| Verification: server preparation, `native-verification.ts`, `verification-vm.ts`, `verification-host-files.ts` | Preparation can provision. Candidate packaging reads Git and writes bundles/logs outside the checkout. VM commands use a separate candidate; native commands use a temporary checkout but may have ambient host access. Existing verification leases have distinct stop contracts. | Coordinate verification start, any conflicting write, and cleanup through one admission decision, not a check-then-acquire between two locks. Allow overlap only when the verifier is proved isolated from canonical Git/worktree state and any resources cleanup would remove. Preserve existing job leases, VM proof, and native inspection semantics. A different `cwd` does not prove isolation. |
| Provisioning and cleanup: server materialization and recovery, `startup-workspace-reconciler.ts`, execution provisioner/pruner/teardown/driver | Validation of an existing workspace may only read. Creation, replacement, rollback, admin prune, branch changes, canceled-tail checkpoint and removal mutate state. Some teardown/prune seams are exported, whether or not scheduled by the server. | Claim before creation or destructive checks even if the repo/admin path is absent. Hold through rollback or checkpoint and removal. Scope shared admin pruning so it cannot erase another held checkout's metadata. An unbound orphan or missing worktree does not prove custody. |
| Observations and side writes | Fixed-object reads such as `rev-parse`, `ls-tree`, `cat-file`, and object-only diff with helpers disabled do not write. `status`, external diff/filter/fsmonitor helpers and optional index updates are not assumed read-only. Results, model memory, review projections, private history, and logs write outside the checkout when contained. | Inspect actual permissions and commands, not roles or intended output. Provably non-writing reads, direct calls, and truly read-only providers need no writer permit. Keep resource guards for scratch or private state used by a live process; no read or clean-state result establishes custody. |

#### Admission, activation, and interim behavior

Reuse the integration lease pattern: an atomic claim, durable owner record, and launch barrier. Do not reuse its dead-PID/group reaper or unconditional removal for custody. Per-worktree Git admin cannot hold the sole owner record: it may not exist before provisioning and may disappear during removal. Store custody in protected service state outside removable run roots and writable agent grants, reusing the lease record and atomic-write pattern. Existing verification lease records stay in place and act as interlocks; they do not grant another route to write the checkout. No new database table is proposed.

Resolve the slot from trusted workspace configuration and persisted run metadata, including project root overrides. Normalize aliases to the same slot. Validate the parent chain before creation and verify the actual filesystem identity, run ref, and Git admin binding after admission. A path remap, different run, or changed worktree incarnation cannot displace a hold. Keep a durable idle marker for enrolled slots; a missing marker, lost configuration value, or lookup error cannot downgrade an enrolled checkout to legacy behavior.

**New checkouts only.** Enrollment starts with trusted provisioning for a newly allocated run and an unused canonical slot with no prior write grant. Record the first owner as the provisioning operation before its first mutation. Create the first idle marker only after that exact operation has finished and can no longer write. A legacy checkout, or one of unknown provenance, cannot be marked idle by reconciliation in #270. Do not infer newness from a missing worktree, missing Git admin, lack of a reservation, clean Git, a closed Session, a missing PID, or a receipt for a different writer. Recreating the old checkout at the same slot does not make it new. Existing checkouts stay outside enforcement; this spec defines neither legacy migration nor destructive reprovisioning as a way to obtain custody. An enrollment request for such a checkout returns `checkout_custody_unverified` with `not_enrolled`, creates no idle marker, and does not alter the checkout.

**Activation is all-or-nothing for a checkout and the writer paths that can reach it.** Until every eligible host and provider writer, including retries, fallback, reattach, repair, and startup/cleanup, has a verified path through the common boundary, the checkout remains explicitly outside enforcement. Ordinary cold and in-memory launches and their host commits continue on the existing path; neither issues a #270 custody claim. Guarded host and provider code can be exercised together in fixture composition, but a host-only gate must not take effect for a checkout still reachable by a legacy writer. Do not activate if an older service process or a possible outstanding writer can bypass the boundary. Once enrolled, never fall back to a legacy writer on an error or unsupported route. This spec does not authorize production activation or enrollment.

The owner record binds tenant, run, canonical slot and incarnation, a fresh owner token, writer kind, operation ID, occurrence and attempt where applicable, and an exact launch identity and proof source. Host lifecycle actions without a step use an operation ID. Guarded RunStep and reviewed-attempt records supply workflow authority and recovery context, not exclusion. `updateCheckpoint` guards one occurrence; `reviewed_dispatch_attempts` covers a limited set of steps and roles. Neither excludes another occurrence, host effect, or cleanup.

#### Cross-process transitions and crash consistency

Use the shared service SQLite database as a short mutual exclusion guard, not as a second copy of custody. Begin a write transaction that acquires the write lock before reading the lease. While holding it, validate the current record and exact owner token, write and sync a replacement in the same directory, atomically rename it over the record, and sync the directory. Sync any newly created parent before relying on it. End the transaction without a parallel ownership write in SQLite. Expose a permit or acknowledge a handoff only after both durable publication and successful exit from the guard. All participants use this same coordinator and state location. Do not hold the transaction across a subprocess, provider call, or shutdown wait.

- **Before rename:** A crash or transaction abort leaves the previous record authoritative; a temporary file is not an owner or permit. No write can start on the strength of that unpublished claim.
- **After rename, before directory sync or transaction exit:** SQLite rollback does not undo the rename. Re-enter the guard, read the canonical record, validate and sync it before relying on it. If the prior valid record survived, apply its rules: an old owner remains held; a prior idle record precedes a claim that could not have enabled writes. If a new owner is visible, retain that claim even if no permit was returned, until exact stop or no-launch proof clears it. A replacement idle record or handoff can only have been written after matching proof, stored with the transition; verify that binding before relying on it. Missing, malformed, unsyncable, or contradictory state stays held.
- **After the transaction ends:** The synced record is already authoritative even if the caller dies before receiving the result. There is no transaction-ends-before-rename success path; test this ordering. Exceptions or lost acknowledgments are not release evidence. Token/incarnation comparison under the guard prevents a delayed release from retiring a successor.
- **Lock wait:** Use a bounded wait. `SQLITE_BUSY`/`SQLITE_LOCKED` exhaustion without a guarded read returns `checkout_custody_unverified` with `coordinator_unavailable` and a retry hint, not a claimed conflict. Return `checkout_writer_busy` only after a guarded read confirms a current owner. Open, validation, sync, or coordinator errors grant no permit. If the deployed participants cannot share this guard or protect the file, stop for review rather than falling back to process-local state.

```mermaid
sequenceDiagram
    participant A as Agent launch path
    participant C as Checkout custody
    participant P as Writer boundary
    participant H as Host Git port
    A->>C: Claim checkout for exact attempt
    C-->>A: Durable permit
    A->>P: Enable writes
    H->>C: Request commit
    C-->>H: Known owner; deny without mutation
    A->>P: Request seal or write revocation
    P-->>C: Exact stop or revocation proof
    C->>C: Check identity and retire owner
    H->>C: Retry commit admission
    C-->>H: Durable permit
```

#### Writer lifecycle and recovery

1. **Launch:** Check workflow authority and effective access before `AgentProviderAdapter.startSession` or any earlier writable preparation. Enforce the permit at spawn, tool/sandbox grant, and native turn submission. Record the writer before enabling writes. A retry gets a new attempt binding. Accept no-launch evidence only if the host-controlled barrier proves the grant was never enabled and cannot later become enabled; otherwise assume the writer could have started.
2. **Reattach:** `reviewed-conversation.ts` chooses live reuse, retained resume, or fresh/fallback. Rebind an authorized turn to an exact still-owned resource under the guard, never from a stale handle, cached state, or transport reconnect alone. Do not launch a fallback writer while the prior one may write. To permit host effects between turns while preserving live reuse, prove that checkout writes were revoked for the idle resource; if the resource must stop instead, do not claim that this preserves live reuse.
3. **Completion, cancellation, and failure:** `execution-entry-point.ts` buffers the terminal result through normal close/validation, and `agent-orchestrator-runner.ts` closes the session, adapter, and connection. These are protocol/cleanup milestones, not custody evidence. Keep ownership after stream completion, failure, transport loss, timeout, or a shutdown request. A synchronous host effect can finish on return only if it cannot schedule further writes. Git hooks, filters, helpers, or background maintenance that can keep writing after the command require exact stop or revocation evidence too. A final checkpoint or cleanup takes a new permit or a serialized handback with exact proof.
4. **Restart:** Check durable ownership before startup workspace reconciliation, Docs replay, verification/build-pause recovery, repair redispatch, or destructive recovery under enforcement. Terminal events, cache eviction and `onClose` can request shutdown but do not retire owners. Apply trusted exact proof even if the original occurrence closed; duplicates are idempotent and stale proof cannot affect a successor. Fail closed on missing, stale, unsupported, malformed, or conflicting evidence. PID disappearance, process-group absence alone, elapsed time, clean Git, or a closed Session or RunStep never releases custody. Recovery preserves the same run, branch, checkout, and working state; it does not enroll a legacy checkout.

#### Smallest viable design and human decision

Acquiring the current integration lease in `commitFiles` would protect one seam but not spec writes, provider start/reattach, or deletion. Its current process-group reaper can clear a hold while a descendant outside the group still has write access. A RunStep compare-and-set cannot guard across different occurrences or operation types. The minimum admission candidate is the shared lease above with existing guarded records for attribution. No additional storage primitive is indicated by the current evidence; prove serialization, crash behavior, and isolation of the record before proposing any replacement.

**A runtime proof extension is expected for ordinary writable launches.** Current close and reuse APIs cannot provide the required receipt. #205 already supplies an exact `sealed_and_exited` result for a supported retained reservation. `native-history-launch.ts` matches tenant, run, generation, writer and descendant group; link that reservation to the checkout incarnation and attempt before enabling writes. The result applies only to that reservation. It is not evidence about the absence or end of another writer and cannot establish a legacy checkout's initial custody.

| Mode | Boundary that must be proved | Smallest candidate for separate review |
| --- | --- | --- |
| Ordinary Codex cold, retry, or fresh fallback | `codex-app-server.ts` closes the client and signals the immediate App Server process. Proof must cover the App Server, write-capable tool/helper descendants including ones outside its original process group, and their checkout access. | Extend the #205 reserve/enable/seal/exited pattern to the ordinary launch without assuming retained history, changing login, or changing the provider's isolation policy. |
| Writable in-memory Codex/Claude reattach | `reviewed-live-conversations.ts` coordinates a live resource; retirement/close and an idle turn are not receipts. The live App Server or SDK/CLI tool resource, its descendants and inherited handles must be covered across turns. | Use the same exact launch boundary and add verified revocation and regrant between turns if host writes must proceed while the resource lives. A stop-only extension cannot meet that compatibility requirement. |
| Ordinary Claude SDK and OpenAI sandbox paths | Query/session close does not give the host an exact descendant or grant receipt. Cover the Claude CLI/tool descendants, and the OpenAI local sandbox worker, mounts/handles, and any queued synchronization or writeback that can reach the checkout. | Reuse a trusted boundary only if it can report that entire access scope; otherwise a provider-specific revocation/stop extension is needed. A wrapper around a transport is not sufficient. |
| Host subprocess effects and native verification with ambient access | A host Git/configured helper or native verifier may still write after the parent exits. Distinguish isolated jobs and bounded host effects from commands that can outlive their owner. | Use existing exact stop proof where applicable; otherwise prove the supported command cannot leave writable activity or bring that bounded command/helper scope to review. Do not treat legacy group disappearance as proof. |

Limit any extension to one recorded checkout incarnation, writer and attempt, from the first grant to exact stop or verified revocation, including inherited access and deferred writes. Do not design a new general-purpose sandbox, widen #263, or enroll a provider as part of this decision. The existing evidence establishes the interface gap; it does not qualify an extension on a real host.

The authoring run stops at `spec.human_review`. The decision for the human is whether to approve the bounded evidence plan and keep the work inactive, or separately authorize a specified extension once the reproduction demonstrates its need. Approval of this draft does not authorize that extension. If the cold or in-memory path requires a new primitive or an expansion of the supervisor's supported boundary, stop after producing the neutral reproduction and return to human review **before building it or activating any writer gates**. The remaining wiring and completion criteria below are conditional on an accepted proof path. #270 is not complete if new checkouts under enforcement cannot support ordinary writer paths with their current behavior, including supported reuse. #233 must not rely on a partial result or treat an existing unenrolled checkout as idle.

#### Security and observability

Derive identities from trusted service state, never a prompt, provider output, or writable scratch. Prevent writers from altering records or proof sources. Keep tenant, path, and authorization checks in addition to custody. The boundary does not police arbitrary administrator writes; suspected unattributed access blocks admission and cleanup under enforcement.

Report the typed code and safe run, operation, and attempt identifiers through existing status, recovery, and log surfaces. Distinguish an ineligible legacy checkout from an ongoing hold on an enrolled one. Include whether to wait for a known owner, retry unavailable coordination, or reconcile absent or conflicting proof. Log claim, refusal, shutdown request, proof decision, and recovery outcome. Track hold age for inspection, not expiry. Do not log account or native handles, secrets, raw receipts, or subprocess payloads.

#### Testing and qualification

Use temporary local worktrees, a shared fixture DB, protected state, and scripted providers in existing hosted CI. Use pipes or explicit acknowledgments for ordering; timeouts only bound tests. Test the actual `createRunWorkspaceGitPort.commitFiles` port against a composed server/runner/adapter with substituted transport, in both admission orders and with separate fixture service processes. A denial must leave worktree bytes and entries, index bytes, HEAD/run refs and checkpoint refs unchanged. Prove two independent checkouts can both remain at a write barrier. Verify uncontended spec commits, Docs replay, integration/repair handback, verification interlocks and canceled checkpoint/pruning. Exercise legacy composition without proof, guarded composition with proof, and an attempted mixed composition: the first keeps existing behavior without a custody claim, the second enforces custody, and the third cannot enable it.

- **Initial enrollment:** On an existing legacy checkout, pause a descendant of a prior cold writer before a late write. Let the immediate child exit and the Session close while Git is still clean. Request enrollment and assert `checkout_custody_unverified` with `not_enrolled`, no idle marker or writer permit, and no change to files, refs, or Git admin state from the request. Release the barrier and observe that the descendant could still write. Also assert that a missing worktree or admin record for a used slot is not treated as a new allocation. In the positive case, first provisioning of a new attributable checkout holds an owner record before touching the checkout; a contender cannot use the slot until exact provisioning completion is recorded and the first idle marker is published.
- **Admission and durability:** Pause contenders on different occurrences; hold one at the real commit or provider seam. Pause stale retirement, install a successor, and prove the stale token cannot remove it. Remove fixture Git admin without dropping a stable hold. Kill the coordinator fixture before rename, after rename before directory sync, after directory sync before transaction exit, and after transaction exit before reply. Exercise claim and proof-based retirement, transaction abort after rename, and a second process timing out on the guard. Assert the canonical record and fail-closed mappings above, no writer enablement before the durable acknowledgment, and no unlock on uncertain state. Process death is not a power-loss test; exercise old/new recoverable record cases separately and list filesystem durability for qualification.
- **Shutdown reproduction for review:** Launch a scripted App Server stand-in through the cold composition. A child outside the parent's group keeps a writable checkout handle, closes inherited transport descriptors, and waits on an explicit barrier. Emit a terminal result, close the stream, observe parent exit, and release the child to write a sentinel. At the legacy host seam demonstrate admission despite the still-writable child; in guarded fixture composition assert no host commit or cleanup is admitted. Record the missing exact #205 reservation/receipt for that cold launch. Repeat at the ordinary host commit seam with a neutral helper if its supported command can leave writable descendants. The deterministic fixture is planned evidence, not a claim that these tests have already run.
- **Revocation, reattach, and restart:** Test an already open handle or queued writeback after a claimed revocation point. Replace the owning service fixture process while the writer is still blocked at its barrier. Reopen the same state and deny new writers and cleanup until matching proof arrives. Cover normal completion, proven no-launch, failure after enablement, cancellation, transport loss, valid same-owner reattach, stale reattach, and missing, stale, conflicting or unsupported receipts. Verify a supported recovery uses the same checkout and that the next writer succeeds only after exact proof.

Hosted CI runs on `ubuntu-latest`. It establishes fixture ordering, persistence across fixture-process replacement, exact evidence matching, and representative Git/adapter wiring. It does not qualify macOS host behavior: report `/bin/ps -o lstart` and process start-token semantics, process-group and descendant containment/termination, and file/directory `fsync` and rename durability on the host filesystem separately. Also list unqualified real provider binaries, SDKs, inherited handles and sandbox writeback behavior, supervisor guarantees, and production permissions. Do not perform live qualification or reserve a Mac for this work. Confirm #263 isolation and fallback rules remain unchanged.

## Task list

- [ ] **Story: Establish the proof boundary before enabling custody**
  - [ ] **Task: Reproduce current custody gaps**
    - **Description**: Use the real host commit seam and a scripted cold launch in temporary checkouts to reproduce the admission bypass, late write, and missing reservation. Identify any additional host-helper or delayed writeback scope.
    - **Acceptance criteria**:
      - [ ] A deterministic barrier permits a descendant write after terminal/stream completion and immediate-child exit, and the current host commit seam is shown to admit a mutation without exact proof.
      - [ ] Review evidence names the failing modes and exact scope in the proof table; any required extension is held for separate human approval, not implemented by this task.
    - **Dependencies**: None
  - [ ] **Task: Implement guarded checkout admission**
    - **Description**: Subject to the proof decision above, reuse the lease record and shared coordinator to implement token-checked transitions in protected state. Keep enforcement confined to complete fixture composition until a separate activation decision.
    - **Acceptance criteria**:
      - [ ] Alias collisions, stale retirement, partial persistence, missing enrolled state, and lock-wait exhaustion obey the documented transition and error rules; independent checkouts can write concurrently.
      - [ ] Fault injection at each listed file/transaction boundary shows no premature permit or unsafe release. No database table or verification policy is added or changed.
    - **Dependencies**: Task: Reproduce current custody gaps; accepted proof path at the human decision above
- [ ] **Story: Enforce custody in the composed host and provider lifecycle**
  - [ ] **Task: Bind writable provider starts and reattach**
    - **Description**: Pass the exact permit to launch/attach, cover retries and fallback, and wire only proof sources accepted at review. Do not allow an unproved path to enter guarded composition.
    - **Acceptance criteria**:
      - [ ] Stale handles, uncertain launches, and unsupported fallback cannot enable a second writer.
      - [ ] Uncontended supported launches and reattach keep their auth, tools, outputs, and reuse with verified custody.
    - **Dependencies**: Task: Implement guarded checkout admission
  - [ ] **Task: Verify shutdown and reconcile exact ownership**
    - **Description**: Carry exact proof through completion, failure, cancellation, transport loss and restart. Propagate typed holds without overriding original custody evidence.
    - **Acceptance criteria**:
      - [ ] A late fixture writer prevents host mutation and cleanup until exact exit or revocation evidence permits progress on the retained checkout.
      - [ ] Restart retains unresolved owners and retires only the exact owner on proof, even after occurrence closure.
    - **Dependencies**: Task: Bind writable provider starts and reattach
  - [ ] **Task: Gate ordinary commits and spec writes**
    - **Description**: Guard host Git and filesystem operations before the first possible mutation. Use one permit for composite spec effects; compare the coupled gates in fixture composition rather than activating a host-only gate.
    - **Acceptance criteria**:
      - [ ] The actual commit port and composed provider reject each other in both orders across fixture processes; denial changes no files, index, or refs.
      - [ ] Uncontended committed outputs and spec stages are unchanged. Legacy composition makes no custody claim, and mixed host-only enforcement is refused.
    - **Dependencies**: Task: Verify shutdown and reconcile exact ownership; Task: Bind writable provider starts and reattach
- [ ] **Story: Preserve custody across compound effects and recovery**
  - [ ] **Task: Coordinate integration repair Docs and verification**
    - **Description**: Wire secondary Git writers and verification interlocks. Use serial host/provider phases for retained merge repair and preserve existing operation receipts.
    - **Acceptance criteria**:
      - [ ] Repair cannot mutate from the host during the provider phase, and Docs replay and verification preparation cannot bypass a hold.
      - [ ] Uncontended operations retain their results; verification isolation and existing release rules are unchanged.
    - **Dependencies**: Task: Gate ordinary commits and spec writes
  - [ ] **Task: Guard provisioning recovery and destructive cleanup**
    - **Description**: Enroll only at attributable first provisioning. Claim before creation, replacement, rollback, canceled checkpoint, and removal. Check custody before mutating startup reconciliation or recovery; cover lower-level lifecycle seams.
    - **Acceptance criteria**:
      - [ ] A legacy checkout with an unproved prior writer cannot be enrolled or marked idle, even after apparent shutdown; refusal makes no changes. A new checkout records provisioning ownership before creation and becomes idle only with completion proof.
      - [ ] Missing or replaced worktrees, unattributed orphans, and unresolved owners cannot bypass custody or be destructively cleaned up under enforcement.
      - [ ] Proven-safe recovery retains the same checkout; uncontended lifecycle effects preserve worktree and branch retention rules.
    - **Dependencies**: Task: Verify shutdown and reconcile exact ownership; Task: Implement guarded checkout admission
  - [ ] **Task: Document the proof boundary and CI coverage**
    - **Description**: Include neutral regression coverage in hosted CI, update the agent code map and decision notes, and list platform qualification gaps without rollout or enrollment.
    - **Acceptance criteria**:
      - [ ] Hosted CI covers both admission orders, independent checkouts, legacy enrollment refusal, stale proof, late writes, process replacement, and no partial activation without live credentials or a reserved host.
      - [ ] The record distinguishes Linux fixture evidence from unqualified macOS and provider behavior and confirms #233 and #263 are unchanged.
    - **Dependencies**: Task: Coordinate integration repair Docs and verification; Task: Guard provisioning recovery and destructive cleanup
