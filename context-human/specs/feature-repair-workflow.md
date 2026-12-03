---
created: 2026-12-03
last_updated: 2026-12-03
status: draft
issue: 231
specced_by: autocatalyst
---
# Repair workflow

## What

Autocatalyst fixes a reported problem without starting the work over or changing what it is meant to do. One repair step handles failed project verification, failed checks on an open pull request (PR), conflicts with the target branch, and changes requested by a person at PR review.

The run makes a bounded number of attempts, shows what happened in Activity, and continues from the point it was trying to reach. If a PR already exists, Autocatalyst updates that PR rather than opening another one.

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
- Enzo can see why CI repair did not start, including when it is disabled or out of attempts.

**Request a focused change**

- Dani can leave implementation feedback at PR review without changing the run's step by hand.
- Dani can request one repair for the open comments instead of sending each separately.
- Dani can come back to the same PR and see which commit the run asks her to review.
- Dani can see the answer to each comment and accept or reopen it through existing feedback controls.
- Dani can see when a repair is running or when the final reviewer requires renewed human approval.

## Goals

- Prove five admission paths end to end: local verification failure, local integration conflict before build, non-required CI failure, a newly conflicting open PR, and a human request for changes at PR review.
- Route repair independently of full build for both roles. Default to two attempts per trigger, with a deployment setting to change that cap and a separate finite limit on rounds. Preserve #201's lifetime CI limit per PR.
- Resume only after integration and verification succeed or verification explicitly records that no checks are configured. For an existing PR, complete final review and confirm its head before opening a fresh PR review occurrence.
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
    B[Open PR poll reports failed CI or a conflict] --> E{Eligible and within budget?}
    E -->|Yes| Q
    E -->|CI disabled| K[Keep current PR review and record why]
    E -->|Budget spent| S[Stop and show last failure]
    C[PR review: add feedback] --> D[Request changes]
    D --> Q
    Q --> I[Integrate target]
    I --> R[Repair implementer and reviewer]
    R --> V[Integrate again and verify]
    V -->|Retryable failure; attempts remain| Q
    V -->|Budget spent| S
    V -->|Success without existing PR| L[Continue at saved workflow step]
    V -->|Success with existing PR| F[Final review]
    F -->|Material change needs approval| H[Existing human review route]
    F -->|Approved| P[Update the same PR and confirm head]
    P --> N[Fresh PR review]
```

### Review and Activity

- At PR review, reuse the implementation feedback composer and show **Request changes** when eligible feedback is open. Commenting alone does not leave the gate. Submit actions against the displayed review occurrence. If repair or another decision moved the run, refresh and explain that the review changed; do not apply a stale action to the next gate.
- In Activity, show the trigger, attempt number and cap, implementer and reviewer rounds, and separate entries for pre-repair integration, post-repair integration, and verification. Reuse #230's disclosures and log links. Distinguish queued, running, retrying, waiting for head confirmation, succeeded, stopped, and superseded. For an absent verification declaration, show **Not run — no project verification declared**, not **Passed**.
- On exhaustion, show the last failure and which budget was spent. If CI repair is configured off, show **CI repair disabled — attempt limit is 0** with the failed checks; do not call it exhaustion. Show **Waiting for CI results** while missing check contexts are still settling. For custody or infrastructure problems, name the prerequisite that needs attention.
- At a fresh PR review, show the confirmed head and keep feedback threads. Repair does not approve the PR or resolve a person's feedback on their behalf. Reuse coverage indicators for disabled polling, projects or tenants outside coverage, and unavailable observations. No new layout or mockup is needed.

## Tech spec

### Introduction and overview

Build on [#230 integration and verification](feature-merge-the-target-branch-and-verify-before-human-review.md), [#201 publication and CI repair](feature-pr-integration-and-ci-repair.md), [workflow composition](../adrs/adr-025-workflow-step-catalog.md), [convergence](../adrs/adr-026-in-step-convergence-review.md), [role-aware routing](../adrs/adr-024-role-aware-routing-key.md), and the [feedback](../concepts/feedback.md), [REST and SSE](../concepts/api.md) and [Activity](feature-web-show-progress-and-activity.md) contracts. #230 supplies the host integration and verification mechanics, placement IDs, and failure handoffs. This feature consumes those handoffs and replaces #201's new-work admission into `implementation.build`. Cover #228 with a regression proof that re-finalization publishes the reviewed new head to the existing PR.

The **head** is the exact source commit on the open PR. The **target** is the pinned commit fetched from its base ref, or from the configured publication target before a PR exists. An **episode** groups a trigger and its retries. An **attempt** is one traversal of the repair lane. A **round** is one implementer/reviewer cycle inside `repair`, not a separate attempt.

### System design and architecture

```mermaid
flowchart LR
    H[Code host] --> P[Periodic PR reconciler]
    W[Workflow integrate and verify] --> O[Orchestrator admission and return planner]
    U[PR review API] --> O
    P --> O
    O <--> D[SQLite repair state, RunSteps, PRs and Feedback]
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

