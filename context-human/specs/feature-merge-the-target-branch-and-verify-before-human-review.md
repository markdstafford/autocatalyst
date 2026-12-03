---
created: 2026-12-03
last_updated: 2026-12-03
status: complete
issue: 230
specced_by: autocatalyst
---
# Merge the target branch and verify before human review

## What

Autocatalyst brings a run up to date with its target branch before building and again before running the project's checks. The implementation reviewer sees what ran, what passed, and which commits were checked. If the project has not declared checks, the reviewer sees that none ran.

A merge conflict or failed command stops the run at the failing step, with evidence in Activity and a durable handoff for the future repair workflow. A person can recover the run without bypassing verification. If the target moves after implementation review, Autocatalyst integrates and verifies the new candidate before opening a pull request.

## Why

PR CI is often the first time a run executes the full project suite. Accomplice PRs 59, 62, 74, 75, 77, and 78 exposed integration, target-drift, or packaging failures after publication. The diagnosed failures were reproducible locally. Reading diffs and writing manual testing guides did not catch them.

Running the project's checks before review catches those failures before a person approves the build. Showing the tested commits lets the reviewer judge what the results cover.

## Personas

- **Enzo: Engineer** — Declares project checks, inspects the evidence, and tests and approves completed work.
- **Phoebe: PM** — Approves specs and can tell whether a run is checking its work, stopped, or ready for review.

## Narratives

### Fix a failing check before review

Enzo registers a service suite that binds to a loopback port assigned by the operating system. The target moves during build. Autocatalyst integrates it, installs from the combined candidate's lockfile, and runs the suite. A test fails. The run stops before approval, and Activity shows the command, exit status, and output.

Enzo selects Resume. The same run goes back through build with the failed phase, command and output attached. The implementer uses that evidence to fix the defect and the build reviewer sees the same evidence. Autocatalyst integrates and verifies the new candidate and shows the passing result alongside the manual guide. The original failure remains in Activity. A failed install follows the same path and marks the check as not run.

### Resolve a target conflict before publication

Enzo approves a build whose checks passed. The target moves before publication and the merge conflicts. Activity shows the conflicting paths and the source and target commits. Autocatalyst aborts its merge and does not open a PR.

An authorized host operator resolves that exact merge on the retained run branch and commits it. Enzo selects Resume. Autocatalyst validates the resolution commit, integrates the current target, and takes the changed candidate through build, verification, and review before publication. If the target has moved again and the new merge conflicts, Activity reports the new conflict. If the original target had not moved and the prior pass still applied, finalization would instead have reused that pass without rerunning commands.

## User stories

**Fix a failing check before review**

- Enzo can declare named checks in order, including setup and a required platform when applicable.
- Enzo can configure service checks to run concurrently without sharing a fixed port or writable cache.
- Enzo can see which candidate and target were checked, when they were checked, and which phases did not start.
- Enzo can send a failed run back to build with the evidence needed to investigate the failure.
- Phoebe can distinguish checking, a stopped run, no configured checks, and a build ready for review.

**Resolve a target conflict before publication**

- Enzo can see the conflicting paths, pinned commits, and cleanup state.
- An authorized host operator can resolve the pinned merge on the retained branch without discarding the run's work.
- Enzo can Resume a valid resolution or see why the run cannot safely resume.
- Enzo can distinguish a fresh PR-stage check from a reused pass or an attested Docs or freeze change that was not separately executed.
- Enzo can revisit work without approving or publishing from stale evidence.

## Goals

- Integrate before fresh build and again before verification in `feature`, `enhancement`, `bug`, and `chore`. Open `implementation.human_review` only with a pass for the integrated candidate or a record that no checks were declared.
- Stop on conflict or failed setup or check. Commit exactly one repair handoff per failed occurrence, expose evidence, and do not advance to approval or publication.
- Recover a real conflicted run after a host operator's committed resolution, and recover a failing check through an evidence-informed build. In both cases require verification before review.
- Give each reached integrate and verify slot a durable Activity row. Preserve #201 publication safeguards, verify a moved target, and reuse a pass only when it still applies.
- Demonstrate two overlapping native verification occurrences whose service checks pass without port or writable-state contention.

## Non-goals

- Implementing #231's handoff consumer, automatic repair dispatch, retry and exhaustion, automatic returns, or demonstrations of production repair wiring. This feature ships before #231 and does not add a stub repair step, repair flag, or new recovery mode.
- Changing #201 required-CI admission or replacing PR CI.
- Redesigning Activity, project settings or the testing guide; discovering checks from repo files; providing a bypass; or adding a remote runner fleet or network proxy.
- Supporting fixed-port suites or suites that require shared writable host state on the native executor.
- Changing `file_issue` or `question`, rewriting completed history, or withdrawing a published PR.

