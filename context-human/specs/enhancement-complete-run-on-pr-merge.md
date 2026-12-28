---
created: 2026-12-28
last_updated: 2026-12-28
status: approved
issue: 232
specced_by: autocatalyst
---
# Enhancement: Complete a run when its pull request merges

## Parent feature

[Review, open, and merge a pull request to complete a run](feature-review-open-merge-pull-request.md) ends a run when its pull request (PR) merges. This enhancement extends [batch reconciliation](enhancement-merged-pr-reconciliation-trigger.md) and [single-PR refresh](feature-refresh-one-pull-request.md).

## What

A tracked PR merge completes an idle run regardless of its step, including failed and canceled runs. If work is active, reconciliation leaves the run alone and checks again later. An authorized operator can also link a failed or canceled run to the merged PR that landed its work. Completion preserves feedback, failure history, and the workspace.

## Why

A run can be sent back for feedback or fail before someone merges its work. It then stays open or failed. Approving or resuming it can repeat work that has already landed. Operators need to record the outcome without editing the database.

## User stories

- An operator can rewind to implementation review, merge the tracked PR, and reconcile the run to `done` without approving it again.
- An operator can link a stopped run to a PR opened outside Autocatalyst.
- A reviewer can see where the run was when the merge was observed and which feedback was left open.

## Design changes