Enter at a pre-repair integration occurrence, then `repair`, then post-repair integration and verify. Use #230's host handlers and corresponding placement family. Mark each occurrence with episode, attempt and lane position. The orchestrator selects the continuation from the pinned workflow at admission; agents cannot choose it. Neither integration nor verification launches an agent. Failures inside the lane do not admit a nested lane. A post-repair conflict or failed verify fails the attempt and provides evidence for the next one. Only a clean integrated tree can enter verification, and only a successful exit can advance.

| Trigger | Admission point | Continuation after successful lane |
| --- | --- | --- |
| Started project verification phase fails | Current `implementation.verify` or `pr.verify` handoff | Successor of that verify: testing guide or `pr.finalize` |
| Local integrate conflicts | Current #230 integrate handoff with valid custody evidence | Before build: fresh build. After build: testing guide. PR placement: `pr.finalize`. The lane satisfies the immediate verification requirement; ordinary post-build verification still runs after a fresh build. |
| Completed failed CI on the open PR head | Authorized periodic or batch observation at `pr.human_review` | `pr.finalize` → guarded existing-PR update → fresh `pr.human_review` |
| Open PR conflicts with target | Same reconciler, with affirmative conflict evidence | Same PR continuation |
| Person requests changes | Exact active `pr.human_review` with eligible feedback | Same PR continuation |

Apply the lane to both #230 workflow variants and all build-bearing work kinds, not `file_issue` or `question`. Pin the repaired head as the next step's legitimate run source and bind the exact lane verification occurrence to the guide, gate, or publication attestation as applicable. Do not use the latest Activity entry as a receipt. Do not repeat implementation approval solely because repair ran. Preserve `pr.finalize`'s explicit material-change route to existing human review with actionable findings and no push. Carry repair lineage, budget and PR binding through that route; reapproval still requires current integration, verification and final review. Repair does not reopen a frozen spec.

#### Brief and workspace custody

Give both roles one typed cause: failed phase command and safe output or log reference; failed check names and available safe diagnostics; validated conflicting paths; or selected human feedback and IDs. Include candidate identity, the instruction to fix only the reported problem, and the latest failure from the same episode on retry. In-round findings and the current diff are evidence, not extra objectives. Do not preload unrelated comments, prior build instructions, or planning tasks. Validate dispositions for required human feedback against the exact IDs and require nonblank responses.

Extend #230 integration with a repair-only retain-conflict mode. For a previously aborted local conflict, recreate the pinned merge only after validating restored source and target. For a remote conflict, pre-repair integration pins the target and discovers the paths locally. Only the host starts, completes or aborts a merge. Retain markers and unmerged index state under the attempt's lease. The implementer edits the reported paths, including conflicts with no text markers. The host stages and validates the resolution, records exact merge parents, and commits on the owned branch; the reviewer sees read-only evidence. A later round edits that candidate under the same custody. Reject unrelated conflict-resolution edits, residual unmerged entries and unexpected head or merge-state changes. On cancel or stop, drain the writer before aborting an owned unfinished merge; preserve completed run-owned commits and retain a hold if safe cleanup cannot be proved.

