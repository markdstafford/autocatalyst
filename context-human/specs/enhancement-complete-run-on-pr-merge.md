---
created: 2026-12-28
last_updated: 2026-12-28
status: draft
issue: 232
specced_by: autocatalyst
---
# Enhancement: Complete a run when its pull request merges

## Parent feature

[Review, open, and merge a pull request to complete a run](feature-review-open-merge-pull-request.md) owns the run's pull request (PR) and ends the run when it merges. This enhancement extends [bounded reconciliation](enhancement-merged-pr-reconciliation-trigger.md) and [single-PR refresh](feature-refresh-one-pull-request.md). It works with the existing [repair lifecycle](feature-pr-integration-and-ci-repair.md) and [early draft publication](enhancement-draft-pull-request-at-build-convergence.md).

## What

A verified merge completes the run that owns the PR, even if the run has moved away from PR review or has failed. An operator can also link a failed or canceled run to the merged PR that contains its work, including when the run has an earlier, unmerged PR on record. The run keeps its history, and Activity shows where it was when Autocatalyst observed the merge. A PR closed without merging is never a completion.

## Why

A person can merge a PR while its run is back at implementation review, in repair, or already failed. The run can remain stuck even though its work has landed. Approving stale work can repeat publication, and Resume does not record a merge. Operators need to record the result without editing the database or risking uncommitted work.

## User stories

- An operator can send a run back to implementation review, merge its PR, and reconcile it to `done` without approving it again.
- An operator can see a run finish after a merge interrupts active work and see which feedback was left unaddressed.
- An operator can link a failed or canceled run to the PR that landed its work, even if an earlier draft or closed PR is on record.
- A reviewer can distinguish a merge, an unmerged close, and a merge waiting for work to stop in Activity after reloading the run.

## Design changes

