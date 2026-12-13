---
created: 2026-12-13
last_updated: 2026-12-13
status: draft
issue: 250
specced_by: autocatalyst
---
# Enhancement: Recover an exact reviewed candidate through the normal flow

## Parent feature

[Recover a failed run from the stopped step](feature-recover-failed-run.md) defines how operators reopen a run without replacing its history. [Merge the target branch and verify before human review](feature-merge-the-target-branch-and-verify-before-human-review.md) defines the integration and verification steps this enhancement reuses. The existing [review](../concepts/review.md), [PR integration and CI repair](feature-pr-integration-and-ci-repair.md), and [build-pause evidence](enhancement-builder-loopback-and-pause-verification.md) contracts still apply.

## What

At a normal build pause, a human operator can accept the exact commit already reviewed by the independent build reviewer, explicitly settle eligible findings, and continue to integration and fresh verification without another build cycle. On an eligible failed run, the operator can resume the exact commit retained by the stopped occurrence if that commit itself has durable independent build-review proof. A run stopped at first publication can attach an existing open PR already at its eligible finalized head, but only after it verifies and finalizes that same candidate again. None of these actions substitutes for independent review or skips a later gate.

## Why

Retrying a build can change a good candidate that has already been reviewed. Publishing it separately leaves the run unable to follow its PR through CI, review, and merge. Operators need a way to keep the reviewed work in the run without mistaking a diagnostic check, review of an older commit, or an external push for approval of the current candidate.

## User stories

- A human operator can accept an exact independently reviewed candidate at a build pause and record why each selected finding will not be fixed in this run.
- A human operator can resume an eligible failed run on its exact reviewed commit and see the fresh verification results.
- A human operator can see why missing review proof or changed custody prevents continuation and which ordinary action still applies.
- A human operator can bring an already-open PR at the exact eligible finalized head into the run's normal PR review and CI flow.

## Design changes

