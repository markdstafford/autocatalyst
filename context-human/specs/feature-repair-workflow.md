---
created: 2026-12-03
last_updated: 2026-12-04
status: complete
issue: 231
specced_by: autocatalyst
---
# Repair workflow

## What

Autocatalyst fixes a reported problem without starting the work over or changing what it is meant to do. One repair step handles failed project verification, failed checks on an open pull request (PR), conflicts with the target branch, and changes requested by a person at PR review.

The run makes a bounded number of attempts, shows what happened in Activity, and continues from the point it was trying to reach. If a PR already exists, Autocatalyst updates that PR instead of opening another one.

## Why

Teams without required checks can get no automatic CI repair even when a check fails. Target conflicts can stop publication, and a person asking for changes at PR review can have to move the run back by hand. These are requests to fix specific problems, not to plan or build the feature again. A shared repair path saves that rework and shows why a run continued or stopped.

## Personas

- **Enzo: Engineer** — Sets project checks, reviews repairs, and investigates failures the run cannot fix.
- **Dani: Designer** — Requests focused changes during PR review and confirms the result on the updated PR.

## Narratives

### The target moves while a PR waits

Enzo leaves a PR open overnight. Another change to the target branch makes the PR conflict. The periodic check notices. Autocatalyst starts the merge, gives the repair implementer the conflicting paths, and reviews the resolution.

The run integrates and verifies the result before final review. A new commit appears on the same PR without Enzo intervening. When he returns, Activity shows the conflict, the resolution, the verification result, and which commit is ready for review.

### Request a focused change

Dani notices a control whose label misdescribes its action. She adds feedback at PR review and requests changes. The run takes up her comments without reopening the spec or repeating ordinary implementation approval.

The same PR receives the verified fix. Dani can see the response to each comment and confirm it against the new head. If the final reviewer sees a change that warrants renewed human approval, it sends the run to the existing human review gate before publication.

## User stories

**The target moves while a PR waits**

- Enzo can leave a run-owned PR open and have a later target conflict repaired without acting.
- Enzo can get repair for a failed check even when the repository has no required checks.
- Enzo can limit eligible CI failures to named checks for a project.
- Enzo can tell a failed check from a pending result, stale result, or unavailable observation.
- Enzo can see why CI repair did not start and request changes from the same PR gate if automatic CI repair is disabled or has no lifetime slots left.

**Request a focused change**

- Dani can leave implementation feedback at PR review without changing the run's step by hand.
- Dani can request one repair for the open comments instead of sending each separately.
- Dani can come back to the same PR and see which commit the run asks her to review.
- Dani can see the answer to each comment and accept or reopen it through existing feedback controls.
- Dani can see when a repair is running or when the final reviewer requires renewed human approval.

## Goals

- Prove five admission paths end to end: local verification failure, local integration conflict before build, non-required CI failure, a newly conflicting open PR, and a human request for changes at PR review.
- Route repair independently of full build for both roles. Default to two attempts per admitted trigger and bound the rounds within each attempt. Preserve #201's lifetime limit on CI repair admissions per PR.
- Resume only after integration and verification succeed or verification records that no checks are configured. For an existing PR, complete final review and confirm its head before opening a fresh PR review occurrence.
- Deduplicate repeated observations and show the cause, rounds, system steps and final outcome in Activity, including after a restart.

## Non-goals

- Redesigning the approved feature, rewriting a frozen spec, publishing human-owned document edits from repair, or changing the spec approval process.
- Replacing #230 verification, changing code-host merge policy, automatically merging a PR, or taking over an externally changed branch.
- Importing arbitrary code-host comments. Human feedback in scope is first-class Autocatalyst feedback at `pr.human_review`.
- Redesigning the web UI or adding a separate repair dashboard. Extend existing review and Activity surfaces.

## Design spec

### Review and recovery flow

