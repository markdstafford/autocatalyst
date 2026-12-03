---
created: 2026-12-03
last_updated: 2026-12-03
status: draft
issue: 230
specced_by: autocatalyst
---
# Merge the target branch and verify before human review

## What

Autocatalyst brings a run up to date with its target branch before building and again before checking the result. The project declares which checks to run. The implementation reviewer sees what ran, what passed, and which commits were checked. If the project has not declared checks, the reviewer sees that no checks ran.

A failed check or merge conflict goes to repair rather than to the approval gate. If the target advances after implementation review, Autocatalyst integrates and checks the new candidate before it opens a pull request.

## Why

PR CI is often the first time a run executes the full project suite. In Accomplice PRs 59, 62, 74, 75, and 78, integration tests, target drift, or packaging failures surfaced after publication. The diagnosed failures were reproducible locally. Reading diffs and writing a manual testing guide did not catch them.

Running project checks before review lets the system deal with deterministic failures while the reviewer focuses on behavior and judgment. Showing the tested commits makes clear what the results cover.

## Personas

- **Enzo: Engineer** — declares project checks and inspects the evidence before testing or approving a build.
- **Phoebe: PM** — approves specs as before and can tell whether a run is checking its work, in repair, or ready for review.

## Narratives

### Catch an integration failure before review

Enzo registers the service suite and its dependency install. The target moves while the change is being built. Autocatalyst merges the new target cleanly, installs from the merged candidate's lockfile, and runs the suite. One integration test fails. Enzo sees the command, exit status, and output in Activity, but the run does not ask him to approve it.

Repair receives the failure evidence, fixes the defect, and returns the candidate through integration and verification. Enzo sees the successful checks alongside the manual testing guide; the earlier failure remains in Activity. If repair runs out of attempts, he sees a stopped run, not an approvable build. If setup fails instead because the build omitted a lockfile update, Enzo can send the existing candidate back to build with guidance and verify the resulting fix without starting the run over.

### Publish after the target moves

Enzo approves a build that passed its checks. Before publication the target moves again. Finalization merges the new target and runs the project checks before the usual PR review and publication safeguards. Activity shows both verification occurrences with their distinct target commits.

Had the target remained unchanged and the candidate still qualified for reuse, the PR verification row would show `Reused` and link to the earlier pass. No guest would start and no command would run again.

## User stories

**Catch an integration failure before review**

- Enzo can declare named checks in execution order, with dependency setup and a platform when needed.
- Enzo can distinguish a failed check sent to repair from a blocked setup, read the relevant log, and recover without bypassing verification.
- Phoebe can distinguish checking, repair, a project with no configured checks, and a build ready for review.

**Publish after the target moves**

- Enzo can tell which run commit and target commit were tested at each gate.
- Enzo can distinguish a fresh PR check from an earlier pass reused during finalization.
- Enzo can recover or revisit a step without approving or publishing from stale evidence.

## Goals

- For `feature`, `enhancement`, `bug`, and `chore`, integrate before a fresh build and again after build. A project with declared checks reaches implementation approval only with a pass for that integrated candidate.
- Route ordinary merge conflicts and failed checks to #231 with evidence. Exhausted repair stops without opening the blocked gate or publishing.
- Give each integration and verification occurrence its own Activity row, including skips and reuse. Show the evidence bound to the current implementation gate.
- Keep #201 safeguards. A changed target requires fresh checks before publication; an unchanged target and eligible candidate do not cause the commands to run twice.

## Non-goals

- Redesigning Activity, project settings, or the manual testing guide. Declaring checks through the existing Project API is sufficient.
- Implementing the #231 repair agent, retry budget, or guidance UX; changing #201 required-CI admission or replacing PR CI.
- Discovering commands from repository files, building a remote runner fleet, or providing a bypass for declared checks.
- Changing `file_issue` or `question`, rewriting completed history, or withdrawing published PRs.

## Design spec

### Review and repair flow

