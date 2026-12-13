---
created: 2026-12-13
last_updated: 2026-12-13
status: draft
issue: 250
specced_by: autocatalyst
---
# Enhancement: Recover an exact reviewed candidate through the normal flow

## Parent feature

[Recover a failed run from the stopped step](feature-recover-failed-run.md) defines how an operator reopens a run without replacing its history. [Merge the target branch and verify before human review](feature-merge-the-target-branch-and-verify-before-human-review.md) defines the integration and verification steps this enhancement reuses. The [PR integration and CI repair](feature-pr-integration-and-ci-repair.md) and [build-pause evidence](enhancement-builder-loopback-and-pause-verification.md) contracts still apply.

## What

At a normal build pause, a human operator can accept the exact commit shown, explicitly settle eligible findings, and send the run through integration and fresh verification without another build cycle. On an eligible failed run, the operator can resume a proven candidate through verification instead of retrying the stopped work. A run stopped at first publication can attach an existing open PR that already points to its finalized candidate, provided the run verifies and finalizes that same candidate again. If the run cannot prove custody or a required pin no longer matches, it stops and explains why.

## Why

Retrying a build can change a good candidate the operator has already inspected. Publishing it separately leaves the run unable to follow its PR through CI, review, and merge. The operator needs a way to continue the same run without treating a branch name, a diagnostic check, or an external push as approval.

## User stories

- A human operator can accept the exact commit at a build pause and record why each selected reviewer finding will not be fixed in this run.
- A human operator can resume an eligible failed run on its proven commit and see what verification ran on the new attempt.
- A human operator can see why a stale, dirty, held, or changed candidate cannot proceed and whether another supported action applies.
- A human operator can bring an already-open PR at the exact finalized head into the run's normal PR review and CI flow.

## Design changes