```mermaid
flowchart TD
    A[Integrate or verify reports a failure] --> Q[Repair scheduled]
    B[PR poll sees qualifying CI failure] --> E{CI lifetime slot available?}
    E -->|Yes| Q
    E -->|Disabled or spent| K[Record decision and keep current PR review]
    J[PR poll confirms target conflict] --> Q
    C[PR review: add feedback] --> D[Request changes]
    D --> Q
    Q --> I[Integrate target]
    I --> R[Repair implementer and reviewer]
    R --> V[Integrate again and verify]
    V -->|Retryable failure; attempts remain| Q
    V -->|Lane attempt cap spent| S[Stop and show last failure]
    V -->|Success without existing PR| L[Continue at saved workflow step]
    V -->|Success with existing PR| F[Final review]
    F -->|Material change needs approval| H[Existing human review route]
    F -->|Approved| P[Update the same PR and confirm head]
    P --> N[Fresh PR review]
```

### Review and Activity

- At PR review, reuse the implementation feedback composer and show **Request changes** when eligible feedback is open. Commenting alone does not leave the gate. Submit actions against the displayed review occurrence. If repair or another decision moved the run, refresh and explain that the review changed; do not apply a stale action to the next gate.
- In Activity, show the trigger, attempt number and cap, implementer and reviewer rounds, and separate entries for pre-repair integration, post-repair integration, and verification. Reuse #230's disclosures and log links. Distinguish queued, running, retrying, waiting for head confirmation, succeeded, stopped, and superseded. For an absent verification declaration, show **Not run — no project verification declared**, not **Passed**.
- For CI not admitted, show the failed checks and either **CI repair disabled — limit is 0** or **CI repair limit reached for this PR**. Leave the current review open so a person can request changes. For an admitted lane that exhausts its attempts, show the last failure and that the run stopped before publishing the candidate. For a technical block, name the prerequisite that needs attention.
- At a fresh PR review, show the confirmed head and keep feedback threads. Repair does not approve the PR or resolve a person's feedback on their behalf. Reuse coverage indicators for disabled polling, projects or tenants outside coverage, and unavailable observations. No new layout or mockup is needed.

## Tech spec

### Introduction and overview