Run fresh #230 verification on the exact clean candidate and target using the pinned declaration and live authorization. An absent declaration is an explicit skip receipt; a denied or unavailable executor is a technical block. Target drift before publication invalidates the receipt. Use existing bounded refresh guards and re-enter integration and verification before final review and push. A command failure or conflict during this continuation spends the same episode budget. Allow legitimate target-only fixes; an unchanged integrated tree is a failed no-change attempt for CI, not a reason to push an empty commit. If a remote conflict clears and host integration proves no change is necessary, verify, final-review and return the unchanged PR to review without a push.

#### Admission and observations

1. Consume current #230 handoffs under the same occurrence guard as lane entry. A typed conflict or failure of a started setup/check is actionable. Cancellation, unavailable execution, unsafe workspace and unknown Git outcomes are not code-repair triggers. Preserve the explicit recovery path for historical stopped handoffs; do not sweep them into repair.
2. Extend `pr-lifecycle.ts` and the GitHub adapter to observe current-head checks and affirmative target conflicts. Reuse bounded pagination, latest-result supersession by check or legacy status context, and #201 polling authorization. Completed failure, timeout, startup failure or action-required check runs and legacy failure/error statuses qualify regardless of requiredness. Pending, canceled, skipped, neutral, successful, old-head and superseded results do not. Incomplete or misbound check data is unknown. A confirmed content conflict tied to the open PR, exact head and base target qualifies; missing or pending mergeability and policy or approval blocks do not. Read terminal state independently. Keep opt-in periodic polling and authorized batch reconciliation; targeted refresh does not admit work.
3. Do provider I/O outside the mutation lock. Before committing a decision, revalidate the run, open gate, PR, base, source branch and host-owned published head; discard observations if that binding or the applied project filter changed. If both remote causes qualify, take conflict first and reconsider CI on the current head after return. A manual request racing a poll either wins admission or receives a stale-review conflict; previously saved comments remain. External pushes or missing provenance are visible but do not authorize writes. Verified merge or close supersedes active repair, invalidates late results and opens no replacement gate.
4. Key local triggers by originating occurrence, human batches by the accepted decision occurrence, and observed triggers by PR, head and cause. Include pinned target SHA for conflicts so a new target can introduce a distinct conflict on the same head. Unknown observations do not reserve a key. An already decided head/cause key is not automatically reconsidered after a limit or filter change. Exact-head deduplication is separate from the budget across heads.

#### Attempt limits and operator recovery

- **Per trigger:** `AUTOCATALYST_REPAIR_ATTEMPT_LIMIT` is a control-plane deployment setting for all causes. Omission defaults to `2`. Validate a decimal positive safe integer at startup; reject zero, empty, fractional, negative, or out-of-range values. Pin the configured value when admitting an episode or explicitly starting a new recovery batch. A configuration change takes effect after service restart for new episodes and new recovery batches only; it does not change or refill a pinned budget. Debit once when an attempt is durably queued. The initial trigger owns the debit even if a different problem appears inside the lane. A restart or interruption does not refund it.
- **CI lifetime per PR:** `AUTOCATALYST_PR_CI_REPAIR_LIMIT` retains #201's meaning: total admitted CI-triggered attempts for one PR across all heads and episodes, including retries, regardless of outcome. Validate a nonnegative safe integer; default `2`. Local verification, conflicts, and human feedback do not spend it. Each new CI attempt must fit both caps in the same transaction, using the currently configured lifetime limit. A limit increase can allow later eligible decisions but never erases spent attempts or replays a decided head. A decrease does not cancel an admitted attempt. Closing an episode, re-finalizing, restarting, upgrading or resuming never resets the lifetime count.
- **Zero CI limit:** Record one durable `repair_disabled` decision with failed-check evidence on an otherwise eligible undecided head. Leave the current `pr.human_review` occurrence open, create no repair occurrence, spend nothing, and do not report exhaustion. Zero does not disable observation, other causes, terminal reconciliation or confirmation of an admitted push. If the limit changes to zero during a lane, let the admitted attempt finish. If it needs another attempt before returning to review, stop that lane with `repair_disabled` and the last failure instead of retrying or opening an unverified gate.
- **Exhaustion and Resume:** Retry automatically while the applicable caps allow it. If another attempt would exceed either positive cap, record `repair_exhausted`, the limiting cap and last failure. Keep the owned candidate and use existing human recovery. An authorized branch-preserving Resume can start a new bounded batch after revalidating custody and evidence; CI still needs a nonzero limit and remaining lifetime budget. If CI has recovered under the closure rule and no unpublished candidate would be passed off as the reviewed head, Resume may restore a fresh review on the confirmed existing head without dispatch. If CI still fails and the lifetime budget is spent, keep the stop and explain it. Technical failures use existing technical recovery. An ordinary verification or CI failure does not request human guidance before exhaustion.