*(Added by design specs stage — frame as delta on the parent feature's design spec)*

```mermaid
flowchart TD
  A[Open run detail] --> B{Run state}
  B -->|Build pause| C{Human decision}
  C -->|Send guidance| D[Existing build continuation]
  C -->|Accept candidate| E[Confirm exact commit and findings]
  B -->|Failed with candidate proof| F[Confirm Resume through verification]
  E --> G{Occurrence and custody match?}
  F --> G
  G -->|No| H[Show refusal and next action]
  G -->|Yes| I[Normal integration and fresh verification]
  I -->|Failed or blocked| J[Normal stop or repair]
  I -->|Passed or no applicable checks| K[Remaining review and finalization]
  K --> L{Publication proof}
  L -->|Source still absent| M[Normal push and PR creation]
  L -->|Pinned PR still at the finalized head| N[Attach without changing the PR]
  L -->|Changed or unproved| O[Stop without publishing]
  M --> P[Normal PR review and CI observation]
  N --> P
```

- **Build pause:** Keep the question, diagnostics, and **Send guidance** unchanged. **Accept candidate and verify** shows the full commit and branch, eligible findings that require settlement to leave the pause, optional findings, and findings this action cannot settle. Nothing is preselected. Require a reason for each selection. Label optional unchecked findings **Remains open for implementation review**, and disable confirmation while a required choice or a non-waivable blocker remains. If the question interrupted model review, say that the human is accepting the commit for verification, not that model review passed. This is not implementation or PR approval.
- **Failed run:** Keep **Recover** unchanged. Show **Resume through verification** when saved occurrence evidence supports it. Confirm the stopped step and full commit. Explain that earlier results remain in Activity and that the run will repeat verification and any remaining review steps. The operator cannot choose an arbitrary destination or jump straight to PR publication.
- **Submitting and refusal:** Disable competing controls in the panel while submitting. Reuse inline status and alerts. On refusal, show the reason and refresh the run and steps. Retain unsubmitted text for the same occurrence; if the occurrence changed, clear the confirmation and require a new decision. No automatic retry or fallback to ordinary Resume. An offer based on saved evidence does not promise that the live workspace or remote still matches.
- **Activity and PR:** Show the actor, decision, commit, and source occurrence. Distinguish findings **Accepted without a fix** from **Left open** at the time of the decision; the latter links to the ordinary feedback record and its current status. Keep **Passed**, **Not run — no applicable checks**, and **Unavailable** distinct. After an attachment commits, show **Attached existing pull request** and use the normal PR link, CI, and review controls. Attachment does not complete human review or mark external checks passed.

## Technical changes

### Affected files

*(Populated during tech specs stage — list files that will change and why)*

- `packages/api-contract/src/run-replies.ts`, `run-recovery.ts`, `run-step.ts`, `openapi.ts`, and `packages/sdk/src/client.ts` — extend the existing requests, refusals, and Activity contracts.
- `packages/core/src/control-plane-service.ts`, `routes.ts`, `orchestrator.ts`, `run-workflows.ts`, `run-recovery.ts`, `build-pause-verification.ts`, and `run-verification.ts` — resolve eligibility and carry occurrence proof through normal integration and verification.
- `packages/core/src/pr-open-handler.ts`, `pr-publication.ts`, and `apps/control-plane/src/publication-git.ts` — share the guarded publication binding and distinguish exact attachment from host-push reconciliation.
- `packages/core/src/domain-repositories.ts` and `packages/persistence/src/domain-repositories.ts` — commit decisions and their local effects in the existing SQLite lifecycle transactions.
- `apps/web/src/runs/run-detail-pane.tsx`, `use-run-detail.ts`, and `use-run-actions.ts` — show confirmations and typed outcomes in run detail.

### Changes

*(Added by tech specs stage — frame as delta on the parent feature's tech spec)*

#### Baseline and boundaries

The service owns reply and recovery ingress. Guidance advances from `implementation.awaiting_input` back to build, and `set-step` is backward-only. The build-pause journal is diagnostic. Ordinary recovery selects a plan from the stopped occurrence; repair, verification handoffs, Docs, drafts, and publication receipt reconciliation have specialized paths. Guarded `pr.open` can reconcile an existing provider PR against a host push receipt. That does not establish that a PR lacking such a receipt is safe to attach.

Retain the existing [API](../concepts/api.md), [orchestrator](../concepts/orchestrator.md), [human input](../concepts/hitl.md), and [workspace](../concepts/workspace.md) boundaries. An **exact candidate** is a full Git commit object ID proved by a host-owned record in the current occurrence chain. A **pin** is an identity to compare again at the next boundary. A request SHA selects proof; it does not establish proof. A tip, same-tree object, ancestor, provider author, or branch name cannot stand in for it. The new actions do not clear a hold, recreate a workspace, rewrite a ref, change project settings, or supersede another recovery owner.

```mermaid
sequenceDiagram
  participant Client
  participant Service as Control plane
  participant Orch as Orchestrator
  participant Host as Git and code host
  participant DB as SQLite
  Client->>Service: Human decision with occurrence and candidate
  Service->>Orch: Authorized action
  Orch->>Host: Observe workspace and remote pins
  Orch->>DB: Compare source occurrence and commit decision plus continuation
  Orch-->>Client: Committed move or typed refusal
  Orch->>Host: Recheck pins and run normal integration and verifier
  Note over Orch,Host: Normal human gates and finalization still apply
  Orch->>Host: Recheck final publication binding
  Orch->>DB: Commit publication evidence and normal PR gate
```

#### Request and refusal contract

| Operation | Request or projection delta | Success |
| --- | --- | --- |
| `POST /v1/runs/:id/replies` | Strict `kind: accept_candidate`, required `pauseStepId`, full `candidateSha`, and `acceptedFindings: [{ feedbackId, reason }]`. The list may be empty; IDs must be unique and reasons nonblank after trimming, within existing feedback text limits. | `200`, existing reply envelope with `advance`, target `implementation`, and pause kind `convergence_escalation`; no next-build promise. |
| `POST /v1/runs/:id/recover` | Optional strict `candidateRecovery: { failedStepId, candidateSha }`; valid only with explicit `mode: resume`. `failedStepId` identifies the open terminal `failed` occurrence, not the stopped worker. No caller-selected destination or Git/PR binding. | `200`, existing recovery envelope with `mode: resume`. It confirms admission, not verification. |
| `GET /v1/runs/:id/steps` | Optional `candidateAction` on the current pause or failed occurrence with action kind, candidate SHA, branch, and proof occurrence ID. For acceptance add `eligibleFindingIds`, `requiredFindingIds` (a subset), and `nonWaivableBlockingFindingIds`. Project decisions, stops, and attachments into Activity without exposing private checkpoint fields. | Existing step-list envelope. Legacy rows without proof have no offer. |

Use the existing policy actions and require a human principal for the new mutations. Preserve unauthenticated, forbidden, missing, and tenant-scope handling. Return `400 validation_error` for malformed requests, including `candidateRecovery` with omitted `mode` or `mode: start_over`. A well-formed refusal returns `409` with `error.code: conflict` and the typed `error.details.code` below. Keep the separate `active_run_conflict` and sanitized `500` envelopes. Publish the details union in OpenAPI and expose it in the SDK without parsing messages.

Apply the table in order when more than one condition is known. Authentication, tenant scope, and request validation precede the table. Run the scope and occurrence checks before workspace or provider I/O; reapply them at commit if the occurrence changed.

| Condition | Detail code | Operator action |
| --- | --- | --- |
| Run is archived, canceled, or done; the current occurrence is otherwise outside the supported action or workflow, including spec/planning or early-draft custody | `candidate_ineligible` | Use the ordinary action appropriate to the run state, if one is available. |
| The requested pause or failure occurrence is not the current open occurrence, including an abandoned pause or a race already won by another reply or recovery | `stale_pause` or `stale_failure`, according to the requested action | Refresh and confirm the current occurrence. |
| Active or stopped repair owns the run, or the failure carries a repair handoff | `repair_recovery_required` | Use existing Resume for a stopped repair or handoff; wait for active repair. |
| A Docs gate or operation owns the workspace, or PR-stage recovery has a Docs return/publication binding | `candidate_ineligible` | Use the existing Docs or publication recovery path; do not bypass its review. |
| Recorded PR, unresolved prior push/create/confirmation, or ambiguous publication history without a proven no-write path | `publication_unproved` | Use existing publication reconciliation where its own receipt and binding qualify. Do not retry by assuming no write occurred. |
| Required candidate or review proof is missing or corrupt, including legacy unlinked records, incomplete review, or an incomplete freeze | `candidate_unproved` | Inspect the stopped step. Use guidance or ordinary recovery if supported; do not infer a new candidate. |
| Unresolved merge cleanup, active Git operation, or live/unknown workspace writer or hold | `workspace_held` | Wait for the owner to drain or use authorized workspace inspection. This action does not clear custody. |
| Retained workspace or branch cannot be inspected or is missing | `workspace_unavailable` | Inspect the retained workspace; this action does not provision it. |
| Staged, unstaged, untracked, or hidden index changes | `workspace_dirty` | Inspect the changes; the service does not discard them. |
| Submitted or clean local commit differs from the proved commit, or HEAD is detached or on a different branch | `candidate_changed` | Refresh and inspect the bound candidate. |
| A selected finding is missing, no longer eligible, or changed during admission | `feedback_changed` | Reload the findings before confirming. |
| An unresolved pause blocker remains after the requested settlements | `feedback_gate_blocked` | Return safe same-run blocking IDs. Use guidance or the relevant feedback action. |
| A required current target is now at a different commit | `target_changed` | Before admission, leave the run failed and offer ordinary Recover only under its existing rules; it may reintegrate, repair, or require review. Do not silently replace the reviewed integration. |
| An observed source ref differs from its expected pin, including an externally advanced head | `remote_head_changed` | Inspect the remote; do not adopt the new tip. |
| Provider or remote observation is unavailable, incomplete, or ambiguous; or an existing PR is seen before the run has a qualifying finalized candidate | `publication_unproved` | Refresh when evidence is available. Early external PRs have no attachment action in this slice. |
| A pinned PR is confirmed to have a different repository, identity, branch, base, head, or state, or the final publish SHA differs from the pinned head | `pr_binding_changed` | Inspect the expected and observed head. A confirmed mismatch has no in-slice attach or push fallback. |

Use `candidate_ineligible` for any other unsupported state. For a positive mismatch in both Git and provider evidence, use the Git source mismatch category when it is known first from the pin check. Do not classify an unavailable observation as a mismatch or as absence. A pre-commit refusal changes no run, finding, PR, ref, or dispatch state. After admission, record the applicable category on the executing occurrence and use the normal stop path. Do not reopen the old pause or retroactively fail the admission response.

#### Eligibility and finding decisions

| Source | Required proof and destination |
| --- | --- |
| Normal `implementation.awaiting_input` | Require the exact open pause and its adjacent closed `implementation.build`, linked by the settled journal with matching question, run, tenant, and current workspace binding. Require the host's bound starting commit or completed commit receipt; reject a prepared write. The diagnostic does not need to have passed, but the exact candidate and clean custody must be proved. Enter `implementation.integrate`. |
| Failed at normal `implementation.build` | Require durable completed convergence, final build-level review, and a host commit receipt for that same object. A partial round, old reviewed ancestor, or unknown result does not qualify. Enter `implementation.integrate`. |
| Failed at `implementation.integrate` or `implementation.verify` | Trace the adjacent chain to that completed build or an accepted pause. If integration completed, use its exact candidate and target. Otherwise use the proved input if no incomplete write or cleanup remains and the clean branch still equals it. Open new `implementation.integrate` and `implementation.verify` occurrences. |
| Failed at `pr.integrate`, `pr.verify`, `pr.finalize`, or `pr.open` | Require a current approved implementation lineage, its exact verification basis, and host evidence for any integration or completed spec-only freeze since approval. Require first-publication custody without a recorded PR or unresolved write. Re-enter `pr.integrate` then `pr.verify` and `pr.finalize`; do not reuse the previous verification or jump to `pr.open`. An external PR is eligible only in the late attachment case below. |

For recovery compare the open failed occurrence, its adjacent stopped predecessor, and the exact evidence under the mutation guard. A later failure can qualify only by following typed continuation links and checking the new stop, never by scanning for an older pass or convenient SHA. If integration already produced the candidate being recovered, a moved target returns `target_changed`: a new integration could replace the exact reviewed result with an object the operator did not select. For a proved input that has not completed integration, pin the current target at admission and allow the normal integration step to produce the result for fresh checks and review. This asymmetry is intentional and is a spec-review decision. Ordinary Recover remains the existing path when applicable, not a guaranteed way to publish a drifted candidate.

Only currently open **model reviewer** findings tied to the pause's build or its proven resumed-build chain are eligible for settlement. At the pause, all unresolved implementation feedback blocks acceptance except eligible open model warnings and informational findings with a proven severity. Eligible open model blockers require explicit settlement; unresolved deterministic findings, human feedback, addressed items, and items of unknown provenance or severity cannot be settled by this action. It never waives a test result or touches artifact, Docs, or PR feedback. Recheck the authoritative set at commit, including newly added items.

Set each selected finding to existing `wont_fix` and append the human's reason. An unselected eligible warning or informational item stays `open` with its thread unchanged. It does not block this pause exit; it remains subject to the existing implementation-review feedback gate, which may block approval on open or addressed items regardless of severity. Activity records the IDs left open at the decision as distinct from the settled IDs, without creating a second feedback state. A failed-run recovery does not settle findings.

#### Custody, fresh checks, and persistence

1. Resolve the live project, workflow, configured code host, repository, target and source refs, and retained workspace. Require a clean, idle workspace on the owned branch and a fresh remote read. Keep the existing protections for ignored files. Never infer a missing source ref from a timed-out or partial read.
2. Observe Git and provider state outside SQLite write transactions. Coordinate with the orchestrator's tenant/run mutation and workspace ownership guards so a reply, legacy recovery, repair or dispatch cannot take conflicting ownership. Compare the current occurrence, state, and decision inputs in SQLite and commit the move once. For acceptance this includes all feedback changes; for recovery it includes reopening the exact failed occurrence while enforcing the active-topic constraint. Release admission ownership before queuing the committed occurrence.
3. Store versioned host-only `exactCandidate` evidence on the decision and continuation: action, actor, timestamp, source and proof occurrence IDs, source SHA, binding, target SHA, remote-source pin, optional PR pin, and settled and left-open finding IDs. Record the failed and stopped IDs on the new recovery occurrence without rewriting earlier failures. Integration records its resulting commit and target. Carry the decision reference through checkpoint replacements and restart. Use existing step, feedback, and PR rows; no inferred backfill or changes to historical runs.
4. Recheck exact local, target, and applicable remote pins at work claim, verifier launch and result acceptance, and publication. Git, the provider, and SQLite cannot commit together; a change after admission must stop the next effect. First publication with no prior source uses the existing guarded push with a proved-absent expected old ref. No automatic switch from creation to attachment if a new external PR appears after admission. Existing receipt-backed create reconciliation is unchanged.
5. Run fresh verification at each reached placement using the normal pinned declaration and live executor authorization. Record occurrence, candidate and tested SHA, target, declaration digest, executor, and outcome. Do not reuse a pause diagnostic or a prior pass. If the declaration validly establishes no applicable checks, record `skipped` with the explicit reason and no tested SHA; continue only under existing policy. Missing or unauthorized executors, incompatible platforms for declared checks, corrupt declarations, interrupted checks, and failures are not skips. Preserve normal stop and repair handling.
6. Preserve the testing guide and remaining implementation, Docs, finalizer, and PR review. Do not expand the deterministic spec-freeze allowance. A build paused before convergence may lack the summary expected by `pr.open`; for that proved acceptance lineage only, use the existing finalizer output and exact pinned diff as the PR content fallback. Never fabricate a convergence or verification claim or use an unrelated summary. Missing pinned review or diff still stops publication.

**Stopped-repair compatibility:** Ordinary recovery with omitted mode, `resume`, or `start_over` keeps the existing service path. A stopped-repair Resume still uses the lane's human authorization, inspection and ancestry rules, exact existing PR and remote-head checks, compare-and-swap, and attempt accounting. Preserve the current conflict status and safe messages for workspace unavailability, failed inspection, PR mismatch, and stale stopped repair; a refused lane move is not success or a generic server error. Keep the existing receipt-confirmation exception and the separate last-candidate verification and pending-review behavior, including the repair evidence already recorded by the host. Neither a broader repair-error redesign nor changes to repair review authority are prerequisites.

#### Attach only a PR already at the finalized candidate

**First-slice decision:** Include read-only attachment, but only on recovery from a proved first-publication `pr.open` stop. Do not pin a PR to a pre-integration candidate and hope it will match later. Earlier entry points require a proved-absent remote source and no external PR; an already-open PR at that stage returns `publication_unproved` before starting the new action. This narrower slice deliberately does not recover PRs opened before the run finalized its candidate. Review that limitation before implementation.

At admission, require the stopped occurrence and the directly linked successful finalizer attestation for the already publishable SHA, with applicable approvals and the exact current target already integrated. For example, the guarded first-publication stop at the read-only existing-PR lookup can qualify when its typed reason and causal evidence prove no push or create was attempted in that stop and no earlier write is unresolved. The absence of a receipt by itself does not prove no write. Require the clean local branch, live remote source, and PR head to equal the attested publish SHA. Confirm the PR is open and ready with a complete, unambiguous branch lookup followed by a numbered read. Pin provider, canonical repository and PR identity, head repository, source and base branches, and full head SHA. Refuse forks, wrong base, drafts, closed or merged PRs, other-run associations, and ambiguous or incomplete evidence. A manually advanced head is a refusal even if it descends from the candidate.

The expected successful case adds no commit: the current target is already included, no Docs operation is pending, and any required spec freeze is already complete. Run `pr.integrate`, `pr.verify`, and `pr.finalize` again anyway. On attachment, integration must retain the pinned object, fresh verification must name that object, and finalization must attest it as the publish SHA. If a step would need a different object, stop at the earliest reliable check rather than attempting a push or modifying the PR. For drift found at `pr.open`, record `pr_binding_changed` with safe expected and observed identity fields where proved, or `target_changed`/`remote_head_changed` when a Git pin is the failed comparison. Re-read the pinned PR by number immediately before the guarded commit; reuse the same live policy and provenance checks as normal publication.

A transient incomplete read can be retried only by a fresh exact decision that proves the same finalized object and pins, follows the new stopped occurrence's link, and reruns verification. For a confirmed differing head or a newly required commit, this slice has no forward attachment path: leave the run failed and the remote unchanged; tell the operator not to retry ordinary Recover as a way to attach the mismatch. Receipt-backed reconciliation still applies to its own eligible runs. Externally advanced branches remain for the independently scoped fast-forward adoption work where eligible; that work is not assumed available, nor does it solve a PR that is behind the newly required publish object. Do not direct an operator to rewrite a branch or edit the database.

Commit the PR association, verified-head marker, versioned `exact_pr_attachment` evidence, and a single `pr.human_review` occurrence together in a guarded SQLite transaction. Serialize checking canonical PR ownership in the tenant with the insert. Record decision, verifier and finalizer occurrence IDs, binding, and observed head. Attachment evidence is not a `publication_push_receipt` and cannot authorize replay of a push. Emit the usual PR event after commit and use the ordinary exact-head CI and review rules. The read-only path shares the first slice's custody checks and does not need independent rollout settings; reliable numbered reads and the atomic association are required. If either is unavailable, defer attachment at spec review rather than weakening the guard.

#### Testing, observability, and review decisions

Use migrated temporary SQLite, two connections for races, a controlled clock and explicit barriers, neutral bare Git remotes and worktrees, and scripted host and verification seams. Drive these success cases independently through real service ingress and persisted normal publication, then observe the PR at the normal gate:

1. Accept a build pause on an unpublished branch, execute fresh verification and remaining approvals, and push and create normally without another build turn. Cover a missing cumulative summary.
2. Reopen an implementation verification failure on an exact integrated candidate with an unchanged target, then pass fresh checks, complete remaining approvals, and push and create normally.
3. Reopen a PR-stage technical stop before remote effects on an unpublished branch, create a new `pr.verify` result, run `pr.finalize` again, and only then push and create.
4. Reopen a read-only `pr.open` stop where the remote ready PR already points to the exact finalized object. Use a target already included in that object, no pending Docs, and a completed freeze where applicable. Prove integration and finalization add no commit, verification is fresh on that precise SHA, and one PR gate opens with zero push or create calls.

Negative fixtures assert typed outcomes and the absence of unauthorized writes, transitions, and duplicate dispatch. Include changed targets before and after integration, dirty or held workspaces, stale IDs, legacy records, concurrent recovery, changed remote heads, an early external PR, and a late attachment whose final head or PR binding changes. Check that omitted-mode recovery is unchanged unless `candidateRecovery` is supplied. Do not touch production settings, archives, existing run histories, or an admin database route.

Log safe decision, refusal, drift, and attachment categories with occurrence IDs. Activity survives reload and distinguishes input, tested, and published commits. Keep credentials, raw provider or Git output, private paths, and feedback text out of refusal logs. Use existing events as refetch hints; no new polling service.

**For spec review:** Confirm the authority to accept a commit for verification when model review was interrupted, the limited finding decisions and unchanged later approval gate, and refusing target drift once an integrated object has been selected. Confirm that attachment is limited to late, no-new-commit first publication, with no in-slice continuation after a confirmed mismatch; defer it rather than attach earlier or move an external ref if this does not meet the desired scope. Keep early drafts, repair custody, and PR-stage Docs custody on existing paths. Plain Approve, blanket finding dismissal, forward `set-step`, direct resume at `pr.open`, verification reuse, and ref changes to make an external PR fit would change approval authority, bypass a check, or broaden scope.

## Task list

*(Added by task decomposition stage)*

This is planning output for spec review, not authorization to implement.

- [ ] **Story: Admit an exact human decision**
  - [ ] **Task: Define the exact-candidate contracts**
    - **Description**: Add request variants, occurrence evidence, finding projections, and typed failures to the API, OpenAPI, and SDK.
    - **Acceptance criteria**:
      - [ ] Existing requests still validate. Missing pins, abbreviated SHAs, duplicate finding IDs, blank reasons, and `candidateRecovery` with either omitted mode or `start_over` fail validation.
      - [ ] Protected ingress enforces human and tenant policy; the refusal mapping, including unsupported states, round-trips through the SDK without parsing prose.
    - **Dependencies**: None
  - [ ] **Task: Prove workspace and remote custody**
    - **Description**: Resolve candidate, target, remote, and workspace observations for admission and subsequent dispatch guards.
    - **Acceptance criteria**:
      - [ ] Neutral Git fixtures distinguish a completed commit from intent, exact identity from same-tree or ancestry, and absence from read failure. Dirty, held, wrong-branch, live-writer, and moved-ref cases return the specified category without changing files or refs.
      - [ ] An integrated candidate with a moved target returns `target_changed`; a proved not-yet-integrated source can integrate with the pinned live target through normal gates.
    - **Dependencies**: Task: Define the exact-candidate contracts
  - [ ] **Task: Commit the decision and findings together**
    - **Description**: Compare the exact source occurrence and authoritative feedback set, settle selected findings, and open the normal continuation in SQLite.
    - **Acceptance criteria**:
      - [ ] Racing guidance, acceptance, and recovery across SQLite connections permits one move and one dispatch. Stale IDs, changed feedback, and active-topic conflicts leave no partial decision.
      - [ ] Selected findings receive human-attributed `wont_fix` entries; unchecked warnings remain open and subject to later review; non-waivable blockers refuse the action.
      - [ ] Legacy rows without proof fail closed for the new actions; guidance, ordinary Resume, stopped-repair refusals, and receipt confirmation remain compatible.
    - **Dependencies**: Task: Prove workspace and remote custody
- [ ] **Story: Verify and publish through the normal flow**
  - [ ] **Task: Carry the decision through fresh verification**
    - **Description**: Preserve proof through integration, verifier dispatch, restart, and all remaining review steps.
    - **Acceptance criteria**:
      - [ ] No historical pass or diagnostic satisfies the new check; failed, blocked, passed, and explicit no-applicable-check outcomes remain distinct. A pin change stops before the next effect.
      - [ ] Separate pause-acceptance and failed-implementation recovery fixtures reach normal push, create, PR review and subsequent observation without another build turn. The pause fixture covers the pinned summary fallback.
      - [ ] A PR-stage technical recovery proves a fresh `pr.verify` and a new finalizer result precede normal push and create.
    - **Dependencies**: Task: Commit the decision and findings together
  - [ ] **Task: Attach a PR at the unchanged finalized head**
    - **Description**: Bind the eligible late PR, repeat verification and finalization, and commit attachment evidence and the ordinary PR gate.
    - **Acceptance criteria**:
      - [ ] A no-new-commit recovery from a read-only first-publication stop attaches the exact ready PR after fresh checks and finalization, with no push or create. An injected transaction failure or restart cannot leave a partial association or duplicate gate.
      - [ ] Early external PRs, missing custody, wrong or ambiguous binding, manually advanced heads, and a changed publish SHA produce the specified refusal or Activity stop. None switches to push, rebinds to a different PR, or claims a host push receipt.
    - **Dependencies**: Task: Carry the decision through fresh verification
- [ ] **Story: Explain decisions in run detail**
  - [ ] **Task: Wire confirmations and durable outcomes**
    - **Description**: Add the two run-detail actions, inline refusal recovery, and Activity summaries. Update the agent code map during implementation and propose the human-owned contract updates for review.
    - **Acceptance criteria**:
      - [ ] Confirmations show the full commit, required and optional findings, and blockers the action cannot waive. Guidance is unchanged. A stale reply cannot resubmit a decision to a newer occurrence.
      - [ ] Reload shows actor and occurrence, accepted versus left-open findings, pass versus skip, and attachment or a typed stop with the supported next action. No private workspace or provider data appears in refusal output.
    - **Dependencies**: Task: Attach a PR at the unchanged finalized head
