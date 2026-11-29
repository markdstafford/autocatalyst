# Documentation compaction and review

New enrollment is off by default. `AUTOCATALYST_ENROLL_DOCS=1` enrolls new feature, enhancement,
bug, and chore runs only when readiness passes. Both start paths store a `docs_v1` pin with the
run and its first occurrence. Existing runs and both non-build workflows stay on `legacy`;
neither rollout changes nor recovery rewrite the pin. Fake mode with enrollment enabled uses
the scripted provider through structured capture, required-array and disposition checks, the host
Git port, and SQLite. It does not establish real readiness.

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

## Rollout and rollback

1. Leave enrollment off until a released Micromanager pin supplies `mm:compaction`. Update the
   selection and runtime catalog, then verify the source and built assets using
   [runtime asset verification](micromanager-runtime.md). Do not copy a local substitute into the
   runtime catalog.
2. For each admitting tenant, read the active table from `GET /v1/configuration-records`. Patch that
   record with `PATCH /v1/configuration-records/:id`, kind `model_routing_table`. The
   `settings.entries` patch replaces the array: preserve every existing entry, and append a unique
   route such as:

   ```json
   {"id":"docs-implementer","profileId":"<existing-agent-profile>","route":{"mode":"agent","step":"docs.update","role":"implementer"}}
   ```

3. In an isolated installation, enable enrollment, approve an implementation through the web
   app, and verify a real native skill invocation and structured result. Confirm review or a
   recorded empty skip, then verify the published branch. The preflight checks local configuration,
   credentials, and provider capabilities; it cannot prove that remote inference will succeed.
4. Only then enable enrollment on the deployment. Watch safe readiness categories and Docs step
   failures. Turn the enrollment setting off to stop new pins. Keep the runtime, routes, and
   UI available so existing `docs_v1` runs can finish. Start/approval refusals require manual retry;
   a refused approval does not consume the implementation occurrence.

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
read returns 404 after the gate exits and 409 when a known stale base or pending apply prevents
review. Unlike historical Activity, the 409 can clear after exact-base restoration or reconciliation.
A refresh never accepts a different SHA. Approvals and lifecycle mutations still revalidate the
reference and applicable Git custody on the server.

Propose the run-detail concept update through the Docs gate; do not edit the concept as part of
implementation. The intended change is to add **Docs** between Acceptance and Activity while keeping
all tabs universal. Explain the full current proposal and feedback at the active gate, outcomes and
Activity after it, and the no-review explanation for legacy/non-build runs.

Focused validation: `pnpm nx test control-plane -- docs-git.spec.ts fake-mode.integration.spec.ts`,
`pnpm nx test api-contract -- docs-review.spec.ts openapi.spec.ts`, and
`pnpm nx test persistence -- domain-migrations.spec.ts run-lifecycle-integration.spec.ts`.
Web validation: `pnpm nx test web -- docs-diff.spec.ts run-docs-pane.spec.tsx` and `pnpm nx e2e web`.
The build environment verified the existing Micromanager pin; the real-route smoke is pending the
canonical compaction release. Playwright reaches the browser launch but Chromium exits in the
restricted sandbox. Rerun the connected suite in a browser-capable environment before activation.
