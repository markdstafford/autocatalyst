---
created: 2026-12-26
last_updated: 2026-12-26
status: approved
issue: 284
specced_by: autocatalyst
---
# Enhancement: Continue after a repair finds nothing to fix

## Parent feature

[Repair workflow](feature-repair-workflow.md) gives failed checks a bounded repair lane and returns verified work to its workflow. This enhancement extends the existing [human reply](enhancement-resume-paused-run-human-reply.md), [integration and verification](feature-merge-the-target-branch-and-verify-before-human-review.md), and [CI rerun](enhancement-rerun-failed-ci-jobs-once-before-repair.md) paths.

## What

When a repair finishes without changing the code that failed a check, pause instead of starting another repair on that evidence. Show the failure and what the repair tried. An operator can verify the current run branch, send it to repair with guidance when eligible, or cancel. Verify brings in a moved target branch, including when the original failure came from CI. A safe verification timeout offers the same Verify action. If its recheck finds a completed code failure, the operator can send that evidence to repair rather than having to fix the code by hand.

## Why

A repair can correctly leave the code alone: the failure might already be on the target branch or might not happen again. Repeating the repair spends attempts without advancing the work. An operator should be able to use a fix on the target branch, confirm the failure has cleared, or commit a fix without moving the work out of Autocatalyst or setting the fix aside.

## User stories

- An operator can see which check failed, what it reported, and why the repair left the code unchanged.
- An operator can verify the unchanged branch again, bring in a fix from the target branch, or verify a fix committed on the run branch, including after a timeout.
- An operator can send guidance into one bounded repair attempt or cancel without discarding committed work. An inconclusive recheck of unchanged work does not take away an otherwise eligible guidance choice.
- An operator can return after a restart, see whether the run is waiting for a person or for CI, and understand what they can do next.

