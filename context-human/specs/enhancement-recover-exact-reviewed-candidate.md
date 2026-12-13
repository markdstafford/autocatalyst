---
created: 2026-12-13
last_updated: 2026-12-13
status: approved
issue: 250
specced_by: autocatalyst
---
# Enhancement: Recover an exact reviewed candidate through the normal flow

## Parent feature

[Recover a failed run from the stopped step](feature-recover-failed-run.md) defines how operators reopen a run without replacing its history. [Merge the target branch and verify before human review](feature-merge-the-target-branch-and-verify-before-human-review.md) defines the integration and verification steps this enhancement reuses. The existing [review](../concepts/review.md), [PR integration and CI repair](feature-pr-integration-and-ci-repair.md), and [build-pause evidence](enhancement-builder-loopback-and-pause-verification.md) contracts still apply.

## What

At a normal build pause, a human operator can accept the exact independently reviewed commit, explicitly settle eligible findings, and continue through integration and fresh verification without another build cycle. On an eligible failed run, the operator can resume the exact commit retained by the stopped occurrence. At late publication, that commit may be the reviewed implementation or its host-verified spec-only freeze child from **successful finalization**. The run freshly verifies the retained head and can attach an already-open PR only at that exact eligible head. A freeze that stopped finalization remains on ordinary Recover, even if its commit was written.

## Why

Retrying a build can change a candidate the run has already reviewed. Publishing it separately leaves the run unable to follow its PR through CI, review, and merge. Operators need to continue the reviewed work without mistaking a diagnostic check, a review of older code, or an external push for approval. A completed shipped-spec update should not strand the work when the host can prove what changed and that finalization succeeded.

## User stories

- A human operator can accept an exact independently reviewed candidate at a build pause and record why each selected finding will not be fixed in this run.
- A human operator can resume an eligible failed run and see which commit was independently build-reviewed and which retained head was freshly verified.
- A human operator can see why missing review proof, a freeze that stopped finalization, or changed custody prevents exact recovery and which ordinary action still applies.
- A human operator can attach an open PR at the exact eligible finalized head, including one with the ordinary shipped-spec freeze, and follow it through normal review and CI.

## Design changes

