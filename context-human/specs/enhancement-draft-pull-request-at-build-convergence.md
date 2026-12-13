---
created: 2026-12-13
last_updated: 2026-12-13
status: approved
issue: 244
specced_by: autocatalyst
---
# Enhancement: Open a draft pull request when the build converges

## Parent feature

[Check PR integration and repair failed CI](feature-pr-integration-and-ci-repair.md) governs target integration, guarded publication, and CI repair on an existing pull request (PR). This enhancement moves the first draft push earlier for opted-in projects. It builds on [implementation integration and verification](feature-merge-the-target-branch-and-verify-before-human-review.md), [implementation approval](feature-approve-implementation-and-finish-at-the-pull-request.md), and the [#246 repair and candidate-verification policy](enhancement-repair-session-retries-and-candidate-verification.md).

## What

When a build converges for an opted-in project, Autocatalyst pushes the committed run branch and opens a draft PR so CI can start while implementation verification continues. At implementation review, the reviewer sees whether CI passed on the exact commit they are being asked to approve. An eligible failure can enter repair before approval. The existing publication step marks that same PR ready for review once all existing publication checks pass. Projects that leave the option off continue to open their first PR at publication.

## Why

Today CI can run for the first time after the implementation has already been verified and approved. Two recent runs passed their local checks but failed their first CI run on timing. Starting CI on the draft gives the team a chance to fix those failures before spending time reviewing a candidate that cannot pass CI.

## User stories

- A project maintainer can opt in only for repositories where sending unapproved commits to GitHub and running CI on them is acceptable.
- An implementation reviewer can see the draft link, candidate commit, and CI state, and can tell when a replacement commit still needs its own checks.
- An operator can follow an eligible CI failure into bounded repair and back to implementation review on the same PR.
- An authorized operator can tell how to recover from blocked CI or interrupted publication, and when to cancel instead.

## Design changes

*(Delta on the parent feature’s design.)*

```mermaid
flowchart TD
  B[Build converges] --> E{Early draft enabled for this run?}
  E -->|No| L[Existing verification, approval, and PR open path]
  E -->|Yes| D[Open draft and start CI]
  D -->|Confirmed| V[Integrate, verify, and prepare implementation review]
  D -->|Definitively rejected| S[Stop before review; show provider refusal]
  S -->|Provider support restored; authorized Resume| D
  V --> H{CI for the review candidate}
  H -->|Waiting, unreadable, or no eligible repair| C[Restore or rerun checks, then Check now; otherwise Cancel]
  C -->|Check now| H
  H -->|Eligible failure, authorized observation| R[Repair on the same run and draft]
  R --> V
  H -->|Passed| A[Human approves this commit]
  A --> P[Existing docs and publication checks]
  P --> O[Mark the same PR ready at pr.open]
```

In Project settings, add **Open a draft PR when the build converges**, off by default. On enablement, require the names of the CI checks that must pass at implementation review. Explain that enabling the setting sends committed code to GitHub before implementation approval and can trigger workflows, notifications, and integrations. A draft is not private. Tell maintainers to confirm that the repository supports draft PRs and that the named checks run on draft opens and subsequent pushes and report against the source commit.

Reuse the existing PR link, Summary row, Activity, and implementation approval confirmation. Label the PR **Draft** until ready is confirmed. At implementation review, show the candidate SHA (abbreviated on screen, full SHA available), observation time, and configured check names and results when known. Announce changes without moving focus. Keep historical CI in Activity, labeled with its own SHA; never show it as the active candidate’s result.

| State | Presentation and available action |
| --- | --- |
| Waiting for checks | Show the current SHA and which checks have not reported or are running. Disable Approve. Explain that a missing check must report on this commit before review can finish. |
| Passed | Show that the configured checks passed on this SHA. Enable Approve only if the existing gate requirements also pass. |
| Failed or did not pass | Show check names and outcomes. Distinguish repair queued, excluded by the repair filter, automatic repair off, budget used, already attempted, and no authorized watching. Disable Approve and show the applicable recovery below. |
| Cannot verify | Do not show a cached pass as current. Offer Check now for retryable reads; for a held write or changed binding, point to Activity and the operator action there. |
| Candidate replaced | Clear the former result. Show the new SHA and wait for matching checks. Do not carry over approval, a CI pass, or draft testing results from a superseded gate occurrence. |
| Draft creation rejected | No implementation gate opens. Show the stopped state in Summary and Activity, whether the branch was pushed, the safe rejection reason, and Resume or Cancel guidance. Do not show a PR link unless an exact PR is confirmed. |

On selection of an active draft implementation gate and on **Check now**, reuse the bounded PR refresh action to read CI. Do not add browser polling. Manual refresh cannot admit repair. If periodic watching is off, distinguish checking CI from requesting authorized batch reconciliation. If approval is rejected because the candidate or checks changed, refresh the gate and ask the reviewer to confirm again; do not resubmit approval automatically.

## Technical changes

### Affected files

- `packages/core/src/run-workflows.ts`, `run-step-catalog.ts`, and `orchestrator.ts` — schedule deterministic draft operations, pin the review candidate, track target refreshes, and fence approval and repair admission.
- `packages/core/src/pr-open-handler.ts`, `pr-publication.ts`, and `pr-lifecycle.ts` — share guarded push and reconciliation, distinguish draft custody from final publication, and confirm promotion.
- `packages/core/src/repair-lane.ts` and `packages/persistence/src/repair-lane-repository.ts` — add the draft return path and compare exact draft bindings without changing repair accounting.
- `packages/api-contract/src/project.ts` and `pull-request.ts`, core project and service handlers, SDK/OpenAPI, and SQLite project, PR, and occurrence repositories — validate and store policy and expose draft and gate evidence.
- `packages/core/src/code-host.ts`, `packages/github-code-host-adapter/src/github-code-host.ts` and `github-required-checks.ts`, and `apps/control-plane/src/publication-git.ts` — add draft create/read/ready support, classify definitive refusals, and reuse guarded Git writes and complete exact-commit check reads.
- `apps/web/src/projects/project-editor.tsx`, `apps/web/src/runs/` and their tests — edit the policy, show draft and CI evidence and recovery guidance, and bind approval to the displayed candidate.

### Changes

#### Introduction and scope

Keep #244 as one enhancement with its existing spec approval before implementation. At runtime, feature, enhancement, bug, and chore workflows that reach ordinary `implementation.build` may use the option; retain their upstream gates and both legacy and Docs workflow variants. Do not start drafts from repair sessions, partial build rounds, escalation or guidance pauses, or workflows that never build. Do not backfill running or historical runs. No new provider, webhook, merge authority, repair queue, or automatic PR or branch deletion.

Follow the [workflow](../concepts/workflow.md), [orchestrator](../concepts/orchestrator.md), [tracker](../concepts/trackers.md), and [settings](../concepts/settings.md) contracts. Reuse service-owned configuration and typed REST/SSE (ADRs 004–009) and host-owned workflow operations (ADR 025). The **candidate SHA** is the full source commit ID, not a tree hash, branch name, target SHA, or synthetic PR merge commit.

#### Configuration and durable state

- Add optional project policy `earlyDraftPullRequest: { requiredCheckNames: string[] }`. Omission on create means off; omission on patch preserves the setting; patch `null` clears it. Reject empty lists, blank or duplicate names after trimming, malformed data, and non-GitHub bindings through the existing validation and authorization path. Names are case-sensitive. The gate list is independent of `repairCheckNames`. Validate configuration at enablement, not GitHub plan entitlement: do not push, create a probe PR, or assume a GitHub binding guarantees draft support. The first real draft create is authoritative for provider capability.
- Pin the normalized policy, including absence, for new runs. Recheck live authorization, repository binding, credential, and matching policy before early mutations, early repair admission, or draft approval. Enabling later does not upgrade a run. Clearing or changing the policy before any possible early remote effect skips the early path. Once an early effect exists or cannot be ruled out, a policy change blocks further early writes and draft approval; it does not fall back. Restore the pinned policy and use the existing authorized Resume path for a supported stop, or cancel. Toggling off early publication does not revoke a completed implementation approval; existing publication authorization and checks still apply.
- Keep one PR row per run. Add an explicit host publication stage and a confirmed draft head. Leave the existing publication provenance marker unset for an early draft until `pr.open` confirms ready. Legacy rows retain their current behavior; do not infer provenance from an old PR or GitHub’s draft flag. Store host-owned draft candidate, intent, receipt, and outcome in occurrence checkpoints, bound to tenant, run, occurrence or repair claim, repository, source and base branches, prior ref, full intended SHA, and PR identity once known. Retain enough state to reconcile after restart.
- For the active implementation gate, store candidate SHA, verification occurrence, draft PR ID, integrated target SHA, and candidate generation. Store accepted CI with that binding, checked SHA, read generation and time, state, and bounded check evidence. Expose optional typed draft and CI fields through existing PR and run-step reads and existing checkpoint invalidations. Add the gate occurrence and candidate SHA to draft-mode approval through the existing reply contract. Malformed fields use existing validation errors; missing or changed evidence in draft mode returns a typed conflict. Off-mode requests keep their existing behavior.

#### Open and update the draft

1. After the host accepts normal build convergence and records the exact committed candidate, reserve a deterministic operation before `implementation.integrate`. Off-mode runs do not schedule it or make extra GitHub calls. Require the run-owned workspace and branch, a clean and unheld checkout at the recorded SHA, live repository and target binding, and an open occurrence that owns the operation. Use the current publication target, not the provisioned base. The draft does not attest that the current target is already integrated.
2. Pin a readable target and verify it before push and again before create. Push the exact SHA to the expected absent run ref, or recover it with a matching host receipt. Do not push again in the GitHub adapter. Persist the verified Git receipt before draft create. Use a provisional title and body from the stored build summary, with no scratch data or logs. Confirm the same-repository PR, source and base, open draft status, and exact head before recording custody. Then proceed to integration and verification without waiting for CI.
3. Before opening implementation review, use the candidate referenced by the verification and testing-guide occurrences, not arbitrary `HEAD`. The guide stays commit-neutral. If the candidate changed, sync it to the same draft with a guarded fast-forward from the confirmed draft head. Confirm both remote ref and provider PR head, then atomically record the new draft binding and open the gate with no CI result for that generation. If unchanged, confirm the binding without pushing. Use the same sync when a finalizer returns for implementation reapproval while the PR is a draft. Keep a verified receipt pending if GitHub still reports the old head.
4. If the target moves during draft open, stop the unconfirmed operation and refresh the target on authorized Resume; reconcile any push or create first. If the target moves after integration, invalidate the old integration, verification, and review evidence. Before sync or approval, route confirmed drift to the bounded implementation refresh below. An unavailable target stops after a bounded read; conflicts follow existing local handoff and cleanup rules. Keep a safe draft on GitHub.

#### Bound implementation target refreshes

Store a counter keyed by run and durable implementation review epoch. Start epoch 1 with post-build integration for the first draft review. In the same guarded transition that schedules re-entry to `implementation.integrate` for confirmed target drift, consume one of two automatic refreshes. On the third invalidation, stop with `draft_target_refresh_exhausted` without scheduling another integration. An unavailable target, conflict, or observation that loses the occurrence race does not consume a refresh. Old approval evidence cannot authorize a drifted candidate.

The counter carries across gate occurrences, candidate replacements, pre-approval revisions, repair returns, and restarts. Start a new epoch with zero refreshes only when a completed implementation approval is followed by an explicit return for reapproval, or when an authorized Resume from `draft_target_refresh_exhausted` successfully schedules fresh integration after rechecking custody and target access. Other Resume paths preserve the counter. A rejected Resume does not reset it. This counter does not change the existing repair or final publication refresh budgets.

#### Observe CI and approve the exact candidate

Extend bounded GitHub reconciliation to read the exact draft head and enumerate its check runs and legacy statuses. Verify PR identity, open draft state, source repository, branch, base, and head before and after the check read. Use existing page limits, effective rerun selection, and stale/partial-response rules. Never use a branch badge or results attached only to the synthetic merge commit.

A **pass** requires a complete observation and an explicit successful effective result for every configured name on that SHA. If a name has several distinct effective results, all must succeed. A missing or running check is waiting. A completed non-successful result blocks approval, but only failures eligible under existing repair rules can admit repair. No checks, neutral or skipped checks, partial pages, or an empty failure list do not prove a pass. This rule does not certify branch protection or replace post-publication CI.

Apply observations only after comparing tenant, current occurrence and candidate generation, PR identity and draft stage, confirmed head, and checked SHA. An older read cannot overwrite a newer accepted read for that generation. Discard stale or cross-head reads without spending a repair slot. At approval, perform a fresh bounded CI and remote-binding check outside the mutation lock. Require the same local candidate and target, verification evidence for the implementation inputs, passing CI, and a matching active gate at commit. Apply this guard to every approval path, including repair reapproval and non-web callers. A concurrent repair admission or newer conflicting observation invalidates the pending approval. Approval records the SHA and evidence reference; it does not promote the draft.

#### Recover when CI blocks approval

The opt-in intentionally makes an exact CI pass a condition of implementation approval. Keep existing implementation review controls; do not add a CI override or a Request changes control as a workaround. A CI-only block leaves the run at the active gate without a timer or automatic Resume. Check now can restore current evidence, not bypass it.

| Blocker | Supported way forward on this run |
| --- | --- |
| Named check never reports (missing trigger, renamed check, or no draft coverage) | A maintainer can restore the pinned check name and run the legitimate check on the exact candidate in GitHub, where supported. Then use Check now. Changing the pinned list or turning off the draft option cannot unblock this run. If the pinned check cannot report on this candidate, Cancel is the only exit; correct the project configuration for future runs. |
| Failed check excluded by `repairCheckNames` | Rerun the check if it can pass without a source change. A project maintainer can also change the existing repair filter; a later authorized batch or ticker may admit the still-failing exact head if it has no prior decision and all existing eligibility and budget checks pass. A filter edit alone does not admit repair or approve. If neither path can produce a pass, cancel. |
| Repair disabled, CI budget spent, or this head already decided | Retry the check on GitHub if the failure can clear without a source change, then use Check now. No manual force-admission, budget reset, or replay of a persisted decision. If the candidate cannot pass as-is and no repair is eligible, Cancel is the only exit. |
| Ticker off or CI read unavailable | An authorized operator can run the existing batch reconciliation for an eligible repair; Check now remains read-only for repair. Restore read access or wait for the provider, then recheck the exact candidate. If neither a passing read nor an eligible repair is possible, cancel. |

These paths do not authorize a person or model to push onto the run branch. An external branch edit is an ownership mismatch, not a recovery mechanism. Cancellation leaves the draft and branch for an authorized repository maintainer to manage separately.

#### Reuse the shared repair lane

Observe while local work proceeds, but do not interrupt integration, verification, or guide generation to repair an old draft head. At the stable implementation gate, before approval, only the existing authorized batch or opted-in tenant ticker can admit draft CI repair. The failure must be named by the gate policy and qualify under the current `repairCheckNames` and failure rules. Check now, ordinary ticks, model output, and PR conflict hints cannot admit it. Do optional job-log enrichment outside the lock using the existing exact-observation credential, bounds, sanitization, and admission recheck. Keep the existing reconciliation pass limits.

In the immediate admission transaction, compare the gate occurrence and candidate, confirmed draft custody and observed head, live policy and repair filter, and absence of a competing lane or workspace hold. Recheck exact PR/source binding and the qualifying failure before the claimed edit starts. A cleared failure or stale binding does not launch a writer or refund an admission already charged. If the failure cleared and the binding remains valid, return to a new implementation gate and observe again. If custody is unclear, stop.

Pin a draft CI lane to return through `implementation.testing_guide` and draft sync, not `pr.finalize` or `pr.human_review`. Use existing pre/post integration, repair convergence, and exact verification. A replacement must change the failed tree and satisfy the existing settlement policy; otherwise keep the draft at its last confirmed head. Extend the local failure handoffs that currently assume no PR before implementation approval: a draft is a guarded binding, not a published PR. Local repair keeps its pinned return step and confirmed binding, without a CI admission charge. Post-approval local publication repair retains its return to final review and cannot mark the draft ready without the publication guard.

Keep #246’s accounting: one CI lifetime charge per admitted failed PR head across draft and ready states, shared deduplication across polls and restarts, no new charge for retry or Resume, and the same pinned lane attempt and convergence caps. Keep at most two guarded relaunches per role/round with separate session identities. Preserve drained-writer and cleanup rules, known blockers and dispositions, and the last-check rule for the exact host-committed SHA. A qualifying local pass can return the lane without inventing a reviewer verdict; it cannot stand in for fresh CI or human approval. Sync failures are publication or custody failures, not another code attempt.

#### Resume, external changes, and ready for review

| Condition | Required behavior |
| --- | --- |
| Push response uncertain | Do not infer ownership from a matching remote ref or up-to-date response. If a verified receipt exists, reconcile it before another write. Without a receipt, hold an unproved effect. Resume may retry a proved no-effect operation only after the earlier writer drains and the expected source still matches. Never rewrite remote history. |
| Draft create response lost | Look up the repository and source branch, including closed PRs and unexpected bases, before any create. Adopt only one exact open draft matching durable create intent, verified receipt, and repository/source/base/head. Ambiguous, empty after an uncertain write, or mismatched reads cannot authorize another create. Exact adoption can restore custody after target drift but cannot authorize a new write against stale target evidence. |
| Provider definitively refuses draft create | Map an affirmative unsupported-draft response to `draft_create_not_supported` and other affirmative no-create refusals to `draft_create_rejected`. Do not infer a definitive refusal from every nonzero exit, timeout, duplicate, or unrecognized response; reconcile uncertain results as above. Stop before implementation review; keep the verified push receipt and branch, with no PR record or published marker. This is a failed draft operation, not an uncertainty hold, if the writer drained and no create effect is proven. Show the reason in the stopped run and Activity. After the repository supports drafts or the definite refusal is otherwise resolved, authorized Resume checks absence of a conflicting PR and rechecks binding, target, and exact receipt before attempting draft create again without repushing. If support cannot be restored, cancel. Do not fall back to a ready PR or the off-mode path after pushing. |
| Remote branch or PR changed externally | Stop on an unowned ref move or deletion, changed base, different PR, or unexpected ready state. Show the mismatch and retain identity. No automatic reset, retarget, replacement, or conversion back to draft. An authorized operator must restore the exact safe binding to resume. Record a verified close or merge as a provider fact; before confirmed promotion it stops the run, never completes it successfully or bypasses review. |
| Cancel or restart | Cancel fences new writes and lane work, signals the worker, and holds undrained or ambiguous operations. It does not close the PR or delete the remote branch. A late result may document a side effect but cannot advance or resurrect the run. Startup may confirm an exact receipt and authorized intent, but must not replay an uncertain write. Authorized Resume from a supported stop reuses the same run, branch, PR if one exists, and repair accounting. Cancel is not a Resume route. |

Keep the existing Docs workflow, final integration and verification, pinned read-only `pr.finalize`, spec freeze, and publication attestation. Classify a draft as first publication for the Docs baseline, not a published PR returning for changes. If final review requires implementation reapproval, sync the new review candidate and require fresh CI. A legitimate later publication SHA (for example, after an attested spec freeze) does not inherit the implementation SHA’s CI result. Apply existing publication evidence, reapproval rules, and post-publication CI to the final SHA.

At `pr.open`, resolve the recorded draft instead of creating a PR. Check the approval and publication evidence, local candidate, live target, expected previous draft head, and same open draft at the provider. If needed, push the attested publication SHA with the expected-old-head lease and persist the receipt. Confirm the exact new head, apply the finalized title/body to the same PR, and record a bound promotion intent before requesting ready for review. Recheck identity, target, head, and open ready state before committing the publication marker and the single `pr.human_review` occurrence. After a lost response, confirm only the exact intended effect; readiness without matching intent cannot establish publication. GitHub does not make readiness atomic with a Git ref comparison. Use pre/post checks and stop without advancing on a detected race rather than trying to undo an external change. After confirmed promotion, existing PR review, repair, and terminal reconciliation take over.

#### Authority, observability, and risks

Only the host uses the existing run workspace and project-bound Git/code-host credentials to push, create, update, or promote. Keep provider and Git I/O outside the run mutation lock; reserve the occurrence or repair claim and compare it again when recording results. Use SQLite guards for admission and head/gate transitions. Models receive only existing bounded evidence and cannot authorize writes, opt in, approve, promote, or merge. The option grants no shell, network, secret, Actions, branch-protection, or merge permissions. Do not broaden credentials to obtain missing CI or logs. Maintainers must review who can read the repository and what workflows can access before enabling; a draft does not sandbox CI.

Record occurrence-keyed Activity for draft operations, CI invalidation, repair decisions, blocked states, target refreshes, holds, and promotion. Include safe reasons, PR link when available, relevant SHAs, and observation time. Exclude tokens, raw provider or Git output, absolute paths, and job excerpts from public evidence. Use existing telemetry for bounded operation failures and confirmation latency. No new alert or polling service. A default-on option would change disclosure policy, and a second PR after approval would lose CI history and repair identity. An informational-only CI badge would permit approval before the replacement was checked.

#### Testing plan

Use adapter fixtures, real temporary Git refs and migrated SQLite, scripted repair sessions, and web tests. Create one draft at A, integrate B while A checks are in flight, then deliver a delayed pass and failure for A. Neither can update B’s gate, authorize approval, or spend a repair slot. Fail B, admit repair through authorized reconciliation, repair to C, and deliver stale B results before a complete passing C observation. Only C is approvable. Compare gate counts, draft and published markers, check SHAs, and CI/lane/session accounting after restart. Keep the same PR through promotion, and include an off-mode fixture with no early Git or provider calls.

In separate fixtures, distinguish an unsupported-draft refusal from a timeout and prove Resume after the refusal reuses the verified push. Exercise missing or renamed checks, an excluded failure, repair off, and budget exhaustion: assert the stated action, no improper admission or approval, recovery after an exact pass where possible, and cancellation with the draft retained when no recovery exists. Force target drift across replacement gate occurrences, prove the third invalidation stops even after a restart, then authorize Resume and verify a new epoch and no duplicate PR or extra CI charge. Run focused tests and the existing validation gate during implementation, not during spec authoring.

## Task list

*(Planning output for human review; not authorization to implement.)*

- [ ] **Story: Start CI on an opted-in draft**
  - [ ] **Task: Add the project policy and run pin**
    - **Description**: Add the optional GitHub policy to project settings, API, and persistence, and pin it for new runs.
    - **Acceptance criteria**:
      - [ ] Omission defaults off on create and preserves on patch; null clears; malformed names and unsupported providers are rejected without a capability probe.
      - [ ] Default-off, pre-existing runs, and non-build paths make no early calls. A policy change cannot silently advance a run with a possible early write.
    - **Dependencies**: None
  - [ ] **Task: Guard draft creation and head synchronization**
    - **Description**: Add host-owned draft operations and GitHub adapter support; keep intent, receipts, and draft custody separate from published provenance.
    - **Acceptance criteria**:
      - [ ] One draft opens before implementation review. Verification proceeds without waiting for CI. A guarded update uses the same PR, and stale provider confirmation does not cause a second push.
      - [ ] The adapter classifies a definitive unsupported-draft reply separately from an uncertain timeout. A refused create stops with the reason and receipt intact, no gate or fallback; authorized Resume after support is restored creates the draft without repushing.
      - [ ] Lost create response, stale target, foreign binding, lost push acknowledgment, restart, and cancel cannot cause unauthorized replay, a second PR, or unconfirmed provenance.
    - **Dependencies**: Task: Add the project policy and run pin
- [ ] **Story: Review and repair the exact candidate**
  - [ ] **Task: Bind CI and approval to the implementation gate**
    - **Description**: Extend observation, refresh, and approval with the exact gate binding; show blocked states and supported actions in run detail.
    - **Acceptance criteria**:
      - [ ] The gate shows the draft, candidate, observation time, and check state. Missing, partial, non-successful, stale, and mismatched evidence cannot authorize approval. Check now cannot admit repair.
      - [ ] Missing checks, a filtered failure, repair off, and budget exhaustion show distinct guidance. Recover on a fresh pass for the exact candidate where supported; otherwise Cancel retains the draft and branch, creates no approval, and spends no new repair slot.
    - **Dependencies**: Task: Guard draft creation and head synchronization
  - [ ] **Task: Bound draft review target refreshes**
    - **Description**: Persist the epoch and guarded refresh count and route confirmed drift to fresh integration and verification.
    - **Acceptance criteria**:
      - [ ] Two refreshes are allowed across gate or candidate changes, repair returns, and restart. The third invalidation stops with `draft_target_refresh_exhausted`; a lost race or unavailable target spends no refresh.
      - [ ] Authorized Resume from exhaustion starts a fresh epoch with the same PR. Reapproval after a completed approval starts a fresh epoch; other resumes do not reset it. Old verification and CI cannot approve the replacement.
    - **Dependencies**: Task: Bind CI and approval to the implementation gate
  - [ ] **Task: Route draft failures through shared repair**
    - **Description**: Extend exact-head admission, draft-bound local handoff, and the pinned return through verification, guide, and draft sync.
    - **Acceptance criteria**:
      - [ ] Only authorized matching failures admit before approval. A filter change can enable a later eligible decision but cannot by itself admit repair. Racing observations, claims, and approval cannot spend duplicate slots or open competing gates.
      - [ ] Exercise #246’s malformed reviewer results, guarded relaunches, and exact last-candidate verification. Assert separate session identities, existing code attempt accounting, a shared CI lifetime charge, and no extra Resume charge.
      - [ ] Verified repair returns on the same draft and needs new CI; a known blocker, unsafe cleanup, or no-change result cannot promote it.
    - **Dependencies**: Task: Bind CI and approval to the implementation gate; Task: Bound draft review target refreshes
- [ ] **Story: Publish the existing draft through the current gates**
  - [ ] **Task: Promote only the attested draft head**
    - **Description**: Preserve first-publication Docs and finalizer behavior; confirm the finalized title/body and ready state on the same PR at `pr.open`.
    - **Acceptance criteria**:
      - [ ] Legacy and Docs variants enforce existing verification, review, freeze, reapproval, and exact-head checks before a single ready transition.
      - [ ] Promotion timeout, external readiness, drift, and terminal provider facts cannot create a second PR or an unconfirmed review gate.
    - **Dependencies**: Task: Route draft failures through shared repair
  - [ ] **Task: Verify the composed workflow and document custody**
    - **Description**: Test the full draft, repair, and promotion path and the default-off path across real persistence and Git seams; document configuration and recovery.
    - **Acceptance criteria**:
      - [ ] Verify stale pass and failure at A, repairable failure at B, stale B after C, and fresh pass at C, with one PR through restart and publication.
      - [ ] Cover external close or merge before promotion and cancel racing a write. Record validation results and any environment limits.
      - [ ] Update agent-owned custody notes and the code map in the implementation change; route human-owned contract changes through existing docs review.
    - **Dependencies**: Task: Promote only the attested draft head