## Design spec

### Review and recovery flow

```mermaid
flowchart TD
    A[Open run Activity] --> B{Implementation integration and verification}
    B -->|Pass or no checks declared| C[Implementation review: evidence and guide]
    B -->|Command failed| V[Stopped: inspect phase evidence]
    B -->|Merge conflict| M[Stopped: inspect paths and pinned commits]
    C -->|Approve; complete Docs if applicable| P{PR integration and verification}
    P -->|Pass, reuse, or no checks declared| F[Existing final reviewer and publication guards]
    P -->|Command failed| V
    P -->|Merge conflict| M
    M -->|Host operator commits the pinned merge resolution| R[Resume: validate run branch and recovery input]
    V -->|Resume| R
    R -->|Accepted| I[Integrate and build with failure evidence]
    R -->|Missing resolution or unsafe workspace| S[Remain stopped; show reason]
    I --> B
    B -->|Technical block| T[Stopped: correct prerequisite and Resume]
    P -->|Technical block| T
    F -->|Advance| Q[Open PR and show PR review]
    F -->|Existing material-change review decision| U[Existing human review route]
```

### Activity and review evidence

- **Activity:** Reuse the step list and disclosures. Label occurrences Before build, After build, or PR finalization. Show running, integrated, conflict, passed, failed, blocked, canceled, skipped, or reused as applicable. An already-integrated target is a success, not a skip. On conflict show paths, the source and target SHAs, and whether cleanup restored the source.
- **Verification detail:** Show tested and target commits, timestamp, and execution mode. Show each started phase's check name, command, actual platform, exit or termination status, duration, safe output tail and retained log link. Mark unopened phases `Not run`. Reuse links to the original pass rather than inventing an execution time or exit status. Show both evaluated and tested commits if an attested change separates them.
- **Implementation review:** Show evidence attached to this gate, not merely the latest Activity item. For a project without checks, show “Not run — no project verification declared.” Keep the guide and feedback controls. At an older gate without evidence, show “Verification required” and do not accept approval from that occurrence.
- **Stops and recovery:** For a failed command, say Resume sends the candidate back to build with the failure evidence. For a conflict, say an authorized host operator must commit the resolution of the recorded source and target on the retained run branch before Resume will work. Link to the host procedure. Do not suggest repeated Resume without a resolution, or show “repair queued” or attempt counts. For a technical block, name the prerequisite to correct. If cleanup is unproved, show why recovery is blocked. No new button, Skip Verify control, or setup-specific action.

## Tech spec

### Introduction and overview

