---
created: 2026-12-03
last_updated: 2026-12-03
status: draft
issue: 230
specced_by: autocatalyst
---
# Merge the target branch and verify before human review

## What

Autocatalyst brings a run up to date with its target branch before building and again before running the project's checks. The implementation reviewer sees what ran, what passed, and which commits were checked. If the project has not declared checks, the reviewer sees that none ran.

A merge conflict or failed command goes to repair instead of the approval gate. If the target moves after implementation review, Autocatalyst integrates and verifies the new candidate before opening the pull request.

## Why

PR CI is often the first time a run executes the full project suite. Accomplice PRs 59, 62, 74, 75, 77, and 78 exposed failures in integration tests, target integration, or packaging after publication. The diagnosed failures were reproducible locally. Reading diffs and writing manual testing guides did not catch them.

Running the project's checks before review lets the system fix reproducible failures while the reviewer focuses on behavior and judgment. Showing the tested commits makes clear what the results cover.

## Personas

- **Enzo: Engineer** — Declares project checks, inspects their evidence, and tests and approves completed work.
- **Phoebe: PM** — Approves specs as before and can tell whether a run is checking its work, in repair, or ready for review.

## Narratives

### Catch an integration failure before review

Enzo registers a service suite and the dependency install it needs. The suite starts its test server on a loopback port assigned by the operating system, so it can run alongside another suite. While the change is being built, the target moves. Autocatalyst integrates the new target, installs from the merged candidate's lockfile, and runs the suite. One test fails; Enzo sees its exit status and output in Activity, but the run does not ask him to approve it.

Repair fixes the defect, then Autocatalyst integrates and checks the result again. Enzo sees the pass alongside the manual testing guide, and the earlier failure remains in Activity. A failed install takes the same route. If repair runs out of attempts, Enzo sees a stopped run with the last failure, not an approvable build.

### Publish after the target moves

Enzo approves a build whose checks passed. The target moves before publication, so Autocatalyst integrates it and runs the checks again. If a check fails, repair fixes the candidate and the run verifies it before continuing to finalization. Enzo does not repeat implementation review merely because repair made a commit. The final reviewer can still request human review for a material or user-visible change under the existing publication rules.

Had the target stayed unchanged and the earlier pass still applied, Activity would show that Autocatalyst reused it, with a link to the original result. No commands would run twice.

## User stories

**Catch an integration failure before review**

- Enzo can declare named checks in order, including setup and a required platform when applicable.
- Enzo can configure service checks to run alongside other verifications without competing for a fixed port or shared cache.
- Enzo can see which target and candidate were checked and when.
- Enzo can read setup and check failures, see which commands did not start, and distinguish repair from a technical block.
- Phoebe can distinguish checking, repair, no configured checks, and a build ready for review.

**Publish after the target moves**

- Enzo can distinguish a fresh PR-stage check from a reused pass.
- Enzo can see the conflicting paths when the target cannot be merged cleanly.
- Enzo can follow a late repair through a fresh check to finalization without repeating an approval solely because repair ran.
- Enzo can see what was actually tested when the published commit includes a host-attested Docs or spec-freeze change.
- Enzo can recover or revisit a step without approving or publishing from stale evidence.

## Goals

- Integrate before fresh build and again before verification in `feature`, `enhancement`, `bug`, and `chore`. Never open `implementation.human_review` for a candidate with declared checks unless they passed for that candidate and its integrated target.
- Route cleanly contained merge conflicts and started setup or check failures to #231 with evidence. Exhausted repair stops without opening the blocked gate or publishing.
- Give every reached integrate and verify slot its own durable Activity row. Show the exact verification result at the implementation gate, including an explicit skip when no checks were declared.
- Preserve #201 publication safeguards. Check a moved target before opening a PR; do not rerun commands for an unchanged target when the prior pass still applies.
- Demonstrate two overlapping verification occurrences on one host, both passing service checks without port collisions or shared writable state.

## Non-goals

- Redesigning Activity, project settings, or the manual testing guide. The existing Project API is sufficient for declaring checks.
- Implementing #231's repair agent, attempt cap, or guidance UX, changing #201 required-CI admission, or replacing PR CI.
- Discovering checks from repository files, providing a bypass for declared checks, or adding a remote runner fleet or a network proxy.
- Supporting fixed-port suites or suites that require shared writable host state on the native executor. Projects must adapt those suites before declaring them.
- Changing `file_issue` or `question`, rewriting completed history, or withdrawing an already-published PR.

