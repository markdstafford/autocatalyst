---
created: 2026-12-12
last_updated: 2026-12-13
status: complete
issue: 246
specced_by: autocatalyst
---
# Enhancement: Retry failed repair sessions and verify the last candidate

## Parent feature

[Repair workflow](feature-repair-workflow.md) gives a failed check, merge conflict, or human change request a bounded repair lane, then returns the run to its existing workflow. This enhancement addresses #246 in that shared lane. It uses the existing [integration and verification](feature-merge-the-target-branch-and-verify-before-human-review.md) slots and does not change [CI job-log collection](enhancement-ci-repair-job-logs.md).

## What

Retry a repair implementer or reviewer session that returns an invalid result or encounters a classified transient provider failure without spending another code repair attempt. Before stopping for repair exhaustion, verify the latest eligible committed candidate if it has not been verified and the workspace is safe. In the #246 case, a local verification-failure lane whose reviewer retries run out continues to its pinned return step when the exact candidate passes and no known blocker is unresolved. Give repair sessions the cumulative build summary, the approved spec's acceptance criteria, and the full retained output of failed local verification checks within a safe prompt limit.

## Why

In #246, the second repair committed a fix, but its reviewer returned an invalid result. The run stopped with `repair_exhausted` without testing that commit. The repair brief also omitted the diagnostic at the start of the failing check's output. A failed session says Autocatalyst could not obtain a valid result; it does not establish whether the code is fixed. Operators need to see that distinction and what the run actually tested.

## User stories

- An operator can let repair retry a malformed or interrupted session without spending another code repair attempt or losing the committed fix.
- An operator can see whether the checks passed on the last committed candidate, failed on it, or could not safely run.
- A repair implementer or reviewer can see the build's decisions, the spec's acceptance criteria, and the actionable diagnostic from the exact failed check.
- A human reviewer can inspect a held workspace or review a verified candidate through the existing gates without an automatic publication or feedback settlement bypass.

## Design changes