Out of scope: general retry or outage handling (#285), two-stage time limits (#279), pause summaries for other steps (#247), remote commit adoption (#233), and changes to attempt limits, check selection, or automatic rerun rules (#277 and #282). No new settings or project changes are required ([ADR-035](../adrs/adr-035-codebases-do-not-know-about-autocatalyst.md)).

## Design changes

*(Added by design specs stage — frame as delta on the parent feature's design spec)*

```mermaid
flowchart TD
    A[Open the paused run and read the evidence] --> B{Choose an action}
    B -->|Verify current branch| C[Integrate a moved target if needed, then verify or check CI]
    B -->|Send guidance| D[Queue one repair attempt]
    B -->|Cancel run| E[Confirm cancellation]
    C -->|Required checks and review pass| F[Return to the normal workflow]
    C -->|CI results pending| G[Show CI progress and keep Cancel available]
    G -->|Results settle| C
    C -->|Failure, inconclusive result, or blocking findings| A
    D -->|No change or completed check failure| A
    B -->|Choice refused| H[Show the reason and refresh the run]
```

Reuse the awaiting-input panel and Activity disclosures. Show **Repair found nothing to fix**, **Verification timed out**, **Verification still fails**, **CI could not be confirmed**, or **Review found changes to make**, as appropriate. Show the failed command or CI check, candidate and target or published head, bounded output, and any authorized retained-log link. Show the repair's last recorded explanation with its rounds and attempt history. Distinguish that explanation from the host's finding that two trees match. Say when evidence is unavailable; do not imply that a repair ran for a standalone timeout. For blocking review, show the findings and the exact verified commit they apply to.

Offer **Verify current branch**, **Send to repair** with a nonblank guidance field when eligible, and the existing **Cancel run** confirmation. A timeout without usable failure evidence offers Verify and Cancel only. After a recheck timeout or unresolved CI on the same candidate and bindings, keep eligible guidance visible and label the earlier completed failure separately from the inconclusive result. If a newer hand commit has not completed a check, explain that it needs checking before repair can use it. After a timeout recheck finds a code failure, explain whether guidance starts the first attempt or spends the next one. After a blocking review, an eligible existing lane can use the findings and guidance; without a lane, the operator must commit a revised fix to verify again, or cancel.

For CI-basis decisions, explain next to Verify: **If the target branch has moved, Autocatalyst integrates it and verifies the updated branch before updating this pull request.** Where the same-head provider action is shown as **Check CI again** and the rerun is spent, add next to it: **No automatic rerun remains for this commit. If nothing has changed, checking again will show the same failure unless someone reruns the job on the code host.** These are labels for the same Verify reply; the server reads the live target when the operator acts. If the read fails, explain that the target could not be checked and leave the choices available. During an accepted provider wait, show **Waiting for CI**, the exact head, check or rerun status, and the existing deadline when one applies. Only Cancel is available during that wait. An accepted local check uses the normal run progress view. Prevent competing submissions while a request is in flight. On refusal, show the reason, retain unsent guidance, and refresh. The panel never offers approval or candidate acceptance as a shortcut. No new screen or design tokens.

## Technical changes

### Affected files

*(Populated during tech specs stage — list files that will change and why)*

- `packages/core/src/orchestrator.ts`, `repair-lane.ts`, and `run-verification.ts` — select attempt evidence, classify stops, and extend verify-first routing, review and guidance.
- `packages/persistence/src/repair-lane-repository.ts` — commit pauses, rechecks, guided admissions, and attempt accounting under occurrence and binding guards.
- `packages/core/src/pr-lifecycle.ts` and `ci-repair-rerun.ts` — settle CI and terminal PR state on a pending recovery occurrence, and keep rerun history visible across recovery and review steps.
- `packages/api-contract/src/run-replies.ts`, `run-step.ts`, and `openapi.ts`; `packages/core/src/control-plane-service.ts` and `routes.ts`; `packages/sdk/src/client.ts` — add the reply and read projection; return actionable conflicts.
- `apps/control-plane/src/publication-git.ts`, `repair-prompt.ts`, and `server.ts` — reuse the live target read, Git custody, evidence readers, attested publication, and reviewer and repair prompt wiring.
- `apps/web/src/runs/use-run-detail.ts` and `run-detail-pane.tsx` — reuse the panel and disclosures for actions and evidence.
- Extend corresponding unit, repository, route, composed control-plane, and web tests. Update `context-agent/wiki/code-map.md` and the repair workflow notes during implementation.

### Changes

*(Added by tech specs stage — frame as delta on the parent feature's tech spec)*

#### Introduction and current behavior

A *lane* is one admitted repair trigger. An *attempt* is a charged ordinal within that lane's pinned cap. A *candidate* is the exact commit pinned by the host for integration, verification, or review.

At `51af858`, the shared verifier in `orchestrator.ts` compares a CI repair's integrated tree with the published PR head and emits `repair_no_change` before running the local check. The legacy CI worker has a similar stop. There is no equivalent comparison against the failed tested tree for host verification: the unchanged tree can be checked again and a fresh failure can spend the next attempt. The lane retains its origin cause even when a later attempt's brief carries `lastFailure.evidence`, so a CI lane can still compare to the published head after a host check becomes the effective failure. In `#settleLane`, `repair_no_change` and `repair_rounds_exhausted` qualify as code outcomes. When otherwise retryable but the lane is spent or operator-resumed, `stop()` records `repair_exhausted` with the underlying reason.

`repair-lane-repository.ts` already routes a native recheck through integration at `after`. Without a native recheck, it uses `after` for `repair_exhausted`, or for a converged attempt without a session stop, unless review is required. An exhausted no-change CI stop can therefore take `after` and hit the same-tree stop again. `repair_review_required` and carried review obligations, session-retry exhaustion not covered by a native recheck or exhaustion override, and technical stops before convergence without either override can go to `before`. Preserve the existing last-candidate check and distinguish its outcome from the underlying session or round failure.

`resumeRepair` accepts a clean descendant except for a native recheck (timeout, interruption, or host-lock failure), which demands the recorded commit. Outside a lane, `recoverRun` passes the recorded commit to `validateVerificationSource`, which also uses equality. The verifier requires matching integration evidence and refuses a different live head. `mapOrchestratorErrorCode` omits `conflict`, turning a known Resume refusal into HTTP 500 `persistence_failed`. `latestCiReruns` scans only implementation and PR review occurrences. The Git port already reads the live remote base through `readTarget`; publication attestations bind `publishSha` to `targetSha`, and draft review records its `candidateSha` and `targetSha` with a verification reference.

#### System design

Reuse `implementation.awaiting_input` with a distinct `repair_recovery` payload, including when the saved return point is in the PR phase. Keep ordinary build guidance, candidate acceptance, and review-gate replies out of this payload. Extend the existing verify-first transition construction, not the failed-only entry condition of Resume.

```mermaid
sequenceDiagram
    participant Web as Run detail
    participant Flow as Orchestrator
    participant Store as Run steps and repair repository
    participant Checks as Host verifier or PR reconciler
    Web->>Flow: Reply with displayed pause occurrence
    Flow->>Flow: Validate candidate, authority and binding; read live target for CI basis
    Flow->>Store: Consume occurrence and commit continuation
    Flow-->>Web: Return committed run or actionable refusal
    Flow->>Checks: Wake local work or observe CI through reconciliation
    Checks->>Flow: Return candidate-bound evidence
    Flow->>Store: Continue normally or open a fresh decision
```

#### Detailed design

**Entry and stop reasons.** Apply this table to the shared lane and ordinary integration-backed verification slots. Do not retrofit legacy worker records or turn timeout evidence in a build-convergence pause into a different pause.

| Outcome | Settlement |
| --- | --- |
| A safely converged repair with a completed check as its comparison basis has no change against that failed input | Open `repair_recovery` with `repair_no_change`, even on the last attempt. This applies to any lane origin, including local and PR conflicts and human feedback once an attempt is based on a failed host check. Do not run a redundant check or charge another attempt. |
| `verification_timeout` in `implementation.verify` or `pr.verify`, with or without a lane | Pause if the candidate and continuation are proved, the executor drained, the lock was released, and no workspace hold remains. Offer guidance only if a still-applicable completed failure is retained as specified below. Do not relabel other results as timeouts. |
| `repair_rounds_exhausted`, or a changed candidate fails an ordinary automatically dispatched check | Preserve bounded retries, eligible last-candidate checks, and terminal `repair_exhausted` behavior. A guided attempt's completed code failure instead returns to the decision without automatic retry. |
| `repair_session_retries_exhausted`, `repair_review_required` from the existing last-candidate path, interruption, lock failure, unproved cleanup or custody, or another technical stop | Preserve existing last-candidate and terminal recovery. A valid blocking review from an explicit replacement check is handled separately below. |

**Choose the comparison basis per attempt.** Pin the completed failure actually supplied to each automatic or guided attempt when building its brief. If the input includes an authoritative failed host check, use the latest such failed tested tree, including the original `verification_failed` handoff when it is the current input. Match repository, branch, base, integration slot, target SHA and pinned declaration. Otherwise, if the attempt is working from a CI failure, compare with the exact failed published head and confirm the same PR, base and check selection. If no completed check supplied the basis, as on a pure conflict or feedback attempt, do not use this shortcut. A stale or unprovable host basis does not fall back to an older CI failure; use the normal check or custody path.

Compare trees with host Git after post-edit integration and custody are proved. A reverted diff counts as no change; an agent's assertion or empty summary does not. Do not apply the shortcut to explicit Verify, to an eligible last-candidate check of a nonconverged edit, or as proof that review, conflict resolution or feedback obligations have cleared. Preserve the lane's original trigger, return route, PR binding, obligations and budget. If attempt 1 in a CI lane changes the tree and fails a host check, and attempt 2 leaves that failed tree unchanged, pause after attempt 2 without running the host check again or queueing attempt 3, even though the published head still has a different tree.

For a host failure, evidence identity is the host binding above, candidate tree, failed phase and command index. For CI it is PR identity, exact head, base branch, check selection and sorted applicable failing check kinds and logical names or contexts. Log text, timestamps, execution IDs and attempt numbers do not determine identity. Use generations and execution correspondence separately to prove freshness. An explicit recheck can refresh diagnostics or record different evidence without automatically admitting another repair.

**Replies and read contract.** Keep `POST /v1/runs/:id/replies` and its `200 {run, classification}` response. Add strict `{kind: "verify_current_branch", pauseStepId: string}`. Reuse `{kind: "guidance", pauseStepId: string, body: string}`; require the occurrence and a nonblank trimmed body for this pause. Return `classification.pauseKind: "repair_recovery"`; Verify is `advance` to a check, guidance is `revise` to repair. Neither approves work nor creates feedback. Cancellation remains the existing empty `POST /v1/runs/:id/cancel` action with its current response, authorization and run-wide semantics. It does not close or merge the PR or cancel an already requested remote workflow.

Add optional `repairRecovery` in `GET /v1/runs/:id/steps` for applicable occurrences: `phase` (`decision` or `ci_check_pending`), `reason` (`repair_no_change`, `verification_timeout`, `verification_failed`, `review_blocked`, or `ci_recheck_unresolved`), `pauseStepId`, `candidateSha`, authorized evidence references, and allowed actions or safe blockers. Identify any retained guidance basis separately from the latest result. For CI, project the safe rerun status needed for the action text; include pinned `headSha` and, when applicable, UTC `deadlineAt` for the pending phase. Omit the field on unrelated steps. Use existing Activity and SSE refetch hints; keep private claim data out of the read projection.

| Choice or result | Attempt accounting and next state |
| --- | --- |
| Verify on a CI-basis decision with a moved target | Charge zero. Integrate the live target into the pinned local candidate, verify, review as the resulting SHA requires, and publish the attested replacement to the same PR before normal CI runs on the new head. If the live target cannot be read, refuse without consuming the decision or changing the ordinal. |
| Verify returns a completed code failure | Charge zero. Open a fresh decision with the exact failed handoff, including after a timeout. The completed failure is the guidance basis if repair can be admitted. |
| Host recheck times out on an unchanged no-fix candidate | Charge zero. Record the timeout separately. Retain the earlier completed failure if the local SHA and all of that failure's bindings still match. Keep eligible guidance available. |
| CI recheck is unresolved on the unchanged no-fix candidate | Charge zero. Retain the earlier completed CI failure if the local candidate, published head, recorded target and CI binding still match and authoritative evidence has not cleared it. Keep eligible guidance available. |
| Inconclusive check with no applicable earlier failure | Charge zero. Offer Verify and Cancel only. Do not carry old failure eligibility across a new hand commit, changed integrated SHA, target/declaration drift or changed PR/check binding. A newer candidate must complete its own check before supplying a basis for guidance. |
| Guidance in an existing lane | With an applicable completed failure (new or retained), or a valid blocking replacement-review receipt, reserve exactly the next ordinal under the cap and move to `before`. Keep the original trigger, CI lifetime charge, PR binding and unresolved obligations. Supply the applicable failure or blocking findings and the guidance in the brief. At the cap, refuse. |
| Guidance after a standalone timeout recheck finds a completed code failure | Admit a normal local `verification_failed` lane using the closed verifier occurrence and exact handoff as origin, with normal eligibility, saved return route and existing cap. Consume the decision and charge ordinal 1 atomically on success. Use normal origin-key deduplication and local admission guards, including any PR custody. No CI lifetime charge. If ineligible, leave Verify and Cancel available and explain the refusal. |
| Guidance after standalone replacement review blocks | Refuse. A passing check with blocking findings is not a local verification failure and does not create a lane. Show the findings; offer verification of a revised committed descendant or cancellation. |
| Cancel or refused reply | Spend and refund nothing. Cancel supersedes the lane and preserves committed work under existing retention. A refusal leaves the occurrence and budget untouched unless a separate authoritative event has already settled it. |

Retain a failure reference, not a claim that an inconclusive check failed. Revalidate the retained basis at guidance acceptance: require the paused local SHA and matching failure bindings. A tree-proved no-fix candidate need not share the failed source SHA if the pause established their tree equivalence. An authoritative pass supersedes the failure for the checks it clears, even if another obligation prevents continuation. Mark guided attempts as operator-directed so they cannot automatically queue another attempt. On no change or completed code failure, return to a fresh decision; round, session, and technical stops retain the rules above. A second guidance request needs a new occurrence and an available ordinal. No repeated reply or restart refills a budget.

Require a human principal and current authorization. Return standard `400` for malformed bodies, `401` for missing authentication, and existing policy `403` and visibility `404` behavior. Return `409 conflict` with a safe actionable message and stable `details.code` for ineligible choices, such as `stale_pause`, `ci_check_in_progress`, `workspace_dirty`, `workspace_held`, `candidate_not_descendant`, `remote_head_changed`, `pull_request_not_open`, `target_unavailable`, `target_baseline_unavailable`, `repair_attempts_exhausted`, `repair_not_eligible`, or `review_changes_required`. For #240, map `OrchestratorError('conflict', ...)` in `mapOrchestratorErrorCode` and retain safe details in the Resume catch. Keep sanitized 500s for actual faults. Refuse known impossible actions before queueing. If custody changes after acceptance, fence the check or push, record the reason, and return to a safe decision or the existing technical or terminal path as appropriate.

**Local verification and replacement review.** Before accepting Verify, require the owned run branch, a clean worktree with no in-progress Git operation, no writer or verifier hold, and a full SHA equal to or descended from the recorded candidate. Never take a branch, SHA or path from the reply. Pin and revalidate the accepted live source before acting. Use the lane's `after` integration route or the corresponding ordinary integration slot for a standalone timeout. A replacement requires a fresh integration receipt for the integrated SHA and target. Reuse integration on the same SHA only while target, declaration and binding remain current. Run a fresh host check without cached success or the no-change shortcut; use existing execution policy and #277. Do not treat absence, skip or missing evidence as a pass for a required check. Preserve any last-candidate review obligation. A safe timeout or completed failure opens a decision under the accounting table; a hold or unproved continuation follows technical recovery.

A hand commit or changed integrated SHA needs fresh read-only AI review of the exact verified candidate. Reuse reviewer dispatch, scoped diff and result validation, with no implementer launch or attempt debit. Checkpoint the review after the verifier releases its lock. `pr.finalize` can supply this review when bound to the same exact receipt and SHA; preserve material-change reapproval and all other required human, docs or PR gates. Reuse unchanged-candidate review only if still applicable. A replacement invalidates old SHA-bound receipts, acceptance exceptions and attestations. If exact-candidate or publication custody cannot safely be rebuilt, refuse rather than widening a pin.

On a valid blocking replacement review, open `review_blocked` before pushing or advancing. Record the **verified integrated SHA**, its verification receipt and the blocking findings. It counts as checked for existing-lane guidance, which carries the findings and relevant failure history. Verify from that decision requires a revised clean descendant, not a second review of the identical blocked SHA. Apply the rule after no-fix and timeout; without an existing lane do not invent one for review findings. An invalid or unavailable verdict follows technical recovery and cannot advance. After applicable checks and review clear, return to the saved continuation and ordinary gates, not directly to completion.

**Select the CI or local path using the live target.** For a CI-basis pause, record the target that was integrated for the failed published head. Resolve it from the matching publication attestation or, for an early draft, the matching draft review and its verification receipt. Bind the reference to the same repository, PR/head, branch and base. Use the target for the published candidate, not the target from a later repair workspace integration. Do not infer it from the current target tip. If the exact baseline cannot be proved, refuse Verify with `target_baseline_unavailable`; leave the decision open.

On each Verify from a CI-basis decision, read the live remote target on the bound base before consuming the occurrence, including when a hand commit is present. If unreadable, return `409 target_unavailable`, leave the decision open and start neither a host check nor a CI wait. If the target advanced, use the local verify-first path with the accepted source and fresh target, even if the local candidate and published head are unchanged. Integrate that target, run host verification, review according to the resulting SHA, and publish the verified replacement on the same PR. Preserve existing conflict, custody and expected-head guards; target rewrites do not authorize an unsafe integration or push. Charge no repair attempt for this work. If the target matches the recorded target and the local candidate is unchanged, use the provider path below. If only the local candidate changed, use the existing local replacement path. Revalidate the pins at dispatch and settlement; if the target moves during the provider wait, do not use the old-head result to advance. Return to a decision that can integrate the new target. A host-basis no-fix, timeout, later local failure, or replacement review uses the host path even in a CI-origin lane.

**Unchanged published CI.** Use this path only while the local candidate, published head, target and PR binding still match. A provider result proves only the published SHA. A tree-equal local candidate at a different SHA is neither published nor credited with that result. Require positive settled evidence for applicable checks, including the failed check. Pending, missing, stale or unknown evidence is not a pass. Return to the saved draft or published review gate only if applicable host verification and review provenance for that published candidate still holds. Otherwise explain the missing provenance and return to a decision. If CI cleared the original failure, do not retain it for guidance.

Close the actionable occurrence and open a new `implementation.awaiting_input` occurrence with `repairRecovery.phase: ci_check_pending`. Keep the same ordinal in `awaiting_human` at the new occurrence, with no owner claim. Record the consumed pause ID, exact PR/head/base, target and selection binding, accepted read generation, rerun journal key, and applicable existing absolute deadline. Only Cancel is available. Duplicate old replies and Verify or guidance on the pending occurrence return 409. It takes neither a dispatch slot nor a host verification lock. Targeted refresh and background reconciliation observe it directly without enabling repair admission or review replies.

Use #282's existing PR/head journal, authorization, and guarded reservation. A prior request, including delivery unknown, or a counted manual rerun prevents a second request. Observe an eligible live execution within its original settle or rerun deadline. With no live window or eligible rerun, make one bounded fresh observation, then return to a decision if inconclusive; do not start a new wait window. Keep the existing per-read budget. Restart resumes observation from persisted state and the original deadline. A recorded `request_started` permits observation only, even if no response was saved. Fence late reads by occurrence, generation, binding and execution correspondence. Settled failure or unresolved evidence returns to a fresh decision with the guidance rules above. Terminal PR observations and cancellation fence outstanding results.

Store journal updates in private checkpoint `ciRepairReruns` on the pending recovery occurrence. Extend `latestCiReruns` to include validated `ci_check_pending` occurrences, including closed ones, alongside the two review steps. Keep the existing PR/head key and order accepted generations across both step types. When transferring observation ownership, preserve the consumed or bypassed opportunity, original deadlines and claim state. Do not copy it into a second independent journal or treat a new occurrence as permission to POST. A same-head review gate must see the recovery-owned record and suppress another request if the opportunity was spent.

**Publishing a local replacement.** This includes both a hand commit and a new candidate from integrating a moved target. Use existing journaled fast-forward publication to the same open PR after host verification and required review. Confirm the expected old head and live target before pushing; wait for provider confirmation before updating the head marker or returning to the existing gate. A local pass is not a CI pass. The new published SHA follows ordinary required-check, rerun and CI lifetime admission rules; no old decision or rerun record is reset. Unexpected remote head changes refuse the choice and preserve the local branch. #233 can feed a separately adopted and proved remote candidate through the same integration, verification and review path; do not adopt it here.

**Persistence and lifecycle.** Extend RunStep checkpoint JSON with typed versioned pause and continuation data: origin, phase and reason, candidate/workspace/target/declaration pins, latest evidence and separately retained guidance basis, saved return slot, optional PR and lane binding, and consumed choice with pinned source. Reuse attempt and CI records as the budget ledger; no table, column, index or backfill. Under existing run mutation and database guards, commit the old closure, new occurrence, lane move and debit together. Standalone guidance checks both the open decision and closed verification handoff. Keep Git and provider I/O outside write transactions and revalidate before side effects. Wake after commit. Restart leaves human decisions idle, resumes pending CI observation, and recovers queued local work without replaying unproved writes.

Both phases are nonterminal and active for topic deduplication, cannot be archived, and cannot be left through Set step. Show decisions as waiting for a person and pending CI as waiting for results. Targeted refresh and background reconciliation must handle terminal PR state regardless of repair admission settings or whether a lane exists. For the bound published PR, confirmed merge settles the run as `done`; close without merge uses the existing failure reason. Early drafts retain `draft_no_longer_open` terminal semantics. Settle the PR and pause/lane together under their binding guards; fence late replies, verification results and publication. An external merge is not approval of an unpublished fix. Runs stopped before release keep their existing Resume, exact pins and archive behavior without migration. Only the refusal response changes.

#### Security, privacy, and observability

Use existing tenant, principal, project and run policy checks, execution isolation, and read-only reviewer permissions. Derive paths and refs from host bindings. Render bounded sanitized output, guidance and findings as untrusted data; read logs only through scoped authorized readers. Keep raw checkpoints, host paths, credentials, full logs and provider execution handles out of public projections and telemetry. Record safe pause, CI wait, action and settlement transitions in existing Activity and structured logs, keyed by occurrence and candidate. No new alert or setting.

#### Testing plan

Use scripted executors and provider responses, temporary Git histories, SQLite reopen fixtures, and an injected clock. Assert exact SHA and receipt bindings, check and review order, ordinal and lifetime accounting, and provider calls. In the target-fix fixture, CI fails because of the target, repair changes nothing, the target receives a fix, and Verify integrates that fix, verifies and reviews the resulting SHA, publishes it to the same PR, and sees CI pass on the new head. Assert no repair attempt was charged and no old-head rerun was requested. With an unchanged target, assert the provider path makes no local edit or push. With an unreadable target, assert a 409 and the original decision and budget remain unchanged.

Cover host and CI no change, including a CI-origin lane that changes code on attempt 1 and fails locally, then makes no edits on attempt 2 without a duplicate host check or next ordinal. Parameterize the local comparison over conflict and feedback origins, including no shortcut without a failed check basis. Test unchanged pass and repeat failure, and hand descendants after no-fix and both kinds of timeout. Test same-candidate host timeout and unresolved CI retaining eligible guidance without a debit, and a changed candidate or binding withholding it until a new usable result. Assert standalone and in-lane timeout recheck guidance spend ordinal 1 and the next ordinal respectively; review blockers pin the integrated SHA without advancing. Cover dirty or unrelated heads, cancel, and restart during a decision. Restart after a CI claim, replay a duplicate Verify, and return to a same-head review gate; assert the original deadline, one settlement, and no second rerun POST. Exercise merge and close in both phases, draft terminal handling, remote drift, and a pre-change failed run using Resume with a conflict reason instead of 500.

#### Alternatives considered and risks

Keeping `failed` and adding a recovery mode would treat actionable work as terminal and miss normal PR reconciliation. Reusing `approve` would conflate checking with sign-off. Starting repair automatically on a timeout recheck failure would spend an attempt without an explicit choice. Opening an ordinary review gate during the CI wait could admit repair or accept approval before the check settles. Use candidate-bound receipts, live target and expected-head guards, a distinct pending checkpoint, and shared rerun history to avoid stale results and duplicate writes.

#### Human-owned contract passages for approval

The owner approved the wording below on 2026-12-26. The build copies the passages verbatim to the named files. No changes to ADRs, indexes, frozen parent specs, or the central overview are proposed.

Review notes on the supplied wording: the HITL guidance bullet describes the completed-check path but does not mention the existing-lane exception for valid blocking review findings on a verified replacement. Keep that exception in this spec. The CI sentence does not grant a rerun: the detailed design retains the unchanged #282 eligibility decision for any still-unused opportunity. The native timeout sentence applies to the integration-backed verification slots named in this spec, not timeout evidence attached to a build-convergence pause. The Resume sentences describe the existing native recheck; they do not broaden it to other executor-specific recovery paths. The passages below are the owner's approved wording. Remove the quote markers when copying them.

Append under **The pause flavors** in `context-human/concepts/hitl.md`:

> A **repair recovery pause** stops a run at `implementation.awaiting_input` in two cases:
>
> - A repair finishes without changing the code that failed a check.
> - Verification times out, and its processes stop cleanly.
>
> The operator chooses what happens next:
>
> - **Verify the current branch.** The branch can include commits the operator added on top of the recorded commit. If the target branch has moved, the run integrates it first.
> - **Send the run to repair with guidance.** This starts one repair attempt. It needs a check that finished and failed on the current code. A timeout doesn't count.
> - **Cancel the run.**
>
> None of these choices approves the work. If the code changed, Autocatalyst verifies and reviews it again before the run continues.
>
> If CI reported the failure and neither branch has changed, Verify reads the CI result again. It doesn't start another automatic rerun. While CI is pending, the operator can only cancel.
>
> The pause and the CI wait both survive a restart. Neither one holds a dispatch slot.

In `context-human/concepts/run.md` under the recovery policy, replace the two sentences starting “If native verification timed out or was interrupted” with:

> If native verification times out and its processes stop cleanly, the run pauses for repair recovery (see `hitl`). If the run fails because of a timeout or an interruption, Resume verifies the same commit again without an AI edit. Resume still makes the usual integration and workspace checks.

In `context-human/concepts/api.md` under **Operator actions and feedback**, replace the paragraph starting “If native verification timed out or was interrupted” with:

> At a repair recovery pause (see `hitl`), the operator sends one of two replies:
>
> - `verify_current_branch`
> - `guidance`, with a `body` that isn't blank
>
> Both replies include `pauseStepId`, the ID of the current pause. An accepted reply returns `200` with `classification.pauseKind: repair_recovery`. If the pause is out of date or the choice isn't available, the reply returns `409` with the reason.
>
> If a run fails because of a timeout or an interruption, Resume verifies the same commit again without an AI edit. Resume still makes the usual integration and workspace checks.

In the same file under **Reads and streaming**, append to the `GET /runs/{id}/steps` bullet, indented as part of it:

> A repair recovery step can include `repairRecovery`, which contains:
>
> - the phase: `decision` or `ci_check_pending`
> - the reason for the pause
> - the recorded commit
> - references to the evidence
> - the available actions, and why any others are blocked
>
> If guidance would use an earlier failure instead of the latest result, `repairRecovery` lists that failure separately.

## Task list

- [ ] **Story: Pause without repeating a repair on the same evidence**
  - [ ] **Task: Select attempt evidence and classify stops**
    - **Description**: Pin the failure supplied to each attempt, compare the integrated tree to the appropriate failed tree, and route eligible no-change and safe timeout outcomes to the existing waiting step.
    - **Acceptance criteria**:
      - [ ] Unchanged host and CI repairs open one pause with their evidence, even on the last attempt, and queue no second repair.
      - [ ] A CI lane that fails locally after changing code on attempt 1 and makes no edits on attempt 2 pauses on host evidence without another check or attempt. Conflict and feedback lanes with host failure input follow the same rule; without a check basis they do not use the shortcut.
      - [ ] Changed output or execution IDs do not make a failure new. Stale host bindings do not fall back to CI evidence. Round exhaustion, session exhaustion, unsafe timeout and technical stops retain the specified paths.
    - **Dependencies**: None
  - [ ] **Task: Persist decision state and reconcile terminal PRs**
    - **Description**: Commit pause, lane and occurrence changes with existing guards and handle terminal PR observations for both phases.
    - **Acceptance criteria**:
      - [ ] Restart preserves an idle decision without a dispatch slot or verification lock; topic dedup, archive, and Set step rules hold.
      - [ ] Cancel preserves committed work and spends nothing. Merge and close settle each published waiting phase without late dispatch or approval. Draft terminal observations retain existing semantics.
    - **Dependencies**: Task: Select attempt evidence and classify stops
- [ ] **Story: Verify the current branch and act on the result**
  - [ ] **Task: Extend verify-first and record replacement review**
    - **Description**: Pin the local source, compare the live target to the recorded published-head target before routing CI-basis Verify, and bind integration, verification and review to the resulting SHA.
    - **Acceptance criteria**:
      - [ ] CI fails because of the target, repair changes nothing, and the target receives a fix. Verify integrates the fixed target, verifies and reviews the replacement, publishes to the same PR, and observes the new head passing CI. No repair attempt is charged and no old-head rerun is requested.
      - [ ] An unchanged target and local candidate use the provider path; unreadable target returns the reason and leaves the decision and budget intact.
      - [ ] Unchanged host pass continues without repair; repeat failure does not start another attempt. Hand commits after no-fix or timeout get matching integration and verification receipts and fresh review. Dirty and unrelated heads are refused.
      - [ ] A blocking review pins the verified integrated SHA and supplies findings to eligible in-lane guidance. Without a lane, guidance is refused and Verify requires a revised descendant.
    - **Dependencies**: Task: Persist decision state and reconcile terminal PRs
  - [ ] **Task: Preserve and consume eligible guidance evidence**
    - **Description**: Separate the latest check outcome from the applicable guidance failure. Admit one guided attempt from the exact closed verifier origin or the existing lane.
    - **Acceptance criteria**:
      - [ ] Host recheck timeout and unresolved CI each preserve otherwise eligible guidance on the unchanged candidate and binding. Verify spends nothing; guidance spends exactly the next ordinal and receives the retained failure.
      - [ ] A newer hand commit, target or other binding drift, or cleared failure prevents use of the old failure. Timeout evidence alone cannot start repair.
      - [ ] A completed timeout recheck failure enables ordinal 1 for eligible standalone guidance or the next ordinal in a lane. Spent, stale, duplicate, and ineligible replies do not reserve work. A guided code failure does not auto-retry.
    - **Dependencies**: Task: Extend verify-first and record replacement review, Task: Persist pending CI and share rerun history
  - [ ] **Task: Persist pending CI and share rerun history**
    - **Description**: Reconcile pending recovery with the existing PR/head journal, and extend lookup across recovery and review occurrences.
    - **Acceptance criteria**:
      - [ ] One accepted CI Verify consumes the decision, retains the ordinal and opens `ci_check_pending`. Duplicate replies conflict; Cancel still works.
      - [ ] Restart after `request_started` preserves the deadline, sends no second POST, and settles once. Pending or stale results cannot pass the check.
      - [ ] Settled success with valid provenance returns to the saved gate without a push or edit. That gate sees the recovery-owned rerun record and makes no second same-head request.
    - **Dependencies**: Task: Persist decision state and reconcile terminal PRs
  - [ ] **Task: Confirm publication of a local replacement**
    - **Description**: Reuse attested publication and head confirmation after host verification and review, including when target integration alone produced the replacement.
    - **Acceptance criteria**:
      - [ ] Only a verified and reviewed replacement updates the same PR under the expected-head guard. External drift is refused; the new head follows normal CI rules.
    - **Dependencies**: Task: Extend verify-first and record replacement review
  - [ ] **Task: Expose typed replies, reads and conflicts**
    - **Description**: Add Verify and `repairRecovery` read contracts and map conflict errors, including legacy Resume refusals under #240.
    - **Acceptance criteria**:
      - [ ] Replies and reads conform to the stated schemas without exposing private claims. Malformed, stale and refused actions report the specified status and actionable reason.
      - [ ] A pre-change stop uses old Resume without migration and returns 409 instead of 500 for a known refusal. Other reply kinds and unrelated steps are unchanged.
    - **Dependencies**: Task: Preserve and consume eligible guidance evidence, Task: Confirm publication of a local replacement
- [ ] **Story: Show what the run is waiting for and what the operator can do**
  - [ ] **Task: Compose the recovery panel and evidence**
    - **Description**: Reuse the awaiting-input panel, Activity, log links and cancellation for decisions and CI waits.
    - **Acceptance criteria**:
      - [ ] The panel shows check output and repair explanation when available, and the verified SHA and findings for a review blocker.
      - [ ] Verify explains target integration. When a same-head rerun is spent, the panel warns next to Check CI again that the result will stay failed unless someone reruns the job on the code host or the inputs change.
      - [ ] An inconclusive same-candidate recheck identifies the retained failure and keeps eligible guidance. Pending CI shows progress and only Cancel after reload. Refusals explain blockers, retain guidance text and refresh the run.
    - **Dependencies**: Task: Expose typed replies, reads and conflicts
  - [ ] **Task: Apply approved contract wording and update the code map**
    - **Description**: During the build, copy the owner-approved passages into the three named concept files and document implementation ownership in agent context.
    - **Acceptance criteria**:
      - [ ] All four passages match approved wording, with no unrelated human-owned contract edits.
      - [ ] The code map identifies pause, validation, repository, CI history and PR settlement ownership and points to deterministic tests.
    - **Dependencies**: Task: Compose the recovery panel and evidence; owner approval of the contract passages