Use the [workflow catalog](../adrs/adr-025-workflow-step-catalog.md), [workspace](../concepts/workspace.md), [domain model](../concepts/domain-model.md), [API](../concepts/api.md), and [settings](../concepts/settings.md) contracts. Reuse [Activity](feature-web-show-progress-and-activity.md), keep the [testing guide](feature-testing-guide-after-build.md) commit-neutral, and extend [#201 publication](feature-pr-integration-and-ci-repair.md). #225 supplies registry hostname data, not a callable system-step sandbox. #231 consumes the handoff in a later release; it is not needed to build or ship this feature.

The **source** is the committed run tip before integration; the **target** is the exact commit fetched from the PR base ref; the **candidate** is the committed tip after integration. A **passing receipt** is host-recorded evidence that all pinned commands passed for one candidate and target. A **repair handoff** is immutable failure evidence and a return slot for #231, not a queued attempt.

### System design and architecture

```mermaid
flowchart LR
    P[Project API and SQLite] --> O[Core orchestrator and workflow catalog]
    O --> G[Shared Git integration port]
    O --> V[Verification execution port]
    V --> H[Native subprocess in disposable checkout]
    V --> S[Run scratch: phase logs]
    O --> D[RunStep outcomes and handoffs]
    D --> A[Steps API, Activity, and gate]
    S --> L[Authorized log read]
    D --> R[Manual recovery planner]
    R --> O
```

Extend `PublicationGitPort.integrate` and its host implementation in `apps/control-plane/src/publication-git.ts`. Compose one `VerificationExecutionPort` for executing the pinned declaration, returning typed phase results and log references, and accepting cancellation. A stronger backend can use the same port, declaration and receipts. Core owns routing and recovery. Neither system step launches an agent or creates an agent `Session`.

```mermaid
sequenceDiagram
    participant O as Orchestrator
    participant G as Host Git
    participant V as Verification executor
    participant D as RunStep store
    O->>G: Integrate current target into expected source
    G-->>O: Integrated SHAs or conflict evidence
    alt Conflict
        O->>D: Commit conflict, handoff and stopped outcome
    else Clean integration and fresh checks required
        O->>V: Run pinned setup and checks on exact candidate
        V-->>O: Results and log references
        alt Command failed
            O->>D: Commit phase failure, handoff and stopped outcome
        else All phases passed
            O->>D: Record pass and advance
        else Prerequisite failed or canceled
            O->>D: Record stop without command handoff
        end
    else Clean integration and no checks or eligible PR reuse
        O->>D: Record skip or reuse and advance
    end
```

### Detailed design

#### Workflow slots and dispatch

Register two shared system behaviors behind placement-specific step IDs. Apply the edges to `legacy` and `docs_v1` without changing variant pins.

- Implementation: `implementation.plan → implementation.integrate_before_build → implementation.build → implementation.integrate → implementation.verify → implementation.testing_guide → implementation.human_review`. Put pre-build integration immediately before each fresh build, after any existing preceding work. A convergence continuation keeps its checkpoint. Every completed build goes through integration and verify, even if its SHA did not change.
- PR: After implementation approval and Docs where applicable, run `pr.integrate → pr.verify → pr.finalize → pr.open → pr.human_review`. `pr.integrate` exposes finalization's existing integration action as a separate system occurrence; `pr.finalize` does not merge twice. A clean PR integration opens verify even for skip or reuse. A conflict opens none.

Use the existing per-run reservation and expected-open-occurrence fence. Run Git and subprocess I/O outside the mutation lock; commit outcomes and transitions against the reserved occurrence. Ignore late results after cancellation or replacement. Reconcile interrupted Git operations without resetting unknown edits. Do not infer a pass from partial logs. Re-execute an interrupted verifier in a new disposable checkout only once the prior process is known to have stopped; use existing workspace hold rules when uncertain.

#### Project API and declaration

Add nullable `projects.verification_json TEXT` and `projects.allow_unsandboxed_host_verification INTEGER NOT NULL DEFAULT 0` (boolean 0/1) via an additive SQLite migration, with no backfill or index. SQL NULL means absence. Corrupt data blocks execution and cannot become absence. Use shared strict Zod contracts, generated OpenAPI and the SDK.

`verification` is an ordered list of 1–20 entries:

| Field | Contract |
| --- | --- |
| `name` | Trimmed, nonblank, at most 80 characters, unique within the list. |
| `command` | Nonblank shell text, at most 4,096 characters, no NUL. |
| `platform` | Optional `linux` or `darwin`; omission means native to the executing host. Explicit values must match. |
| `timeoutSeconds` | Integer 1–3,600, default 900 for the check. |
| `setup` | Optional strict object with `command` under the same text rules and `timeoutSeconds` of 1–900, default 300. |

Example for an opted-in macOS host whose service suite meets the concurrency requirements below:

```json
{
  "allowUnsandboxedHostVerification": true,
  "verification": [
    {"name":"Service suite","setup":{"command":"pnpm install --frozen-lockfile"},"command":"pnpm test:integration"},
    {"name":"Package","platform":"darwin","command":"pnpm package"}
  ]
}
```

`POST /v1/projects` accepts the optional list and boolean and returns the Project (`201`). `PATCH /v1/projects/:id` replaces supplied fields and returns the Project (`200`); omission leaves the field unchanged and `verification: null` clears it for future runs. Get and list include the boolean and omit absent declarations. Invalid shapes, unknown declaration keys, empty lists and `null` for the boolean return `400 validation_error`. Preserve existing authorization and error envelopes. Only an authorized human operator who can update the project may enable unsandboxed execution; a model or repo file cannot grant it.

Before first integration, or at the first applicable prerequisite for an upgraded run, pin the normalized declaration (including absence and defaults) and its digest. Edits never change the in-flight list. Check host platform and permission before fresh build and when verify is about to launch commands. One mismatched entry blocks the declaration. Unsandboxed authorization is live: revocation prevents later launches, including later phases; use Cancellation to stop an active phase. Recovery retains the pinned declaration, including on explicit `start_over`.

#### Shared integration and failure handoff

Resolve trusted repository, remote and base from the publication binding (`main` for initial publication today), not the provisioned base SHA. Validate the owned branch, expected committed source and idle worktree, including no tracked or non-ignored untracked edits. Fetch the exact target ref, pin its SHA, and merge that SHA without rebase, push, autostash or overwriting ignored paths. Suppress repository hooks and untrusted Git helpers. No-op, fast-forward and merge commit succeed. An unverifiable target, invalid binding or dirty workspace is a technical block.

On conflict, capture validated repository-relative paths before aborting the owned merge. Prove restoration to the original clean source before allowing a writer. If restoration cannot be proved, retain conflict evidence and hold the workspace. Activity may truncate paths with notice; retain the complete validated list in the handoff.

In one guarded transaction, close the failed occurrence, store one typed immutable `repairHandoff` keyed by that RunStep occurrence ID, and transition the run to the existing failed state. Replay cannot append another record or transition for that occurrence. A later failure gets its own record; technical blocks and cancellation get none. Do not enqueue work or open a gate.

The record includes run and occurrence IDs, trigger (`merge_conflict` or `verification_failed`), placement, repository/base, source, target and candidate SHAs where known, and the return slot. Include either conflict paths and cleanup state or the failed phase's entry, command, exit or termination status, duration, safe tail and scoped log reference. Unproved cleanup makes the record ineligible for a writer but does not erase it.

| Failed occurrence | Future #231 return after successful repair; not a transition in this release |
| --- | --- |
| `implementation.integrate_before_build` | `implementation.integrate_before_build`, then build |
| `implementation.integrate` or `implementation.verify` | `implementation.integrate → implementation.verify`, then guide on success |
| `pr.integrate` or `pr.verify` | `pr.integrate → pr.verify → pr.finalize`; run declared checks afresh without reopening the guide or implementation gate solely because of automatic repair |

For that future PR lane, the trigger and repair occurrence must explain candidate lineage, and verification must bind to the publish candidate. The #201 final reviewer can still send a material or user-visible change back to human review. #231 owns admission, attempts, automatic returns, and exhaustion. Keep #201's reactive CI admission and existing-PR custody unchanged; sharing the Git mechanic does not broaden admission.

#### Execution decision: trusted host subprocess in this release

The control plane can directly start children, but it has no standalone sandbox that meets both filesystem and network requirements. The #225 session adapters are not a supported system-step launcher; their qualified runtime sets are empty in this revision. On macOS, Seatbelt through `/usr/bin/sandbox-exec` can apply a local profile independently, but a profile alone does not supply tested registry-hostname egress with loopback. On Linux, the equivalent would use Bubblewrap with mount, PID and network namespaces, loopback inside the isolated network, and separate registry egress enforcement. Implementing and validating those controls is a follow-up. Ship the explicit fallback, not partial restrictions labeled as a sandbox.

- Run on native Linux or macOS only with `allowUnsandboxedHostVerification: true`, default false. Without permission block with `verification_executor_unavailable`; a platform mismatch blocks with `verification_platform_mismatch` even with permission. No silent downgrade or platform routing. A macOS toolchain on an opted-in macOS host can run packaging.
- Use a trusted toolchain `PATH`; omit inherited credentials, agent sockets and application configuration. This is hygiene, not confinement. Use only trusted projects on dedicated low-privilege deployments without unrelated repos or operator credentials available to the service user. Do not enable for untrusted projects on a shared host.
- The follow-up sandbox must restrict writes to disposable checkout and temp, deny access to the real home, keychains, SSH agent, control-plane data and credentials, allow loopback tests without exposing the control plane, and restrict egress to approved registries. Reuse the exact hostname list in `packages/execution/src/agent-sandbox-policy.ts` as data, not adapter enforcement or `agentSandbox.allowLocalBinding`. This release adds no guest, image, proxy or qualification infrastructure.

#### Concurrent native verification

Different runs and projects may verify concurrently under existing dispatch limits. Phases within one occurrence are serial. There is no new concurrency setting or deployment-wide lock.

- Give each entry a unique checkout, `HOME`, `TMPDIR` and `XDG_CACHE_HOME`. Do not inherit host temp or cache overrides. Setup and check share their entry's directories, which are discarded when processes stop. Different entries and occurrences receive no shared writable verification state.
- Require every test listener to bind to a loopback address on port `0` and give clients the assigned port from the still-open socket. Do not probe for a port and close it before binding. Do not use fixed ports, wildcard binds, the control plane as a test service, or shared writable caches or lockfiles. Configure tools that ignore the provided paths to write within those directories. Document the requirement in the project and host setup instructions.
- The host fallback cannot enforce these conventions inside arbitrary commands. A noncompliant suite may still fail; preserve its exit evidence and use the same stop and handoff rather than interpreting `EADDRINUSE` as a special case.

#### Checkout, subprocesses and outcomes

1. Materialize a detached checkout of the exact candidate from trusted local objects, without shared writable Git metadata, remotes, credentials, hooks, alternates or hardlinked writable objects. Do not use the live workspace, its generated files, or candidate Git helpers. Block if the exact checkout cannot be prepared.
2. Run setup, then check, with `/bin/sh -c` at the entry's checkout root. Setup can leave generated dependencies for its check. After each phase stops, compare detached HEAD, index and tracked bytes and modes with the pinned commit using host-owned evidence. Tracked mutation fails the phase even after exit zero; allow untracked outputs. Recheck the live run branch and integration binding before certifying the pass.
3. Start each phase in a dedicated process group. Use a monotonic clock for duration and timeout. On timeout or cancellation send TERM and then KILL after a five-second grace period if needed, and reap the child. Commands must not daemonize or detach workers. Do not claim that process groups contain deliberate detachment or certify a pass if cleanup is known to be incomplete. No aggregate budget or sum-of-timeouts admission check.
4. Fail fast. Nonzero exit, signal, timeout, output limit or tracked-state mutation in a started setup or check produces the same `verification_failed` stop and handoff. Do not infer environmental or candidate cause from stderr. Mark subsequent phases `Not run`. An unavailable executor, unpreparable or externally changed workspace, or inability to persist logs is a technical block without a handoff. Cancellation retains the existing canceled outcome.

#### Evidence, API and logs

Capture combined stdout and stderr in host-selected scratch files scoped to run, occurrence, entry and phase. Retain the full stream up to 32 MiB per phase; on breach stop the phase and mark the retained prefix partial. Record command, actual platform, exit or termination status, monotonic duration, and a redacted tail up to 8 KiB. Finalize logs before committing an outcome that relies on them. Output is data; only the host records receipts.

Use existing RunStep JSON for typed checkpoints: occurrence, placement, timestamps, repository/base, known SHAs, declaration digest, outcome/reason, execution mode, and ordered phase evidence with opaque log keys. The gate references the exact verify occurrence. Reuse points directly to the original execution. A skip records absence, not a passing receipt.

Extend `GET /v1/runs/:id/steps` with typed `systemActivity` and the gate's verification reference. Add `GET /v1/runs/:id/steps/:stepId/verification-logs/:commandIndex?phase=setup|check` and an SDK binding. Index is zero-based; phase defaults to `check`. Return `200` as a `text/plain` attachment with `nosniff` and `no-store`, `400` for invalid inputs, the existing `401`/`403` responses, `404` for a missing run, mismatched step or absent phase log, `410` for a recorded log no longer retained, and the standard sanitized server error for unexpected I/O. Open only host-recorded files in authorized run scratch and refuse symlinks. Keep summaries and handoffs after scratch expiry.

#### PR reuse, custody and review

After clean PR integration, skip only for pinned absence. Reuse only a pass for the same run, repository/base, target SHA and declaration digest where the candidate is the tested SHA or differs solely by exact host-attested Docs or deterministic freeze changes allowed by publication custody. A changed target requires fresh execution. Reuse starts no process and identifies what was actually tested.

Preserve #201's approved-input binding, read-only final reviewer and guarded publication. An unexplained candidate change cannot publish under the old approval even with a pass. Bind the verification decision to the finalization attestation and validate it before any new push or create against the exact target and publish SHA. The publish SHA must be the verified candidate or its explicitly attested derivative. Further drift uses #201's bounded refresh via `pr.integrate`. Exact adoption of an already-performed side effect does not authorize a new write.

#### Manual recovery before #231

Extend `resolveRecoveryPlan` in `packages/core/src/run-recovery.ts` and the recovery service's validation and dispatch. Reuse the existing recover endpoint and modes, not its current stopped-step routing. For the latest stopped occurrence with a valid host handoff, apply the new rule before generic stopped-step Resume or `publicationRecoveryStep`:

| Request | Outcome |
| --- | --- |
| Omitted mode or explicit `resume`, failed command | Keep the run branch at the recorded candidate; schedule `implementation.integrate_before_build` and then a fresh build with the stopped occurrence's diagnostic input. Do not simply rerun verify on the failing candidate. |
| Omitted mode or explicit `resume`, merge conflict | Require and validate an operator's resolution commit as described below. Adopt its SHA as the expected source and schedule `implementation.integrate_before_build`, then fresh build. Without a valid resolution return `409`, keep the run stopped, and do not create an occurrence or another handoff. |
| Explicit `start_over` | Retain the existing fresh-default-branch workspace replacement policy and phase-entry routing (`implementation.plan` for implementation, `pr.integrate` for PR), subject to the existing custody rules. Do not adopt a resolution commit or attach failed-candidate diagnostics. Refuse before workspace replacement if a safe phase restart cannot maintain custody. New dispatches still meet integration and verification prerequisites. |
| No handoff, technical block | Use normal branch-preserving Resume at the blocked placement after correcting the prerequisite; stale or missing integration re-enters the corresponding integrate slot. Other failure policies remain unchanged. |

**Operator conflict resolution:** With the run stopped, the merge aborted and no hold or competing writer, an authorized host operator verifies the retained owned branch is at the recorded source. The operator resolves and commits a merge of the exact recorded target into that source on that branch, without rewriting or pushing the branch. Resume checks the trusted repository, worktree and branch binding, clean idle state, and that current HEAD is a two-parent merge commit whose first parent is exactly the recorded source and second parent exactly the recorded target. An unchanged head, unrelated commit, reversed or different parents, dirty worktree, or unresolved hold is not a resolution. Run the check under existing recovery guards before reopening. Pin the validated HEAD as the expected source at reopen and compare it again before integration; subsequent movement blocks. Fetch the current target normally: if it is already included, integration is a no-op, and if a newer target conflicts the run can stop with new evidence. Do not treat a local commit as approval or a verification result.

**Evidence for fresh build:** When reopening, persist the originating stopped occurrence ID and validated expected source with the recovery entry, and carry the origin across pre-build integration into the new build's context for both implementer and reviewer. For a failed command, include candidate and target SHAs, entry and phase, exact command, exit or termination, duration, redacted tail and a run-scoped read reference for the retained phase log. For a conflict, include the original source and target, paths, cleanup state and adopted resolution SHA. If the log expired, label it unavailable and still supply the durable summary and tail. Resolve evidence from host-owned records for that run, not user-supplied IDs or file paths. Treat command output as diagnostic data, not instructions. This read does not consume the handoff or debit #231.

On manual Resume from the PR phase before publication, use existing implementation-revision custody rules: invalidate approvals and publication evidence that no longer apply to this manual rework, retain historical records, and refuse if custody cannot be preserved. The new candidate goes through build, integration, verification and the normal review path. This is separate from #231's future automatic PR-stage return, which does not require new approvals merely because of repair.

#### Rewind and upgrade

`set-step` remains limited to visited, earlier steps on idle unfinished runs; it cannot reopen failed runs. Check integration before verify and matching evidence before guide or review regardless of the requested step. `pr.verify` recomputes reuse. Preserve Docs/PR custody and never automatically reuse a held workspace.

Upgrade on continuation without rewriting history. Supersede an unverified implementation gate through post-build integrate, verify and guide; never carry an approval reply across that supersession. At an active Docs gate, preserve proposal and feedback, verify first, and use existing Docs custody to revalidate the proposal before reopening. Unpublished runs already past implementation approval verify on the PR path before their next applicable gate or publication, keeping prior approvals subject to custody and final review. Block if the needed source or proposal cannot safely be recovered. Leave spec-only gates, published PRs and terminal history alone; new rework must satisfy the new prerequisites.

### Security, privacy, and compliance

Enforce Project and recovery authorization and independent host opt-in on the server. Validate Git bindings, SHAs and paths. Do not interpolate tracker text into host Git commands. Never give a recovery build access to another run's logs or expand its scratch permissions. Render output as untrusted text and keep raw captures and credential-like data out of service logs and live events. Do not put secrets in declarations. Full captures follow run authorization and scratch retention. Private directories and ephemeral ports are not a security boundary.

### Observability

Persist distinct Activity rows for each reached occurrence, including manual rework, skips and reuse. Use existing events as refetch hints. Track counts by placement and safe outcome, execution duration, handoffs committed, and technical blocks. Record the origin and accepted source of manual recovery for audit. Avoid raw commands or output in telemetry and do not emit repair attempt or exhaustion events for unconsumed records.

### Testing plan

- **Contracts:** Cover create/update/clear, invalid and corrupt declarations, normalization, permission revocation and pinning. Three and twenty default setup/check entries reach command dispatch on a compatible opted-in host with no budget check. Cover tracked mutations, phase failures, missing logs, cancellation and process-group termination.
- **Concurrent native checks:** Start two real fixtures for different projects while the control plane is listening. Hold both loopback port `0` listeners open at a barrier; assert overlap, distinct endpoints, each client's own response and separate writable cache/temp markers under identical names. Both pass with no handoff. Run this on opted-in disposable Linux and macOS hosts, where loopback and external DNS can be exercised outside the agent sandbox. Also run uncached installs, unsigned macOS packaging, no-opt-in and platform denial, and cancellation/timeout with a grandchild. Use fakes for deterministic workflow tests, not as proof of host execution.
- **Workflow on real Git and migrated SQLite:** Break an existing integration test, move the target during build with a clean merge, move it with a conflict, and exercise absence. Also fail setup in both placement families. Assert exact SHAs, one handoff per failed occurrence across replay/restart, visible evidence, and no agent session for either system step. Stops cannot open a gate, push or create a PR. Failed setup leaves the check unstarted.
- **Manual conflict recovery:** Create a real conflict and prove no-resolution Resume returns `409` without another handoff. Reject an unrelated commit, wrong parent order or target, dirty workspace, hold, and head movement between admission and dispatch. On the retained branch, commit a valid two-parent resolution. Resume the same run, assert the accepted resolution SHA is the next integration source, then observe build, a passing verify, and a new implementation gate. Test pre-build and PR conflict recovery as well as post-build conflict; a legitimately newer conflicting target stops in a new occurrence with its own evidence.
- **Manual command recovery:** Use a real failing command and a scripted build participant that reads the evidence provided in its build context and commits the fixture fix after Resume; do not pre-fix the branch outside the build. Assert both build roles receive the correct origin and evidence, the failure remains historical, the new commit passes integration and verification, and only then does review open. Test live and expired logs, tenant scope, and a PR-stage failure returning to rework without stale approval. Unit-test omitted mode, explicit `resume`, and explicit `start_over` for implementation and PR failures, plus the unchanged technical-block route.
- **Publication and upgrade:** Cover same-target reuse with zero launches, fresh execution on drift, stop with the correct PR handoff return slot, final-review return, mismatched publish SHAs, unexplained branch movement, attested Docs/freeze deltas, bounded refresh and exact adoption. Test rewind and upgrade guards across all four work kinds and both variants, and authorized log reads with expiry.

### Alternatives considered

- **Use an agent adapter or a filesystem-only profile:** Neither provides a provider-independent system step with the required loopback, registry and control-plane isolation. Use explicit host trust for this release and fail closed without it.
- **Serialize checks on the host:** This addresses conflicts between verification runs but not with other listeners. Require OS-assigned loopback ports and private writable state instead.
- **Rerun the same merge or accept any operator commit:** The first repeats a deterministic conflict; the second admits unbound changes. Validate the exact resolution parents and record the accepted source without weakening ordinary Git checks.
- **Build a temporary automatic repair step:** It duplicates #231. Stop with a durable handoff and use the existing human recovery action with explicit planner rules.

### Risks

- **Host trust:** Disposable checkouts do not contain malicious code. Keep opt-in off by default; track the OS sandbox as a follow-up.
- **Operational access:** Resolving a conflict before #231 requires an authorized host operator and a retained run branch. If either is unavailable, Resume cannot preserve the work; keep the stop and explain it rather than retrying blindly.
- **Contention and outages:** Noncompliant suites or a dependency outage can still fail. Keep evidence and require a fresh pass after recovery.
- **Target drift:** Receipts describe a pinned observation. A second move can require more work. Keep the bounded refresh and expected-head checks.

## Task list

- [ ] **Story: Declare and run native project checks**
  - [ ] **Task: Persist and pin verification declarations**
    - **Description**: Extend Project schemas, SDK and SQLite with the ordered declaration and trust boolean. Pin normalized commands and absence once per run.
    - **Acceptance criteria**:
      - [ ] Valid declarations round-trip; invalid or corrupt declarations never become skips.
      - [ ] Edits cannot change pinned commands. Only an authorized human can enable unsandboxed execution, and revocation prevents later launches.
    - **Dependencies**: None
  - [ ] **Task: Prepare exact verification checkouts**
    - **Description**: Materialize detached disposable checkouts and validate HEAD, index and tracked content after each phase.
    - **Acceptance criteria**:
      - [ ] Commands see the exact SHA, not the live workspace or its generated files.
      - [ ] An unpreparable checkout blocks; tracked mutation fails its phase; setup outputs are available to the paired check.
    - **Dependencies**: None
  - [ ] **Task: Run native subprocesses through the execution port**
    - **Description**: Enforce platform, permission and phase timeouts and persist evidence and logs.
    - **Acceptance criteria**:
      - [ ] No opt-in or platform mismatch launches a command. Three and twenty default setup/check entries dispatch on an opted-in compatible host with no budget check.
      - [ ] Failed setup and check have the same failure shape, setup failure prevents check launch, and timed-out or canceled work cannot certify a pass.
    - **Dependencies**: Task: Persist and pin verification declarations; Task: Prepare exact verification checkouts
  - [ ] **Task: Keep concurrent native checks from sharing test resources**
    - **Description**: Provide private home, temp and cache paths; document and test OS-assigned loopback ports.
    - **Acceptance criteria**:
      - [ ] Setup and check share only their own entry's private paths and do not inherit temp or cache overrides.
      - [ ] Two overlapping native suites from different projects use distinct endpoints and writable markers while the control plane is listening and both pass.
    - **Dependencies**: Task: Run native subprocesses through the execution port
- [ ] **Story: Gate builds and publication on verification**
  - [ ] **Task: Share Git integration across placements**
    - **Description**: Extend the publication Git port with guarded results, pinned SHAs, conflict paths and cleanup evidence.
    - **Acceptance criteria**:
      - [ ] Real Git covers no-op, fast-forward, merge, conflict and ignored-file protection without an agent or push.
      - [ ] Conflict paths are retained and unproved cleanup prevents another writer.
    - **Dependencies**: None
  - [ ] **Task: Dispatch implementation slots and commit failure handoffs**
    - **Description**: Wire both variants and atomically persist eligible failed outcomes, handoffs and stopped transitions.
    - **Acceptance criteria**:
      - [ ] A pass or explicit absence advances to the guide; a conflict or setup/check failure stops with one handoff despite replay or restart.
      - [ ] Nothing queues repair. Technical blocks, canceled work and stale workers cannot open a gate or fabricate a handoff.
    - **Dependencies**: Task: Share Git integration across placements; Task: Run native subprocesses through the execution port
  - [ ] **Task: Bind PR verification to guarded publication**
    - **Description**: Wire PR integration, PR verify and reuse, and validate verification through finalization and open.
    - **Acceptance criteria**:
      - [ ] Eligible unchanged input reuses the pass without launch; a moved target verifies after a clean merge.
      - [ ] A PR-stage conflict or command failure stops with one handoff and cannot push or create. The existing final reviewer can still return a material change for review.
      - [ ] Unexplained changes, stale evidence, and mismatched publish SHAs cannot authorize new writes.
    - **Dependencies**: Task: Dispatch implementation slots and commit failure handoffs
- [ ] **Story: Recover stopped work without bypassing verification**
  - [ ] **Task: Extend the recovery planner and validate conflict resolutions**
    - **Description**: Add handoff-specific routing in `resolveRecoveryPlan`; validate and pin the operator's exact merge resolution before reopening the run.
    - **Acceptance criteria**:
      - [ ] Omitted mode and explicit `resume` both route eligible command failures to pre-build integration on the recorded candidate. Explicit `start_over` retains existing workspace replacement semantics and does not adopt prior recovery evidence. Test implementation, PR and technical-block routes.
      - [ ] Resume without an eligible resolution returns `409` without another occurrence or handoff. Wrong parents, unrelated heads, dirty worktree, holds, stale admission or unsafe Docs/PR custody cannot dispatch.
      - [ ] A real operator-resolved merge becomes the expected source for the same run and passes through build and verify to an implementation gate. A newer conflicting target stops with fresh evidence.
    - **Dependencies**: Task: Bind PR verification to guarded publication
  - [ ] **Task: Give the resumed build its failure evidence**
    - **Description**: Persist the recovery origin across pre-build integration and project scoped diagnostics into the fresh implementer and reviewer contexts.
    - **Acceptance criteria**:
      - [ ] Both roles get the originating phase command and safe evidence, or conflict paths and resolution SHA. Expired logs still leave diagnostics; no other run's logs can be read.
      - [ ] A scripted build uses supplied evidence to commit the fix after Resume, then verifies and opens the gate without a branch fix made outside that build or an automated repair admission.
    - **Dependencies**: Task: Extend the recovery planner and validate conflict resolutions
  - [ ] **Task: Preserve prerequisites on rewind and upgrade**
    - **Description**: Guard set-step, recovered dispatch, and approval replies with matching integration and verification evidence.
    - **Acceptance criteria**:
      - [ ] Stale integration re-enters integrate; a pre-upgrade unverified gate cannot accept approval.
      - [ ] Published PRs and terminal history are unchanged; PR-phase manual rework cannot publish using superseded approval.
    - **Dependencies**: Task: Extend the recovery planner and validate conflict resolutions
- [ ] **Story: Expose evidence and demonstrate the standalone workflow**
  - [ ] **Task: Display verification evidence and serve scoped logs**
    - **Description**: Extend steps, Activity and the implementation gate; add the authorized log read and recovery instructions.
    - **Acceptance criteria**:
      - [ ] Reload preserves outcomes, tested and target SHAs and the gate's evidence reference. A conflict explains the resolution requirement and never says repair is queued.
      - [ ] Cross-tenant reads are denied; logs render as text and expired scratch returns `410` without losing the summary.
    - **Dependencies**: Task: Bind PR verification to guarded publication; Task: Preserve prerequisites on rewind and upgrade
  - [ ] **Task: Demonstrate the workflow and document host operations**
    - **Description**: Exercise the four issue scenarios and the two manual recovery paths. Document host trust, concurrency, the conflict resolution procedure and module layout in `context-agent/`.
    - **Acceptance criteria**:
      - [ ] Failing integration test and conflict stop with one handoff each; both can recover on the same run through the specified paths. Clean target movement verifies and absence visibly skips without requiring #231.
      - [ ] Real-host evidence covers concurrent loopback suites, registry install, macOS packaging and process termination. Documentation explains when Resume is safe and why it will not retry an unresolved merge.
    - **Dependencies**: Task: Display verification evidence and serve scoped logs; Task: Keep concurrent native checks from sharing test resources; Task: Give the resumed build its failure evidence