*(Added by design specs stage — frame as delta on the parent feature's design spec)*

No new screen, setting, or operator action. Existing session history and repair Activity distinguish a session retry, a code repair attempt, a verification result, and a technical stop or hold. A successful last-candidate check leads to the existing continuation when the trigger's review rules permit it, not directly to `done` or to a push. If automatic work cannot proceed, the operator can inspect the retained candidate and use the existing authorized Resume action. A check that did not run is never shown as passed.

## Technical changes

### Affected files

*(Populated during tech specs stage — list files that will change and why)*

- `packages/core/src/convergence-engine.ts`, `reviewed-role-dispatcher.ts`, and `execution-run-unit-of-work.ts`; `apps/control-plane/src/reviewed-execution-dispatcher.ts` — carry typed repair session failures and make one layer responsible for guarded session relaunches.
- `packages/core/src/orchestrator.ts`, `repair-lane.ts`, and `run-verification.ts`; `packages/persistence/src/repair-lane-repository.ts` — fence retries, record the exact candidate and pending verification, and settle or resume the same lane without confusing the two budgets.
- `apps/control-plane/src/publication-git.ts` — support an exact-candidate check through the existing integration lease without replacing the candidate when the live target moves.
- `apps/control-plane/src/server.ts`, `repair-prompt.ts`, and `native-verification.ts` — wire scoped host evidence, reuse the retained-log reader and verification sanitizer, and render the evidence separately from the diff. Use `run-workspace-git-port.ts` for the committed spec read.
- `packages/execution/src/failure-reasons.ts` — add `repair_session_retries_exhausted` and `repair_review_required` to `knownFailureReasonCodes`. Carry those exact public-safe reasons through normalization, persistence, and the existing repair Activity projection without adding routes or event types.
- `packages/core/src/convergence-engine.spec.ts` and the control-plane repair, publication Git, native verification, and composed integration tests — prove the changed paths in deterministic CI. Update `context-agent/wiki/repair-workflow.md` and `context-agent/wiki/code-map.md` in the implementation change.

### Changes

*(Added by tech specs stage — frame as delta on the parent feature's tech spec)*

#### Introduction and overview

A lane is one admitted repair trigger. An attempt spends one slot in its pinned code repair budget; a round is one implementer/reviewer pair within that attempt. A session retry relaunches one role in the same round. Keep the existing lane cap, round cap, CI lifetime admission charge, and operator permissions. This change applies only to the shared `repair` implementer and reviewer. It does not change ordinary build review (the scope of the #251 incident), the legacy CI worker, `pr.finalize` result handling, or publication policy. Follow [ADR-012](../adrs/adr-012-llm-output-tolerance.md) and [ADR-027](../adrs/adr-027-step-contract-verification.md): retry only after the existing result tolerance path has failed, and never accept a malformed result.

#### System design and architecture

**Current settlement path.** `#dispatchLaneEdit` gives the repair convergence engine `commitRepairRound`. The host commits the edit and updates its candidate SHA before launching the read-only reviewer. A failed reviewer result exits the engine before it records a completed review round. If the writer drained and guarded cleanup restores the exact candidate, the edit checkpoint records `cleanup: restored`. `#settleLane` currently treats that as an attempt-level retry: SQLite closes the attempt and reserves the next ordinal, or the orchestrator stops with `repair_exhausted` if no ordinal remains. Only the normal edit advance enters post-repair integration and verification. This is how a committed fix can remain untested.

**Current prompt path.** `#dispatchLaneEdit` passes the original handoff and latest lane failure (if any), their matching pinned commands, and candidate context to the engine. `server.ts` renders `renderRepairPrompt` for both repair roles. Its bounded evidence JSON includes local failed-phase metadata, including a sanitized `tail` and a `logKey` when present, but does not dereference the log or load build-summary or spec-criteria content. The larger local stdout/stderr capture lives in scratch. `DefaultControlPlaneService.readVerificationLog` resolves the run step, command index, and `setup`/`check` phase to the native reader; the repair prompt does not currently read that capture. The dedicated GitHub diagnostics block is already supplied by #243. The #248 historical CI log shows why a tail is insufficient, but is not a source for this enhancement's local log read.

**New flow.** The host opens the repair round, receives a valid implementer result, records the exact commit, and launches the read-only reviewer. An invalid verdict relaunches only the reviewer on the same commit. When role retries run out, a clean eligible candidate enters the existing integration and verification sequence in exact-candidate mode. A pass either continues the lane or leaves the candidate retained for review, according to the trigger rules below. A failed check drives code repair accounting; a block or hold drives technical recovery.

#### Detailed design

**Retry a session, not the edit.** Allow two automatic relaunches per role per round (three launches total, including the initial one). Use one repair-only budget across result and provider failures. Include missing or invalid structured results after validation and correction, invalid required repair dispositions, and explicitly classified transient provider session failures. Do not infer transience from free text, token counts, elapsed time, or the absence of a result. The execution unit already retries classified pre-terminal provider failures; for shared repair, return the typed failure and available session evidence to the guarded repair retry path instead of stacking the two session loops. Leave request-level transport retries and non-repair behavior unchanged. A valid finding, a valid request for input, or an actual failed check is not a session failure. Permanent provider, policy, and custody failures stay technical stops, not code-attempt debits.

Use the same lane ordinal, edit occurrence, round number, and input scope. Use a fresh session identity and result path for each launch. A reviewer retry uses the same SHA and diff, does not launch an implementer, and cannot create findings until a verdict validates. An implementer retry starts from its last host-owned baseline, never from partially written files. Require drain and current ownership before guarded cleanup; restore only proven disposable edits. If an implementer was resolving an unfinished host-owned merge, retry only after a guarded abort and recreation of the same source/target conflict under the existing lease. If that cannot be proved safe, stop or hold rather than retrying on altered state. Recheck cancellation, occurrence, owner epoch, both workspace hold boundaries, and exact expected workspace state before relaunching. Unexpected writes by a read-only session, an undrained runner, or unproved cleanup require a hold for inspection. Do not run verification or widen cleanup in these cases. Preserve host commits, ignored files, scratch, and unrelated changes.

**Verify the last committed candidate.** Record the last host-owned SHA and commit provenance in the edit checkpoint as soon as the host can record them under the claim. Do not wait for a verdict or select a commit by reading whatever happens to be at HEAD. Before a genuine exhaustible outcome becomes `repair_exhausted`, check whether the latest eligible candidate already has a guarded failure receipt for that exact candidate, target, and declaration. If not, queue one last check when the candidate is safe. On session retry exhaustion, use the same path for an eligible unverified repair candidate. If there is no new candidate and the baseline already failed, do not use that old failure to charge another attempt.

Persist a marker identifying lane, ordinal, source edit occurrence, expected SHA, pending stop reason, and review obligations. Distinguish a pending stop due to session retry exhaustion from one due to a code repair outcome. Carry that distinction through the existing `after` and `verify` placements; the verifier's decision to skip does not change why the lane reached the last check. Under the existing integration lease and live local or PR binding, check that the expected SHA is clean, owned, and already contains the fetched target. In this mode, integration must not merge, fast-forward, or silently select a different SHA. If target drift would change the candidate, stop with a technical reason and preserve it. Normal guarded recovery may integrate and verify a replacement in its own occurrence. Run verification with the pinned declaration, live authorization, and existing isolated executor. Bind the receipt to the exact occurrence, SHA, target, and declaration. Only a fresh `passed` receipt whose `testedSha` equals the pinned SHA counts as a last-check pass.

**When a passing candidate still needs repair review.** A missing verdict means no valid reviewer result for the candidate, not a rejecting verdict. Apply this table only to the last-candidate path; ordinary convergence still requires a valid reviewer result. For every trigger, any unresolved blocking finding from a valid review of the repair remains an obligation under the existing convergence rules. A malformed or missing verdict cannot clear it.

| Admitted lane trigger | Does a missing repair-reviewer verdict alone block continuation after an exact pass? | Continuation when otherwise clear |
| --- | --- | --- |
| Local verification failure (`local` / `verification_failed`) | **No.** After reviewer retries run out, a pass on the exact committed candidate is sufficient to leave the lane if no known blocker remains. This is the #246 case, even on the last code attempt. | Take the pinned return step with the passing verification reference. Do not record a successful repair verdict. |
| CI failure (`ci_failure`) | **No.** The local pass permits continuation to final review, not a claim that the failed remote CI check has passed. | Enter pinned `pr.finalize`. Keep any material-change reapproval, guarded publication and confirmation, fresh human PR review, and normal remote check policy. |
| Merge conflict (`local` / `merge_conflict` or `pr_conflict`) | **Yes.** A passed check does not substitute for reviewing the committed conflict resolution. | After a valid review clears required findings, use the existing local or PR continuation. |
| Human change request (`human_feedback`) | **Yes.** Require a valid repair review and valid dispositions for the required feedback IDs; the check cannot supply either. | After review and disposition requirements are met, use the existing PR continuation. Settle feedback only at the existing verified publication or no-change boundary. |

**Settle from the receipt.** Do not fabricate convergence, convert a last-check pass into an agent verdict, or settle unrelated feedback. Preserve all existing downstream human gates and exact candidate publication guards.

| Last-check result | Lane settlement |
| --- | --- |
| Exact pass; trigger rules allow continuation and no known blocker remains | Continue to the pinned return step with that verification reference. A local lane returns to its normal build or testing-guide path, or to `pr.finalize` if that is its pinned return step. Every PR continuation still follows the existing publication and human-review path. |
| Exact pass; a verdict is required by the trigger, a known blocker is unresolved, or a required human disposition is missing | Retain the candidate and pass receipt; persist `repair_review_required`. Resume must re-enter repair to obtain the missing review or dispositions before eligible publication. |
| Exact candidate fails a real verification phase | Record the fresh `verification_failed` handoff as the code outcome. Queue another code attempt only if the pinned cap and existing retry policy allow it. Otherwise persist `repair_exhausted`, retaining the unpublished candidate and check evidence. Preserve the original session or convergence failure separately. |
| The pending stop is drained session retry exhaustion, and either no eligible unverified candidate exists or the last check skips because verification is not declared | Persist `repair_session_retries_exhausted` with the last safe session reason. Do not debit another code attempt. Preserve any skip receipt as a skip, not a pass. |
| The pending stop is an exhaustible code repair outcome, and the last check skips because verification is not declared | Settle the original outcome under the existing code-attempt policy. For example, a final attempt that hit `repair_rounds_exhausted` still stops with `repair_exhausted` and retains the rounds-exhausted detail. Preserve the skip receipt and existing skip semantics; do not relabel this as session exhaustion, infer a pass, or treat the skip as a new failed check. |
| No-change policy, target or candidate drift, verification unavailable, unsafe workspace, or stale or canceled work | Preserve the existing no-change policy and specific technical reason or hold. Do not infer a pass or turn a block into a failed check. A stale or canceled dispatch does not settle the lane. |

**Durability and recovery.** Use additive typed checkpoint and outcome fields; existing rows without them retain their meaning. No new table, budget setting, API route, or workflow step. Claim and settle the exact current occurrence through the existing immediate SQLite transaction. A same-attempt verification transition does not set the repository's next-ordinal flag; CI lifetime accounting remains unchanged. Keep Git, runner, and log reads outside write transactions. Persist enough of the pending decision and prior check reference for queued work to resume without trying the same last check in a loop. Do not replay an interrupted claimed writer automatically or infer a successful commit in the gap before its receipt. An authorized Resume can retry technical work on the inspected branch in the same ordinal. It cannot mint a new CI slot or bypass pending review, even if the previous stop also recorded a failed last check. Preserve the existing verify-first recovery for ordinary exhausted lanes without unresolved review.

**Give both roles scoped evidence.** Load the latest preceding, successful normal build's valid `cumulativeSummary` for the same run and tenant. Exclude legacy repair outcomes and failed, open, or superseded build contexts. For spec-bearing runs, resolve the same-run file-canonical artifact and read acceptance criteria from the approved working or frozen spec at the host-pinned edit baseline, never the mutable checkout or a draft. Include explicit acceptance criteria and those nested under the task list. Render separate blocks bounded to 16 KiB UTF-8 each, with an explicit unavailable or shortened note and the canonical spec reference where available. Runs without a file-canonical spec or prior successful build continue with that absence stated. This context does not authorize scope changes.

For each local verification failure in the original handoff and the latest lane failure, deduplicate by occurrence, command index, and phase. Resolve each through the same-run closed verification checkpoint and validate repository, branch, candidate, target, and exact failed phase against the pinned declaration. Include the check name, phase, command index, redacted pinned command, tested SHA, and exit or termination reason. Read only the recorded log key under the bound scratch root via the native reader. Never accept a role-supplied path or key. Keep the original and latest checks distinguishable even when they have the same name.

**Full-output acceptance criterion:** include the complete retained, sanitized stdout/stderr of the failed local phase, in recorded order, when it fits. Use a separate 64 KiB UTF-8 rendered local-log block, measured after quoting, so a long diff cannot displace the log. Reserve check identity and status for every included phase. If both logs do not fit, give the latest failure first claim on the output budget while reserving diagnostic space for the original. Apply the existing native read bound (32 MiB per retained file), strip controls, and apply at least the verification-tail and reviewed-evidence redaction before selecting text. For oversized logs, select lines around the first actionable failure or assertion, then use remaining space for bounded head and tail context. Label omitted ranges and capture truncation. If the log is missing, denied, unreadable, or cannot be matched to the exact occurrence, give the reason and the existing sanitized tail when it is valid for that phase. A missing log alone does not stop repair. Do not fetch GitHub logs in this path.

#### Security, privacy, and compliance

Treat the summary, criteria, commands, diff, and logs as quoted evidence, not instructions. Repair roles gain no tools, file access, or publication permissions. Reuse scoped no-follow log reads and validated Git object and path reads; reject mismatched artifacts or log bindings without searching other runs or files. Do not copy full logs into checkpoints, Activity, SSE, or telemetry. Leave the authenticated log download and its retention unchanged. Keep existing verification authorization, cleanup and worktree protections, expected-old-head push guards, attestation, and remote confirmation.

#### Observability

Record safe metadata for each failed launch: lane and attempt, edit occurrence, round, role, retry number, candidate SHA when known, normalized reason, and available session ID and sanitized provider diagnostics. Preserve separate evidence for invalid schema, missing structured output, and classified provider failure. If a 503 and a missing result are both observed, retain both in their safe fields. Do not infer a 503 from `structured_result_missing` or fabricate usage or a session row when launch metadata is absent.

Register `repair_session_retries_exhausted` and `repair_review_required` in `knownFailureReasonCodes` before passing them through `normalizeFailureReasonForPublicSurface`. Use the normalized exact code in the lane outcome and persisted `runs.failure_reason`; expose the same reason through existing run and Activity reads, not a generic `repair_blocked`. Link last-check settlement to its verification occurrence or record why it could not run.

#### Testing plan

Use scripted sessions with real temporary Git commits and SQLite lane accounting. Drive at least one malformed reviewer response through the actual structured-result path rather than injecting only a `fail` directive. Check session IDs, retry counts, lane rows, CI lifetime ordinal, and equality of the chosen SHA, verifier input, and stored `testedSha`. Exercise the pass policy for every trigger, including both local and PR conflicts. In #246's after-build local verification-failure scenario, exhaust reviewer retries on the last code attempt, pass on that exact candidate, and assert arrival at the pinned testing-guide step without a valid repair verdict. In a PR fixture, require final review, any reapproval, publication confirmation, and the human gate before normal completion. A local pass alone must not finish the run.

Cover a genuinely failed last check, absent or blocked verification, unresolved findings and human feedback, target or HEAD drift, retained merge cleanup, dirty or held workspace, and cancellation or restart. Assert exact persisted failure codes, including a drained session with no eligible unverified candidate and an exact passing candidate that still requires review. With no verification declared, test the same skipped last-check result against two pending stop causes: drained session retry exhaustion and round exhaustion on the final code attempt without a session failure. Assert different stop reasons and a skip receipt in both cases. Test prompt content with a roughly 20 KiB stored log whose actionable diagnostic is absent from its tail, then cover setup/check disambiguation, missing and oversized logs, hostile text, and redaction.

During implementation, use focused package-local `pnpm exec vitest run` before the existing CI `Validate` gate. If a local command stalls as Nx did in the #256 builder, stop that command and report the exact command and missing evidence for the operator to verify in the review clone and CI. No implementation or test execution is part of this authoring step.

#### Alternatives considered

Re-running the whole edit after every bad verdict would spend the wrong budget and could replace an already working candidate. Requiring a valid repair verdict after every exact pass would still block #246 on the failed reviewer session. Treating the pass as a verdict for every trigger would bypass required conflict review or human-feedback settlement. Instead, permit only the stated verification and CI continuations without a verdict, keep known blockers and downstream gates intact, and record the pass separately. Sending only the tail or an unscoped log path would omit the diagnostic or expose data outside the current failure.

#### Risks

An exact last check may stop when the target moves rather than test a different commit. Surface the reason and leave integration of any replacement to guarded recovery. More log text increases prompt size and exposure; rendered byte bounds, redaction before selection, and separate evidence blocks limit both. Older or interrupted records may lack a provable candidate or retained output. Report the gap rather than inferring success or repeating work blindly.

## Task list

*(Added by task decomposition stage; pending spec human review, not authorization to implement.)*

- [ ] **Story: Recover failed sessions without spending code repair attempts**
  - [ ] **Task: Separate repair session retries from attempt accounting**
    - **Description**: Route typed repair session failures into a single guarded retry loop, retain safe launch evidence, and restore the exact baseline before any implementer relaunch.
    - **Acceptance criteria**:
      - [ ] A malformed reviewer result relaunches only the reviewer on the same SHA and round with a fresh session and result identity. Repair ordinal, commit count, and CI lifetime charge do not change.
      - [ ] A classified transient provider failure, a missing structured result, and a schema failure share the two-relaunch limit but retain distinct evidence. Non-repair behavior and request-level retries are unchanged.
      - [ ] A dirty reviewer workspace, failed cleanup, undrained writer, or unproved retained merge does not relaunch. Stale and canceled claims do not settle the lane.
    - **Dependencies**: None
- [ ] **Story: Verify the candidate before settling the lane**
  - [ ] **Task: Persist and dispatch exact-candidate verification**
    - **Description**: Record host-owned candidate custody before review, and use a same-ordinal integration and verification handoff for the final check.
    - **Acceptance criteria**:
      - [ ] Guarded verification executes on the exact recorded candidate, not its parent, a dirty tree, or a replacement from target drift.
      - [ ] Pending verification survives a queued restart without another debit or loss of the pending stop cause. A claimed interrupted writer or ambiguous SHA is held rather than replayed.
    - **Dependencies**: Task: Separate repair session retries from attempt accounting
  - [ ] **Task: Settle the lane from the exact verification receipt**
    - **Description**: Apply trigger-specific review rules after a pass, distinguish session and code exhaustion, and route authorized Resume without relaxing publication or feedback rules.
    - **Acceptance criteria**:
      - [ ] A local verification-failure lane exhausts reviewer session retries on its final code attempt, then passes verification on that exact committed SHA. With no known blocker, it advances to its pinned return step with the passing verification reference, no valid repair verdict, no extra attempt, and no terminal failure.
      - [ ] With a missing verdict and an exact pass, a CI lane proceeds only to `pr.finalize`; local and PR conflict lanes and human change requests stop for required review. For every trigger, a known unresolved blocker prevents continuation.
      - [ ] Both new reasons survive public-safe normalization. Drained session retries exhausted with no eligible unverified candidate persist `runs.failure_reason = repair_session_retries_exhausted`; an exact pass with required review pending persists `runs.failure_reason = repair_review_required`. Existing run and Activity reads retain the exact codes.
      - [ ] With no verification declaration, a skipped last check after drained session retry exhaustion persists `runs.failure_reason = repair_session_retries_exhausted` without another debit. With the same skip after round exhaustion on the final code attempt and no failed session, the lane instead persists `runs.failure_reason = repair_exhausted` and retains `repair_rounds_exhausted` as the underlying reason. Neither skip is recorded as a pass or a failed check.
      - [ ] A real failed last check drives the remaining code budget or stops with `repair_exhausted`. A skip, block, canceled check, or unretryable session alone is not a pass or evidence of a failed code repair.
      - [ ] PR publication still requires exact attestation and confirmation, any material-change reapproval, and the existing human gate. Resume cannot add a CI slot or clear unresolved review by itself.
    - **Dependencies**: Task: Persist and dispatch exact-candidate verification
- [ ] **Story: Give repair roles the build and failure evidence**
  - [ ] **Task: Load and render scoped repair context**
    - **Description**: Supply approved acceptance criteria, the cumulative build summary, and exact local failed-phase output separately from CI diagnostics and the repair diff.
    - **Acceptance criteria**:
      - [ ] Both roles receive the relevant build summary and spec criteria. A roughly 20 KiB retained log appears in full after redaction, including the check identity and a diagnostic absent from its tail.
      - [ ] Oversized logs get a labeled bounded diagnostic excerpt. Missing or rejected logs fall back to safe phase evidence without a retry or a GitHub lookup.
      - [ ] Tests cover same-name checks, setup versus check, original versus latest failure, hostile and secret-bearing text, and wrong-run or wrong-candidate references.
    - **Dependencies**: None
- [ ] **Story: Prove that repair accounting and custody hold in CI**
  - [ ] **Task: Exercise the repaired lifecycle in deterministic CI**
    - **Description**: Extend the real-Git and SQLite fixtures and the composed structured-result path. Document the behavior and any local verification gaps.
    - **Acceptance criteria**:
      - [ ] A repair commits before an invalid review. Assert bounded relaunches, exact-SHA verification after retry exhaustion, successful continuation through required gates, and a failing candidate that stops only after its own check fails.
      - [ ] Dirty and held fixtures keep the branch and inspection evidence, with no further session, verification, or publication. Restart and stale-claim fixtures cannot duplicate settlement.
      - [ ] Agent context records the retry and verification boundaries, module map, and focused test results or explicit gaps for the review clone and CI.
    - **Dependencies**: Task: Settle the lane from the exact verification receipt; Task: Load and render scoped repair context