#### CI episode closure and late check registration

Track the original failing contexts and any later contexts whose failures were recorded in the episode, using stable provider context identities. Evaluate them from complete observations of the exact current owned head against the current project filter. A qualifying failure on the next head belongs to the still-open episode and uses its remaining attempts. Never delay admission of an observed failure to wait for a settling timer. A published candidate awaiting CI can already be at PR review; that does not imply that CI recovered.

| Tracked context on a complete, current-head observation | Effect |
| --- | --- |
| Eligible and failed or pending | Keep the episode open and clear any absence timer for that context. |
| Eligible and completed without a qualifying failure | Satisfy closure for that context as `completed_non_failing`. |
| Outside the current project filter | Satisfy closure for that context as `excluded_by_filter`; no wait is needed. |
| Eligible but missing | Satisfy closure as `not_reported` only after the absence rule below. Until then, keep the episode open. |

A single list, even an empty fully paginated list, cannot prove absence. For an eligible missing context, save the first complete absence observation taken after host confirmation of the current head. Require a later complete observation of the same head under the same filter, at least **10 minutes** after that first observation, with the context still absent. Use service-recorded observation times, not provider timestamps. Persist the first observation per episode, head, filter and context so restart neither shortens nor restarts the interval. A head or filter change invalidates the old interval. A subsequent current-head incomplete observation clears absence progress; an out-of-order or stale-head result is ignored and cannot mutate it. Seeing the context again clears its interval. Do not require any other check to register: a head with all checks removed can settle after the same two observations. A fast unrelated check completing does not shorten the wait. This is a fixed settling rule for this release, not proof that no context can register later.

Close the episode only when all tracked contexts satisfy the table in the same eligible observation. Record the reasons per context; absence and exclusion are not passing results. Evaluate other failures in that observation as a possible new episode only after closure, if the head/cause key remains undecided and the lifetime budget permits it. An incomplete, unavailable, stale, or pre-confirmation observation cannot close an episode. Applying a new filter does not rewrite earlier evidence, reopen a decided key, or reimburse either counter.

#### Durable state and upgrade

Use host checkpoints and repository transactions, not the in-memory dispatcher, as the source of truth. IDs, SHAs, states and ISO timestamps are SQLite `TEXT`; caps and ordinals are `INTEGER`. Validate JSON as typed host records.