```mermaid
flowchart TD
    A[Run Activity] --> B[Inspect integration and verification]
    B --> C{Implementation outcome}
    C -->|Passed or no checks declared| D[Implementation review: evidence and guide]
    C -->|Check failed or merge conflicted| E[Repair: inspect failure evidence]
    E -->|Candidate repaired| B
    E -->|Attempts exhausted| F[Stopped: inspect last failure]
    C -->|Setup or runner blocked| G[Stopped: inspect the phase and reason]
    G -->|Environment corrected: Resume| B
    G -->|Candidate setup defect: Rebuild with guidance| H[Integrate and build on the existing branch]
    H --> B
    D -->|Approve through existing gates| I[PR finalization: integrate, then verify]
    I -->|Passed, reused or no checks declared| J[Existing PR review and publication safeguards]
    I -->|Conflict or failed check| E
    I -->|Blocked| G
```

### Activity and gate evidence

- **Activity:** Use the existing step list. Label occurrences by placement: before build, after build, repair retry, or PR finalization. Show running, integrated, conflict, passed, failed, blocked, canceled, skipped, or reused as applicable. An already-integrated target is a success with no branch change. Show source, target and candidate where known, and conflict paths and cleanup status when relevant.
- **Verification detail:** Show the checked commit, target commit, time, and each check's name, invocation, platform, status, duration and safe output tail. Show setup separately within the check row; link to full logs while retained. Mark phases never started `Not run`, including the check following failed setup. A PR reuse row links to the actual tested commit and receipt without inventing exit statuses or durations.
- **Blocked recovery:** For failed setup, explain that setup output alone cannot distinguish a candidate defect from an environment problem. Show the log and the two recovery paths: resume after correcting the environment, or rebuild the existing candidate with guidance if the branch needs a change. A budget block shows the configured and required seconds when available, and points to deployment configuration rather than code repair.
- **Implementation review:** Show evidence for this gate, not the latest Activity item. For an unconfigured project, show “Not run — no project verification declared.” Keep the guide and feedback controls. Mark a pre-upgrade gate without evidence as needing verification and do not accept approval from it.

## Tech spec

### Introduction and overview