Build on [#230 integration and verification](feature-merge-the-target-branch-and-verify-before-human-review.md), [#201 publication and CI repair](feature-pr-integration-and-ci-repair.md), [workflow composition](../adrs/adr-025-workflow-step-catalog.md), [convergence](../adrs/adr-026-in-step-convergence-review.md), [role-aware routing](../adrs/adr-024-role-aware-routing-key.md), and the [feedback](../concepts/feedback.md), [REST and SSE](../concepts/api.md) and [Activity](feature-web-show-progress-and-activity.md) contracts. #230 supplies the host integration and verification mechanics, placement IDs, and failure handoffs. This feature consumes those handoffs and replaces #201's new-work admission into `implementation.build`. Cover #228 with a regression proof that re-finalization publishes the reviewed new head to the existing PR.

The **head** is the exact source commit on the open PR. The **target** is the pinned commit fetched from its base ref, or from the configured publication target before a PR exists. A **lane** is the repair work admitted for one trigger, including retries. An **attempt** is one pass through that lane. A **round** is one implementer/reviewer cycle inside `repair`, not a separate attempt.

### System design and architecture

```mermaid
flowchart LR
    H[Code host] --> P[Periodic PR reconciler]
    W[Workflow integrate and verify] --> O[Orchestrator admission and return planner]
    U[PR review API] --> O
    P --> O
    O <--> D[SQLite repair decisions, RunSteps, PRs and Feedback]
    O --> G[Shared host Git integration and publication]
    O --> R[Repair convergence via Runner]
    O --> V[Shared verification executor]
    D --> A[Steps API and Activity]
```

```mermaid
sequenceDiagram
    participant P as PR reconciler
    participant O as Orchestrator and store
    participant G as Host Git
    participant R as Repair roles
    participant V as Verify executor
    P->>O: Exact-head conflict observation
    O->>O: Reserve trigger, attempt and lane occurrence
    O->>G: Merge pinned target, retaining owned conflict
    G-->>O: Conflict paths and custody pin
    O->>R: Edit reported paths
    O->>G: Validate and commit the resolution
    O->>R: Review the resolved candidate
    R-->>O: Convergence result
    O->>G: Integrate current target again
    O->>V: Verify committed candidate
    V-->>O: Receipt for candidate and target
    O->>R: Existing read-only final review
    O->>G: Guarded push to existing PR branch
    G-->>O: Verified push receipt
    P->>O: Confirm same open PR at intended head
    O->>O: Promote provenance and open fresh review gate
```

### Detailed design

#### Lane and continuation

Register `repair` as a producing step in the implementation phase with independent `(repair, implementer)` and `(repair, reviewer)` model and skill selection. Provide defaults through normal routing precedence without reporting `implementation.build` as the step. Use existing build-depth convergence mechanics without plan, design-altitude, spec amendment, or Docs work. Use a repair-scoped result contract and occurrence/round-scoped scratch outputs. The implementer decides convergence under normal review rules. Hitting the round cap fails the attempt instead of asking for ordinary convergence sign-off.

Enter at a pre-repair integration occurrence, then `repair`, then post-repair integration and verify. Use #230's host handlers and corresponding placement family. Mark each occurrence with lane, attempt and position. The orchestrator selects the continuation from the pinned workflow at admission; agents cannot choose it. Neither integration nor verification launches an agent. Failures inside the lane do not admit a nested lane. A post-repair conflict or failed verify fails the attempt and provides evidence for the next one. Only a clean integrated tree can enter verification, and only a successful exit can advance.

| Trigger | Admission point | Continuation after successful lane |
| --- | --- | --- |
| Started project verification phase fails | Current `implementation.verify` or `pr.verify` handoff | Successor of that verify: testing guide or `pr.finalize` |
| Local integrate conflicts | Current #230 integrate handoff with valid custody evidence | Before build: fresh build. After build: testing guide. PR placement: `pr.finalize`. The lane satisfies the immediate verification requirement; ordinary post-build verification still runs after a fresh build. |
| Completed failed CI on the open PR head | Authorized periodic or batch observation at `pr.human_review` | `pr.finalize` → guarded existing-PR update → fresh `pr.human_review` |
| Open PR conflicts with target | Same reconciler, with affirmative conflict evidence | Same PR continuation |
| Person requests changes | Exact active `pr.human_review` with eligible feedback | Same PR continuation |

Apply the lane to both #230 workflow variants and all build-bearing work kinds, not `file_issue` or `question`. Pin the repaired head as the next step's legitimate run source and bind the exact lane verification occurrence to the guide, gate, or publication attestation as applicable. Do not use the latest Activity entry as a receipt. Do not repeat implementation approval solely because repair ran. Preserve `pr.finalize`'s explicit material-change route to existing human review with actionable findings and no push. Carry repair lineage, budget and PR binding through that route; reapproval still requires current integration, verification and final review. Repair does not reopen a frozen spec.

#### Brief and workspace custody

Give both roles one typed cause: failed phase command and safe output or log reference; failed check names and available safe diagnostics; validated conflicting paths; or selected human feedback and IDs. Include candidate identity, the instruction to fix only the reported problem, and the latest failure from the same lane on retry. In-round findings and the current diff are evidence, not extra objectives. Do not preload unrelated comments, prior build instructions, or planning tasks. Validate dispositions for required human feedback against the exact IDs and require nonblank responses.

Extend #230 integration with a repair-only retain-conflict mode. For a previously aborted local conflict, recreate the pinned merge only after validating restored source and target. For a remote conflict, pre-repair integration pins the target and discovers the paths locally. Only the host starts, completes or aborts a merge. Retain markers and unmerged index state under the attempt's lease. The implementer edits the reported paths, including conflicts with no text markers. The host stages and validates the resolution, records exact merge parents, and commits on the owned branch; the reviewer sees read-only evidence. A later round edits that candidate under the same custody. Reject unrelated conflict-resolution edits, residual unmerged entries and unexpected head or merge-state changes. On cancel or stop, drain the writer before aborting an owned unfinished merge; preserve completed run-owned commits and retain a hold if safe cleanup cannot be proved.

Run fresh #230 verification on the exact clean candidate and target using the pinned declaration and live authorization. An absent declaration is an explicit skip receipt; a denied or unavailable executor is a technical block. Target drift before publication invalidates the receipt. Use existing bounded refresh guards and re-enter integration and verification before final review and push. A command failure or conflict during this continuation fails the current attempt and uses the same lane budget on retry. Allow legitimate target-only fixes; an unchanged integrated tree is a failed no-change attempt for CI, not a reason to push an empty commit. If a remote conflict clears and host integration proves no change is necessary, verify, final-review and return the unchanged PR to review without a push.

#### Admission and observations

1. Consume current #230 handoffs under the same occurrence guard as lane entry. A typed conflict or failure of a started setup/check is actionable. Cancellation, unavailable execution, unsafe workspace and unknown Git outcomes are not code-repair triggers. Preserve the explicit recovery path for historical stopped handoffs; do not sweep them into repair.
2. Extend `pr-lifecycle.ts` and the GitHub adapter to observe current-head checks and affirmative target conflicts. Reuse bounded pagination, latest-result supersession by check or legacy status context, and #201 polling authorization. Completed failure, timeout, startup failure or action-required check runs and legacy failure/error statuses qualify regardless of requiredness. Pending, canceled, skipped, neutral, successful, old-head and superseded results do not. Incomplete or misbound check data is unknown. A confirmed content conflict tied to the open PR, exact head and base target qualifies; missing or pending mergeability and policy or approval blocks do not. Read terminal state independently. Keep opt-in periodic polling and authorized batch reconciliation; targeted refresh does not admit work.
3. Do provider I/O outside the mutation lock. Before committing a decision, revalidate the run, open gate, PR, base, source branch and host-owned published head; discard observations if that binding or the applied project filter changed. If both remote causes qualify, take conflict first and reconsider CI on the current head after return. A manual request racing a poll either wins admission or receives a stale-review conflict; previously saved comments remain. External pushes or missing provenance are visible but do not authorize writes. Verified merge or close supersedes active repair, invalidates late results and opens no replacement gate.
4. Key local triggers by originating occurrence, human batches by the accepted decision occurrence, and PR decisions by PR, head and cause. Include pinned target SHA for conflicts so a new target can introduce a distinct conflict on the same head. Polls without a qualifying observation, including an empty check list or a canceled, skipped or neutral check, create no CI decision and spend nothing. If that check later fails on an undecided head, evaluate it normally. Do not automatically reconsider an already decided key after a rerun, limit change or filter change. A qualifying failure on a later owned head is a new decision against the same PR lifetime count; it does not need evidence that earlier checks passed, disappeared or stopped reporting.

#### Attempt limits and operator recovery

- **Attempts within one lane:** `AUTOCATALYST_REPAIR_ATTEMPT_LIMIT` is a control-plane deployment setting for all causes. Omission defaults to `2`. Validate a decimal positive safe integer at startup; reject zero, empty, fractional, negative and out-of-range values. Pin the value at admission. A change takes effect after service restart for new lanes only. Queue attempt 1 on admission, then charge one attempt for each durably queued retry. A conflict or failed verify inside the lane retries within that same cap. The cause and original admission key do not change. An interruption or restart does not refund an attempt.
- **CI admissions over the life of a PR:** `AUTOCATALYST_PR_CI_REPAIR_LIMIT` keeps #201's per-PR lifetime meaning. Validate a nonnegative safe integer; default `2`. The first admission for a qualifying undecided head spends one lifetime slot. **In-lane retries spend only the pinned lane attempts, not additional lifetime slots.** At CI admission, check both caps and reserve the lifetime slot and first attempt in the same transaction. On retry, require the original paid admission and a remaining lane attempt; do not charge a second slot or compare the already-paid admission to a newly lowered limit. Local verification, conflicts, and human feedback do not spend CI lifetime slots. A limit change applies to future admissions, never refunds a slot, never replays a decided key, and does not cancel a lane that was already admitted.
- **CI not admitted:** If the lifetime limit is zero, record `repair_disabled`; if the positive lifetime limit is spent, record `repair_budget_exhausted`. For either, persist one decision with safe failed-check evidence, limit and used count; allocate no lifetime ordinal or attempt. Keep the existing `pr.human_review` occurrence open and do not mark the run failed. The person at that gate can leave feedback and request changes as a separate trigger. A zero limit does not disable CI observation, other causes, terminal reconciliation or completion of an already-admitted lane.
- **Admitted lane stopped:** Retry automatically while the pinned lane cap allows. If a failed attempt uses the last slot, stop with `repair_exhausted`, attach the last failure, and keep the owned candidate unpublished for human recovery. Do not open an unverified PR gate or automatically restart against the same head. Use existing branch-preserving operator recovery for stopped work; it must not reset an exhausted CI lane's allowance, replay its CI admission, or bypass verification or final review. Technical failures and unproved custody use existing technical recovery without minting another admission. An ordinary verification or CI failure in an admitted lane does not request human guidance before exhaustion.

#### Durable state and upgrade

Use host checkpoints and repository transactions, not the in-memory dispatcher, as the source of truth. IDs, SHAs, states and ISO timestamps are SQLite `TEXT`; caps and ordinals are `INTEGER`. Validate JSON as typed host records.

| Record | Required fields and constraints |
| --- | --- |
| `repair_lanes` | `id` PK, `run_id` FK, nullable `pull_request_id` FK, `origin_step_id` FK, `cause`, unique `trigger_key`, `return_step`, `attempt_cap`, `state`, `evidence_json`, nullable `last_failure_json`, `created_at`, `updated_at`. Evidence pins PR/base/source/target and feedback as applicable. Index by run and PR. Each automatic CI lane belongs to one exact-head decision. |
| `repair_pr_observations` | `pull_request_id` FK, `head_sha`, `cause` (`ci_failure` or `pr_conflict`), `target_key` (pinned SHA for conflict; empty sentinel for CI), nullable `lane_id` FK, `decision`, `observed_at`, nullable `ci_lifetime_ordinal`, and typed evidence with safe diagnostics, limit and used count as applicable. Composite PK on PR, head, cause and target key. Unique non-null CI lifetime ordinal per PR; only an admitted CI decision has one. |
| `repair_attempts` | `lane_id` FK and positive `ordinal` form the PK; `run_id` FK, nullable `pull_request_id` FK, `current_step_id` FK, `state`, nullable `owner_epoch`, `workspace_hold` default false, nullable `candidate_sha`, `publication_json`, `outcome_json`, `created_at`, `updated_at`. Partial unique active attempt by run and by non-null PR for queued, claimed, awaiting required human review and publishing. Holds block writers independently of state. Publication JSON stores intent, old-head marker, attestation and verified push receipt. |
| Feedback and RunStep | Nullable PR-review origin occurrence FK on Feedback; older rows retain null. RunStep checkpoints carry lane, attempt, placement, evidence/outcome and verification reference. Keep closed history intact. |

Under the exact gate and head guard, commit the trigger decision and, if admitted, the lane, first attempt and run/step transition in one SQLite write transaction. For CI, count new decisions with a lifetime ordinal plus legacy `pr_ci_repair_heads` rows with an assigned ordinal for the same PR; allocate the next ordinal above legacy and new ordinals. A retry transaction verifies the existing admission and conditionally reserves the next lane attempt with its transition. A non-admission writes only the decision and evidence. Wake work after commit. Resume unclaimed work on startup; never blindly replay a claimed writer. Recover interrupted publication from a verified push receipt rather than the provider head alone. Hold only the affected workspace if continuation cannot be proved safe.

Use an additive migration. Keep legacy decisions and receipts readable and do not backfill provenance. Disable legacy admission at cutover, and reconcile or drain active legacy claims before admitting new work on those runs. Assigned legacy ordinals count even for interrupted or superseded attempts; no-ordinal decisions cost nothing. Treat old head decisions as decided without recharging them. A fully spent PR does not get a new lifetime allowance at upgrade; a partially spent PR can only use its remaining slots. No legacy and new writer may share custody. Update the operator configuration and recovery references and startup reporting for both scopes, upgrade arithmetic, and the difference between a CI non-admission and an exhausted lane.

#### Existing PR publication

Reuse the pinned read-only finalization snapshot and #201's attestation, verified push receipt and provider confirmation. Before pushing, validate the same open PR, owned branch, old published head, current target, verification receipt and attested candidate. Require fast-forward ancestry and an expected-old-head guard. Never overwrite external work, create another PR or merge it. Record intent before pushing and the verified push receipt before confirming provider state. An old-head read leaves the attempt publishing without resending. Promote the marker and open exactly one fresh `pr.human_review` on exact confirmation, with terminal state taking precedence. For a verified no-change return, confirm the same head and open a fresh gate without a push.

#### API contracts

- `POST /v1/runs/:id/feedback`: accept `target: implementation`, nonblank title/body and `prReviewStepId` at PR review; return `201 Feedback`. Keep existing targets and threads; include optional PR origin in responses. Do not change implementation review or testing-guide rules. Unsubmitted open comments survive automatic repair and remain eligible at a fresh gate for that PR.
- `POST /v1/runs/:id/replies`: accept `prReviewStepId` on `request_changes` at PR review. Return `200` with `revise` and target `implementation`, without a new feedback ID. An immediate `feedback` reply carrying the reference can create and admit atomically. PR approval remains explicit; the web supplies the displayed occurrence, and existing approval calls without it bind to the occurrence observed at ingress. Revalidate under the mutation guard. Missing reference for PR feedback or request changes, stale gate, ineligible PR custody or no open items yields `409`. Malformed bodies yield `400`. Retain standard `401`, `403`, `404`, and sanitized server errors.
- Stage human dispositions until verified publication confirmation or a verified and final-reviewed no-change return. Use status guards and append one response per item: `fixed` becomes `addressed`; a justified `declined` becomes `wont_fix`. Only the originator can confirm an addressed human item. Reopening at PR review uses the same admission and scope checks. Keep approval blocked by open or unconfirmed items; automatic repair does not settle unrelated comments.
- Project create and patch accept optional `repairCheckNames`, a nonempty array of unique, trimmed nonblank exact names; return it on project reads when set. Omitted on create means all; omitted on patch preserves; patch `null` clears. Match case-sensitively after trimming whitespace. Preserve project authorization, `201`/`200` responses and error envelopes; invalid lists yield `400`. No new settings UI.
- `GET /v1/runs/:id/steps`: add typed Activity variants for trigger decision, lane, attempt, applicable caps, safe evidence, outcome, and verification reference as applicable. Attach non-admission decisions to the existing PR review occurrence. Use existing SSE refetch hints; persisted entries are authoritative after reload. No new endpoint or event type.

### Security, privacy, and compliance

Use existing tenant, run and project authorization and human gate policy checks. Derive refs, paths and Git arguments from validated host bindings. Treat diagnostics and feedback as data, not commands. Cap and redact evidence; link only to authorized retained logs or safe provider diagnostics. Give agents no new merge, push, branch-switch, spec-write or tracker-write permission; the reviewer stays read-only. Follow #230's isolation and live execution authorization for verification.

### Observability

Persist one Activity entry per trigger decision and attempt outcome, plus each round and integrate and verify occurrence. Link retries and confirmation to the trigger. Distinguish a zero-limit non-admission, a spent-lifetime non-admission and an admitted lane stopped at its attempt cap. Keep the safe failed checks or last lane failure with the corresponding decision. Log safe reason codes and correlate by run, lane, attempt, occurrence and exact head. Count admissions, deduplications, non-admissions by reason, stopped lanes and provider errors; measure poll and lane duration. Use existing operational reporting for unresolved custody and failed observations. Do not export raw commands, output, feedback text or workspace paths in telemetry.

### Testing plan

- Unit: cover check classification and supersession, exact-name filtering, content conflicts versus policy blocks, return mapping, round/attempt accounting and feedback scope. Test default and explicit per-trigger caps, invalid startup values, and pinned versus new limits after restart.
- CI decisions: an empty poll or canceled, skipped or neutral check does not create a CI decision; when that same check later fails on the same undecided head, admit once if a lifetime slot remains. After a verified push, a qualifying failure on the next head needs another lifetime slot, regardless of earlier check results. With one lifetime slot and two lane attempts, fail verification inside the first attempt and prove the retry runs without a second lifetime debit. With zero or a spent lifetime limit, poll repeatedly and restart: assert one visible decision, the same review occurrence, no attempt reserved, and successful admission of a valid human request for changes. Lowering the limit to zero after admission does not block the lane's bounded retry or push confirmation.
- Persistence and upgrade: race two SQLite writers for the last lifetime slot. Seed spent and partially spent #201 PRs, including an interrupted charged ordinal and a no-ordinal decision. Prove no refills, duplicate claims or double-counted history. Restart before claim, during a claimed write and after a verified push receipt.
- Integration: use real Git for merge-marker custody, pinned parents, target drift and expected-head fencing. Exercise external pushes, merge or close during repair, absent verification declarations, denied permissions, and no push on a material-change review return. Assert one fresh gate and one application of feedback dispositions.
- End to end: break a local check and reach review only after repair verifies; conflict before build and prove the later build still verifies; report a non-required failure on a PR with no required checks; move the target after PR review begins and prove a periodic poll alone produces a verified commit on that same PR; request changes and confirm the response on the new head; fail both default attempts in an admitted lane and prove it stops with unpublished work and no third dispatch after polls or restart.

### Alternatives considered

- **Keep repair inside `implementation.build`.** This couples routing, prompts and review to a full build and leaves separate paths for local and PR failures.
- **Let agents merge or ask a person to prepare a resolution.** Neither meets runtime ownership and the unattended conflict outcome. Host-owned custody lets agents edit without taking over Git operations.

### Risks

- **Target or PR moves mid-repair.** Pin inputs, recheck before publication, invalidate stale evidence and bound publication refresh separately.
- **A crash leaves a writer or push in flight.** Preserve custody and receipts; require host inspection if ownership cannot be proved.
- **Repair drifts from the approved intent.** Restrict briefs and edit scope, require review and verification, and preserve final review's material-change return.

## Task list

- [ ] **Story: Run a bounded repair and continue from the right step**
  - [ ] **Task: Persist repair lanes, decisions and claims**
    - **Description**: Add the additive migration and guarded transactions for admission, attempt debit, occurrence claim, receipt recovery and legacy cutover.
    - **Acceptance criteria**:
      - [ ] Duplicate observations and concurrent claimants cannot dispatch a second writer or spend the last lifetime slot twice.
      - [ ] Restart wakes unclaimed work without replaying a claimed writer or inventing a push receipt.
      - [ ] Legacy charged ordinals carry forward, non-admissions remain uncharged, and legacy and new writers cannot share custody.
    - **Dependencies**: None
  - [ ] **Task: Register repair convergence and scoped evidence**
    - **Description**: Wire the catalog step, independent role routes and skills, bounded review rounds, and typed brief and result contracts.
    - **Acceptance criteria**:
      - [ ] Both roles route on `repair` and see only the admitted cause and repair-local evidence.
      - [ ] Wrong feedback IDs and stale round results cannot advance; hitting the round cap fails the current attempt without a separate debit.
    - **Dependencies**: Task: Persist repair lanes, decisions and claims
  - [ ] **Task: Retain and complete host-owned conflict merges**
    - **Description**: Extend #230 integration to retain owned markers, validate merge parents, commit the resolution and drain or hold safely on cancellation.
    - **Acceptance criteria**:
      - [ ] Real Git leaves markers for the implementer and the host commits resolved parents; no agent merges.
      - [ ] Held, mismatched or unmerged state cannot reach verification; cancellation preserves owned committed work.
    - **Dependencies**: #230 integration, Task: Persist repair lanes, decisions and claims
  - [ ] **Task: Wire lane entry, verification and continuation**
    - **Description**: Consume current #230 handoffs and drive the shared slots, lane retries and exact saved continuation.
    - **Acceptance criteria**:
      - [ ] Each continuation resumes at the specified step with applicable verification evidence and no redundant approval.
      - [ ] A lane conflict or failed exit verify retries within the pinned cap; exhaustion stops with the last failure and no publication or further attempt.
    - **Dependencies**: #230 verification, Task: Register repair convergence and scoped evidence, Task: Retain and complete host-owned conflict merges
- [ ] **Story: Repair an open PR without replacing it**
  - [ ] **Task: Observe exact-head CI and target conflicts**
    - **Description**: Broaden check observations, expose project filtering and admit authoritative PR evidence through the existing reconciler.
    - **Acceptance criteria**:
      - [ ] Non-required failures qualify; pending and old-head results, unknown mergeability and policy blocks do not.
      - [ ] A canceled or skipped result followed by failure on the same undecided head yields one decision, on failure only; repeated polls cannot admit duplicate work.
    - **Dependencies**: Task: Persist repair lanes, decisions and claims, Task: Wire lane entry, verification and continuation
  - [ ] **Task: Enforce admission and attempt limits and document configuration**
    - **Description**: Validate both settings, reserve both applicable slots on admission, and charge only the lane cap on retry. Document config timing and legacy carryover.
    - **Acceptance criteria**:
      - [ ] The per-trigger limit defaults to two, rejects invalid or zero values, and a config change affects only new lanes.
      - [ ] A new failing head needs a remaining lifetime slot; retries inside an admitted lane never spend another lifetime slot.
      - [ ] Zero or spent lifetime budget records one visible decision without changing the gate or reserving work; repayments or refills do not occur on restart or upgrade.
    - **Dependencies**: Task: Persist repair lanes, decisions and claims, Task: Observe exact-head CI and target conflicts
  - [ ] **Task: Finalize and publish an attested existing PR update**
    - **Description**: Bind verification to final review, guard same-branch publication and confirm the head before opening review.
    - **Acceptance criteria**:
      - [ ] An attested change updates the existing PR; delayed confirmation does not resend the push or duplicate the gate.
      - [ ] Material-change return, external head changes and terminal observations cannot publish an unauthorized update.
    - **Dependencies**: Task: Wire lane entry, verification and continuation
  - [ ] **Task: Accept PR feedback and request changes**
    - **Description**: Bind commenting, change requests and disposition writes to PR review using existing web controls.
    - **Acceptance criteria**:
      - [ ] A valid batch schedules repair without a CI lifetime debit, including at a gate where automatic CI admission was denied; stale, empty and cross-run actions cannot schedule it.
      - [ ] Fixed and declined items retain responses after confirmation; addressed human items still require originator confirmation.
    - **Dependencies**: Task: Finalize and publish an attested existing PR update
- [ ] **Story: Inspect and demonstrate repair**
  - [ ] **Task: Project repair evidence in Activity**
    - **Description**: Project durable decisions and outcomes in existing disclosures and record module and recovery notes in agent-owned context.
    - **Acceptance criteria**:
      - [ ] Trigger, round, integrate, verify, publish, disabled and exhausted entries survive reload without duplicates.
      - [ ] The view distinguishes CI non-admission from lane exhaustion and shows the corresponding failure evidence under existing authorization and redaction.
    - **Dependencies**: Task: Enforce admission and attempt limits and document configuration, Task: Accept PR feedback and request changes
  - [ ] **Task: Prove trigger-to-return scenarios**
    - **Description**: Test every admission path and exhaustion on the wired workflow, including a real-Git PR that starts mergeable and later conflicts.
    - **Acceptance criteria**:
      - [ ] All five paths reach the expected continuation after repair integration and verification; the later-conflict fixture pushes a new head to the same PR without human input.
      - [ ] Lane exhaustion retains unpublished work, CI non-admission keeps the original review open, and material-change review returns to a person without pushing.
    - **Dependencies**: Task: Project repair evidence in Activity