| Record | Required fields and constraints |
| --- | --- |
| `repair_episodes` | `id` PK, `run_id` FK, nullable `pull_request_id` FK, `origin_step_id` FK, `cause`, unique `trigger_key`, `return_step`, `attempt_cap`, `state`, `evidence_json`, nullable `last_failure_json`, nullable `closure_json`, `created_at`, `updated_at`. Evidence pins PR/base/source/target and feedback as applicable. Store CI absence progress and latest applied observation time in a typed checkpoint on the episode. Index run and PR; at most one unresolved CI episode per PR. Link an explicit recovery batch to its predecessor by a new decision key. |
| `repair_pr_observations` | `pull_request_id` FK, `head_sha`, `cause` (`ci_failure` or `pr_conflict`), `target_key` (pinned SHA for conflict; empty sentinel for CI), nullable `episode_id` FK, `decision`, `observed_at`, typed evidence with safe diagnostics and limit/count where relevant. Composite PK on PR, head, cause and target key. Successive CI heads can refer to one episode. Non-deciding snapshots do not consume this key. |
| `repair_attempts` | `episode_id` FK and positive `ordinal` form the PK; `run_id` FK, nullable `pull_request_id` FK, `current_step_id` FK, `state`, nullable `owner_epoch`, `workspace_hold` default false, nullable `candidate_sha`, nullable `ci_lifetime_ordinal` and `ci_limit_at_debit`, `publication_json`, `outcome_json`, `created_at`, `updated_at`. Unique lifetime ordinal per PR for charged CI attempts; partial unique active attempt by run and non-null PR for queued, claimed, awaiting required human review and publishing. Holds block writers independently of state. Publication JSON stores intent, old-head marker, attestation and verified push receipt. |
| Feedback and RunStep | Nullable PR-review origin occurrence FK on Feedback; older rows retain null. RunStep checkpoints carry episode, attempt, placement, evidence/outcome and verification reference. Keep closed history intact. |

Under the exact gate and head guard, commit observation progress or closure and any resulting trigger decision, debits and run/step transition in the same SQLite write transaction. For CI, count charged new attempts plus legacy `pr_ci_repair_heads` rows with an assigned ordinal for the same PR; allocate the next lifetime ordinal above legacy and new ordinals. Exhaustion spends nothing further. Wake work after commit. Resume unclaimed work on startup; never blindly replay a claimed writer. Recover interrupted publication from a verified push receipt rather than the provider head alone. Hold only the affected workspace if continuation cannot be proved safe.

Use an additive migration. Keep legacy decisions and receipts readable and do not backfill provenance. Disable legacy admission at cutover, and reconcile or drain active legacy claims before admitting new work on those runs. Assigned legacy ordinals count even for interrupted or superseded attempts; no-ordinal decisions cost nothing. Treat old head decisions as decided without recharging them. A fully spent PR does not get a new lifetime allowance at upgrade, and a partially spent PR can only use its remaining slots. No legacy and new writer may share custody. Update the operator configuration and recovery references and startup reporting for both caps, their different scopes, upgrade arithmetic, the zero case, and the CI settling rule.

#### Existing PR publication

Reuse the pinned read-only finalization snapshot and #201's attestation, verified push receipt and provider confirmation. Before pushing, validate the same open PR, owned branch, old published head, current target, verification receipt and attested candidate. Require fast-forward ancestry and an expected-old-head guard. Never overwrite external work, create another PR or merge it. Record intent before pushing and the verified push receipt before confirming provider state. An old-head read leaves the attempt publishing without resending. Promote the marker and open exactly one fresh `pr.human_review` on exact confirmation, with terminal state taking precedence. For a verified no-change return, confirm the same head and open a fresh gate without a push.

#### API contracts