Build on the [workflow catalog](../adrs/adr-025-workflow-step-catalog.md), [workspace contract](../concepts/workspace.md), [domain model](../concepts/domain-model.md), [API conventions](../concepts/api.md), [project settings](../concepts/settings.md), and [run Activity](feature-web-show-progress-and-activity.md). [#201 publication](feature-pr-integration-and-ci-repair.md) supplies Git integration, read-only review and push guards. The [testing guide](feature-testing-guide-after-build.md) stays read-only and commit-neutral. #225 governs agent tools, not system verification. #231 is a release dependency for automatic conflict and check-failure repair.

The *source* is the run branch tip before integration; the *target* is the exact commit fetched from the remote base ref; the *candidate* is the committed run tip after integration. A *passing receipt* is host-owned evidence that every pinned check passed for one candidate and target. It is not a publication attestation or proof of future target state.

### System design and architecture

```mermaid
flowchart LR
    P[Project API and SQLite] --> O[Core orchestrator and workflow catalog]
    O --> I[Shared host Git integration port]
    O --> V[Execution verification port]
    V --> G[Local launcher and disposable guest]
    V --> S[Run scratch: phase output]
    O --> D[SQLite RunStep checkpoints]
    O --> R[Repair #231]
    D --> A[Steps API, Activity and gate]
    S --> L[Authorized log read]
```

Keep scheduling, decisions and transitions in core. Extend `PublicationGitPort.integrate` and its host implementation in `apps/control-plane/src/publication-git.ts`. Wire the verification port through execution and control-plane composition. Neither operation launches an agent or creates a `Session`.

```mermaid
sequenceDiagram
    participant O as Orchestrator
    participant G as Host Git
    participant V as Verification executor
    participant D as Occurrence store
    participant R as Repair #231
    O->>G: Integrate committed candidate with fetched target
    alt Conflict
        G-->>O: Source, target, paths and cleanup
        O->>R: Durable conflict handoff
    else Integrated
        G-->>O: Candidate and target SHAs
        O->>V: Run pinned setup and checks, if declared
        V-->>O: Phase results, output and teardown proof
        alt Check failed
            O->>D: Commit failure and handoff key
            O->>R: Send failed check and log reference
        else Setup or runner blocked
            O->>D: Stop with reason and recovery options
        else Passed or no declaration
            O->>D: Record pass or explicit skip; advance to guide
        end
    end
```

### Detailed design

#### Workflow slots and dispatch

Use two system step types with distinct catalog IDs per placement so phase, path position and transitions are unambiguous. All are work steps with `waitingOn: system` and no roles. Apply the changes to `legacy` and `docs_v1` without changing a run's variant:

- `implementation.plan → implementation.integrate_before_build → implementation.build → implementation.integrate → implementation.verify → implementation.testing_guide → implementation.human_review`.
- Retain the approved Docs phase where applicable. Finalization begins with `pr.integrate → pr.verify → pr.finalize → pr.open → pr.human_review`. Every successful PR integration opens exactly one `pr.verify`, even for reuse or absence. An integration conflict does not open verify. The existing reviewer consumes pinned evidence and does not merge again.
- Fresh rework entering build from review, rewind, or rebuild recovery goes through pre-build integration. Convergence rounds and guidance replies that resume an interrupted build do not repeat it or discard checkpoints. Every completed build goes through post-build integration and verify, even if it produced the same SHA. If finalization requests another implementation review without edits, require valid evidence or rerun post-build integration, verification and guide first.

Use the per-run dispatch reservation and expected open occurrence fence. Run Git and guest I/O outside the mutation lock. Commit outcome and successor against the reserved occurrence; stale or canceled workers cannot certify or advance it. Keep the reservation until Git settles and guest cleanup is proved. Missing proof creates a restart-safe hold before releasing the dispatch slot; that run cannot mutate until reconciled. Never infer a pass from partial logs. Reconcile interrupted merges against the recorded source, target and actual Git state without resetting unknown edits.

#### Project declaration

Add optional `verification` to the Project API and SDK and nullable `projects.verification_json` in a forward migration. Old rows remain NULL. The value is an ordered list of 1–20 entries:

- `name`: nonblank, at most 80 characters, unique after trimming.
- `command`: nonblank shell text, at most 4,096 characters, no NUL.
- `platform`: `linux` or `darwin`; default `linux`. An explicit `linux` and omission normalize identically. Never fall back to the host OS, another platform or an unqualified profile.
- `timeoutSeconds`: integer, 1–3,600; default 900 for the check phase.
- Optional `setup`: `{ command, timeoutSeconds? }`, with the same command-text rules and a time limit of 1–900 seconds, default 300. Setup prepares dependencies in the same guest and checkout as the check; put assertions intended to trigger automatic repair in the check phase.

```json
[
  {"name":"Service suite","setup":{"command":"pnpm install --frozen-lockfile"},"command":"pnpm test:integration"},
  {"name":"Package","platform":"darwin","setup":{"command":"pnpm install --frozen-lockfile"},"command":"pnpm package"}
]
```

`POST /v1/projects` accepts the optional list. `PATCH /v1/projects/:id` accepts the list or `null` to clear it for future runs; omission leaves it unchanged. GET and list omit an absent declaration. Use existing Project authorization. Invalid values or keys, including empty lists, return `400 validation_error`. Fail closed on corrupt stored data. Before first integration, snapshot the normalized declaration, including absence and defaults, and its digest in a host-owned checkpoint. Do the same when an upgraded run enters midway. Repair, recovery and publication use the pinned declaration. A Project edit cannot change an in-flight declaration or bypass a check.

#### Shared integration and repair contract

Resolve the repository, owned branch, remote and base using publication's trusted binding (currently `main` for initial publication). Do not use the provisioned base SHA as the current target. Verify the worktree is on the owned branch at the expected committed source, with no tracked or non-ignored untracked changes or unfinished Git operation. Fetch the exact target ref and merge the resolved SHA without rebase, push, autostash, or overwriting ignored paths. Disable repository hooks and untrusted Git execution helpers on the host path. No-op, fast-forward and merge commit are successes. Fetch failure, dirty state and invalid binding block the run.

On conflict, collect validated repo-relative paths and the pinned SHAs. Abort only the owned merge and prove the source was restored. Hand the conflict to #231 with cleanup state. If restoration is unproved, #231 cannot start a writer: hold the workspace and show why. If Activity caps the paths it displays, mark the list incomplete and give repair the complete validated list.

Persist the repair handoff with the guarded outcome and key it by failed occurrence so replay cannot duplicate an attempt. Include run, placement, return slot, pinned SHAs, and either conflict paths/cleanup or failed-check evidence and log reference. A pre-build conflict rejoins pre-build integration; an implementation conflict or fix rejoins post-build integration and verification. A PR conflict or check fix that changes the candidate returns through implementation integration, verification, guide and fresh approvals, including Docs where applicable. A late retry without edits returns to PR integration. #231 owns retry counts across these edges and reports exhaustion as a stop. Its retries and #201's existing reactive CI path use the same Git mechanic; #201 admission is unchanged.

#### Local launcher and qualification

**Decision: run checks in disposable local VM guests, not in the agent sandbox or as an unrestricted host shell.** Ship the verification port, launcher tooling, a guest harness and a Linux adapter backed by operator-installed QEMU. A qualified Linux deployment is required to ship the configured path. The port routes `darwin` only to a separately provisioned and qualified macOS launcher on supported Apple hardware. Until available, an explicit `darwin` check blocks with `profile_unavailable`; Linux cannot stand in for it. A first-party macOS image or adapter is not a release requirement. Do not introduce a remote runner service.

| Boundary | Versioned launcher contract |
| --- | --- |
| Profile | Trusted startup configuration maps one profile per platform to an absolute launcher executable, immutable image identity, resource limits and dependency policy. Reject ambiguity. Project data and candidate code cannot choose host executables, image locations or host arguments. |
| Start | Spawn directly, without a host shell. Send a versioned request over stdin: job and occurrence IDs, command index, profile ID, candidate SHA, immutable checkout input reference and digest, setup and check text, and phase and overall time limits. The executor controls cancellation. |
| Checkout | Export a self-contained credential-free checkout with candidate commit, tracked content and enough Git metadata to verify `HEAD`, without the host's refs, remotes, config or hooks. For Linux, attach read-only input media and import into a fresh overlay. The harness checks the digest and exact SHA. Unsupported inputs block rather than run on an incomplete tree. |
| Output | Launcher stdout carries bounded versioned frames: `ready` (observed SHA and platform), phase start, sequenced phase-tagged stdout/stderr chunks, phase exit with status or signal, and terminal teardown result. Use a private virtio serial channel for Linux. Only the harness writes control messages; it pipes command bytes as data. Missing or malformed control frames are transport errors, not process exits. Use host monotonic time for deadlines and durations. |
| Stop | On timeout, cancellation or loss of the owner, stop and reap the guest and discard temporary overlay and input before confirming teardown. Expose job ownership to startup reconciliation and fence the guest's lifetime to its owner. Allow 30 seconds after a forced stop for proof. If it is missing, durably mark `workspace_hold` before releasing dispatch capacity. Do not accept a pass without teardown proof. |

Blocked reasons include `profile_unavailable`, `snapshot_unavailable`, `launcher_failed`, `transport_failed`, `log_write_failed`, `setup_failed` and `verification_budget_exceeded`. Qualification probes the configured executable, image and policy for exact SHA, platform, loopback, permitted dependencies, denied host filesystem and control-plane access, separate output/exit framing, and cleanup on success and cancellation. Store a host-owned record keyed to launcher version, image digest, platform and policy digest. Require a matching record and retain the actual profile fingerprint in each result.

#### Setup and outcome classification

Start a fresh guest per check. Images supply toolchains, not candidate-installed dependencies. Optional setup runs in the pinned checkout and installs from the candidate's manifest and lockfile. Its writable overlay carries dependencies into that entry's check. Run both phases with `/bin/sh -c` from the checkout root. No shared writable cache or state crosses commands or attempts. Confirm pinned `HEAD` and unchanged tracked files after setup; generated untracked files are allowed. For downloads, use an operator-provisioned proxy restricted to approved dependency destinations; offline profiles can use an approved read-only package source. Neither profile allows access to the host network or control plane.

Run serially and stop at the first non-success. A started check's nonzero exit, signal, local timeout or output limit is a **check failure** eligible for #231, when the executor can substantiate it. A setup exit, signal, timeout, output limit, or setup mutation of tracked inputs is **blocked** with `setup_failed`, and the check does not start. Missing checkout or toolchain detected before launch, bad transport, failed log persistence, or unproved teardown are also blocks; cancellation stays canceled. Do not infer the cause of an installer exit from stderr or automatically consume repair for an ambiguous setup outcome. Candidate-caused setup failures have a branch-preserving recovery path below.

#### Verification budgets

Use trusted deployment setting `verificationBudgetSeconds`, an integer from 300 to 86,400, default 3,600. Reject invalid startup values. Snapshot the effective value at dispatch of each executing occurrence and record it in evidence. Changing deployment settings takes effect on a new occurrence (including recovery), not on an active one. It never changes pinned commands or phase timeouts. Reuse and explicit skip start no guest and need no execution budget.

Before any launch, compute a minimum budget: sum all normalized check and setup timeouts, plus 60 seconds for occurrence preparation and 90 seconds per entry for guest start and ordinary teardown. If the effective budget is lower, block that occurrence before launching a guest and report both values. Use the same admission guard after recovery, so a deployment can raise its cap for a valid long suite without changing the declaration. The allowance is a minimum for admission, not a guarantee that preparation fits in it.

The monotonic wall-clock budget covers checkout preparation, guest starts, setup, checks, log completion and regular teardown. Before starting any phase, require enough remaining time for its full declared timeout plus 30 seconds for normal cleanup; otherwise block without starting that phase. A check that reaches its own timeout is a check failure, even if the occurrence deadline is reached in the same observation, provided the launcher confirmed the phase start and the host can substantiate the elapsed phase time. If the occurrence cap interrupts a running check **before** its own timeout, or interrupts work outside a check, record `blocked: verification_budget_exceeded`, not a code defect. Preserve partial output, mark untouched phases `Not run`, and do not consume a repair attempt for budget blocks. Cancellation, missing transport evidence and unproved teardown never become check failures. The only extra wait beyond the budget is the bounded forced-teardown proof window.

#### Evidence and log reads

Stream both output channels per phase to occurrence- and command-keyed scratch files, and finalize files atomically. Record each started phase's invocation, platform, exit or termination status, duration and safe redacted tail (up to 8 KiB). Keep full captured output up to 32 MiB per phase; on breach stop the phase and label the retained prefix partial. The guest cannot mount scratch. Revalidate the canonical candidate before recording completion. Verification describes the fetched target at that time, not a promise that the remote stayed unchanged throughout review.

Keep typed evidence in existing `RunStep` JSON checkpoints: occurrence and placement, timestamps, repository/base, SHAs as available, declaration digest, effective budget for executions, status and reason, and ordered phase results with opaque log keys. A passing receipt includes actual platform and qualified profile for each check. Gate checkpoints reference the exact verify occurrence. A reused result references an original passing receipt, not another reuse row, and identifies the candidate being evaluated separately from the tested commit. No receipt is inferred from a log or an unrelated green result.

Extend `GET /v1/runs/:id/steps` with typed Activity evidence and the gate reference. Add `GET /v1/runs/:id/steps/:stepId/verification-logs/:commandIndex?phase=setup|check` and an SDK binding; the default phase is `check`. Return `200` as a plain-text attachment, `400` for malformed parameters, existing `401`/`403` policy responses, `404` for missing run, mismatched step or no log record, and `410` for a recorded log no longer retained. Resolve files only from the authorized run and host-owned records; never accept a caller's path or follow symlinks.

#### Publication, recovery and upgrade

After clean PR integration, `pr.verify` records `skipped` when no declaration was pinned. Otherwise it records `reused` with zero guest launches only for a valid pass from the same run, repository/base, exact target and pinned declaration, and the same candidate tree or a candidate differing only by the existing host-attested Docs changes or deterministic spec freeze. Activity names what was actually tested; review and custody cover the allowed deltas separately. For a valid approved input on a changed target, run declared checks and require a fresh pass. An unexplained candidate change cannot publish under the old approval even if it passes a recheck.

Keep #201's approved input binding, read-only review, freeze and expected-head publication checks. Bind the verification occurrence to the finalization attestation and validate it with the publish SHA before push/open. Further drift re-enters `pr.integrate` via the existing bounded refresh. Do not authorize a new push with obsolete evidence. Preserve exact adoption of already-effective publication.

`set-step` treats all new slots as system work and retains visited, strictly-earlier, idle-run and Docs restrictions. A return to either verify slot with missing or stale integration re-enters the matching integration slot. Rewinding to `pr.verify` creates a new occurrence and recomputes reuse. A return to guide or implementation review with missing or stale evidence runs post-build integration and verification first. Reject jumps that cannot preserve approval or PR custody. Existing `resume`/`start_over` keep their workspace policies and traverse the new prerequisites. Never automatically reuse a held workspace.

**Recovering from failed setup:** Extend the existing `POST /v1/runs/:id/recover` API and SDK with `{ "mode": "rebuild", "guidance": "Update the lockfile to match the manifest." }`. Require nonblank guidance of at most 2,000 characters in this mode and disallow it in the other modes (`400` for invalid input). Under existing recovery authorization, allow this mode only for a failed run whose latest stopped verify occurrence reports `setup_failed`; return `409` for other states, changed branch identity or an unresolved hold. Reopen on the same owned branch at the stopped candidate with its committed work intact. Validate Docs/PR custody before opening new implementation work; if custody cannot be preserved, reject rather than overwrite or publish. Record the operator guidance and originating occurrence atomically with the reopen. Give the next build that guidance and scoped access to the setup summary/log when retained. Start at `implementation.integrate_before_build`, keep the pinned declaration, and require post-build verification, a new guide and fresh approvals. This is operator-directed rework, not a #231 attempt. For an environment failure the operator instead fixes the environment and resumes the existing candidate. Changing the pinned declaration requires a new run.

Check prerequisites at gate entry and on approval. A pre-upgrade run at a guide, implementation or Docs gate, or in pre-publication without matching evidence, goes through post-build integration and verification before another approval takes effect. Keep old history, guide and feedback. Use Docs custody rules when returning to implementation and block if the source cannot be recovered safely. Leave published and terminal runs alone at upgrade; any new rework must qualify new evidence. Spec-only gates remain ahead of build verification.

### Security, privacy, and compliance

Restrict project updates, log reads and recovery to authorized non-model callers under existing tenant policy. Provide no provider credentials, SSH agents, host mounts, shared writable cache or host control sockets to the guest. Use a constrained launcher, immutable image, resource limits and network policy enforced outside the command process. Only the host can persist receipts. Treat command output as untrusted text. Redact durable tails; keep raw streams, command text, credentials and host paths out of service logs and live events. Do not put secrets in project commands. Full streams are subject to operator access and scratch retention.

### Observability

Record one durable Activity occurrence per integration or verification slot reached. A reused occurrence links to the original receipt; a skip names the absent declaration. Display blocked phase, timeout reason, and available recovery actions without changing gate semantics. Use existing notifications as refetch hints. Track counts by placement and safe reason, verification elapsed time, budget blocks, refresh and repair handoffs. Show holds and exhaustion without adding a paging policy.

### Testing plan

- Unit-test schema and pinning, deterministic Linux selection, explicit macOS routing, qualification matching, phase classification and receipt matching. With a fake clock, prove a declaration too large for the default budget blocks before launch and can execute after a deployment budget increase and recovery without changing the declaration. Cover preparation expiry, no truncated phase admission, a hung check at its phase deadline (including a deadline tie), early aggregate cutoff, cancellation and teardown holds.
- Qualify the real Linux launcher. Test loopback, exact SHA, isolation, dependency access, framing and cleanup. Use two lockfile versions with the same guest image. Test a registry outage that blocks setup and resumes the same candidate after the environment is corrected.
- On real Git and migrated SQLite, test a changed manifest with a missing lockfile update: setup blocks, regular resume alone does not fix it, and authorized rebuild with guidance retains the candidate's commits, updates the lockfile, re-verifies and opens a fresh gate. Assert no #231 attempt from failed setup, no direct approval or publication, and rejection of rebuild on ineligible or held runs. Exercise both implementation and PR verification stops.
- Drive the four issue scenarios: failed integration test, clean target move during build, conflicting target move, and no declaration. Assert exact SHAs, outcome and log access, repair handoff, no system agent sessions, and evidence after reload. Run workflow and operator guard tests for all four work kinds and both variants.
- Test PR reuse with one row and zero guest launches; clean drift with fresh pass; conflict or check failure without push; further drift through bounded refresh; Docs/freeze deltas; unexplained mutation; exact adoption; upgrade and stale rewind evidence. Test cross-tenant and expired log reads. Qualify a real macOS profile before advertising macOS support.

### Alternatives considered

- **Run directly on the host:** simple, but grants candidate code the service user's filesystem and network reach. Not a fallback.
- **Use the #225 agent sandbox:** ties deterministic checks to the active model adapter and its verified policy. Independent guests keep loopback and toolchains separate at the cost of launcher deployment and qualification.
- **Run all commands in one guest:** cheaper to start but lets earlier commands change later inputs or services. Fresh guests and declared setup isolate commands; the configurable overall budget still bounds use.
- **Automatically infer what caused setup to fail:** an installer exit or changed manifest does not rule out a registry outage. Keep setup blocked with evidence and provide guided, branch-preserving rework for candidate defects rather than routing ambiguous failures into automatic repair.

### Risks

- VM availability and cold starts add effort. Ship the Linux launcher and qualification probe; block visibly for missing profiles.
- Legitimate long suites need an operator-approved execution budget. Reject insufficient capacity before launch and give the operator the effective and minimum values; increasing capacity never changes verification requirements.
- Target drift can repeat. Keep #201's bounded refresh and describe receipts as point-in-time evidence.
- Release depends on #231 demonstrating retry, a passing recheck and exhaustion on the real conflict and failed-check paths.

## Task list

- [ ] **Story: Declare and execute checks safely**
  - [ ] **Task: Persist and pin the project declaration**
    - **Description**: Extend Project schemas, SDK and SQLite; normalize setup and platform and pin the declaration once per run.
    - **Acceptance criteria**:
      - [ ] Absent remains absent; valid lists round-trip; invalid, empty or corrupt lists cannot become a skip.
      - [ ] Omitted platform pins Linux. Project edits cannot modify an in-flight declaration.
    - **Dependencies**: None
  - [ ] **Task: Ship the local launcher and Linux qualification probe**
    - **Description**: Implement the local launcher contract, QEMU adapter, guest harness and qualification tooling.
    - **Acceptance criteria**:
      - [ ] Real Linux probes prove exact SHA, platform, loopback, dependency policy, isolation, output framing and teardown.
      - [ ] Changed profiles require qualification, unavailable platforms do not fall back, and unproved teardown creates a restart-safe hold.
    - **Dependencies**: None
  - [ ] **Task: Execute setup and checks with bounded evidence capture**
    - **Description**: Run setup and check in a fresh pinned guest per entry; capture phase results and enforce deployment and phase budgets.
    - **Acceptance criteria**:
      - [ ] Two candidate lockfile versions install on one image; failed setup records evidence without starting a check or admitting repair.
      - [ ] Insufficient budget blocks before launch and a raised deployment budget permits recovery without changing the declaration. A proved check timeout reaches repair even on a deadline tie, whereas an early aggregate cutoff blocks without spending repair.
    - **Dependencies**: Task: Persist and pin the project declaration; Task: Ship the local launcher and Linux qualification probe
- [ ] **Story: Gate builds and publication on evidence**
  - [ ] **Task: Share Git integration across placements**
    - **Description**: Reuse the publication Git port and return guarded outcomes, pinned SHAs, conflict paths and cleanup proof.
    - **Acceptance criteria**:
      - [ ] Real Git covers no-op, fast-forward, merge, conflict and ignored-file protection without creating an agent session or pushing.
      - [ ] Conflicts expose paths and unproved cleanup prevents another writer.
    - **Dependencies**: None
  - [ ] **Task: Dispatch implementation slots and hand off repair**
    - **Description**: Wire both workflow variants and commit evidence and #231 handoff against the reserved occurrence.
    - **Acceptance criteria**:
      - [ ] Pass or explicit absence advances to guide; ordinary conflict or failed check reaches #231 once per failed occurrence; exhaustion never opens the gate.
      - [ ] Setup and runner blocks, stale completions and cancellation cannot produce approval evidence.
    - **Dependencies**: Task: Share Git integration across placements; Task: Execute setup and checks with bounded evidence capture; #231 repair contract
  - [ ] **Task: Bind PR verification decisions to finalization**
    - **Description**: Enter PR verify after every clean PR integration and bind its pass, skip or reuse to #201 finalization.
    - **Acceptance criteria**:
      - [ ] Eligible unchanged input records one reuse linked to the original pass and starts no guest. No declaration records one skip.
      - [ ] Target drift requires fresh checks before open; conflict or failure prevents publication and late edits require fresh approval.
    - **Dependencies**: Task: Dispatch implementation slots and hand off repair
  - [ ] **Task: Enforce prerequisites on rewind and resume**
    - **Description**: Apply evidence guards to set-step, existing recovery modes, gate replies and in-flight legacy runs.
    - **Acceptance criteria**:
      - [ ] Rewinding to `pr.verify` recomputes reuse, stale integration re-enters integrate, and an upgraded unverified gate requires new evidence.
      - [ ] Upgrade preserves historical evidence and does not mutate already-published or terminal runs.
    - **Dependencies**: Task: Bind PR verification decisions to finalization
  - [ ] **Task: Recover candidate setup defects through guided rebuild**
    - **Description**: Extend failed-run recovery with guarded rebuild on the existing branch and supply the originating setup evidence and operator guidance to build.
    - **Acceptance criteria**:
      - [ ] A failed frozen-lockfile install can reopen into build without discarding committed work; the fix passes integration and verification before a fresh gate. PR-stage recovery also requires fresh approvals.
      - [ ] Ineligible, held or changed workspaces cannot reopen through this mode. A recovered setup defect spends no #231 attempt and cannot skip declared checks.
    - **Dependencies**: Task: Enforce prerequisites on rewind and resume
- [ ] **Story: Explain verification to the operator**
  - [ ] **Task: Display verification evidence and serve scoped logs**
    - **Description**: Extend the steps API, Activity and implementation gate; add phase-log reads and show appropriate blocked recovery options.
    - **Acceptance criteria**:
      - [ ] Reload preserves evidence and status, including reuse, failed setup, unstarted check and budget block.
      - [ ] Tests cover cross-tenant denial, safe text rendering and expired scratch with durable summaries intact.
    - **Dependencies**: Task: Bind PR verification decisions to finalization; Task: Recover candidate setup defects through guided rebuild
  - [ ] **Task: Demonstrate the workflow and document operations**
    - **Description**: Run the issue scenarios through production wiring and document qualification, dependency setup, budget configuration, recovery and the agent code map.
    - **Acceptance criteria**:
      - [ ] Evidence shows failed integration test to repair, clean target movement, conflict with paths, and a visible no-declaration skip.
      - [ ] Operator instructions distinguish environment resume from guided rebuild, explain how to size the deployment budget, and state the minimum Linux deployment and unqualified-platform behavior.
    - **Dependencies**: Task: Display verification evidence and serve scoped logs; #231 production repair wiring