*(Added by design specs stage — frame as delta on the parent feature's design spec)*

```mermaid
flowchart LR
    A[Reconcile or refresh tracked PR] --> C{Eligible merge and idle run?}
    B[Link merged PR by API or SDK] --> C
    C -- Yes --> D[Done and merge in Activity]
    C -- Busy --> E[Retry later]
    A -- Closed without merge --> F[Show close once in Activity]
```

Use the existing run detail and Activity. Show one entry such as **PR #42 merged · observed at Implementation review**, linking the PR and showing the host merge time. For a manual link, show **Linked merged PR #42**, the prior step, and the previous PR link if replaced. Show **PR #42 closed without merging** once. A merge is not approval or a feedback disposition. No new web action or pending-merge state.

## Technical changes

### Affected files

*(Populated during tech specs stage — list files that will change and why)*

- `packages/core/src/{pr-lifecycle,orchestrator,pr-open-handler,code-host,domain-repositories}.ts`, `packages/github-code-host-adapter/src/github-code-host.ts`, and `packages/persistence/src/domain-repositories.ts` — observe host facts and commit completion.
- `packages/core/src/{routes,control-plane-service,pr-system-activity}.ts`, `packages/api-contract/src/`, `packages/sdk/src/client.ts`, and `apps/web/src/runs/pr-system-activity.tsx` — expose linking and project Activity.

### Changes

*(Added by tech specs stage — frame as delta on the parent feature's tech spec)*

**Baseline and selection.** At `eca6934`, `listOpen` has no step filter, but both batch and single reconciliation skip terminal runs. The repair-enabled commit rejects ordinary terminal observations outside `pr.human_review`. The generic merge directive advances from that gate; an unmerged close fails it. GitHub reads `mergedAt` but drops it from `CodeHostPullRequestFacts`; the ordinary checkpoint uses observation time and partial-pair refresh uses PR update time. Carry the real host timestamp through the read adapters. Missing or invalid merge time is retryable incomplete evidence, never a local-clock substitute.

Keep the tenant, count, deadline, and PR cursor bounds. Select open rows on non-terminal, failed, or canceled runs, plus legacy merged rows on those runs that still need completion. Skip completed pairs and ordinary closed rows. Refresh can recheck a known closed row and never admits repair. Match the recorded provider, number, and canonical repository/URL. Keep specialized binding checks and do not fall through on mismatch.

**Idle check and races.** Read the host outside the tenant/run mutation lock. Under the lock, recheck the live run, occurrence, target, and PR binding. Combine `workspaceHeld` with the busy checks used by `set-step`: dispatch reservations and queued/running jobs, docs operations, and repair attempts and holds. If work is active or an existing hold is unresolved, change nothing. Batch moves on; refresh and link return retryable `run_busy`. Do not cancel or drain work. If approval reserves work first, defer; if completion wins, the existing terminal/source checks reject stale approval. Do not follow a manual link across Resume or a changed binding.

`workspaceHeld` alone misses ordinary agent reservations. Even the combined checks cannot prove that a detached writer exited after cancellation or restart. Where existing custody shows an unresolved writer, defer; an abort or empty queue is not exit proof. An untracked surviving writer remains a limitation. This change adds no fence, restart proof store, or subprocess custody.

**Specialized paths.** Leave existing repair-lane, legacy attempt, and non-draft recovery merge handling in place where it already completes the run. Do not add a competing completion route around a busy repair. For idle, identity-matched drafts or draft recovery that currently fail solely because the PR merged, send the verified merge to the shared operation instead. Keep binding failures and existing in-work publication checks. Exact-candidate attachment still requires an open exact match; do not auto-attach an untracked merged PR.

**One completion transaction.** Reconcile, refresh, and link use the same guarded SQLite operation for stopped runs. Recheck tenant, run state, source occurrence, expected PR binding, and canonical PR ownership at commit. Close the actual open occurrence and record its duration if present; leave closed history intact. Mark the known PR merged, or insert or replace the single PR row for linking. Clear former publication bindings on replacement. Open one `done` occurrence with `pull_request_merged`, provider, number, URL, host `mergedAt`, local `observedAt`, source step and occurrence, and observation source. Save the former PR number and URL on replacement. Keep the existing PR-review checkpoint shape for readers and render only one merge entry. Set the run terminal and `done`; keep `failureReason` and archive state. Do not write feedback. Notify only after commit. No schema migration, agent work, host write, or teardown. Direct `done` teardown can delete files today but has no production lifecycle caller. Leave it unchanged; future cleanup must use the saved prior step and preserve failed-run retention.

**Unmerged close.** Mark the PR row `closed` once and use its saved update time and identity for Activity. At `pr.human_review`, retain `pull_request_closed_without_merge`; elsewhere leave the run in place. Preserve close evidence in the completion checkpoint if the row later changes. Guarded recorded publication already rejects non-open rows, and draft promotion checks PR state; add only the missing early check for a stored close where `pr.open` can fall through, before any write. Do not gate earlier steps.

**Link API.** `POST /v1/runs/{id}/pull-request/link` accepts strict `{ "url": "https://github.com/OWNER/REPO/pull/42" }`. Add SDK `linkRunPullRequest(runId, { url })`. Require a human authorized for the tenant's run. Use the project's authorized host target, not the input URL as a network destination. Allow failed and canceled runs without unarchiving. Require a merge into the project's repository and exact base branch, plus either a host-reported closing reference to the exact tracked issue or the exact stored run branch in that same head repository. Compare repository names case-insensitively; compare refs exactly. This works for squashed or recreated commits without comparing SHAs. A wrong closing reference or reused branch can give a false match; this is operator-attributed ownership evidence, not a content check. A fork branch name alone is insufficient.

If replacing a different recorded PR, read it once. Replace only on an affirmative open or unmerged-closed result; refuse if merged or unreadable. The host can merge it after that read. Guard canonical ownership against other same-tenant runs, including archived runs, in the write transaction and competing attachment writes. Do not reveal the other run. Same-PR replay on `done` returns the stored pair with no read, write, or event.

Return `200 { run, pullRequest }`; `400` for malformed input or unsupported URLs; `401/403` for auth; `404` for missing or out-of-tenant runs; `409` with `details.reason` for `run_ineligible`, `run_busy`, `binding_changed`, `wrong_repository`, `wrong_base_branch`, `pr_not_merged`, `work_not_proven`, `previous_pr_merged`, or `pr_owned_by_another_run`; `502` for unreadable or incomplete host evidence and `500` for unexpected local failure. Use sanitized messages and existing logs.

#### Contract edits for owner approval

In `context-human/concepts/commands.md`, change “The service provides five authenticated operator actions:” to “The service provides six authenticated operator actions:”. After **Rename**, add:

- **Link a merged pull request.** Complete a failed or canceled run whose work was merged in a pull request that the run doesn't track. The pull request must be merged into the project's base branch. It must also close the run's issue or come from the run's branch. The run becomes `done` and keeps its history and failure reason.

Under **Relationships**, replace the `api` bullet with:

- `api` — owns the resource surface these actions live in: `cancel`, `archive`, `unarchive`, `set-step`, and linking a merged pull request are action sub-resources, rename uses `PATCH /v1/runs/{id}`, and reads are ordinary REST endpoints.

Under **Constraints and decisions**, replace the built-in set bullet with:

- The built-in action set is cancel, archive, unarchive, set step, rename, and link a merged pull request.

In `context-human/concepts/feedback.md`, after the paragraph starting “The precondition for advancing”, add:

A merged pull request can end a run while feedback is still open. That feedback keeps its status.

Leave `domain-model.md`, `trackers.md`, and `workspace.md` unchanged.

## Task list

*(Added by task decomposition stage)*

- [ ] **Story: Finish stopped runs with tracked PRs**
  - [ ] **Task: Carry terminal facts and commit once**
    - **Description**: Pass host merge time through adapter reads and implement the guarded transaction.
    - **Acceptance criteria**:
      - [ ] Test invalid merge time, atomic rollback, one `done`, distinct host and local times, and unchanged failure history and feedback.
    - **Dependencies**: None
  - [ ] **Task: Wire reconcile and refresh**
    - **Description**: Apply the idle checks, bounded selection, specialized routing, and one-time close handling.
    - **Acceptance criteria**:
      - [ ] Test rewind and merge with open feedback, failed and canceled tracked runs, idle draft and recovery outcomes, and a second batch pass with no new read or write for the completed pair.
      - [ ] Hold a build, verifier, and repair active in turn; verify no change until idle. Order both sides of the approval race and test unresolved holds.
      - [ ] Test unmerged close at and away from PR review, one Activity entry after refresh, and publication refusal before a host write.
    - **Dependencies**: Task: Carry terminal facts and commit once
- [ ] **Story: Link a merged PR and show the result**
  - [ ] **Task: Add the link API and SDK**
    - **Description**: Verify ownership, handle insert or replacement, and use shared completion.
    - **Acceptance criteria**:
      - [ ] Test failed and canceled runs without a PR row, renamed branch and squash via issue closure, same-repository branch match, and replacement after one read with the old link retained.
      - [ ] Test each refusal above, including fork branch, unreadable or merged former PR, and competing claims. Replay changes nothing. Completion starts no work, makes no host writes, and leaves uncommitted files and the branch intact.
    - **Dependencies**: Task: Carry terminal facts and commit once
  - [ ] **Task: Project durable Activity**
    - **Description**: Render merge and close in existing Activity; apply only approved passages and update the agent code map.
    - **Acceptance criteria**:
      - [ ] After reload, show `done`, merged PR, source step, real merge time, and previous PR when replaced. Use fake clocks, provider fixtures, and controlled promises in tests, not live calls or sleeps.
    - **Dependencies**: Task: Wire reconcile and refresh; Task: Add the link API and SDK