- `POST /v1/runs/:id/feedback`: accept `target: implementation`, nonblank title/body and `prReviewStepId` at PR review; return `201 Feedback`. Keep existing targets and threads; include optional PR origin in responses. Do not change implementation review or testing-guide rules. Unsubmitted open comments survive automatic repair and remain eligible at a fresh gate for that PR.
- `POST /v1/runs/:id/replies`: accept `prReviewStepId` on `request_changes` at PR review. Return `200` with `revise` and target `implementation`, without a new feedback ID. An immediate `feedback` reply carrying the reference can create and admit atomically. PR approval remains explicit; the web supplies the displayed occurrence, and existing approval calls without it bind to the occurrence observed at ingress. Revalidate under the mutation guard. Missing reference for PR feedback or request changes, stale gate, ineligible PR custody or no open items yields `409`. Malformed bodies yield `400`. Retain standard `401`, `403`, `404`, and sanitized server errors.
- Stage human dispositions until verified publication confirmation or a verified and final-reviewed no-change return. Use status guards and append one response per item: `fixed` becomes `addressed`; a justified `declined` becomes `wont_fix`. Only the originator can confirm an addressed human item. Reopening at PR review uses the same admission and scope checks. Keep approval blocked by open or unconfirmed items; automatic repair does not settle unrelated comments.
- Project create and patch accept optional `repairCheckNames`, a nonempty array of unique, trimmed nonblank exact names; return it on project reads when set. Omitted on create means all; omitted on patch preserves; patch `null` clears. Match case-sensitively after trimming whitespace. Preserve project authorization, `201`/`200` responses and error envelopes; invalid lists yield `400`. No new settings UI.
- `GET /v1/runs/:id/steps`: add typed Activity variants for trigger decision, episode, attempt, applicable caps, safe evidence, outcome, and verification reference as applicable. Use existing SSE refetch hints; persisted entries are authoritative after reload. No new endpoint or event type.

### Security, privacy, and compliance

Use existing tenant, run and project authorization and human gate policy checks. Derive refs, paths and Git arguments from validated host bindings. Treat diagnostics and feedback as data, not commands. Cap and redact evidence; link only to authorized retained logs or safe provider diagnostics. Give agents no new merge, push, branch-switch, spec-write or tracker-write permission; the reviewer stays read-only. Follow #230's isolation and live execution authorization for verification.

### Observability

Persist one Activity entry per trigger decision and attempt outcome, plus each round and integrate and verify occurrence. Link retries, closure and confirmation to the trigger. Show the latest failure on exhaustion, which cap was reached, and why CI did not start or close. Project one current waiting status for settling instead of adding an Activity row on every poll. Show absence and exclusion as closure reasons, not green checks. Log safe reason codes and correlate by run, episode, attempt, occurrence and exact head. Count admissions, deduplications, stops, disabled decisions and provider errors; measure poll and lane duration. Use existing operational reporting for unresolved custody and failed observations. Do not export raw commands, output, feedback text or workspace paths in telemetry.

### Testing plan

- Unit: cover check classification and supersession, exact-name filtering, content conflicts versus policy blocks, return mapping, round/attempt accounting and feedback scope. Test default and explicit per-trigger caps, invalid startup values, and old and new episodes across a restart with changed configuration. Exercise each budget independently, including a low lifetime limit with a higher episode cap.
- CI lifecycle: use a controlled clock. After a confirmed push, return a complete empty first poll, then report the original check failing before the interval elapses. Assert no `not_reported` closure, the same episode ID and remaining attempt count, and no new episode even when the lifetime cap exceeds the episode cap. Repeat with an unrelated completed check in the first poll. Test just before and at the ten-minute boundary with complete absence, including restart between observations. Test a renamed or removed context, filter exclusion, reappearance, a new head or filter, and incomplete, pre-confirmation and stale snapshots. Prove closure does not advertise a pass or restore lifetime budget.
- Persistence and upgrade: race two SQLite writers for the last lifetime slot. Seed spent and partially spent #201 PRs, including an interrupted charged ordinal and a no-ordinal decision. Prove no refills, duplicate claims or double-counted history. With zero, repeated polls and restart leave one disabled decision, the original gate open, no attempt reserved and terminal reconciliation active. Prove that zero set during work still allows push confirmation but not a needed retry.
- Integration: use real Git for merge-marker custody, pinned parents, target drift and expected-head fencing. Restart before claim, during a claimed write and after a verified push receipt. Exercise external pushes, merge or close during repair, absent verification declarations, denied permissions, and no push on a material-change review return. Assert one fresh gate and one application of feedback dispositions.
- End to end: break a local check and reach review only after repair verifies; conflict before build and prove the later build still verifies; report a non-required failure on a PR with no required checks; move the target after PR review begins and prove a periodic poll alone produces a verified commit on the same PR; request changes and confirm the response on the new head; fail both default attempts and prove no third dispatch after polls or restart.