## Design spec

### Review and repair flow

```mermaid
flowchart TD
    A[Open run Activity] --> B{Integration and verification outcome}
    B -->|Passed or no verification declared| C[Implementation review: evidence and guide]
    B -->|Conflict or command failed| R[Repair: inspect failure evidence]
    R -->|Retry before implementation approval| B
    R -->|Attempts exhausted| X[Stopped: show last failure]
    B -->|Technical block| S[Stopped: show reason and existing recovery action]
    C -->|Approve; complete Docs if applicable| P{PR integration and verification}
    P -->|Passed, reused, or not declared| F[Existing final reviewer and publication guards]
    P -->|Conflict or command failed| R
    R -->|Retry at PR stage| P
    P -->|Technical block| S
    F -->|Advance| Q[Open PR and show PR review]
    F -->|Existing material-change review decision| C
```

### Activity and review evidence

- **Activity:** Reuse the existing step list and disclosure styles. Label occurrences Before build, After build, Repair retry, or PR finalization. Show running, integrated, conflict, passed, failed, blocked, canceled, skipped, or reused as applicable. An already-integrated target is a success, not a skip. Show source, target and candidate SHAs where known. Show conflict paths and whether the original worktree was restored.
- **Verification detail:** Show the tested commit, target commit, timestamp and execution mode. For every started phase, show the check name, setup or check command, actual platform, exit or termination status, duration, safe output tail and a link to the retained log. Mark unopened phases `Not run`. Reuse links to the original pass; it does not invent an execution time or exit status. When an attested Docs or freeze delta means the evaluated and tested commits differ, show both.
- **Implementation review:** Show the evidence attached to this gate, not merely the latest Activity item. For an unconfigured project, show “Not run — no project verification declared.” Keep the manual guide and feedback controls. At an older gate without evidence, show “Verification required” and do not accept approval from that occurrence.
- **Stops and recovery:** A command failure shows the phase and log and says that it was sent to repair or that attempts are exhausted. A technical block identifies the missing prerequisite, for example “Requires macOS; this host is Linux” or “No verification sandbox is available and this project has not authorized unsandboxed host verification.” Use existing Resume after correcting the environment. There is no Skip Verify or special setup recovery action.

## Tech spec

### Introduction and overview

