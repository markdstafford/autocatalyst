# Documentation compaction and review

The backend is opt-in. The built-in workflows do not include docs review. The production-path
workflow fixture is in `apps/control-plane/src/fake/fake-mode.integration.spec.ts` and uses
`ControlPlaneServerOptions.workflowResolver` and `fakeDocsResult`. Fake mode still invokes the
scripted provider through structured capture, required-array and disposition checks, the host Git
port, and SQLite; it does not synthesize approval or infer an empty proposal from missing output.

## Evidence and ownership

- New two-root workspaces record the full provisioned commit in
  `run_workspace_metadata.provisioned_base_sha`. The existing base ref is only a display/comparison
  hint for non-docs flows. Do not resolve a legacy moving ref as a substitute for a missing pin.
  `packages/execution/src/workspace.integration.spec.ts` checks that the pin equals the fetched
  upstream branch's commit, not just that a SHA is present.
- `DefaultOrchestrator` pins the implementation approval occurrence and head before starting
  `docs.update`. Docs revisions retain the comparison and implementation pins but carry forward the
  verified agent-context head. An existing PR return uses the last verified host publication of that
  PR, not a freshly fetched default branch.
- `docs-compaction.ts` runs bounded result correction. The server exposes a read-only snapshot of
  the pinned Git tree and the approved diff, spec and issue/feedback evidence. Both the producer
  occurrence and session attempt scope the result filename. Provider text and file contents are
  private at the runner-event boundary.
- Real dispatch requires a configured `(docs.update, implementer)` route and a resolved
  `mm:compaction` skill. Micromanager #69 is not present in the pinned or locally available upstream
  repository. Do not substitute a prompt-only method or fabricate upstream bytes. Once released,
  update the immutable selection and catalog and use [the runtime sync and verification
  commands](micromanager-runtime.md). This is separate from configuring the route.

## Custody and recovery

- The open gate checkpoint selects a scoped, immutable `doc_diff_proposals` row. Its digest binds
  the human-only manifest to the exact base after any agent edits. Scratch cannot select or
  authorize a proposal, and prior proposal rows are not reusable.
- `apps/control-plane/src/docs-git.ts` builds candidates using private indexes, validates the full
  tree delta, and applies with a compare-and-swap on the run branch. It never switches or pushes
  branches. The run mutation lock serializes writers; the `docs_git_operations` journal fences a
  prepared operation across crashes. Completing the journal, settling feedback, and moving the
  occurrence are one SQLite transaction.
- If the gate records `docs_review_stale_base`, preserve the intervening changes. Restore the
  exact recorded base and a clean, idle checkout to retry the same review reference. Restoration does
  not trigger automatic skip. Use authorized `set-step` to return to `implementation.human_review`
  on the clean run branch if the intervening changes should be kept. The old reference then retires.
- For a prepared apply, do not move the run or authorize another writer. Startup reconciliation
  checks the exact parent and candidate. An already applied, verified candidate settles once;
  a safe parent releases a human decision for explicit retry or resumes the accepted agent
  operation. If neither can be verified, preserve the checkout for operator inspection and
  reconcile after restoring a known state. Do not reset files automatically.
- The approved or skipped gate binds the first finalization to the exact post-docs commit. Verified
  target refreshes carry that binding and the previous candidate's source. On a return pass,
  PR publication verifies and updates the same open PR with expected-head Git custody.
- The CI repair worker finalizes and publishes directly to the existing PR without a docs binding
  or a new `pr.open` occurrence. The docs fixture regression opts into that worker with
  `fakeCiRepair` and injects an exact-head required failure through `codeHost.executeGh`. Ordinary
  fake-mode runs leave repair disabled.

## Client and rollout handoff

Use the SDK's `getRunDocDiffProposal` for the human-only diff and the current `docsReview` reference.
Pass both IDs on docs replies and lifecycle changes. Standalone docs comments do not revise;
`request_changes` batches open feedback, and a direct feedback reply or originator reopen revises
once. Re-read the proposal on `stale_docs_review`. History and the run-step SSE checkpoint projection
distinguish `docs_skipped_empty`, stale review bases, compaction failures and apply holds. The proposal
read returns 404 after the gate exits. No web workflow activation or human-owned documents changed;
the rollout can propose updates to the workflow, docs model and central overview through the new gate.

Focused validation: `pnpm nx test control-plane -- docs-git.spec.ts fake-mode.integration.spec.ts`,
`pnpm nx test api-contract -- docs-review.spec.ts openapi.spec.ts`, and
`pnpm nx test persistence -- domain-migrations.spec.ts run-lifecycle-integration.spec.ts`.