### Alternatives considered

- **Keep repair inside `implementation.build`.** This couples routing, prompts and review to a full build and leaves separate paths for local and PR failures.
- **Let agents merge or ask a person to prepare a resolution.** Neither meets runtime ownership and the unattended conflict outcome. Host-owned custody lets agents edit without taking over Git operations.
- **Use one CI counter or treat the first empty list as recovery.** Reusing the lifetime setting as an episode cap grants additional attempts across recoveries. Closing on immediate absence splits one failure across episodes. Keep both counters and wait for repeated absence without delaying real failure admission.

### Risks

- **Target or PR moves mid-repair.** Pin inputs, recheck before publication, invalidate stale evidence and bound publication refresh separately.
- **A crash leaves a writer or push in flight.** Preserve custody and receipts; require host inspection if ownership cannot be proved.
- **CI registers checks after the settling window.** A code host's complete list does not guarantee that future jobs will not register. Record closure as `not_reported`, not passed; any later failure still needs an undecided head and remaining lifetime budget.
- **Repair drifts from the approved intent.** Restrict briefs and edit scope, require review and verification, and preserve final review's material-change return.

## Task list

- [ ] **Story: Run a bounded repair and continue from the right step**
  - [ ] **Task: Persist repair episodes, observations and claims**
    - **Description**: Add the additive migration and guarded transactions for admission, attempt debit, observation progress, occurrence claim, receipt recovery and legacy cutover.
    - **Acceptance criteria**:
      - [ ] Duplicate observations and concurrent claimants cannot dispatch a second writer or spend the last slot twice.
      - [ ] Restart wakes unclaimed work without replaying a claimed writer or inventing a push receipt.
      - [ ] Legacy charged ordinals carry forward, non-admissions remain uncharged, and legacy and new writers cannot share custody.
    - **Dependencies**: None
  - [ ] **Task: Register repair convergence and scoped evidence**
    - **Description**: Wire the catalog step, independent role routes and skills, bounded review rounds, and typed brief and result contracts.
    - **Acceptance criteria**:
      - [ ] Both roles route on `repair` and see only the admitted cause and repair-local evidence.
      - [ ] Wrong feedback IDs and stale round results cannot advance; hitting the round cap fails the current attempt without a separate debit.
    - **Dependencies**: Task: Persist repair episodes, observations and claims
  - [ ] **Task: Retain and complete host-owned conflict merges**
    - **Description**: Extend #230 integration to retain owned markers, validate merge parents, commit the resolution and drain or hold safely on cancellation.
    - **Acceptance criteria**:
      - [ ] Real Git leaves markers for the implementer and the host commits resolved parents; no agent merges.
      - [ ] Held, mismatched or unmerged state cannot reach verification; cancellation preserves owned committed work.
    - **Dependencies**: #230 integration, Task: Persist repair episodes, observations and claims
  - [ ] **Task: Wire lane entry, verification and continuation**
    - **Description**: Consume current #230 handoffs and drive the shared slots, retries and exact saved continuation.
    - **Acceptance criteria**:
      - [ ] Each continuation resumes at the specified step with applicable verification evidence and no redundant approval.
      - [ ] A lane conflict or failed exit verify retries within the pinned cap; exhaustion retains the last evidence without another attempt.
    - **Dependencies**: #230 verification, Task: Register repair convergence and scoped evidence, Task: Retain and complete host-owned conflict merges