Use the [workflow catalog](../adrs/adr-025-workflow-step-catalog.md), [workspace](../concepts/workspace.md), [domain model](../concepts/domain-model.md), [API](../concepts/api.md), and [settings](../concepts/settings.md) contracts. Reuse [Activity](feature-web-show-progress-and-activity.md), keep the [testing guide](feature-testing-guide-after-build.md) commit-neutral, and extend [#201 publication](feature-pr-integration-and-ci-repair.md). #231 is a release dependency for automatic repair. #225 supplies registry hostname data, not a callable system-step sandbox.

The **source** is the committed run tip before integration; the **target** is the exact commit fetched from the PR base ref; the **candidate** is the committed run tip after integration. A **passing receipt** is host-recorded evidence that every pinned command passed for one candidate and target. It does not claim the target stayed unchanged or substitute for a publication attestation.

### System design and architecture

```mermaid
flowchart LR
    P[Project API and SQLite] --> O[Core orchestrator and workflow catalog]
    O --> G[Shared Git integration port]
    O --> V[Verification execution port]
    V --> H[Host child process in disposable checkout]
    V --> S[Run scratch: command logs]
    O --> R[Repair #231]
    O --> D[SQLite RunStep checkpoints]
    D --> A[Steps API, Activity, and review gate]
    S --> L[Authorized log read]
```

Core owns scheduling, prerequisites, outcomes and routing. Extend `PublicationGitPort.integrate` and its host implementation in `apps/control-plane/src/publication-git.ts`. Define one `VerificationExecutionPort` for an ordered declaration on a pinned checkout, with typed phase results, cancellation and log references; compose it in the control plane. A later isolation backend uses the same port, declaration and receipt fields. Neither system step launches an agent or creates an agent `Session`.

```mermaid
sequenceDiagram
    participant O as Orchestrator
    participant G as Host Git
    participant V as Verification executor
    participant D as RunStep store
    participant R as Repair #231
    O->>G: Fetch target and integrate expected source
    G-->>O: Integrated SHAs or conflict and cleanup evidence
    alt Contained conflict
        O->>D: Record outcome and repair key
        O->>R: Hand off conflict paths
    else Clean integration with declaration
        O->>V: Execute pinned setup and checks when fresh execution is required
        V-->>O: Phase results and log references
        alt Setup or check fails
            O->>D: Record failure and repair key
            O->>R: Hand off failed command evidence
        else All phases pass
            O->>D: Record pass and advance
        else Technical block or cancellation
            O->>D: Record stop without approval evidence
        end
    else Clean integration without declaration
        O->>D: Record explicit skip and advance
    end
```

### Detailed design

#### Workflow slots and dispatch

Register shared integrate and verify behavior behind placement-specific system work step IDs with no roles. Apply the edges to `legacy` and `docs_v1` without changing existing variant pins. Splice the pre-build slot immediately before fresh `implementation.build`, after its existing planning and any configured preceding implementation work.

- Implementation: `implementation.integrate_before_build → implementation.build → implementation.integrate → implementation.verify → implementation.testing_guide → implementation.human_review`.
- PR: After implementation approval and the existing Docs phase where applicable, run `pr.integrate → pr.verify → pr.finalize → pr.open → pr.human_review`. `pr.integrate` is finalization's existing integration action made visible as a separate system occurrence; `pr.finalize` does not merge twice. Each clean PR integration opens a verify occurrence, including skips and reuse. A conflict does not open one.
- Fresh implementation rework goes through pre-build integration. Convergence rounds or a guidance reply continuing an interrupted build keep their checkpoint and do not repeat pre-build integration. Every completed build goes through post-build integration and verification, even when the build did not change the SHA.

Use the existing per-run dispatch reservation and expected-open-occurrence fence. Run Git and subprocess I/O outside the mutation lock; atomically record each outcome and its successor against the reserved occurrence. Late results cannot advance a canceled or replaced occurrence. Reconcile interrupted integration against the recorded source, target and actual Git state without resetting unknown edits. After verifier interruption, never infer success from output or files: retry in a new disposable checkout only after the prior command is known to have stopped, using existing recovery and hold rules where ownership cannot be proved.

#### Project API and declaration

Add nullable `projects.verification_json TEXT` and `projects.allow_unsandboxed_host_verification INTEGER NOT NULL DEFAULT 0` (boolean 0/1) through an additive SQLite migration. No backfill or index is needed. SQL NULL means no declaration; corrupt stored data blocks execution and cannot become absence. Use shared strict Zod contracts, generated OpenAPI and the SDK.

`verification` is an ordered array of 1–20 entries. Each entry has:

| Field | Contract |
| --- | --- |
| `name` | Trimmed, nonblank, at most 80 characters, unique in the list. |
| `command` | Nonblank shell text, at most 4,096 characters, no NUL. |
| `platform` | Optional `linux` or `darwin`. Omission means native to the executing host; an explicit value must match. |
| `timeoutSeconds` | Integer 1–3,600; default 900 for the check command. |
| `setup` | Optional strict object with `command` under the same text rules and `timeoutSeconds` of 1–900, default 300. Runs in the same checkout as its check. |

Example for a macOS host, where the service suite follows the concurrent execution contract below:

```json
{
  "allowUnsandboxedHostVerification": true,
  "verification": [
    {"name":"Service suite","setup":{"command":"pnpm install --frozen-lockfile"},"command":"pnpm test:integration"},
    {"name":"Package","platform":"darwin","command":"pnpm package"}
  ]
}
```

`POST /v1/projects` accepts the optional declaration and boolean and returns the created Project (`201`). `PATCH /v1/projects/:id` replaces the supplied values and returns the Project (`200`); omission leaves a field unchanged, and `verification: null` clears the declaration for future runs. `GET /v1/projects` and `GET /v1/projects/:id` include the boolean and omit an absent declaration. Invalid shape, unknown declaration keys, empty lists, invalid values and `null` for the boolean return `400 validation_error`; preserve existing Project authentication, authorization, not-found, conflict and server error envelopes. Under the existing tenant policy, only an authorized human operator who can update the project may enable unsandboxed execution; a model or repo file cannot grant it.

Before first integration, or on first prerequisite entry for an upgraded run, pin the normalized declaration (including absence and defaults) and its digest in a host-owned checkpoint. Project edits never change the in-flight list. Check host support, all platform requirements and execution permission before dispatching a fresh build, and recheck at verify before launching commands. A mismatched entry blocks the whole occurrence, not just that entry. Authorization to run unsandboxed is live, not part of the declaration: revocation prevents subsequent launches, including later phases; to stop an already-running phase use Cancellation. Resume after restoring a prerequisite keeps the pinned declaration.

#### Shared integration and repair

Use publication's trusted repository, remote and base binding (`main` for initial publication today), not the provisioned base SHA. Verify the owned branch and expected committed source, and require an idle worktree with no tracked or non-ignored untracked changes. Fetch the exact target ref, pin its SHA, and merge that SHA with no rebase, push, autostash or overwrite of ignored files. Suppress repo hooks and untrusted Git helpers. Already integrated, fast-forward and merge commit are successes. An unverifiable target, invalid binding or dirty workspace blocks rather than guessing or repairing code.

On conflict, collect validated repository-relative paths before aborting the owned merge. Prove restoration to the original clean source before allowing another writer. Persist the conflict and cleanup result; if restoration cannot be proved, hold the workspace rather than dispatch repair into it. Activity may truncate the path list with notice, but repair receives the complete validated list.

Commit a repair handoff with the guarded failure outcome and key it by failed occurrence to prevent double admission on replay. Include run, trigger and occurrence, placement and return slot, pinned SHAs, and either conflict paths and cleanup status or the failed phase's command, exit/termination, duration, safe tail and scoped log reference. #231 owns attempt limits and exhaustion. Return a repaired pre-build conflict to pre-build integration, an implementation failure to post-build integration and verify, and a PR-stage failure to `pr.integrate → pr.verify → pr.finalize`. PR-stage repair requires actual execution for a declared list and does not reopen the guide or implementation gate. Keep #201's existing reactive CI admission and existing-PR custody rules; reuse the same Git mechanic on that lane without changing what can admit a CI repair.

#### Execution decision: trusted host subprocess in this release

A system step can start a child directly, but the repository has no standalone sandbox that enforces the required filesystem and network policy. #225 configures Codex and Claude adapter sessions; its launcher probes do not expose a supported system-step sandbox, and its qualified runtime sets are empty in this revision. On macOS, Seatbelt via `/usr/bin/sandbox-exec` can apply a local profile outside an adapter, but a profile alone does not supply the tested registry-hostname egress policy while permitting service tests on loopback. On Linux, the equivalent would be Bubblewrap with mount, PID and network namespaces, loopback inside the isolated network, and separately enforced registry egress. Implementing and validating that enforcement on both hosts is outside this issue. Ship the owner's explicit fallback, not a partially confined mode labeled as sandboxed.

- Run declared commands on the native Linux or macOS host only when `allowUnsandboxedHostVerification: true`. Default false. Without it and without a sandbox backend, a declared suite blocks with `verification_executor_unavailable`; native platform mismatch blocks with `verification_platform_mismatch`, even if opted in. There is no automatic downgrade or cross-platform routing. macOS packaging is supported on an opted-in macOS host with the project's toolchain installed.
- The fallback executes agent-written code with the service user's privileges. Use a trusted toolchain `PATH`; do not inherit credentials, agent sockets, or application configuration. This is hygiene, not enforcement: commands can access anything the service account can and use its network. Use only trusted projects on a dedicated low-privilege deployment without unrelated repos or operator credentials accessible to that account. Do not enable this on a shared host for untrusted projects.
- Follow-up sandbox acceptance: confine writes to the disposable checkout and temp, deny reads of the real home, keychains, SSH agent, control-plane data and credentials, allow loopback service tests without exposing control-plane listeners, and allow external package traffic only to approved registries. Reuse the exact hostname list in `packages/execution/src/agent-sandbox-policy.ts` as policy data; the adapter enforcement and `agentSandbox.allowLocalBinding` are not reusable permissions or enforcement for system steps. Do not enable a sandbox backend until the direct host path proves those restrictions. This feature adds no guest, image, proxy or qualification-record infrastructure.

#### Concurrent native verification

Verification occurrences from different runs or projects may overlap on one host under existing dispatch limits. Phases are serial within an occurrence. There is no separate concurrency setting or deployment-wide verifier lock.

- **Executor contract:** Give each entry a unique checkout, `HOME`, temporary directory and writable cache root. Point `TMPDIR` and `XDG_CACHE_HOME` at those private paths; do not inherit host cache or temp overrides. Retain the same paths for that entry's setup and check, then discard them after processes stop. Different occurrences never share writable verification state supplied by the executor.
- **Project contract:** Every test listener binds to loopback with port `0` and reports the assigned port from the still-open socket to its clients. Do not probe for a free port, close it, and bind later. Do not use a fixed port, wildcard bind, shared writable cache or lockfile outside the entry's directories, or a control-plane listener as a test service. Configure tools that ignore the provided directories to write inside them. Adapt suites that cannot meet these requirements before declaring them.
- **Enforcement boundary:** The executor cannot validate or enforce resource use inside arbitrary shell commands. The OS assigns an unused port to each compliant listener, including when the control plane already has listeners. An incompatible suite can still collide or fail. If its command starts and exits nonzero, preserve the evidence and follow normal repair; do not parse output such as `EADDRINUSE` as a separate recovery mode. Document this contract with the Project API and host setup instructions.

#### Checkout, subprocesses and outcomes

1. Materialize an isolated, detached Git checkout at the exact candidate SHA from trusted local objects, with no shared writable Git metadata, remotes, credentials, hooks, alternates or hardlinked writable objects. Do not work in the live workspace or copy its generated files. Do not run candidate Git helpers during preparation. If the exact checkout cannot be prepared, including unsupported required inputs, record a workspace block rather than running on an incomplete tree.
2. Use a fresh disposable checkout per entry. Run setup, then check, serially using `/bin/sh -c` from the checkout root. The check can use generated dependencies from its own setup. After each started phase stops, compare the detached HEAD, index and tracked worktree content and modes with the pinned candidate using host-owned evidence; untracked outputs are allowed. A tracked mutation is a phase failure even if the command exited zero. Recheck the live run branch and integration binding before certifying the pass; changes there invalidate the occurrence.
3. Start each phase in a dedicated process group. Measure duration and enforce its declared timeout with a monotonic clock. On timeout or cancellation send TERM, then KILL after a five-second grace period if needed, and reap the child before completion. Commands must not daemonize or detach workers; a process group on the unsandboxed fallback is not containment against deliberate detachment. Never certify a pass when process cleanup is known to be incomplete. The list size and per-phase limits bound command time. There is no aggregate verification budget, sum-of-timeouts check, or budget admission step.
4. Fail fast. A started setup **or** check with nonzero exit, signal, timeout, output limit, or tracked-input mutation routes to repair with evidence. Mark later phases `Not run`; in particular never start the check after failed setup. Do not infer from stderr whether the failure is environmental or candidate-caused. The same #231 cap bounds both cases. Platform or executor unavailability (including spawn failure), workspace preparation or integrity failure outside a started phase, and inability to persist the log block without spending a repair attempt. Cancellation uses the existing canceled outcome, never repair or pass.

#### Evidence, API and logs

Write combined stdout and stderr for each started phase to a host-selected scratch file scoped to run, occurrence, entry and phase. Retain the full stream up to 32 MiB per phase; exceeding that limit terminates the command and labels the retained prefix partial. Record each started phase's command, actual platform, exit code or signal/termination reason, monotonic duration and redacted tail up to 8 KiB. Finalize logs before committing an outcome that relies on them. Only the host application writes receipts; process output is data, not an instruction or a completion signal.

Store typed host checkpoints in existing RunStep JSON: step occurrence, placement, timestamps, repository/base, source/target/candidate SHAs as available, declaration digest, outcome/reason, process mode and ordered phase evidence with opaque log keys. Gate checkpoints reference the exact matching verify occurrence. Reuse points directly to the original executing pass and names both the candidate under evaluation and the actual tested SHA. An unconfigured skip is durable evidence of absence, not a passing receipt.

Extend `GET /v1/runs/:id/steps` additively with typed integration and verification `systemActivity` evidence and the gate's verification reference. Keep its existing response and authorization semantics. Add `GET /v1/runs/:id/steps/:stepId/verification-logs/:commandIndex?phase=setup|check` with an SDK binding. The index is zero-based; phase defaults to `check`. Return `200` as a plain-text attachment with `nosniff` and `no-store`; `400` for invalid index or phase; existing `401`/`403` policy responses; `404` for a missing run, mismatched step, or absent phase log; `410` for a recorded log whose retention expired; and the standard sanitized server error on unexpected I/O failure. Resolve only files referenced by the authorized run's host records and refuse symlinks or paths outside its scratch root. Scratch expiry leaves durable evidence intact.

#### PR reuse, custody and review

After clean PR integration, record `skipped` only for pinned absence. Otherwise reuse a passing receipt only when it matches the same run, repository/base, target SHA and declaration digest, and the candidate is the tested SHA or differs solely by exact, host-attested Docs or deterministic spec-freeze deltas allowed by publication custody. A different target or a PR-stage repair requires real verification for a declared list. Reuse launches nothing and does not claim to have executed an attested delta.

Keep #201's approved-input binding, read-only final reviewer, deterministic freeze, and guarded publication. A PR-stage repair is an **explained** candidate change when its trigger and occurrence are linked to the approved lineage and the repaired candidate has a fresh passing receipt (or explicit absence when no checks were declared). It continues to `pr.finalize`; it does not require a fresh implementation or Docs approval merely because the candidate changed. Under the existing #201 rule, the final reviewer's material or user-visible change decision can send the run back to human review. That reviewer route, not repair itself, is the path back to an earlier human gate for such a repair short of exhaustion. An unexplained candidate change cannot publish under the old approval even if it passes checks.

Link the verification decision to the finalization attestation. Before any new push or PR create, validate it against the exact publish SHA and target: the publish SHA must equal the verified candidate or be its explicitly attested publication derivative as described above. Further drift goes through `pr.integrate` via #201's existing bounded refresh. A proof for a different publish head cannot authorize a new external write; exact adoption of a side effect already performed remains unchanged.

#### Rewind, recovery and upgrade

Keep `set-step` visited, strictly earlier, idle-run and Docs/PR custody restrictions. Before dispatch or approval, check prerequisites, not just the requested step ID. A return to verify with absent or stale integration re-enters the matching integrate slot; `pr.verify` recomputes reuse. A return to the guide or implementation gate without matching pass or explicit absence enters post-build integration and verification first. Keep existing `resume` and `start_over` workspace policies; add no recovery mode or request fields. Do not automatically reuse a held workspace. There is no operator override for a declared check.

Upgrade on continuation, not by rewriting history. A pre-upgrade run still at an implementation or Docs gate without evidence must verify before its next approval takes effect. Supersede an unverified implementation gate through post-build integrate, verify and guide; require a reply to the new gate rather than reusing the old approval message. For an active Docs gate, preserve proposal and feedback, use existing Docs custody to revalidate the proposal against the verified base, and reopen the Docs gate only when its existing prerequisites hold. For unpublished runs already past implementation approval, verify before publication using the PR path and preserve recorded approvals subject to custody and final reviewer rules. If the necessary source or proposal cannot be recovered safely, block rather than overwriting it. Leave spec-only gates, already-published PRs and terminal history alone; new rework must meet the new prerequisites.

### Security, privacy, and compliance

Treat declaration writes as permission to execute project code; enforce project authorization on the server and enforce the independent trust setting on each unsandboxed launch. Validate Git bindings and paths; never interpolate tracker text into host Git commands. Treat command output as untrusted text, redact durable tails, and keep raw output and credential-like data out of service logs and live events. Tell operators not to put secrets in commands or emit them in output. Full captures may contain sensitive project data and use authorized run access and scratch retention. Private writable directories and ephemeral ports prevent accidental contention for compliant suites; they do not isolate the control plane or create a security boundary.

### Observability

Persist one Activity occurrence per reached integrate or verify slot, including distinct repair retries, explicit absence and reuse. Use existing notifications as refetch hints. Record counts by placement and safe outcome, execution duration, repair handoffs, and technical blocks. Expose the actual executor mode and reasons after restart without emitting raw commands or logs to telemetry. No new paging policy.

### Testing plan

- **Contracts:** Test Project create/update/clear, invalid and corrupt declarations, default normalization, permission revocation and pinned declarations across edits and recovery. Three and twenty default setup/check entries must reach command dispatch on a compatible opted-in host with no budget check. Use short fixture commands to observe every phase dispatch without waiting for their timeout defaults. Exercise worktree integrity, phase failure classification, cancellation, process-group termination, and missing logs.
- **Concurrent native verification:** Start two occurrences for different projects on one opted-in deployment with the control plane's listener active. In each real fixture, bind a service to loopback port `0`, use its actual assigned port, and hold both listeners open at a test barrier before either check completes. Assert overlapping listener lifetimes, distinct endpoints, each client receiving only its own fixture's response, isolated writable cache and temp markers under identical filenames, and both occurrences passing without a repair handoff. A serial run or a port mock does not satisfy this test.
- **Issue scenarios on real Git and migrated SQLite:** Break an existing integration test; move the target during build and merge cleanly; move it with a conflict; run a project with no declaration. Assert exact SHAs, visible outcomes after reload, no system agent sessions, one handoff per failure occurrence, a passing repair, and exhaustion without approval or publication. Repeat gate and rewind guard tests for all four work kinds and both workflow variants. Test failed setup in both lanes, including an install failure followed by a successful retry and repeated failures reaching exhaustion.
- **Publication:** Cover unchanged-target reuse with zero command starts, clean drift with fresh execution, PR-stage conflict and failed command followed by repair and finalization without another implementation gate, and the final reviewer's existing return path. Test publish-SHA mismatch, unexplained branch movement, attested Docs/freeze deltas, further drift, exact adoption, and pre-upgrade gate replies. Test tenant isolation, plain-text output and expired scratch while preserving summaries.
- **Real executor release evidence:** In the implementer's sandbox, exercise the real subprocess on a disposable fixture for exact checkout, sequencing, output, mutation detection, exit status, and timeout/cancellation where spawning and signals are permitted. Use port fakes for deterministic workflow failures, not as proof of host execution. The agent environment previously denied loopback binding and external DNS in #225. Before release, the reviewer runs the concurrent service fixture and uncached dependency install on opted-in disposable Linux and macOS deployments, plus unsigned packaging on macOS. Also verify platform mismatch, no-opt-in denial, and timeout/cancel of a child with a grandchild on both hosts. No sandbox isolation claim is part of this release.

### Alternatives considered

- **Use the active agent adapter:** Its policy is tied to a provider runtime and writable implementer session. Verification is deterministic system work and must not depend on which model ran.
- **Apply only a standalone filesystem profile:** Better than no file restrictions, but it does not meet the required registry and loopback enforcement or isolate the control plane. Do not present it as the sandboxed path.
- **Always run directly on the host:** Simple but grants candidate code host privileges by default. Ship direct execution only with explicit human opt-in and fail closed otherwise.
- **Serialize verification on the host:** This would prevent two verification suites from colliding, but not collisions with the control plane or other host services. Require OS-assigned loopback ports and private writable state instead so compatible suites can overlap.
- **Separate setup recovery or an aggregate timeout gate:** Both add decision paths without improving the gate. Use one bounded repair path for failed commands and only per-command timeouts.

### Risks

- **Explicit host trust is still host trust.** A clean copy and a minimal environment do not contain malicious code. Keep opt-in off by default, document the deployment boundary, and track the direct OS sandbox as a follow-up behind the same port.
- **An incompatible suite can still contend for host resources.** The runner cannot enforce ephemeral ports or private caches inside arbitrary commands. Document the project contract and prove concurrent behavior with real compliant suites. Retain evidence if a noncompliant suite fails so the project can fix its configuration.
- **Target drift remains possible.** Receipts describe a pinned observation. Keep #201's bounded refresh and head guards rather than claiming the target is locked.
- **Dependency outages can consume repair attempts.** Preserve the last setup evidence and use the same existing cap; do not add a second recovery branch.
- **Release depends on #231.** Demonstrate both conflict and command-failure handoffs through retry and exhaustion with production wiring before shipping.

## Task list

- [ ] **Story: Declare and run native project checks**
  - [ ] **Task: Persist and pin verification declarations**
    - **Description**: Extend Project schemas, SDK and SQLite with the ordered declaration and explicit host-trust boolean. Pin normalized commands and absence once per run.
    - **Acceptance criteria**:
      - [ ] Valid declarations round-trip; empty, invalid or corrupt declarations never become skips.
      - [ ] Edits cannot alter pinned commands. Only an authorized human can enable unsandboxed execution; revocation prevents later launches.
    - **Dependencies**: None
  - [ ] **Task: Prepare exact verification checkouts**
    - **Description**: Materialize disposable detached checkouts from trusted candidate objects and check HEAD, index and tracked bytes and modes after phases.
    - **Acceptance criteria**:
      - [ ] Fixture commands see the exact SHA and tracked content, not the live workspace or its generated files.
      - [ ] An unpreparable checkout blocks; a tracked mutation fails its phase; generated dependencies remain available to the paired check.
    - **Dependencies**: None
  - [ ] **Task: Run native subprocesses through the execution port**
    - **Description**: Compose the trusted-host backend, enforce platform and permission, run each phase with a timeout, and persist per-phase evidence and scratch output.
    - **Acceptance criteria**:
      - [ ] No opt-in and platform mismatch start no command. Three and twenty default setup/check entries reach command dispatch on a compatible opted-in host with no budget check.
      - [ ] Failed setup and failed check return the same failure shape; a check after failed setup is not started. Timeout and cancel terminate the process group and cannot certify a pass.
    - **Dependencies**: Task: Persist and pin verification declarations; Task: Prepare exact verification checkouts
  - [ ] **Task: Keep concurrent native checks from sharing test resources**
    - **Description**: Give each entry private home, temp and cache paths. Document the requirement for OS-assigned loopback ports and entry-local writable state, and verify it with simultaneous service fixtures.
    - **Acceptance criteria**:
      - [ ] Setup and check share their own paths; different entries and occurrences receive distinct paths and no inherited cache or temp overrides.
      - [ ] With the control plane listening, simultaneous checks from different projects hold distinct loopback endpoints, read their own responses and writable markers, and both pass without repair.
    - **Dependencies**: Task: Run native subprocesses through the execution port
- [ ] **Story: Gate builds and publication on verification**
  - [ ] **Task: Share Git integration across placements**
    - **Description**: Extend the publication Git port with guarded results, pinned SHAs, validated conflict paths and cleanup status.
    - **Acceptance criteria**:
      - [ ] Real Git covers no-op, fast-forward, merge, conflict and ignored-file protection without an agent session or push.
      - [ ] Conflicts expose paths; an unproved cleanup prevents another writer.
    - **Dependencies**: None
  - [ ] **Task: Dispatch implementation slots and repair handoffs**
    - **Description**: Wire fresh builds and post-build verification for both variants, committing outcomes and idempotent #231 handoffs against reserved occurrences.
    - **Acceptance criteria**:
      - [ ] Pass or explicit absence advances to the guide; conflict, setup failure and check failure each route to repair once per failed occurrence.
      - [ ] Exhaustion shows the last failure; blocks, canceled work and stale workers cannot open the approval gate.
    - **Dependencies**: Task: Share Git integration across placements; Task: Run native subprocesses through the execution port; #231 repair contract
  - [ ] **Task: Bind PR verification to guarded publication**
    - **Description**: Wire PR integrate and verify occurrences, receipt reuse, repair return and evidence validation at finalization and open.
    - **Acceptance criteria**:
      - [ ] Eligible unchanged input reuses the original pass with zero launches; a clean target move executes checks before opening a PR.
      - [ ] PR-stage repair integrates and verifies the repaired input without reopening the guide or requiring a fresh approval; the existing final reviewer can still return a material change for review.
      - [ ] Unexplained changes, stale target evidence and mismatched publish SHAs cannot authorize a new push or create.
    - **Dependencies**: Task: Dispatch implementation slots and repair handoffs
  - [ ] **Task: Enforce prerequisites on rewind and upgrade**
    - **Description**: Add evidence guards to set-step, existing recovery modes, gate entry and approval replies.
    - **Acceptance criteria**:
      - [ ] Stale integration re-enters integrate; stale verify evidence cannot be bypassed; approval at a pre-upgrade gate cannot take effect without verification evidence.
      - [ ] Upgrade preserves history, published PRs and terminal runs; recovery adds no API mode or request fields.
    - **Dependencies**: Task: Bind PR verification to guarded publication
- [ ] **Story: Show what ran and prove the workflow end to end**
  - [ ] **Task: Display verification evidence and serve scoped logs**
    - **Description**: Extend the steps API, Activity and implementation gate and add authorized phase-log reads.
    - **Acceptance criteria**:
      - [ ] Reload preserves distinct occurrences, tested and target SHAs, setup/check outcomes, reuse, skip and the gate's evidence reference.
      - [ ] Cross-tenant reads are denied; output renders as text; expired scratch returns `410` without losing the durable summary.
    - **Dependencies**: Task: Bind PR verification to guarded publication; Task: Enforce prerequisites on rewind and upgrade
  - [ ] **Task: Demonstrate the workflow and document host operations**
    - **Description**: Run the issue scenarios through production wiring, record real-host release evidence, and document trust, supported platforms, recovery and the module layout in `context-agent/`.
    - **Acceptance criteria**:
      - [ ] Evidence covers a failing integration test sent to repair, clean target movement, a conflict with paths, and a visible no-declaration skip.
      - [ ] Release evidence covers overlapping native loopback suites, registry install, macOS packaging and process termination. Operator instructions explain the trust opt-in, ephemeral ports and private writable state, and recovery without bypassing checks.
    - **Dependencies**: Task: Display verification evidence and serve scoped logs; Task: Keep concurrent native checks from sharing test resources; #231 production repair wiring