*(Added by design specs stage — frame as delta on the parent feature's design spec)*

```mermaid
flowchart TD
  A[Open run detail] --> B{Run state}
  B -->|Build pause| C{Human decision}
  C -->|Send guidance| D[Existing build continuation]
  C -->|Accept reviewed candidate| E[Confirm commit and findings]
  B -->|Failed| F[Confirm Resume through verification]
  E --> G{Exact review proof and current custody?}
  F --> G
  G -->|No| H[Explain refusal and show available ordinary action]
  G -->|Yes| I[Normal integration and fresh verification]
  I -->|Blocked or failed| J[Normal stop or repair]
  I -->|Passed or explicitly no applicable checks| K[Remaining reviews and finalization]
  K -->|Remote still absent| M[Normal push and PR creation]
  K -->|Eligible pinned PR still matches final head| N[Attach without a push]
  K -->|Changed or unproved| O[Stop without publishing]
  M --> P[Normal PR review and CI observation]
  N --> P
```

- **Build pause:** Keep the question, diagnostics, and **Send guidance** unchanged. Show **Accept reviewed candidate and verify** only when saved evidence identifies a completed independent build review of the exact commit. Show the full SHA, branch, review occurrence, eligible findings, and blockers this action cannot settle. Nothing is preselected; require a reason per selection. Label unchecked eligible warnings and informational items **Remains open for implementation review**. If review was interrupted or cannot be tied to the commit, explain that exact review is not proved and leave guidance available.
- **Failed run:** Keep **Recover** unchanged. Offer **Resume through verification** when the stopped occurrence has the required proof. Show the stopped step, the selected SHA, and its review reference; do not offer a choice of SHA or destination. When the run's integration or freeze produced a commit that lacks its own build review, say that the earlier review covers a different commit. Keep ordinary Recover available where its existing rules permit it, and explain that it may repeat earlier work or require new review.
- **Submitting and refusal:** Disable competing controls in the panel while submitting. Show inline status or refusal and refresh the run and steps. Keep unsent text for the same occurrence; require a new confirmation when the occurrence changes. Never automatically resubmit or fall back to ordinary Recover. An offer based on saved evidence does not guarantee live Git or provider state still matches.
- **Activity and PR:** Show the actor, decision, source occurrence, selected SHA, and review reference. Distinguish findings **Accepted without a fix** from **Left open**, with links to the ordinary feedback records. Keep **Passed**, **Not run — no applicable checks**, and **Unavailable** distinct. After attachment, show **Attached existing pull request** and the usual PR link, review, and CI controls. Attachment does not mark checks or human review complete.

## Technical changes

### Affected files

*(Populated during tech specs stage — list files that will change and why)*

- `packages/core/src/convergence-engine.ts`, `convergence-checkpoint.ts`, `build-pause-verification.ts`, and `implementation-summary.ts` — bind the completed independent review and normal build summary to the exact host-proven object, separately from pause diagnostics.
- `packages/core/src/control-plane-service.ts`, `routes.ts`, `orchestrator.ts`, `run-workflows.ts`, `run-recovery.ts`, and `run-verification.ts` — authorize decisions, select the stopped candidate from durable evidence, and carry proof through existing steps.
- `packages/core/src/pr-open-handler.ts`, `pr-publication.ts`, and `apps/control-plane/src/publication-git.ts` — share the guarded publication binding and distinguish exact attachment from push receipt reconciliation.
- `packages/core/src/domain-repositories.ts` and `packages/persistence/src/domain-repositories.ts` — atomically commit decisions, finding settlements, and PR association in existing lifecycle storage.
- `packages/api-contract/src/run-replies.ts`, `run-recovery.ts`, `run-step.ts`, `openapi.ts`, and `packages/sdk/src/client.ts` — extend requests, typed refusals, and step projections.
- `apps/web/src/runs/run-detail-pane.tsx`, `use-run-detail.ts`, and `use-run-actions.ts` — surface actions and outcomes in run detail.

### Changes

*(Added by tech specs stage — frame as delta on the parent feature's tech spec)*

#### Baseline and exact review proof

Guidance at `implementation.awaiting_input` resumes build; `set-step` is backward-only. In the normal build loop the host commits before the read-only reviewer runs. A reviewer question can persist a pause commit without a completed round. A session ID, launch, diagnostic result, or `needs_input` result does not prove completed review. Escalation after a validated, completed review can qualify even if findings remain open. Ordinary recovery selects from the stopped occurrence, with separate paths for repair, Docs, drafts, and publication receipt confirmation. Guarded `pr.open` already reconciles provider-side creation backed by a host push receipt; it does not attach an arbitrary PR on the branch.

Add a versioned host-owned review record to the normal build checkpoint. Bind the run, tenant, build occurrence and build-level round, full commit SHA, host commit receipt or bound starting-commit proof, independent read-only reviewer attempt, validated terminal verdict, and finding IDs. Independence means a separate reviewer role and attempt under existing routing rules, not a new requirement for a second configured model. Require the host to pin the review input to the exact object and check ownership again at settlement. Persist the proof only after verdict validation, finding persistence, and custody checks. Preserve it through pause settlement, normal completion, and restart. It need not claim that review was clean or convergence succeeded.

Use only the current candidate's completed review from its causal lineage. Do not reach back to a superseded round when the current review is interrupted, missing, or stale, even when an earlier attempt names the same object. No ancestor, same-tree object, unrelated occurrence, unpinned reviewer input, prepared write, or diagnostic can substitute. Legacy records without enough proof fail closed; do not backfill inferred review. Use the existing cumulative summary builder when persisting a qualifying reviewed build, including a reviewed escalation. Store the normal summary from those rounds without changing the outcome or inventing validation, and require that linked summary at admission. There is no missing-summary publication fallback.

```mermaid
sequenceDiagram
  participant Client
  participant Orch as Orchestrator
  participant Host as Git and code host
  participant DB as SQLite
  Client->>Orch: Authorized human decision with occurrence and SHA
  Orch->>DB: Resolve selected object and completed independent review
  Orch->>Host: Observe workspace and remote pins
  Orch->>DB: Compare inputs and commit one continuation
  Orch-->>Client: Committed move or typed refusal
  Orch->>Host: Recheck pins and run normal integration and verification
  Note over Orch,Host: Usual approvals and independent finalization still apply
  Orch->>Host: Recheck publication binding and any pinned PR
  Orch->>DB: Commit ordinary PR gate and publication evidence
```

#### API and typed refusal

| Operation | Request or projection delta | Success |
| --- | --- | --- |
| `POST /v1/runs/:id/replies` | Strict `kind: accept_candidate`, `pauseStepId`, full `candidateSha`, and `acceptedFindings: [{ feedbackId, reason }]`. The list may be empty; IDs are unique and reasons nonblank after trimming, within existing feedback limits. | `200`, existing reply envelope with `advance`, target `implementation`, and pause kind `convergence_escalation`; no next-build promise. |
| `POST /v1/runs/:id/recover` | Optional strict `candidateRecovery: { failedStepId, candidateSha }` only with explicit `mode: resume`. The ID is the open terminal `failed` occurrence, not the stopped worker. The SHA must echo the server-selected object; it does not choose the object. No caller-selected destination or binding. | `200`, existing recovery envelope with `mode: resume`; admission only. |
| `GET /v1/runs/:id/steps` | Optional `candidateAction` on the current occurrence with kind, branch, full SHA, and build-review occurrence and round. For acceptance include `eligibleFindingIds`, `requiredFindingIds` as a subset, and `nonWaivableBlockingFindingIds`. Project a safe `candidate_unproved` reason separately from an action offer where the stopped object or its review is not proved. Project decisions, stops, and attachments into Activity without private checkpoint fields. | Existing step-list envelope. |

Use existing policy actions and require a human principal for the new mutations. Preserve authentication, tenant-scope, and not-found handling. Return `400 validation_error` for malformed input, including `candidateRecovery` with omitted mode or `start_over`. Well-formed refusals use `409` with `error.code: conflict` and typed `error.details.code`. Keep distinct active-topic conflict and sanitized unexpected server-error envelopes. Expose the details union in OpenAPI and the SDK. Apply specific conditions in table order when several are known; check authorization, scope, and occurrence before host I/O and recheck the occurrence at commit.

| Condition | Detail code | Operator action |
| --- | --- | --- |
| Archived, canceled, or done | `candidate_ineligible` | Use the ordinary action for that state, if available. |
| The requested pause or failure occurrence is no longer open | `stale_pause` or `stale_failure` | Refresh and select the current occurrence. |
| Active or stopped repair, or a repair handoff | `repair_recovery_required` | Wait for active repair or use existing Resume for a stopped repair or handoff. |
| Early-draft custody, a Docs gate or operation owning the workspace, or a PR-stage Docs return/publication binding | `candidate_ineligible` | Use existing draft, Docs, or publication recovery. |
| Already-recorded PR, unresolved push/create/confirmation, or ambiguous first-publication write history | `publication_unproved` | Use receipt-backed reconciliation only where its own contract applies. |
| Missing or incomplete durable candidate evidence, interrupted, missing, invalid, stale or ancestor-only build review, missing linked summary, or incomplete freeze | `candidate_unproved` | Use guidance or ordinary Recover where offered. A recorded merge or freeze descendant with no review of its own is this case, even if the request echoes a reviewed parent. |
| Unresolved merge cleanup, active Git operation, or live/unknown writer or hold | `workspace_held` | Wait for the owner or use authorized inspection; no automatic release. |
| Retained workspace or branch unavailable | `workspace_unavailable` | Inspect the retained workspace; the new action does not recreate it. |
| Staged, unstaged, untracked, or hidden index changes | `workspace_dirty` | Inspect the changes; the service does not discard them. |
| Submitted SHA or actual clean local HEAD differs from the otherwise proved stopped candidate, or HEAD is detached or on a different branch | `candidate_changed` | Refresh and inspect the bound object. A local tip not accounted for in the stopped occurrence is drift, not a newly selected candidate. |
| A selected finding is missing, changed, or no longer eligible | `feedback_changed` | Reload findings. |
| Implementation pause blocker remains | `feedback_gate_blocked` | Show safe same-run blocking IDs; use guidance or existing feedback actions. |
| Required current target differs from the recorded integration target | `target_changed` | Use ordinary Recover where appropriate; it may reintegrate, repair, or require review. |
| Source ref differs from its expected pin, including an externally advanced head | `remote_head_changed` | Inspect the remote; do not adopt its tip. |
| Incomplete, ambiguous or unavailable provider/remote proof, or an external PR before the eligible late stop | `publication_unproved` | Refresh when observations are available. Early attachment is out of scope. |
| Pinned PR identity, repository, branches, state, or head differs, or final publish SHA differs from pinned head | `pr_binding_changed` | Inspect the binding; no attach or push fallback for a confirmed mismatch. |
| Other unsupported step or workflow | `candidate_ineligible` | Use an ordinary action where supported. |

A pre-commit refusal changes no run, feedback, PR, ref, or dispatch state. If proof changes after admission, record the typed category on the executing occurrence and take the normal stop path. Do not reopen the old pause or retroactively fail the admission response. Unavailable reads are not evidence of absence or movement.

#### Select the candidate from the stopped occurrence

The server selects the object from the evidence below **before** comparing the caller's SHA or reading HEAD as a custody check. For every row, the retained worktree must be clean and on the owned branch with **HEAD equal to the selected SHA**. Require the open pause or failed occurrence and its adjacent causal source; for a repeated failure follow explicit continuation links. Never choose a reviewed ancestor as a fallback, restore its ref, or choose an arbitrary clean tip. Resolve a known workflow-produced descendant from its own receipt; if it lacks its own qualifying build review, return `candidate_unproved`. If the workflow may have written a new object but there is no completed receipt proving the output, refuse rather than assume the input is still authoritative.

| Source | Selected object and supporting evidence | New entry |
| --- | --- | --- |
| Normal `implementation.awaiting_input` | Select the host-proven object in the settled pause journal linked to the adjacent closed normal build. Require matching binding and question, completed independent review of that object, and linked summary. Reviewed escalation may qualify; an interruption during review of the selected commit does not. | `implementation.integrate` |
| Failed normal `implementation.build` | Select the exact host-proven object whose independent build review and summary durably completed before the technical stop. A partial or interrupted reviewer turn does not qualify. | `implementation.integrate` |
| Failed `implementation.integrate` | If integration made no completed change and the host proves no incomplete write or cleanup, select the recorded input from the completed build or accepted pause. If integration completed, select its recorded result, not its input. | `implementation.integrate` |
| Failed `implementation.verify` | Select the integrated result from the linked successful `implementation.integrate` receipt, even if the stopped check never launched. | `implementation.integrate` |
| Failed `pr.integrate` | If there is no completed integration and the host proves no incomplete write or cleanup, select the recorded approved input to the stopped occurrence. Otherwise select the result SHA in its completed integration receipt. A completed merge result with review only on the approved input returns `candidate_unproved`. | `pr.integrate` |
| Failed `pr.verify` | Select the exact result SHA in the linked successful `pr.integrate` receipt, not the implementation approval SHA or an old tested SHA. A technical stop before verifier launch does not change this selection. | `pr.integrate` |
| Failed `pr.finalize` | If the stopped finalizer made no commit, select the exact input bound to its linked `pr.verify`. If it durably completed a permitted spec freeze, select the recorded freeze output whose custody is proved against that input. An unresolved write or missing linkage is `candidate_unproved`; a known freeze output with review only on its parent is also `candidate_unproved`. | `pr.integrate` |
| Failed `pr.open` | Select `publishSha` from the directly linked successful finalizer attestation, not `reviewedSha` if different. Require the linked verification and attestation, including valid freeze evidence if the SHAs differ. The publish object still needs its own qualifying independent build review; the freeze attestation alone does not provide that. | `pr.integrate` |

Every row requires independent build-review proof for the **selected** SHA and its normal linked summary. PR-stage rows also require current approved implementation lineage, the applicable verification and integration chain, and first-publication custody with no recorded PR or unresolved side effect. Earlier PR stages require an absent source ref and no external PR. Only the late `pr.open` case below allows a pinned external PR. All PR-stage entries revisit `pr.verify` and `pr.finalize` before `pr.open`; all implementation-stage entries run `implementation.verify` anew. None may take the earlier verifier result as the new one.

When the selected object is already integrated, require the receipt's target to remain current or return `target_changed`. When the stopped step had not yet integrated its input, pin the live target at admission and allow ordinary integration to produce the object for fresh verification and downstream review. This does not make a new integrated result independently build-reviewed or eligible for later exact recovery by inheritance.

At the pause, permit settlement only of currently open model reviewer findings from the selected reviewed build or its proved resumed-build chain. Open eligible blockers need explicit settlement; unresolved deterministic findings, human feedback, addressed items, and findings of unknown provenance or severity cannot be waived here. Recheck the full feedback set at commit. Set each selected finding to `wont_fix` and append the human's reason. Unchecked eligible warnings and informational findings remain open with their threads unchanged and are subject to ordinary implementation-review feedback rules. Record left-open IDs separately. Failed-run recovery changes no findings.

#### Custody, fresh verification, and normal downstream review

1. Resolve the live project, workflow, repository, target and source refs, and retained workspace. Require the owned branch, clean idle custody, and complete remote observations. Reject live or unknown writers, active Git operations, and other workspace holds. Keep existing ignored-file protections; do not clean, clear holds, recreate a workspace, reset HEAD, or change settings.
2. Observe Git and provider state outside SQLite write transactions. Use existing per-run mutation and workspace ownership guards. Compare run state, open occurrence, review/candidate evidence, and decision inputs with a storage-level compare-and-swap. Commit pause acceptance and feedback together, or reopen the exact failed occurrence and create one continuation. Retain the active-topic constraint and queue only a committed continuation. The human decision is not direct authority to move a ref; ordinary host integration and guarded publication perform their own checks.
3. Persist versioned host-only `exactCandidate` evidence: action, actor, timestamp, source and proof occurrence IDs, selection basis and selected SHA, exact review reference, binding, target and remote pins, optional PR pin, and finding decisions. Recovery stores the failed and stopped IDs without rewriting earlier records. Carry the reference through checkpoint replacement and restart. Recheck on work claim, verifier launch and result acceptance, and publication. Use the expected-old-ref guard for ordinary first push, including proved source absence. A PR that appears after no-PR admission cannot silently turn creation into attachment.
4. Run fresh verification at each reached placement under the pinned declaration and live executor authorization. Record occurrence, candidate and tested SHA, target, declaration digest, executor, and outcome. Explicitly record `skipped` with reason and no tested SHA when policy establishes no applicable checks, and continue only as normal policy allows. An unavailable executor, incompatible platform for declared checks, interrupted check, or failure is not a skip or pass. A historical pass, independent review, or pause diagnostic never satisfies the fresh check.
5. Preserve the testing guide, implementation and applicable Docs approvals, independent read-only finalization, and PR review. If normal integration changes the object, record source, target, and result; the verifier and applicable gate use the result, and the independent finalizer reviews the actual verified publication input in its pinned workspace. For ordinary creation keep the existing deterministic, host-verified spec-only freeze rule distinguishing `reviewedSha` and `publishSha`. Unproved or material changes stop publication. The rule does not create independent build review of the frozen object or make it eligible for exact recovery or attachment.

**Stopped-repair compatibility:** Omitted mode, ordinary `resume`, and `start_over` retain current paths. Stopped-repair Resume retains human authorization, inspection and ancestry rules, exact PR and remote-head checks, occurrence compare-and-swap, and attempt accounting. Preserve the existing conflict status and safe messages for workspace unavailability, failed inspection, changed PR binding, or a changed stopped attempt. Preserve receipt confirmation, last-candidate verification, and pending-review behavior and its recorded evidence. The new typed contract does not reclassify legacy refusals or depend on a broader repair redesign.

#### Late exact-head PR attachment

Include read-only attachment only for a proved first-publication `pr.open` stop. For example, a guarded read-only existing-PR lookup can qualify when its causal evidence proves no push or create took place in that stop and no earlier effect is unresolved. Absence of a receipt alone is not proof. Already-managed PRs, drafts, and ambiguous prior writes stay on existing paths. No other new entry can attach an external PR.

Apply the `pr.open` selection rule: the prior attested `publishSha` must be the exact independently build-reviewed commit, the target must already be integrated and current, and clean HEAD, live remote source, and external PR head must match. Require complete GitHub branch lookup and numbered read proving canonical repository and PR identity, head repository, source branch, base branch, open non-draft state, and full head SHA. Pin that binding. Refuse forks, wrong base, other-run ownership, ambiguous data, and any manually advanced head, even a fast-forward.

Rerun `pr.integrate`, `pr.verify`, and `pr.finalize`. This path must add no commit: the target is already included and no new freeze is needed. The fresh verification candidate, independent finalizer input and `reviewedSha`, `publishSha`, and pinned PR head must all be the same SHA. Require the **new** verification and finalization occurrences in `pr.open`. Stop if integration or freeze would require a new object. Immediately before commit, re-read the numbered PR and Git pins. A transient unavailable read can be retried only with a fresh exact decision on the same proof. A confirmed mismatch leaves the run failed and the remote unchanged; ordinary Recover is not an attachment fallback. Independently scoped fast-forward adoption remains separate and is not presumed available.

Atomically commit the PR association, ordinary published-head marker, versioned `exact_pr_attachment` evidence, and one `pr.human_review` occurrence. Compare the open publication occurrence and absence of a conflicting canonical PR owner in the tenant. Save the selected build review, decision, fresh verification, finalizer, and observed binding references. The published-head marker tells downstream CI and review what to follow; it does not mean Autocatalyst pushed that object. Attachment never creates a `publication_push_receipt`, sets a host-push flag, or satisfies receipt-only reconciliation. Emit the normal PR event after commit. This can share the first slice's custody guard without a rollout setting; defer attachment if reliable numbered reads or atomic association cannot be supplied.

#### Test plan, observability, and decisions for review

Use migrated temporary SQLite, two connections, a controlled clock, explicit race barriers, neutral local bare Git remotes and worktrees, and scripted review, verification, and provider ports. Drive four separate successes through real ingress, persisted steps, and normal PR observation:

1. Accept a reviewed build pause with eligible findings on an unpublished branch. Run fresh checks and remaining approvals, push and create normally, and do not start another build turn.
2. Reopen failed implementation verification with the same independently reviewed SHA before and after integration and the same current target. Run fresh checks and proceed to ordinary publication.
3. Reopen a technical `pr.finalize` stop before remote effects, after a no-op `pr.integrate` and a linked `pr.verify`. Use an already-included current target, no previous or replayed merge commit, and a neutral workflow that needs no freeze commit; the stopped attempt and replay both retain the reviewed SHA. Prove new `pr.verify` and `pr.finalize` occurrences precede the normal push and create.
4. Reopen a read-only first-publication `pr.open` stop where the exact independently reviewed and finalized head is already on the ready PR. Keep the same already-included target and no new integration or freeze object. Verify and finalize again, then attach once with no push, create, or push receipt.

Use table-driven stopped-PR fixtures for both sides of `pr.integrate`, the linked integration output at `pr.verify`, the verified input versus a completed freeze at `pr.finalize`, and `publishSha` versus `reviewedSha` at `pr.open`. Assert the selected SHA equals the expected retained HEAD. A recorded merge or freeze descendant with only a reviewed parent returns `candidate_unproved`, including when the caller submits that parent; an unexplained change to HEAD from an otherwise proved selection returns `candidate_changed`. Assert no reset, checkout, or other ref write on either refusal. Include a no-receipt interrupted write that cannot qualify just because the old input exists.

Explicitly refuse a reviewer interrupted **on the selected commit** even if the host commit and pause diagnostics exist. Cover legacy rows, stale IDs, missing/stale review, same-tree substitutions, dirty/held workspaces, changed targets and remote refs, and early or mismatched external PRs. Race identical decisions and competing guidance or ordinary Recover across two SQLite connections. Require one compare-and-swap winner and one continuation claim, with no partial settlements. Restart before commit and after commit before dispatch; do not infer a decision or replay an ambiguous writer, and do not duplicate findings or PR gates. Test attachment rollback and restart for absence of partial association or synthetic push evidence. Do not use production settings, archives, existing histories, or an admin database path.

Log safe codes and occurrence IDs through existing lifecycle seams. Activity survives reload and distinguishes reviewed input, integrated and tested object, finalizer-reviewed object, and published head. Keep credentials, raw Git/provider output, private paths, and finding text out of refusal logs.

**Coverage decision for spec review:** This is recovery of an exactly reviewed object, not recovery of every good branch. After completed integration, exact recovery will usually be limited to runs where integration kept the reviewed SHA and the recorded target is still current. A target move earlier in the run is not itself disqualifying if the reviewed object already includes the current target; a new merge object without its own build review is. The same limit applies after finalization: a valid spec-only freeze may be enough for ordinary publication but is not enough for exact recovery of the freeze commit. Consequently, routine merge-producing integrations and commit-producing freezes can leave otherwise healthy runs stopped at `implementation.verify`, `pr.verify`, `pr.finalize`, or `pr.open` outside this slice. In those cases, the operator uses ordinary Recover if available; it can reintegrate, re-enter repair, repeat build or verification, and require review. It is not a promise to reach the PR without another cycle. If broader coverage is needed, review a separate path that independently reviews the retained new object rather than accepting its parent review or resetting to that parent.

Also confirm per-finding settlement after completed independent review, unchanged later gates, and attachment only at the late no-new-commit stop. Human substitution for an interrupted review, forward `set-step`, direct `pr.open` resume, stale verification reuse, synthetic push receipts, and changing the external ref remain out of scope.

## Task list

*(Added by task decomposition stage)*

This is planning output for spec review, not authorization to implement.

- [ ] **Story: Admit only an independently reviewed exact candidate**
  - [ ] **Task: Record completed build-review proof**
    - **Description**: Bind the validated independent reviewer result and normal cumulative summary to the host-pinned object and round, including reviewed escalation.
    - **Acceptance criteria**:
      - [ ] A completed review with findings produces durable exact proof and a normal summary without relabeling escalation as convergence.
      - [ ] Interrupted review on the selected SHA, missing or stale review, ancestor-only review, same-tree substitution, and legacy rows without proof cannot authorize either action. No missing-summary fallback is added.
    - **Dependencies**: None
  - [ ] **Task: Resolve stopped objects and expose typed outcomes**
    - **Description**: Implement the per-step SHA selection, compare the request and clean HEAD against that selection, and extend the API, OpenAPI, SDK, and step projections.
    - **Acceptance criteria**:
      - [ ] Fixtures pin each PR-step selector, including incomplete versus completed integration, pre-freeze versus freeze output, and `reviewedSha` versus `publishSha`. A known unreviewed descendant gives `candidate_unproved`; unaccounted local drift gives `candidate_changed`; neither path writes a ref.
      - [ ] Existing payloads remain valid; candidate recovery with omitted mode or `start_over` fails validation. Human and tenant checks and typed stale, custody, target, and remote refusals are covered.
    - **Dependencies**: Task: Record completed build-review proof
  - [ ] **Task: Commit one guarded decision and continuation**
    - **Description**: Compare exact proof, occurrence, and feedback under the lifecycle guard; queue the committed continuation through the ordinary path.
    - **Acceptance criteria**:
      - [ ] Two-connection races and restart fixtures prove one compare-and-swap winner and one continuation claim, with no partial or duplicate finding settlements.
      - [ ] Selected findings acquire human-attributed `wont_fix` entries; unchecked eligible warnings stay open. Guidance and ordinary stopped-repair outcomes remain unchanged.
    - **Dependencies**: Task: Resolve stopped objects and expose typed outcomes
- [ ] **Story: Verify and publish through normal gates**
  - [ ] **Task: Carry exact proof through verification and review**
    - **Description**: Preserve exact proof and pins through integration, verifier dispatch, downstream approvals, finalization, and the existing deterministic-freeze guard.
    - **Acceptance criteria**:
      - [ ] Independent pause and failed-implementation fixtures publish normally. The PR-stage technical success fixture proves no merge or freeze commit, an unchanged current target and reviewed SHA, and fresh `pr.verify` and `pr.finalize` before push and create.
      - [ ] Changed objects do not inherit independent build review, even where normal publication permits a proved freeze. Fresh pass, skipped, blocked, and failed outcomes remain distinct.
    - **Dependencies**: Task: Commit one guarded decision and continuation
  - [ ] **Task: Attach the unchanged independently reviewed PR head**
    - **Description**: Bind the late exact GitHub PR, repeat verification and finalization on the same object, and atomically associate it with the normal PR gate.
    - **Acceptance criteria**:
      - [ ] The late no-new-commit fixture opens one gate with the published-head marker and distinct attachment record, no push or create call, and no push receipt. Failure or restart exposes no partial association or duplicate gate.
      - [ ] Early external PRs, ancestor-only reviews, altered branch or PR bindings, and changed publish SHAs stop without modifying or attaching the remote PR.
    - **Dependencies**: Task: Carry exact proof through verification and review
- [ ] **Story: Explain exact recovery and its limits**
  - [ ] **Task: Wire confirmations and durable Activity**
    - **Description**: Show the selected object, independent review, finding choices, and typed outcomes, with ordinary alternatives for ineligible stops. Update the agent code map during implementation and propose human-owned contract changes for review.
    - **Acceptance criteria**:
      - [ ] A known merge or freeze descendant without exact review explains the mismatch and leaves ordinary Recover available where applicable. A stale reply cannot resubmit against a newer occurrence.
      - [ ] Reload shows review evidence, settled and open findings, verification outcome, and attachment or stop without representing attachment as a push.
    - **Dependencies**: Task: Attach the unchanged independently reviewed PR head