- [ ] **Story: Repair an open PR without replacing it**
  - [ ] **Task: Observe exact-head CI and target conflicts**
    - **Description**: Broaden check observations, expose project filtering and admit authoritative PR evidence through the existing reconciler.
    - **Acceptance criteria**:
      - [ ] Non-required failures qualify; pending and old-head results, unknown mergeability and policy blocks do not.
      - [ ] Repeated polls and concurrent observations cannot admit duplicate work on the same key.
    - **Dependencies**: Task: Persist repair episodes, observations and claims, Task: Wire lane entry, verification and continuation
  - [ ] **Task: Enforce attempt limits and document configuration**
    - **Description**: Validate both settings, pin the per-trigger limit at admission, guard debits in the lane and repository, and update startup and operator documentation.
    - **Acceptance criteria**:
      - [ ] The per-trigger limit defaults to two, rejects invalid or zero values, and a config change affects only new episodes or recovery batches.
      - [ ] Closure, Resume and upgrade cannot refill the lifetime count; either positive cap can stop a CI retry.
      - [ ] Zero CI limit records one visible disabled decision, spends nothing, leaves the current gate open and does not block pending push confirmation.
    - **Dependencies**: Task: Persist repair episodes, observations and claims, Task: Observe exact-head CI and target conflicts
  - [ ] **Task: Settle missing CI contexts before closing an episode**
    - **Description**: Persist exact-head absence progress and apply closure against the current filter without treating absence as a pass.
    - **Acceptance criteria**:
      - [ ] An empty first poll followed by the original failing check within the settling interval keeps the same episode and remaining attempts, even if an unrelated check completed first.
      - [ ] Two complete same-head and same-filter observations ten minutes apart can establish absence across restart; head change, filter change, context reappearance or an intervening incomplete current-head observation invalidates the old interval.
      - [ ] Filter exclusion can close without a timer and is distinct from confirmed absence and a completed non-failing result.
    - **Dependencies**: Task: Observe exact-head CI and target conflicts, Task: Enforce attempt limits and document configuration
  - [ ] **Task: Finalize and publish an attested existing PR update**
    - **Description**: Bind verification to final review, guard same-branch publication and confirm the head before opening review.
    - **Acceptance criteria**:
      - [ ] An attested change updates the existing PR; delayed confirmation does not resend the push or duplicate the gate.
      - [ ] Material-change return, external head changes and terminal observations cannot publish an unauthorized update.
    - **Dependencies**: Task: Wire lane entry, verification and continuation
  - [ ] **Task: Accept PR feedback and request changes**
    - **Description**: Bind commenting, change requests and disposition writes to PR review using existing web controls.
    - **Acceptance criteria**:
      - [ ] A valid batch schedules repair instead of returning the implementation-gate `409`; stale, empty and cross-run actions cannot schedule it.
      - [ ] Fixed and declined items retain responses after confirmation; addressed human items still require originator confirmation.
    - **Dependencies**: Task: Finalize and publish an attested existing PR update
- [ ] **Story: Inspect and demonstrate repair**
  - [ ] **Task: Project repair evidence in Activity**
    - **Description**: Project durable decisions and outcomes in existing disclosures and record module and recovery notes in agent-owned context.
    - **Acceptance criteria**:
      - [ ] Trigger, round, integrate, verify, publish, disabled and exhausted entries survive reload without duplicates.
      - [ ] The view distinguishes settling, disabled CI, lifetime and episode exhaustion, and unknown coverage; evidence follows existing authorization and redaction.
    - **Dependencies**: Task: Settle missing CI contexts before closing an episode, Task: Accept PR feedback and request changes
  - [ ] **Task: Prove trigger-to-return scenarios**
    - **Description**: Test every admission path and exhaustion on the wired workflow, including a real-Git PR that starts mergeable and later conflicts.
    - **Acceptance criteria**:
      - [ ] All five paths reach the expected continuation after repair integration and verification; the later-conflict fixture pushes a new head to the same PR without human input.
      - [ ] Exhaustion, restart and stale observations retain evidence without duplicate dispatch, and material-change review returns to a person without pushing.
    - **Dependencies**: Task: Project repair evidence in Activity