*(Added by design specs stage — frame as delta on the parent feature's design spec)*

```mermaid
flowchart LR
    A[Merge a tracked PR] --> B[Reconcile or refresh]
    C[Submit merged PR URL for a failed or canceled run] --> D{Link evidence valid?}
    D -- No --> E[Return the reason]
    D -- Yes --> F{Run work stopped?}
    B -- Merged --> F
    B -- Closed unmerged --> G[Record closure in Activity]
    F -- Yes --> H[Show done and merge in Activity]
    F -- Not confirmed --> I[Show completion pending and how to retry]
```

Use the existing run status, PR link, and Activity component. Show one durable merge entry, such as **PR #42 merged · observed at Implementation review**, with the link and provider merge time. For a manual link show **Linked merged PR #42** and the prior state, such as **Failed**. If linking replaced an unmerged PR, show a **Previous PR** link; the primary link points to the PR that merged. None of these entries implies approval, successful verification, or fixed feedback.

Show **PR merged; waiting for run work to stop** while a stop is pending. If the stop cannot be established, say that the execution host needs inspection. Show **PR #42 closed without merging** once. At PR review the close fails the run; elsewhere it does not move the run when observed. If the operator later approves forward, intermediate docs, integration, and verification can still run; the recorded close blocks final review and publication. Linking is API and SDK only. No new screen, button, or dialog.

## Technical changes

### Affected files

*(Populated during tech specs stage — list files that will change and why)*

- `packages/core/src/{pr-lifecycle,orchestrator,pr-open-handler}.ts` — share merge completion, retry pending stops, and guard PR work after an unmerged close.
- `packages/core/src/code-host.ts` and `packages/github-code-host-adapter/src/github-code-host.ts` — carry provider merge time and read structured issue-closing references on demand.
- `packages/core/src/domain-repositories.ts` and `packages/persistence/src/{domain-repositories,repair-lane-repository,pr-ci-repair-repository}.ts` — select reconciliation candidates, add guarded completion, and reuse repair retirement writes in the same transaction.
- `apps/control-plane/src/{server,native-history-launch,publication-git,verification-lease}.ts` and existing runner and verification adapters — reuse stop and restart custody checks; cover mutating child calls that lack durable exit evidence.
- `packages/core/src/{routes,control-plane-service,pr-system-activity}.ts`, `packages/api-contract/src/{pull-request,openapi,run-system-activity}.ts`, `packages/sdk/src/client.ts`, and `apps/web/src/runs/pr-system-activity.tsx` — expose the link action and show durable Activity.
- `packages/execution/src/workspace.ts` and `packages/execution/src/internal/workspace-teardown.ts` — make direct teardown honor saved retention evidence. Do not add a production teardown caller.

### Changes

*(Added by tech specs stage — frame as delta on the parent feature's tech spec)*

#### Baseline and boundaries

At `eca6934`, `listOpen` filters by tenant and PR state, not run step. `reconcileSinglePullRequest` rejects terminal runs before reading. After its specialized repair paths, the repair-enabled path rejects terminal observations outside `pr.human_review`. The ordinary merge directive is `advance`, not a jump to `done` from arbitrary steps; ordinary close fails with `pull_request_closed_without_merge`. GitHub's adapter reads the merge timestamp when mapping state, but `CodeHostPullRequestFacts` drops it. The ordinary checkpoint uses the observation clock, and partial-pair refresh uses the PR update time.

The [workspace teardown primitive](feature-safe-workspace-teardown.md) removes implementing worktrees and local branches on a direct `done` call and retains them on a `failed` call. No production lifecycle caller invokes it at this revision. There is no configured retention window or workspace garbage collector. This enhancement does not wire teardown into completion or implement window enforcement.

Keep the existing bounded ticker, reconcile endpoint, CI admission criteria, `/v1` contracts, principal authorization, and SQLite write authority. Do not search the code host for unknown PRs, start a new run, compare trees or commits, add a code host, or perform a bulk correction. Completion and linking make no code-host writes. Reuse the one-PR-per-run record, occurrence checkpoints, and the existing run, feedback, and attempt records. No table or column is needed.

#### Verify the PR and choose its owner

- **Known PR:** Read through the authorized target. Match provider, number, and canonical base repository and URL to the run's PR. Retain applicable draft, repair, and recovery repository, branch, and base pins. A changed head SHA does not invalidate a merge of the same bound PR. Do not require current CI evidence, a readable worktree, or a matching local candidate. A failed identity check in a specialized path must not fall through to a weaker one.
- **Host merge time:** Pass the provider's validated `mergedAt` through plain, CI, draft, and publication reads. Missing or invalid time on a merged result is retryable incomplete evidence. Never substitute `updatedAt` or the observation clock. Do not rewrite historical completed runs.
- **Manual link:** Require a merge into the project's own repository and configured base branch. Require either a provider-reported closing reference to the run's exact tracked issue (provider, repository, and number) or an exact match to the stored run branch in the same head repository as the project. A same-named fork branch does not qualify by branch alone. Use stored run metadata and structured closing references, not a live checkout, PR prose, or issue mentions. Bound lookup and pagination to the request deadline. Either positive match suffices; incomplete results are not proof of absence.
- **Replace a different recorded PR:** Allow only on the manual failed/canceled path. Verify the new PR, then read the former PR by its recorded identity. An affirmative `open` (including draft) or unmerged `closed` result allows replacement. A merged result refuses with `previous_pr_merged`; an unreadable result is a retryable read failure, not evidence of an unmerged PR. Re-read the former PR after work drains and just before the guarded write. If it now reports a merge, refuse replacement and move the pending completion to the former, already bound PR. Preserve retryable pending evidence for that PR if its merge time is not yet available. This works even if the former row is locally `closed`. Compare both bindings and ownership at commit. A provider merge can still race the last read, so record the evidence that justified replacement. Never modify the former PR on the host. After replacement it is historical, not a second watched PR.

A closing reference can be wrong and a branch can be reused. This rule checks ownership, not contents or sign-off. Limit linking to authorized humans and reject conflicting ownership. In prior corrections, 15 of 16 cases had a closing reference, only 8 had a matching branch, and one PR could not be read. The reference arm allows renamed branches, squashed commits, and recreated commits without requiring matching SHAs.

#### Fence and stop work before completion

The orchestrator owns one completion operation for reconcile, refresh, publication, and manual linking. It does not use generic workflow `advance`, create a synthetic PR review occurrence, or reopen a terminal run.

1. Read the host outside the per-run mutation lock. Under the lock reload the run, current occurrence, PR identity, and project target or pin. If the same PR is still bound, a merge remains valid across a step change. Record the live step and time on first acceptance of the observation. If ownership or target changed, revalidate instead of applying stale evidence.
2. Persist private `pendingPullRequestMerge` evidence in the current occurrence's checkpoint. Include the source occurrence, PR evidence, observation time and source, the linking principal for manual links, and the expected former PR identity if replacing. The marker fences dispatch, continuations, approvals, recovery, feedback writes, and guarded workspace or provider mutations. Restore the fence before startup dispatch or recovery. Process a pending completion before considering ordinary observations for that run; a replacement must not revert to checking the former PR as the completion target, except when the former PR is itself found merged.
3. Cancel queued work and signal admitted work, including retained agent sessions, through existing stop paths. Wait outside the mutation lock and within the pass or request budget. A job that sees a merge records the fence and exits without advancing or publishing; it does not wait for its own exit. If approval wins before the fence, drain the work it admitted and complete from the resulting occurrence. If the fence wins, approval returns a retryable conflict and starts nothing. Late results cannot commit in either case.
4. Require acknowledged exit or positive proof of no writer. An abort signal, released queue slot, expired timeout, or empty registry after restart is not proof. If the stop is inconclusive, preserve the run and PR states and the fence. Return `stop_unconfirmed` on the operator path and retry through reconcile, refresh, or the same link request. Keep reads available. Never rerun work to prove it stopped.

| Work | Proof after restart |
| --- | --- |
| Agent session, including an agent in repair | Reuse `native-history-launch.ts` recovery and private conversation writer markers. The supervisor must report `sealed_and_exited` for the exact writer. Retire same-run live conversation leases while stopping. A backend without that supervisor needs a confirmed stop or a durable process-owner check that proves its local writer scope exited. A known started writer with missing markers or no independent exit proof remains unknown. An occurrence proved never admitted has no writer to stop. |
| Native or VM verification | Reuse occurrence-bound `executor.workspaceHeld(repoRoot, occurrenceId)` and `verificationLeaseHeld`. Native work requires the recorded boot, process identity, and group checks to clear. A launched VM requires the matching launcher stop receipt and the existing lease's process and job checks. A missing workspace path is not proof for started work. Explicit inspection holds do not expire. |
| Repair integration and publication | Use the existing publication Git integration lease and `verificationLeaseHeld` owner/group check, plus the agent and verifier checks for that attempt. Reuse process-group custody for mutating Git, docs, and code-host subprocesses not already covered, including push and draft promotion. Record custody before a child can issue a write. After exit, read the bound PR/ref to record confirmed effects of an outstanding intent or preserve it as unconfirmed. The host read alone is not proof of exit. Do not replay an intent or undo a request already accepted by the host. An idle checkout or merge conflict is not evidence of a live writer. |

If proof never arrives, Activity identifies the unresolved kind of work without private process details. An authorized host operator can inspect and drain the exact writer scope, restore the supervisor or launcher needed to produce normal exit proof, and retry. For recorded host-contained processes, the existing identity check may prove exit after a verified host reboot. A control-plane restart alone does not. Leave unprovable legacy writers and inspection holds fenced for host support. There is no force-clear, lease deletion shortcut, or cleanup while proof is missing.

#### Commit once, in one transaction

After drain, use one immediate SQLite transaction. Compare tenant, run state, source occurrence, pending evidence, expected PR binding, and canonical ownership again. In that transaction:

- End the actual open occurrence at local completion time and record its duration. Preserve unrelated checkpoint data and earlier closed occurrences, including failed and canceled history. Consume the pending marker. Supersede active repairs and release their slots without refunding attempts. Retire pending recovery, CI rerun, publication, and docs continuations without replay or inferred approval. Do not undo recorded effects.
- Update the bound PR to `merged`, insert a verified PR for a manual link without a row, or update the one row to the replacement PR. In a replacement, snapshot the former provider, number, URL, branch, draft and publication binding, last verified unmerged state, and observation time. Clear former-PR-only live fields from the current row. Use the run owner and tenant for a new row. Check for another same-tenant owner of the canonical new URL inside the write transaction, including archived runs. Apply the same guard on normal attachment writes so concurrent linking or publication cannot claim a PR twice.
- Set all `open` and unconfirmed `addressed` feedback to `wont_fix` across targets. Append one system-attributed note per item: **The pull request was merged outside the run. This feedback was not confirmed as addressed.** Preserve already dispositioned feedback and threads.
- Open one `done` occurrence. Write the same `pull_request_merged` facts (`provider`, `number`, `url`, `mergedAt`) on the closed source at `pr.human_review`, and on `done` for other sources. Include source step and occurrence ID, `observedAt`, observation source, and replacement history if applicable. Store the teardown decision on `done`. Use the local clock for transitions and durations, not the provider merge time. Set the run to `currentStep: done`, `terminal: true`; preserve `failureReason`, archive state, and unrelated fields.

Publish the existing state-change notification and invalidate run detail only after commit. Activity reads durable evidence, not event delivery. A failed transaction rolls back all completion writes and leaves the fence retryable. A repeated link to the same canonical PR on a `done` run returns the saved pair without host reads, rewrites, new feedback dispositions, or new notifications. A `done` run cannot link a different PR.

#### Reconciliation and closed PRs

For each tenant, select one candidate per eligible run: either a current occurrence with pending merge evidence **regardless of whether its PR row is open, closed, merged, or absent**, or a known `open` or legacy `merged` PR paired with a non-terminal, failed, or canceled run. Select by joining existing records and reading the checkpoint marker; validate the full marker before acting. Use a stable run creation time and ID cursor across the combined set, under the same count and deadline budget. Advance the cursor past a blocked candidate. Do not scan ordinary closed rows or completed pairs. Pending evidence is a previously authorized decision to finish a specific PR, not permission to discover any PR on the host. Recheck its binding at completion, including the former-PR read on a replacement. Never admit CI for a pending completion or terminal run.

| Path | Behavior |
| --- | --- |
| Batch reconcile | Resume pending completions, including a replacement or refresh whose recorded PR is still `closed`. For a legacy `merged` row without pending evidence, read the host for actual merge time before completing. Count each newly committed merge or newly recorded close once; use the existing failure result for an incomplete read, unconfirmed stop, or failed commit. Completed pairs drop out of selection. |
| Targeted refresh | Prefer pending completion for the run; otherwise read only its known PR, including a previously closed PR that later merged. Never admit repair. Replay an already completed pair without a host read. Return a retryable conflict if stop remains unconfirmed. |
| First unmerged close | Change the row to `closed` and save its observation time. At `pr.human_review`, commit `pull_request_closed_without_merge` with the PR update. Elsewhere, do not move the step, change feedback, or admit more PR work simply because the close was observed. Activity uses the saved close time and a stable key based on canonical PR identity. Repeated reads do not rewrite the close. Carry the evidence into the completion checkpoint if the row later becomes merged or is replaced. |
| Forward progress after an off-gate close | Keep existing approval, docs, `pr.integrate`, and `pr.verify` scheduling. Do not fail the run at implementation approval just because the PR is closed. Guard final review before dispatch at `pr.finalize`, and check again before any PR effect at `pr.open`. A stored close fails with `pull_request_closed_without_merge` instead of starting final review or publication. If closure races entry to `pr.human_review`, fail at the guarded transition or check rather than waiting for batch. An already running final review applies the same guard on its next result. No earlier step may mutate or repair a closed PR. Reopening on the host alone does not restart publication; an operator can merge it and refresh, or link a different merged PR once the run is failed or canceled. |
| Repair lanes and legacy attempts | Keep existing binding and terminal observation paths, and replace their direct merged-to-`done` writes with common stop and completion. Do not add a second generic decision. An off-gate close no longer uses the repair terminal-to-failed shortcut; block further PR effects and apply the close guard when the run next needs the PR. |
| Recovery and exact-candidate publication | A verified merge of an already bound PR at a pause or during publication uses the shared operation without certifying the local candidate. Keep recovery receipts. Exact-candidate selection or attachment still needs an open exact match. An unbound merged PR found during selection remains ineligible for automatic attachment; use explicit linking after failure or cancellation. |
| Drafts | Keep exact-head and workspace checks for sync, approval, promotion, and CI. Check terminal state read-only using the recorded draft identity. Replace draft failure on a verified merge, including in draft recovery. Preserve unrelated draft binding failures. Do not promote or open another PR after accepting a merge. |

#### Workspace retention

Merge completion never calls teardown, prunes files, commits pending edits, or deletes a branch. Record the cleanup decision in the `done` checkpoint. For a writer-free completion from `pr.human_review`, record eligibility for ordinary direct teardown. For a prior failed or canceled run or another off-gate completion, record `retain_failed_style` and `retentionStartedAt`. Use the prior terminal occurrence's start for failed/canceled runs and the local completion time for other off-gate runs. Do not use the host merge time or rewritten run `updatedAt`. This is input for a future retention policy, not a countdown or cleanup trigger.

At the internal direct teardown boundary, an implementing `done` request must carry a decision derived from the saved `done` checkpoint for that run. `retain_failed_style` returns `retained` without Git or prune calls. An absent, mismatched, or unreadable decision also retains; `terminalStep: done` alone is not permission to delete. Only explicit ordinary eligibility permits the existing destructive path, still subject to writer checks. Leave `failed`, `canceled`, and non-implementing teardown policies unchanged. Do not add an automatic caller, retention settings, an expiry check, or a collector. The retention decision does not expire in this enhancement.

#### Link API and authorization

`POST /v1/runs/{id}/pull-request/link` accepts strict `{ "url": "https://github.com/OWNER/REPO/pull/42" }`. Add SDK `linkRunPullRequest(runId, { url })` using the shared schema and standard client errors. Require HTTPS, supported host, repository coordinates, and a positive safe integer PR number, without userinfo, custom port, query, or fragment. Compare repository coordinates case-insensitively and Git refs exactly. Build requests from the authorized target, not the supplied network destination. Only a human authorized for the run's operator actions can link. Allow failed or canceled runs, including archived ones without unarchiving. `done` allows only same-PR replay. Known-PR watching keeps existing reconcile authorization.

| Status | Outcome |
| --- | --- |
| `200` | `{ run, pullRequest }` with a durable `done`/`merged` pair, including same-PR replay. |
| `400` | Invalid body, unsupported URL or host, or invalid PR number. |
| `401` / `403` | Missing authentication or principal not permitted to link. |
| `404` | Run missing or outside the caller's tenant. |
| `409` | `details.reason`: `run_ineligible`, `wrong_repository`, `wrong_base_branch`, `pr_not_merged`, `work_not_proven`, `previous_pr_merged`, `pr_owned_by_another_run`, `binding_changed`, or `stop_unconfirmed`. Give an actionable message for each. |
| `502` | `pull_request_check_failed` for a required former or new PR read: missing credentials, host authentication failure, not found at the target, provider unavailable, or incomplete evidence. |
| `500` | Unexpected local failure. |

Do not disclose another run's identity in conflicts. Use sanitized reason codes in existing logs; do not expose provider payloads, credentials, PR bodies, issue text, or private workspace and process evidence. Keep Activity tenant-scoped.

#### Contract edits for owner approval

Approve these exact passages before implementation. Leave frozen specs and ADRs unchanged.

- `context-human/concepts/domain-model.md`, **Feedback**: after the gate sign-off paragraph add: “A verified PR merge is not sign-off. Merge completion closes open and unconfirmed feedback as not fixed and records why.” Under **Pull requests**, replace the full paragraph through “links (below).” with: “A `PR` belongs to one run and stores provider, number, URL, state, and branch. The run's links record which spec it implements and which issue it closes. Autocatalyst can open a PR or an operator can link it after merge. An operator can replace a verified unmerged PR when linking the PR that landed a stopped run's work. The former PR stays in the run's history. A verified merge can complete a run from any step. Completion keeps the earlier history and failure reason.”
- `context-human/concepts/feedback.md`, **Gating at a human-review gate**: after the precondition paragraph add: “A verified PR merge does not pass the gate. It ends the run and records a non-fix disposition for feedback still awaiting confirmation.”
- `context-human/concepts/trackers.md`, **The code-host port and the pull-request record**: change the `read` comment to “workspace-free PR facts, including merge time.” In the paragraph after the port example replace from “a bounded check” through “run as well.” **including the final period** with: “a bounded check reads known open PRs, including those on runs that failed, were canceled, or moved away from PR review. A verified merge ends the run. A close without merge fails the run at PR review. At another step the service records the close without moving the run. The run fails if it later tries to publish through that closed PR.” Keep the surrounding rules about PR record creation and updates, causing or detecting merges, and not watching issues.
- `context-human/concepts/commands.md`, **The operator actions**: replace the opening sentence with “The service provides these authenticated operator actions:” and add: “**Link merged pull request.** An authorized human can link a failed or canceled run to a merged PR in the project's repository and base branch. The PR must close the run's tracked issue or come from the run's branch in that repository. If a different PR is already on record, it must be verified unmerged. The action completes the run without starting work or writing to the code host.” Under **Relationships** replace the `api` bullet with: “`api` — owns the action endpoints for cancel, archive, unarchive, set step, and linking a merged PR. Rename uses `PATCH /v1/runs/{id}`. Reads are ordinary REST endpoints.” Under **Constraints and decisions** replace the built-in set bullet with: “The built-in action set is cancel, archive, unarchive, set step, rename, and link merged pull request.” Under **Archive changes visibility** replace the workspace reclamation paragraph with: “Workspace reclamation is independent of archive. The callable teardown primitive handles terminal workspace policy. Scheduled collection is planned (see `workspace` and ADR-021).”
- `context-human/concepts/workspace.md`, **Retention and reclamation**: replace the `done` row with “`done` (merged from PR review) | eligible for direct teardown after writers stop | eligible for deletion by direct teardown” and add “`done` (merged from another step) | retained by direct teardown | retained by direct teardown” as a second table row. Replace the opening sentence of the next paragraph through “prune-on-merge step.” with: “Merge completion does not call teardown. Direct teardown may reclaim an implementing run completed at PR review after its writers stop. A run completed by merge from another step records failed-style retention. The start is the earlier failed or canceled stop if there was one, or completion otherwise. Direct teardown keeps the workspace and branch when the saved decision requires retention or cannot be verified.” Keep the ordinary failed and canceled policy text. Replace the two paragraphs from “Two retention windows” through the closing parenthesis after “git gc” with: “The planned retention policy has separate worktree and branch windows. A future workspace collector will use the saved retention class and start time and respect writer holds. Retention windows, scheduled collection, and automatic terminal teardown are not implemented.”

#### Verification and tradeoffs

Use fake clocks, host fixtures or realistic fake `gh`, transactional SQLite tests, and manually released promises to order stop, approval, and publication. Do not use real delays or provider calls. Verify the full rewind-and-merge flow from `pr.human_review` through `set-step` to `implementation.human_review`, including Activity after reload. Atomic completion avoids partial PR/run updates. The provider and SQLite cannot share a transaction: the fence prevents new effects and drains issued work, but cannot retract a request already accepted by the host.

## Task list

*(Added by task decomposition stage)*

- [ ] **Story: Complete known PRs from any eligible step**
  - [ ] **Task: Carry verified terminal facts**
    - **Description**: Preserve provider merge time and PR identity through observation paths. Add bounded, structured issue-closing evidence for linking.
    - **Acceptance criteria**:
      - [ ] Test open, closed unmerged, valid merged, and incomplete merged facts in plain, CI, draft, and publication reads.
      - [ ] Test canonical repository and issue identity, incomplete pagination, and sanitized errors.
    - **Dependencies**: None
  - [ ] **Task: Persist merge completion atomically**
    - **Description**: Implement the guarded transaction and reuse repair and recovery retirement writes within it.
    - **Acceptance criteria**:
      - [ ] One transaction ends the actual source, opens one `done`, changes or inserts the PR, dispositions pending feedback, retires active continuations, and preserves failure history.
      - [ ] An injected fault rolls back all completion writes; concurrent claims of the same PR yield at most one owner.
      - [ ] Tests distinguish provider merge time from local observation and completion times and show no synthetic review gate.
    - **Dependencies**: Task: Carry verified terminal facts
  - [ ] **Task: Fence and drain interrupted work**
    - **Description**: Persist pending evidence before stopping work. Reuse durable exit checks and cover mutating subprocesses without custody.
    - **Acceptance criteria**:
      - [ ] Build, verification, active repair, and in-flight publication stop or drain before `done`. Late results cannot advance or publish.
      - [ ] After restart with no in-memory reservations, exact supervisor exit, verifier lease retirement or VM stop receipt, and publication process-group retirement unblock their respective cases. Missing or mismatched proof leaves the fence and identifies unresolved work.
      - [ ] Tests order approval on each side of the fence and show completion starts no work and writes nothing to the code host.
    - **Dependencies**: Task: Persist merge completion atomically
  - [ ] **Task: Route reconciliation and close outcomes**
    - **Description**: Select pending and ordinary candidates under one bounded cursor. Share terminal handling and guard PR work against a saved unmerged close.
    - **Acceptance criteria**:
      - [ ] Cover merge at implementation review, active repair, draft and recovery pauses, a failed known PR, and a historical partial merged row. A second pass after completion makes no host read or write for that pair.
      - [ ] With a locally closed row, have refresh accept a merge but fail to confirm stop. A later bounded batch, after writer exit, completes the run once. Also cover a pending manual replacement on a closed row, a pending link without a row, and selection skipping a closed row with no pending evidence.
      - [ ] Unmerged close at PR review keeps the existing failure. Close at implementation review stays there and reports once; approving forward may run normal intermediate steps but fails before final review or publication. Cover an already queued `pr.open` and a race entering PR review.
      - [ ] Stale or mismatched bindings never complete; refresh admits no repair.
    - **Dependencies**: Task: Fence and drain interrupted work

- [ ] **Story: Link the PR that landed a stopped run's work**
  - [ ] **Task: Expose the guarded link operation**
    - **Description**: Add the authorized route, shared contract, service and SDK support, and guarded replacement of a verified unmerged PR.
    - **Acceptance criteria**:
      - [ ] Link failed and canceled runs without a PR row. Test a renamed branch and squash with a tracked issue, and an exact same-repository branch without an issue.
      - [ ] Link a different merged PR for a failed run with an open draft and a canceled run with a closed PR. Preserve the former PR in history and make no host writes.
      - [ ] Cover each refusal reason and error status. Refuse an unreadable or merged former PR and catch the former PR merging between the first read and the post-drain read. Complete from the former PR without replacement in that race.
      - [ ] Same-PR replay returns the saved pair with no host read, new step, feedback change, or notification. No web link action is added.
    - **Dependencies**: Task: Fence and drain interrupted work
  - [ ] **Task: Preserve workspace retention without scheduling cleanup**
    - **Description**: Save durable eligibility or failed-style retention on `done` and enforce the decision at the direct teardown boundary.
    - **Acceptance criteria**:
      - [ ] A linked failed or canceled run and a non-terminal off-gate run retain existing worktree contents, scratch, and local branch after completion and restart. Test the saved class and start time against the correct prior stop or local completion time.
      - [ ] Direct implementing `done` teardown using the reloaded retention decision returns `retained` with no prune or Git calls. Missing, unreadable, or mismatched evidence also retains. The explicit ordinary PR review decision still allows the existing writer-checked path.
      - [ ] There is no new production teardown caller, retention setting, window enforcement, or scheduled collection.
    - **Dependencies**: Task: Persist merge completion atomically
  - [ ] **Task: Project Activity and verify the full flow**
    - **Description**: Render durable merge, pending-stop, and close evidence in existing Activity. Apply only owner-approved contract edits and update the agent code map and decisions.
    - **Acceptance criteria**:
      - [ ] After reload, Activity shows the step at observation, real merge time, manual link distinction, and former PR where applicable, without duplicate entries on retries.
      - [ ] The rewind-and-merge flow shows `done`, a merged PR row, and dispositioned feedback. Its closed-unmerged variant stays put until the publication boundary and reports the close once.
      - [ ] All lifecycle and transport tests use deterministic clocks, fixtures, and barriers rather than sleeps or live provider calls.
    - **Dependencies**: Task: Route reconciliation and close outcomes; Task: Expose the guarded link operation; Task: Preserve workspace retention without scheduling cleanup