*(Added by design specs stage — frame as delta on the parent feature's design spec)*

```mermaid
flowchart TD
  A[Open run detail] --> B{Run state}
  B -->|Build pause| C{Human decision}
  C -->|Send guidance| D[Existing build continuation]
  C -->|Accept reviewed candidate| E[Confirm commit and findings]
  B -->|Eligible failure| F[Confirm retained head and review proof]
  E --> G{Proof and current custody match?}
  F --> G
  G -->|No| H[Explain refusal and available ordinary action]
  G -->|Yes| I[Normal integration and fresh verification]
  I -->|Blocked or failed| J[Normal stop or repair]
  I -->|Passed or explicitly no applicable checks| K[Remaining reviews and finalization]
  K -->|Remote still absent| M[Normal push and PR creation]
  K -->|Eligible pinned PR still matches| N[Attach without a push]
  K -->|Changed or unproved| O[Stop without publishing]
  M --> P[Normal PR review and CI observation]
  N --> P
```

- **Build pause:** Keep the question, diagnostics, and **Send guidance** unchanged. Show **Accept reviewed candidate and verify** only when saved evidence proves a completed independent build review of the exact commit. Show its full SHA, branch, review reference, eligible findings, and blockers that cannot be settled here. Preselect nothing; require a reason for each selection. Unchecked eligible warnings and informational findings remain open for implementation review. If review was interrupted or cannot be tied to the commit, explain why and leave guidance available.
- **Failed run:** Keep **Recover** unchanged. When proof supports **Resume through verification**, show the stopped step, **Build-reviewed commit**, and **Retained head to verify** with full SHAs. If the SHAs differ, explain that the host proved the shipped-spec update and that checks will run on the retained head. Do not offer a choice of SHA or destination. For a freeze-failure stop, explain that finalization did not complete and direct the operator to ordinary Recover in Resume mode, where available. Do not offer exact recovery for that stop.
- **Submitting and refusal:** Disable competing controls in the same panel while submitting. Show inline status or refusal and refresh the run and steps. Keep unsent text for the same occurrence; require a new confirmation when it changes. Never automatically resubmit or fall back to ordinary Recover. A saved offer does not guarantee that live Git or provider state still matches.
- **Activity and PR:** Show the actor, source occurrence, build-reviewed SHA, retained SHA, any verified freeze link, and the fresh check outcome. Distinguish findings **Accepted without a fix** from **Left open**, and **Passed** from **Not run — no applicable checks** and **Unavailable**. Show **Attached existing pull request** only after attachment commits; keep ordinary PR, CI, and review controls.

## Technical changes

### Affected files

*(Populated during tech specs stage — list files that will change and why)*

- `packages/core/src/convergence-engine.ts`, `convergence-checkpoint.ts`, `build-pause-verification.ts`, and `implementation-summary.ts` — bind completed independent review and the normal summary to the host-proven implementation object, separately from pause diagnostics.
- `packages/core/src/control-plane-service.ts`, `routes.ts`, `orchestrator.ts`, `run-workflows.ts`, `run-recovery.ts`, and `run-verification.ts` — authorize decisions, select a retained head from stopped-occurrence evidence, and carry proof through normal steps.
- `packages/core/src/spec-freeze.ts`, `pr-publication.ts`, `pr-open-handler.ts`, and `apps/control-plane/src/publication-git.ts` — retain the verified freeze relation on successful finalization, recheck it on replay, and distinguish attachment from push receipt reconciliation. Do not change the freeze-failure checkpoint contract.
- `packages/core/src/domain-repositories.ts` and `packages/persistence/src/domain-repositories.ts` — atomically commit decisions, finding settlements, and PR association in existing lifecycle storage.
- `packages/api-contract/src/run-replies.ts`, `run-recovery.ts`, `run-step.ts`, `openapi.ts`, and `packages/sdk/src/client.ts` — extend requests, typed refusals, and step projections.
- `apps/web/src/runs/run-detail-pane.tsx`, `use-run-detail.ts`, and `use-run-actions.ts` — show both object IDs and action outcomes in run detail.

### Changes

*(Added by tech specs stage — frame as delta on the parent feature's tech spec)*

#### Baseline and proof model

Guidance at `implementation.awaiting_input` resumes build; `set-step` is backward-only. The host commits before the read-only build reviewer runs. A reviewer question can persist a pause commit without completing the round. Ordinary recovery selects from the stopped occurrence, with separate paths for repair, Docs, drafts, and publication receipt confirmation. Guarded `pr.open` already reconciles provider-side creation backed by a host push receipt. Normal finalization can produce one deterministic spec-only commit; on successful advance its publication attestation distinguishes `reviewedSha` from `publishSha`.

A freeze error is different from a successful finalization followed by a publication stop. For example, a freeze commit can succeed and the artifact cache-status update can fail. The `SpecFreezeError` path records `spec_freeze_failed` and, if the host verified the committed output, `publication_freeze_recovery.frozenSourceSha`. It does not write the successful publication attestation. This enhancement does not add one to the failure path or promote the hint into one.

Add a versioned host-owned review record to the normal build checkpoint. Bind the run, tenant, build occurrence and round, exact implementation SHA, host commit receipt or bound starting-commit proof, independent read-only reviewer attempt, validated terminal verdict, and finding IDs. Independence means a separate reviewer role and attempt under existing routing rules, not a second configured model. Pin the review input, check ownership at settlement, and save proof only after validation, finding persistence, and custody checks. Preserve it through pause settlement, normal completion, and restart. A completed review can have open findings.

Use only the applicable completed review in the stopped candidate's causal lineage. An interrupted or superseded review, even on the same SHA, does not qualify. A session ID, prepared write, ancestor, same-tree object, diagnostic, or human acceptance cannot substitute. Build the normal cumulative summary from the recorded reviewed rounds, including reviewed escalation, without relabeling the outcome or inventing validation. Require the linked summary at admission. Do not add a missing-summary publication fallback or backfill inferred proof into old rows.

There are two admissible proof shapes:

- **Direct:** The selected retained head is the exact independently build-reviewed object, with its linked summary.
- **Spec freeze:** The selected head is `F`, the `publishSha` from a **successful** finalization's host-verified attestation with `reviewedSha = R`. The independent build review and summary cover `R`; the host proves `F` is its direct deterministic shipped-spec child. This admits late publication recovery and subsequent retries of that admitted replay only. It does not claim that the build reviewer reviewed `F`. No freeze-failure hint or other derived head qualifies.

#### API and typed refusal

| Operation | Request or projection delta | Success |
| --- | --- | --- |
| `POST /v1/runs/:id/replies` | Strict `kind: accept_candidate`, `pauseStepId`, full `candidateSha`, and `acceptedFindings: [{ feedbackId, reason }]`. The list may be empty; IDs are unique and reasons nonblank after trimming and within existing limits. | `200`, existing reply envelope with `advance`, target `implementation`, and pause kind `convergence_escalation`; no next-build promise. |
| `POST /v1/runs/:id/recover` | Optional strict `candidateRecovery: { failedStepId, candidateSha }` only with explicit `mode: resume`. The ID is the open terminal `failed` occurrence. The SHA echoes the server-selected retained head, not the reviewed parent when a freeze applies. No caller-selected destination or binding. | `200`, existing recovery envelope with `mode: resume`; admission only. |
| `GET /v1/runs/:id/steps` | Optional `candidateAction` on the current occurrence with action kind, branch, `candidateSha`, `buildReviewedSha`, build-review occurrence and round, and proof kind `direct` or `spec_freeze`. For acceptance include `eligibleFindingIds`, `requiredFindingIds`, and `nonWaivableBlockingFindingIds`. Expose a safe reason separately where proof does not support an offer. | Existing step-list envelope and Activity, without private checkpoint fields. |

Use existing policy actions and require a human principal for both mutations. Preserve authentication, tenant scope, and not-found handling. Return `400 validation_error` for malformed input, including `candidateRecovery` with omitted mode or `start_over`. A well-formed refusal uses `409` with `error.code: conflict` and typed `error.details.code`; retain the separate active-topic conflict and sanitized unexpected-error envelopes. Publish the details union in OpenAPI and the SDK. Check scope and occurrence before host I/O and recheck at commit. Apply the first known matching condition below.

| Condition | Detail code | Operator action |
| --- | --- | --- |
| Archived, canceled, or done | `candidate_ineligible` | Use the ordinary action for that state, if available. |
| Requested pause or failed occurrence is no longer open | `stale_pause` or `stale_failure` | Refresh and select the current occurrence. |
| Active or stopped repair, or a repair handoff | `repair_recovery_required` | Wait for active repair or use existing Resume for the stopped repair or handoff. |
| Early-draft custody, Docs workspace ownership, or a PR-stage Docs return/publication binding | `candidate_ineligible` | Use the existing draft, Docs, or publication path. |
| Recorded PR, unresolved push/create/confirmation, or ambiguous first-publication write history | `publication_unproved` | Use receipt-backed reconciliation only where its own contract applies. |
| Missing, stale, or interrupted review, missing summary, incomplete write evidence, invalid freeze proof, or `pr.finalize` stopped by `spec_freeze_failed` | `candidate_unproved` | Use guidance or ordinary Recover where offered. For a freeze failure, use ordinary Resume without `candidateRecovery`; the existing recovery path can consume a proved `frozenSourceSha` hint under its own rules. Exact recovery never treats that hint as successful finalization. |
| Unresolved merge cleanup, active Git operation, or live/unknown writer or hold | `workspace_held` | Wait or use authorized inspection; no automatic release. |
| Retained workspace or branch unavailable | `workspace_unavailable` | Inspect it; the new action does not recreate it. |
| Staged, unstaged, untracked, or hidden index changes | `workspace_dirty` | Inspect changes; the service does not discard them. |
| Submitted SHA or clean local HEAD differs from the otherwise proved retained head, or HEAD is detached or on the wrong branch | `candidate_changed` | Refresh and inspect the bound object. An unexplained tip is drift, not a candidate. |
| A selected finding is missing, changed, or ineligible | `feedback_changed` | Reload findings. |
| An implementation pause blocker remains | `feedback_gate_blocked` | Show safe same-run blocking IDs; use guidance or existing feedback actions. |
| Current target differs from the required integrated target | `target_changed` | Use ordinary Recover where appropriate; it may reintegrate or require review. |
| Source ref differs from its expected pin, including an externally advanced head | `remote_head_changed` | Inspect the remote; do not adopt the new tip. |
| Incomplete, ambiguous, or unavailable observations, or an external PR before the eligible late stop | `publication_unproved` | Refresh when evidence is available. Early attachment is out of scope. |
| Pinned PR identity, repository, branch, base, state, or head differs, or the fresh publish SHA differs from the pin | `pr_binding_changed` | Inspect the binding; no attachment or push fallback for a confirmed mismatch. |
| Other unsupported state or workflow | `candidate_ineligible` | Use an ordinary action where supported. |

A pre-commit refusal changes no run, finding, PR, ref, or dispatch state. If proof is lost after admission, record the typed category on the executing occurrence and stop before the next effect. Do not reopen the earlier pause or retroactively fail admission. Unavailable observations are not proof of absence or drift.

#### Select the retained head from the stopped occurrence

Resolve the object from host records before comparing the caller's SHA or checking HEAD. In each eligible case require the clean retained workspace on the owned branch at the **selected** SHA. Check the open pause or failure occurrence and its adjacent causal source; on repeat failures follow explicit continuation links. Never reset to an older reviewed object or choose a new candidate from the branch tip.

| Source | Selected object and evidence | New entry |
| --- | --- | --- |
| Normal `implementation.awaiting_input` | Exact object in the settled pause journal linked to the adjacent closed normal build, with matching question, binding, and direct review proof. | `implementation.integrate` |
| Failed normal `implementation.build` | The host-proven object whose independent review and summary durably completed before the stop. | `implementation.integrate` |
| Failed `implementation.integrate` | Recorded reviewed input if integration has not completed and no write or cleanup remains unresolved; otherwise the exact completed integration output. Require direct proof on the selected object. | `implementation.integrate` |
| Failed `implementation.verify` | Exact result in the linked successful implementation integration receipt, even if the verifier never launched. Require direct proof. | `implementation.integrate` |
| Failed `pr.integrate` | Recorded approved input if integration has not completed and no write or cleanup remains unresolved; otherwise the completed integration result. Require direct proof, except on a repeat stop of an already-admitted frozen replay with the same original attestation, head, and target. | `pr.integrate` |
| Failed `pr.verify` | Linked PR integration result, not an earlier approval SHA or tested SHA. Require direct proof, or the preserved original freeze proof for an admitted frozen replay. | `pr.integrate` |
| Failed `pr.finalize` | For a technical stop with no new commit, select the linked `pr.verify` candidate, with direct proof or the original proof of an already-admitted frozen replay. **A `spec_freeze_failed` stop always refuses exact recovery in this slice**, including when a verified freeze commit was written before the cache update failed. `publication_freeze_recovery.frozenSourceSha` remains an ordinary Recover hint only. Do not borrow a different attempt's attestation, fall back to the pre-freeze SHA, or add a successful attestation on the failure path. | `pr.integrate` only for the eligible no-new-commit stop; no exact continuation for a freeze failure. |
| Failed `pr.open` | Select `publishSha` from the directly linked successful finalizer attestation. If it differs from `reviewedSha`, require the original verified freeze pair. If the immediate attestation is an idempotent replay, follow its explicit link to that original pair. | `pr.integrate` |

PR-stage entries require current approved implementation lineage, the applicable integration and verification chain, and first-publication custody without a recorded PR or unresolved effect. An external PR is eligible only in the late case below. Every PR-stage entry revisits `pr.verify` and `pr.finalize` before `pr.open`; every implementation-stage entry reruns `implementation.verify`. When already integrated, require the live target to equal the recorded target. When a proved input has not yet integrated, pin the live target and run ordinary integration. A new code object follows normal downstream checks and reviews but does not inherit independent build-review proof for later exact recovery.

At a pause, settle only currently open model reviewer findings from the selected reviewed build or its proved resumed-build chain. Eligible blockers need express settlement. Unresolved deterministic findings, human feedback, addressed items, and unknown provenance or severity cannot be waived. Recheck the whole relevant set at commit, including new blockers. Move selected findings to `wont_fix` and append the human's reason. Unchecked eligible warnings and informational findings remain open under ordinary feedback rules. Record left-open IDs separately. Failed-run recovery settles no findings.

#### Prove and replay the deterministic freeze

1. **Bind the original proof.** Follow the stopped occurrence's causal references to the completed successful publication attestation containing `reviewedSha = R`, `publishSha = F`, the review occurrence, and verification occurrence under the same run, repository, branch, and target. Validate the original independent finalizer result and verification evidence on `R`. Require the independent build-review record and summary for `R`. Do not scan backward for a convenient attestation. The new freeze descriptor is saved alongside the attestation on successful advance only; a freeze failure never creates or upgrades this proof.
2. **Recheck the existing host rule.** Retain the canonical spec artifact path and trusted render inputs with the successful attestation. Reconstruct expected bytes from the spec at `R` using the deterministic freeze renderer and original host freeze date. Do not derive expected bytes from the caller, PR, or child. Invoke `PublicationGitPort.verifyFreeze` against the retained workspace and exact `F`. Require sole parent `R`, only the bound spec path changed, unchanged regular-file mode, and exact rendered contents preserving the body and all metadata except the ordinary shipped status and update date. Commit messages, cached artifact status, an unchanged code tree, and `frozenSourceSha` alone are not sufficient. Older successful rows qualify only if their durable evidence supports the same proof without guessing or backfill.
3. **Keep `F` in place.** Re-enter `pr.integrate` on `F` under normal custody. Verify the live pinned target is already included, without merging, rewinding, or producing a new commit. Run a new `pr.verify` occurrence on `F`; explicitly bypass historical pass reuse, including the normal before-freeze reuse path. Recheck the freeze relation at work claim and before publication effects.
4. **Attest the replay.** Run the normal independent read-only finalizer on freshly verified `F`. Require idempotent freeze behavior on the already-shipped spec; stop rather than permitting a second freeze commit. The new standard publication attestation records `reviewedSha = F` and `publishSha = F`, new finalizer and verification occurrences for `F`, and the same repository, branch, and target. Retain an explicit link to the original `R → F` attestation and descriptor. The normal publication guard checks the fresh verifier against the fresh finalizer input without mislabeling the original build review as a review of `F`. Neither a fresh check nor a new finalizer result can substitute for missing original proof at admission.

When attaching without a freeze, use the one directly reviewed object throughout replay. When creating normally from a qualifying pre-freeze stop, the ordinary host may still make the deterministic spec-only freeze under the existing rule after fresh verification and finalization. That allowance is not authority to modify the head of an existing PR.

#### Custody, verification, and persistence

- Resolve the live project, workflow, repository, refs, and retained workspace. Require clean idle custody and complete remote observations. Keep existing ignored-file protections. Do not clear holds, recreate the workspace, reset HEAD, or change settings. Use per-run mutation and workspace ownership guards; perform Git and provider reads outside SQLite write transactions.
- Compare run state, open occurrence, proof, and decision inputs in a storage-level compare-and-swap. Commit acceptance and finding changes together, or reopen the expected failed occurrence with one continuation. Keep the active-topic constraint. Queue only committed work and claim it through normal occurrence guards. The human action authorizes no ref effect directly; normal integration and guarded publication perform their own checks.
- Persist versioned host-only `exactCandidate` evidence: action, actor, timestamp, source and proof occurrences, selected SHA, build-reviewed SHA and review reference, optional original freeze link, binding, target and remote pins, optional PR pin, and finding decisions. Store both failed and stopped IDs without rewriting earlier records. Carry proof references through checkpoint replacement and restart. Recheck pins on claim, verifier launch and settlement, and publication. Normal creation retains the expected-old-ref guard, including proved source absence; an external PR appearing after a no-PR admission cannot turn creation into attachment.
- Run fresh checks at every reached placement under the normal pinned declaration and live authorization. Record the occurrence, candidate and tested SHA, target, declaration digest, executor, and outcome. Record `skipped` with reason and no tested SHA when policy establishes no applicable checks. Missing or unauthorized executor, incompatible declared platform, interruption, and failure are not skips or passes. Keep the testing guide, implementation and applicable Docs approvals, independent finalization, ordinary repair handling, and PR review.

**Compatibility:** Omitted mode, ordinary `resume`, and `start_over` retain their current paths. In particular, ordinary Resume keeps the `publication_freeze_recovery` checkpoint and its `frozenSourceSha` handling: when that hint and existing custody checks qualify, the ordinary plan re-enters `pr.integrate` with the retained source. No new promise of successful publication and no automatic fallback from an exact request. Stopped-repair Resume retains human authorization, inspection and ancestry rules, exact PR and remote pins, compare-and-swap, and attempt accounting. Preserve the existing conflict status and safe messages for unavailable workspace, failed inspection, changed PR binding, and a changed stopped attempt. Preserve receipt confirmation, last-candidate verification, and review-required behavior with existing recorded repair evidence. Do not make a broader repair redesign a prerequisite.

#### Late exact-head PR attachment

Include read-only attachment only after a proved first-publication `pr.open` stop, such as a guarded read-only existing-PR lookup whose durable causal evidence shows no push or create occurred and no earlier effect remains unresolved. A missing receipt is not proof. Already-managed PRs, drafts, and ambiguous prior writes stay on existing paths. A failed `pr.finalize` is not an attachment entry point.

The selected `publishSha`, retained clean HEAD, live remote source, and ready PR head must all agree, whether direct or frozen. Verify the current target. Require unambiguous GitHub branch lookup followed by a numbered read proving canonical repository and PR identity, head repository, source and base branches, open non-draft state, and full head SHA. Pin that binding. Refuse forks, other-run ownership, ambiguous evidence, and manually advanced heads, even fast-forwards; independently scoped fast-forward adoption remains separate.

Replay integration without changing the retained object, verify it afresh, and run idempotent finalization. `pr.open` requires the new verifier and finalizer occurrences on that exact head and the original freeze link when applicable. Immediately before association re-read the numbered PR and Git pins and check live policy. Stop if a new integration or freeze commit is needed. This path never commits, pushes, creates, or moves the external PR. A transient unavailable observation requires a new exact decision on the same pins; a confirmed mismatch has no in-slice attachment fallback.

In one guarded SQLite transaction, commit the PR association, normal published-head marker, versioned `exact_pr_attachment` evidence, and one `pr.human_review` occurrence. Compare the open publication occurrence and absence of conflicting canonical PR ownership in the tenant. Record both SHAs when they differ, original freeze proof, decision and build-review references, fresh verification and finalization references, and the observed binding. The published-head marker tells CI and review which head to follow; it is not proof of a host push. Attachment never writes a `publication_push_receipt`, sets a host-push flag, or satisfies receipt-only reconciliation. Emit the usual PR event after commit. Attachment shares the first slice's custody guard without a rollout setting; defer it if reliable numbered reads or atomic association cannot be supplied.

#### Testing, observability, and decisions for review

Use migrated temporary SQLite, two connections, a controlled clock, explicit race barriers, neutral local bare Git remotes and worktrees, and scripted review, verifier, and GitHub ports. Drive separate success cases through real ingress and persisted occurrences:

1. Accept a reviewed pause with eligible findings, run fresh checks and remaining approvals, and push and create normally without another build turn.
2. Reopen failed implementation verification on an unchanged independently reviewed integration result and proceed through ordinary publication.
3. Reopen a no-freeze PR-stage technical stop, revisit `pr.verify` and `pr.finalize`, and push and create normally. Also replay a proved frozen **`pr.open`** stop after successful finalization with no existing remote branch; verify the retained freeze head and publish via the normal guard.
4. Attach an exact, ready PR in the no-freeze case with no new commit, push, or create.
5. Run a neutral enhancement through normal independent build review on `R`, verification, finalization, and the real deterministic freeze to `F`. Stop at a read-only `pr.open` lookup with a ready PR already at `F`. Replay without resetting to `R`. Assert fresh verification on `F`, a new `F → F` attestation linked to the original `R → F`, both SHAs visible, and exactly one normal PR gate with no new commit, push, create, or push receipt.

Add a separate **negative freeze-failure regression**: let the real freeze commit succeed and inject failure in the artifact cache-status update. Assert the `pr.finalize` stop records `spec_freeze_failed` and the existing `publication_freeze_recovery.frozenSourceSha` hint, with no successful finalizer attestation or upgraded descriptor on that failure. Exact recovery returns `409 conflict` with `candidate_unproved`, points to ordinary Resume, and leaves HEAD, the checkpoint, the failure occurrence, and dispatch unchanged. On the same fixture, separately invoke ordinary Resume without `candidateRecovery`; assert its existing planner still carries the retained frozen source into `pr.integrate` when custody qualifies. Also refuse incomplete freeze failures without a hint. Do not use either failure fixture as a frozen exact-recovery success case.

Use table-driven PR-step selectors. Refuse forged spec paths or bytes, unexpected frontmatter or body changes, extra paths or mode changes, a second child or merge, and a code descendant with review only on its parent. Cover changed target or remote before and after admission, an external fast-forward before association, interrupted review on the selected implementation SHA, legacy evidence, stale IDs, dirty or held workspaces, and findings changed during admission. Assert typed refusals and no unauthorized writes. Race acceptance against guidance and exact recovery against ordinary Recover. Assert one compare-and-swap winner and one continuation claim, no partial settlements, and no duplicate effect after restart. Test attachment rollback and restart. Do not use production settings, archives, existing histories, or an admin database path.

Log safe codes, occurrence IDs, and reviewed and retained SHAs. Activity distinguishes independent build review, tested object, fresh finalizer, and published head. Keep credentials, raw Git/provider output, private paths, and finding text out of refusal logs.

**Coverage decision for spec review:** Retain the deterministic freeze exception only after successful finalization. A freeze that committed but failed before finalization advanced is deliberately **not** a new exact-recovery case; ordinary freeze recovery stays available under its existing rules. Adding full attestation persistence to the failure path would widen this slice and is deferred. A substantive merge without its own build review, a moved target or remote, and unproved old evidence can also put an otherwise good branch outside this action. Ordinary Recover may repeat work or require review; it is not a promise to reach the PR without another build. Confirm per-finding settlement, unchanged later gates, and attachment limited to an already-finalized exact head with no new commit or remote write. Human substitution for independent review, direct `pr.open` resume, verification reuse, synthetic push receipts, and ref rewrites remain out of scope.

## Task list

*(Added by task decomposition stage)*

This is planning output for spec review, not authorization to implement.

- [ ] **Story: Admit a reviewed candidate with exact custody**
  - [ ] **Task: Record completed build-review proof**
    - **Description**: Bind the validated independent reviewer result and normal summary to the host-pinned implementation object and round, including reviewed escalation.
    - **Acceptance criteria**:
      - [ ] Completed review with findings records exact proof without relabeling escalation as convergence.
      - [ ] Interrupted or superseded review, same-tree substitution, and legacy rows without proof cannot authorize either action. No missing-summary fallback is added.
    - **Dependencies**: None
  - [ ] **Task: Preserve the successful freeze attestation**
    - **Description**: Retain the host freeze descriptor on successful finalizer advance and reproduce the expected contents for `PublicationGitPort.verifyFreeze` when proving the retained child.
    - **Acceptance criteria**:
      - [ ] A normal enhancement proves `R → F` with linked original review and verification occurrences and direct independent build review on `R`.
      - [ ] Forged or extra changes and non-direct ancestry fail closed. The failure checkpoint remains unchanged and never acquires a success attestation or descriptor.
    - **Dependencies**: Task: Record completed build-review proof
  - [ ] **Task: Resolve stopped objects and commit one decision**
    - **Description**: Wire per-step SHA selection, human-only requests, typed refusals, and guarded SQLite decisions under existing feedback and dispatch rules.
    - **Acceptance criteria**:
      - [ ] PR-stage fixtures distinguish approved input, integrated result, and successfully attested head. Wrong HEAD, dirty or held custody, moved pins, stale occurrences, and malformed modes return the specified outcomes.
      - [ ] A completed freeze commit followed by cache-status failure returns `candidate_unproved` for exact recovery, with no state or ref changes. Ordinary Resume without `candidateRecovery` still uses the existing frozen-source hint. Guidance and stopped-repair behavior are unchanged.
      - [ ] Races and restart prove one admitted continuation and no partial finding settlements.
    - **Dependencies**: Task: Preserve the successful freeze attestation
- [ ] **Story: Verify and publish through ordinary gates**
  - [ ] **Task: Verify the retained head and finalize idempotently**
    - **Description**: Carry exact proof through integration and fresh checks. Replay from a successfully finalized frozen head in place and link the fresh attestation to the original proof.
    - **Acceptance criteria**:
      - [ ] Pause, failed implementation, and PR-stage success fixtures publish normally. The frozen case starts after successful finalization, checks `F`, adds no new commit on replay, and does not reuse verification on `R`.
      - [ ] Pass, explicit skip, blocked, and failed remain distinct. Target or remote drift stops before the next effect; substantive code changes do not inherit review proof.
    - **Dependencies**: Task: Resolve stopped objects and commit one decision
  - [ ] **Task: Attach the exact retained PR head**
    - **Description**: Pin the late ready GitHub PR and atomically commit its association, published-head marker, and PR review after fresh checks.
    - **Acceptance criteria**:
      - [ ] Direct and normal enhancement freeze fixtures attach the exact PR without a commit, push, create, or push receipt on replay. Rollback and restart expose no partial association or duplicate gate.
      - [ ] Early PRs, forks, changed target or head, and manually advanced branches stop without modifying the PR or refs.
    - **Dependencies**: Task: Verify the retained head and finalize idempotently
- [ ] **Story: Explain exact recovery and its limits**
  - [ ] **Task: Wire confirmations and durable Activity**
    - **Description**: Show reviewed and retained SHAs, proof kind, finding choices, fresh checks, and typed outcomes. Update the agent code map during implementation and propose human-owned contract changes for review.
    - **Acceptance criteria**:
      - [ ] Frozen recovery shows `R` as build-reviewed and `F` as freshly verified. Reload shows attachment without representing it as a push or build review of `F`.
      - [ ] A freeze-failure stop shows why exact recovery is unavailable and points to ordinary Resume where available, without offering or automatically invoking the exact action.
    - **Dependencies**: Task: Attach the exact retained PR head
