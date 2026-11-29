---
created: 2026-11-29
last_updated: 2026-11-29
status: approved
issue: 220
specced_by: autocatalyst
---
# Review documentation changes and enable the Docs phase

## What

Operators can review proposed edits to human-owned documentation from run detail. They can read the changes by file, leave feedback, request a revision, and approve the current proposal. The approved docs ship in the same pull request as the implementation.

After activation, new feature, enhancement, bug, and chore runs include Docs between implementation approval and PR finalization. A verified empty proposal with no outstanding review obligation proceeds without a manual stop. Question and file-issue runs keep their existing paths.

## Why

Approving the implementation does not mean approving a rewrite of the project's documentation. A separate review lets operators check that the docs accurately describe the change while the implementation is still fresh in their minds. A small change that needs no human-owned doc edits should not add a decision for the operator.

## Personas

- **Enzo: Engineer** — Tests the implementation, reviews the docs against it, and checks that both reach the same PR. As an installation operator, he also checks readiness before enabling Docs.
- **Phoebe: PM** — Reviews whether proposed docs accurately describe product decisions the team has made.

## Narratives

### Review and revise a proposal

Enzo approves a tested implementation. When Summary shows that Docs is ready for review, he opens the Docs tab and reads the diff by file. One edit overstates what the feature does, so he posts a comment naming the file. The decision explains that the comment blocks approval. Enzo requests changes without re-entering his comment.

When the replacement arrives, Enzo reads the revised diff and the response to his comment. He approves the new proposal, which also confirms his addressed comment. The PR contains the implementation and the approved docs.

### Enable Docs on an existing installation

Enzo upgrades an installation with a run already in PR review. He checks that the installed compaction skill and the configured model route work together before enabling enrollment. The existing run finishes without returning to implementation or Docs review.

On a subsequent bug fix, Docs finds nothing in the human-owned docs to change. Activity records that the review was skipped, and the run continues to its PR. Enzo has no extra decision to make.

## User stories

**Review and revise a proposal**

- Enzo can see when Docs is preparing a proposal and when it needs a decision.
- Enzo can read additions, deletions, and replacements in each proposed file.
- Enzo can post a comment without sending the run back for revision immediately.
- Enzo can see which feedback blocks approval and request changes using the open comments.
- Enzo can review a replacement without accidentally approving the previous proposal.
- Phoebe can read why a suggestion was declined and reopen her own feedback with an explanation.

**Enable Docs on an existing installation**

- Enzo can check that the skill and model route are ready before enabling enrollment.
- Enzo can see why a start or implementation approval was refused and retry it after configuration is fixed.
- Enzo can finish a run that was already in the PR phase before activation.
- Enzo can distinguish an empty skip from a pending review or a failure.
- Enzo can verify that approved docs reach the implementation's PR, not a second PR.

## Goals

- Show the full current human-owned diff by file and bind every Docs mutation to the displayed proposal and review occurrence.
- Enroll new runs in all four build-bearing workflows after activation, preserve existing runs' paths, and leave both non-build workflows unchanged.
- Give operators a safe, actionable readiness error when configuration prevents enrollment or entry into Docs. Never create a partial run or advance its gate on refusal.
- Verify through the connected web app that a nonempty proposal can be approved, a replacement can be reviewed and approved, and a verified empty proposal needs no decision. Inspect the published PR contents, not just the run status.

## Non-goals

- Redesign compaction, proposal storage, Git apply, feedback settlement, or publication custody. Autocatalyst #219 and Micromanager #69 supply those dependencies.
- Add inline diff anchors, editing in the review pane, historical proposal browsing, or a separate documentation PR.
- Add per-run opt-outs, retroactively enroll existing runs, or run compaction during automated CI repair.

## Design spec

### User flow

```mermaid
flowchart TD
    A[Approve implementation] --> B{Docs ready?}
    B -->|No| C[Stay at implementation review and show how to retry]
    B -->|Yes| D[Prepare documentation]
    D --> E{Review outcome}
    E -->|Verified empty skip| F[Finalize pull request]
    E -->|Review needed| G[Open Docs review from run detail]
    E -->|Failure or hold| H[Show reason and next action]
    G --> I{Operator action}
    I -->|Post comment| G
    I -->|Request changes| D
    I -->|Approve current proposal| F
    I -->|Proposal replaced| J[Refresh and require a fresh confirmation]
    J --> G
```

### Progress and access

Add **Docs** between Acceptance and Activity on **every run**. Keep the selected tab when switching runs, including when switching from an active Docs review to a legacy, question, or file-issue run. For a run without the phase, show “This run's workflow has no documentation review.” No proposal or decision is available for that run. Do not auto-switch tabs when the run advances.

Only workflows that include Docs show it in Summary progress, between Implementation and Pull request. Use **Prepare documentation** for `docs.update` and **Review documentation** for `docs.human_review`. During an active gate, show the waiting-for-human marker and link to the Docs tab. Before the gate, explain what must happen next or that Autocatalyst is preparing docs. After the gate, show the current pass's outcome with a link to Activity, not an actionable copy of the old diff. Activity shows each attempt and its recorded outcome. Show **Skipped — no human-owned documentation changes to review** only for a recorded empty skip; do not display a synthetic human pause.

### Proposal and feedback

List repository-relative file paths with **Added**, **Changed**, or **Deleted** labels. Open the first file by default. Display unified hunks with recognizable addition and deletion markers and surrounding context. Keep horizontal scrolling inside the diff pane. Render all diff text literally; support keyboard navigation and do not rely on color alone.

Reuse the existing feedback list, navigation, and decision confirmation. A Docs comment applies to the proposal; the operator can name a file or hunk in the comment. Show only docs feedback, with its originator, status, and any revision response or decline reason. Posting a comment leaves the run at the gate. When docs comments are open, display **Request changes (N)** and explain that those comments block approval.

With no open comments, an addressed item from another originator still blocks approval. Explain who needs to confirm it. For the current reviewer's addressed items, explain that approval also confirms them; the reviewer can also confirm their own items separately. Declined items are visible and do not by themselves block explicit approval. Their originator can reopen them with an explanation, which starts a revision. When an empty proposal still needs a decision, explain the actual obligation or hold instead of labeling it skipped.

### Loading, replacement, and errors

Show loading and retry states. Disable mutations while the proposal or feedback is loading, while a mutation is pending, or when the full diff cannot be displayed. Close the confirmation and invalidate the old review when the run leaves the gate or the review reference changes. For a stale-review conflict, explain that the proposal changed, refresh run, proposal, and feedback, and require a new confirmation. Never resend a decision automatically.

For blocked feedback, close the approval confirmation, explain the refusal, highlight the blocking comments when IDs are returned, and refresh the review. For a stale workspace base or pending apply, explain the hold and disable unsafe decisions. Point to restoring the exact review base or returning through implementation review for a stale base, and to apply reconciliation for a pending apply. A refresh does not accept a new base. If an action's outcome is unknown, refresh before offering retry.

### Readiness refusals

Both Start Run and the implementation decision surface show a `docs_not_ready` refusal where the operator took the action. Use the safe category and give a next step: **Skill** — install or sync the supported compaction skill; **Route** — configure the docs implementer route for this tenant; **Provider** — fix the selected provider's capabilities or credentials. Tell operators without configuration access to contact their installation administrator. Do not show raw provider errors or secrets.

On refused implementation approval, keep the run at its current `implementation.human_review` occurrence. Show no approval success or Docs progress. Clear the pending state and let the operator reopen confirmation and approve again after a fix, without losing the acceptance view. On refused Start Run, keep the dialog open with its selections and input intact. Show no new run or success handoff. The operator can submit again after a fix. Neither action retries automatically.

### Layout reference

```text
Summary | Spec | Acceptance | Docs | Activity
Docs proposal                              2 files
Changed  context-human/spec.md
Added    context-human/concepts/example.md
  @@ ... @@
  - Previous wording
  + Proposed wording
Docs feedback — 1 open comment blocks approval
[Add comment]                      [Request changes (1)]
```

## Tech spec

### Introduction and overview

[ADR-029](../adrs/adr-029-compaction-doc-update-step.md) governs the gate, empty skip, and same-PR publication. Follow [Run detail](../concepts/run-detail.md), [Workflow](../concepts/workflow.md), [Model routing](../concepts/model-routing.md), and the existing web design system. [Autocatalyst #219](https://github.com/markdstafford/autocatalyst/issues/219) supplies the [backend and SDK contract](feature-docs-compaction-and-human-review-gate.md). [Micromanager #69](https://github.com/markdstafford/micromanager/issues/69) supplies the canonical `mm:compaction` skill. Build and test the review UI against #219's scripted backend while waiting for the skill release; do not activate real enrollment without that release.

A **review reference** is `docsReview: { proposalId, gateStepId }`, returned by the active proposal read. A **workflow variant** distinguishes the legacy and Docs-enabled definitions within a workflow family. It does not change the public `workflowId`.

### System design and architecture

```mermaid
flowchart LR
    UI[Web run detail and Start Run] --> SDK[Existing SDK]
    SDK --> API[Control plane]
    CONFIG[Routing configuration and skill catalog] --> API
    API --> R[Workflow resolver and orchestrator]
    R --> DB[(SQLite: run variant, steps, proposals, feedback)]
    R --> SKILL[Docs runner and compaction skill]
    R --> GIT[Host Git apply and PR publication]
```

Extend `apps/web/src/runs` with a Docs review controller and pane. Reuse decision confirmation, not the spec-specific anchor controller. Summary reads the run-specific workflow projection; Activity reads step history and the existing event stream. The control plane uses the same variant resolver for lifecycle transitions and run-specific workflow reads. #219 remains authoritative for proposal selection, exact apply, and publication.

```mermaid
sequenceDiagram
    actor H as Operator
    participant W as Web run detail
    participant C as Control plane
    participant G as Host Git and PR pipeline
    W->>C: Read active proposal and docs feedback
    C-->>W: Diff, review reference and feedback
    H->>W: Confirm approval
    W->>C: Approve with displayed review reference
    alt Active, permitted and unblocked
        C->>G: Apply approved changes and bind exact source
        C-->>W: Advance; refresh run state
        G->>G: Finalize and publish implementation plus docs
    else Obsolete reference or blocking feedback
        C-->>W: Conflict; no approval
        W->>C: Refresh run, proposal and feedback
    end
```

### Detailed design

**Workflow composition and persistence.** Keep the current built-ins as `legacy`. Compose `docs_v1` in `packages/core/src/run-workflows.ts` for feature, enhancement, bug, and chore. Route `implementation.human_review` advance to `docs.update`, then `docs.human_review`. Docs approval or host-verified skip advances to `pr.finalize`; docs revise returns to `docs.update`. Keep implementation revise and existing target-refresh and recovery behavior. A human PR revision of a `docs_v1` run returns through `implementation.build`, fresh implementation approval, and Docs, then updates the same PR under #219 custody. CI repair bypasses Docs and does not consume a docs binding. Question and file-issue definitions are unchanged.

Add an internal SQLite column equivalent to `ALTER TABLE runs ADD COLUMN workflow_variant TEXT NOT NULL DEFAULT 'legacy' CHECK (workflow_variant IN ('legacy', 'docs_v1'));`. Existing rows retain `legacy`; do not rewrite historical steps, workspaces, or PR records. No new index or proposal or feedback schema change is needed. Pin the variant atomically with the run and initial step for both existing-topic starts and first runs on new conversations. Resolve transitions, recovery, and workflow projections for stored runs from the pin, not the rollout setting, timestamps, or current step. Restart or recovery of the same run retains its pin.

**Activation and readiness.** Ship the backend and UI together, with the deployment enrollment setting off by default. Before turning it on, verify #219, sync a released Micromanager pin containing `mm:compaction` through the canonical asset selection and runtime catalog, verify the packaged assets, and check the effective `(docs.update, implementer)` route for each tenant admitting Docs runs. Document how to add the route to an existing active table without replacing its other entries. Use the same tenant routing, profile resolution, and provider requirements as real Docs dispatch, including credentials where required and support for the Docs tool policy, native skill delivery, and structured result capture. A matching route entry or fake-mode success alone is not readiness. Verify real delivery in an isolated installation before general activation.

- **Admission:** With enrollment on, check readiness before either creation path persists a new eligible run as `docs_v1`. An unready tenant gets a refusal, not a partial run or an automatic legacy fallback. Starts that select `legacy` do not depend on Docs readiness.
- **Entry:** Check readiness on **every** permitted implementation approval whose pinned workflow sends it to `docs.update`, before recording the approval or advancing the gate. This includes approval after a human PR revision and approval of an in-flight `docs_v1` run after enrollment is turned off. On refusal, retain the same paused implementation occurrence and record no approval, Docs step, or dispatch. Legacy approval does not run this check.
- **Wire contract:** Both write paths return HTTP `409` in the existing `/v1` envelope with `error.code: 'docs_not_ready'`, a safe `error.message`, and `error.details.category: 'skill' | 'route' | 'provider'`. Publish the typed details in the API contract and expose them through existing SDK errors. Web handlers use the typed code and category, not message parsing; unknown or missing categories get a safe generic readiness message. Preserve existing unrelated error handling.
- **Dispatch and rollback:** Validate again at dispatch. If configuration breaks after entry, report a failed step and use existing recovery after repair, without changing the pin. Turning enrollment off only stops new enrollment. Keep the Docs runtime, route, and UI available until pinned runs finish. Do not rewrite routing tables or add a new settings screen.

**Review API and state.** Consume #219 through the SDK; do not add a review endpoint or an approvability field.

| Operation | Web use |
| --- | --- |
| `GET /v1/runs/{id}/doc-diff-proposal` | Read `docsReview`, the human-owned file manifest, and unified diff. A `404` is not evidence of a skip; refresh the run and read its recorded outcome. |
| `GET /v1/runs/{id}/feedback` | Filter the current run's list to `target: docs`; read lifecycle statuses and thread responses. |
| `POST /v1/runs/{id}/feedback` | Post `{ target: 'docs', docsReview, title, body }` with nonblank text, without causing revision. Do not send the direct `feedback` gate reply, which revises immediately. |
| `POST /v1/runs/{id}/replies` | Send `approve` or `request_changes` with the displayed `docsReview`. Request changes requires open docs feedback. |
| `PATCH /v1/runs/{id}/feedback/{feedbackId}` | Confirm with `status: 'resolved'` or reopen with `status: 'open'` and a nonblank explanation. Send the displayed `docsReview` in either case. |

For decision presentation, use the loaded docs feedback's `status` and `thread[0].author`, together with the connected `Principal` from the existing `getPrincipal()` SDK read. Match originator by `kind` and `id` in the authenticated tenant scope, not by `owner`, display name, or last responder. An unknown or nonhuman principal cannot take a docs review action; an unknown originator is not treated as the current reviewer. After a complete load at an active gate with no known hold or pending action, use these rules:

| Docs feedback status | Effect on explicit approval | Originator action at the gate |
| --- | --- | --- |
| `open` | Blocks approval and counts toward **Request changes (N)**. | No confirmation or reopen action. |
| `addressed`, current human originated it | Does not block that human; successful approval also confirms it. | Confirm separately without advancing the gate. |
| `addressed`, other or unknown originator | Blocks approval until confirmed. | Only the matching human originator may confirm. |
| `resolved` | Does not block. | None. |
| `wont_fix` | Does not block explicit approval; show the decline reason. | Only the matching human originator may reopen, with a reason; reopening revises. |

These rules are a UI check, not authorization. The server's `409 feedback_gate_blocked` overrides any client estimate. Close confirmation, show the refusal and returned blocking IDs, and refresh run, proposal, and feedback. Do not re-enable approval from the rejected snapshot. Require a successful refresh of the active review with no remaining blockers and a fresh confirmation. Handle the no-open-feedback conflict similarly by reconciling the list rather than resubmitting. Do not resolve feedback in a separate client call as part of approval; the server settles it on successful approval.

Scope reads, confirmations, and pending mutations to the authenticated connection, selected run, and review reference. Refetch on entry, a new docs review occurrence, reconnect, and after relevant mutations. Discard late responses from an obsolete scope. Read progress through existing workflow, history, and SSE reads. Do not stream diff text or poll for it. A verified empty outcome is identified by the recorded `docs_skipped_empty` event for the latest pass, not by zero files or a missing proposal. An empty result can remain at the gate for open or unconfirmed feedback, a newly declined human comment, or an unsafe base.

Parse Git unified blocks against the manifest, including quoted paths and add/delete headers. Test spaces, escaped and non-ASCII names, and delimiter-like text inside hunks. If the parse or manifest does not account for the complete proposal, show a safe error and disable mutations. Handle `stale_docs_review`, `stale_docs_base`, `docs_apply_pending`, and other typed #219 conflicts as distinct states. Treat auth errors, persistence errors, and apply failures as errors, not advance signals; refresh as needed to confirm the current state.

### Security, privacy, and compliance

Use the authenticated SDK and tenant-scoped policy checks. The server authorizes human decisions and originator-only transitions, validates references, and verifies the branch before applying. Treat file names, diff text, feedback, and error details as untrusted input. Do not log or emit diffs, comments, credentials, or local workspace paths in telemetry. Do not persist proposals in browser storage or carry them across runs or connections.

### Observability

Use typed docs activity and the run-step stream for skipped, revised, approved, failed, stale-base, and apply-held outcomes. Read the latest pass rather than presenting an earlier skip or approval as the current status. Record readiness refusals through existing configuration diagnostics with the safe category and step/role. Before expanding activation, check for readiness failures, failed compaction dispatches, and unexpected Docs pauses. No new metrics service or alerting is required.

### Testing plan

- **Unit and component:** Cover literal diff rendering, file grouping, complete-render requirements, and proposal replacement during confirmation. Show the Docs tab on every run and keep it selected while switching from an active review to legacy, question, and file-issue runs; assert the no-review explanation, no leaked diff or actions, and no Docs progress for those runs. Test each feedback row in the decision table, including unknown identity and a server block after the client offered Approve. Assert that server blockers reconcile the list and that stale actions are never replayed. Cover inactive proposal, stale base, pending apply, and empty results held for feedback. For both readiness surfaces, test all three categories, no false advance or creation, preserved UI context, and manual retry; cover the generic fallback for malformed details.
- **Integration:** Verify pins on both creation paths, restart and recovery, the four eligible paths, and the two unchanged non-build paths. Upgrade a database with legacy runs at `pr.finalize`, `pr.open`, and `pr.human_review` and finish or reconcile them with no docs binding or route. Test missing skill, a missing route in an existing active table, and an incompatible provider; assert atomic start refusal and successful start after repair. Separately break readiness after a human PR revision and after turning enrollment off for an in-flight pinned run. In each case assert refusal with no approval or Docs dispatch, then repair configuration and approve the same occurrence into Docs. Verify that human PR revision updates the same PR and CI repair still bypasses Docs.
- **Connected web:** Use the built app, normal control-plane routes, SQLite, and #219's scripted producer and Git seam. Drive nonempty approval, comment and Request changes followed by approval of a replacement reference and diff, and a verified empty skip without operator action. Assert no human docs apply before approval and exactly the approved docs plus the implementation in the same published PR. Also start an enrolled run with valid configuration, break the Docs route before implementation approval, verify the refusal in the web UI and unchanged implementation gate, then restore the route and approve successfully without re-creating the run. Verify a refused web start stays open and can succeed after the fix. Run `pnpm nx e2e web`; record the isolated real-route smoke check separately.

### Alternatives considered

- **Review only in the PR.** This saves a screen but removes the separate human-owned docs approval required by ADR-029.
- **Replace workflow definitions in place.** This avoids variant persistence but can impose Docs on existing PR runs or force recovery to reconstruct the old path. Pinning the variant at creation keeps progress, recovery, and publication aligned.
- **Add a server approvability flag.** This would remove the local feedback check but would extend #219's proposal contract and would still need conflict handling for changes after the read. Use the existing feedback and principal fields for presentation; keep the server decision authoritative.

### Risks

- **Skill delivery or provider support lags the web work.** Keep enrollment off until the release, packaged assets, route checks, and real smoke check pass together.
- **Configuration changes after preflight.** Check every Docs entry and validate at dispatch. Offer repair and retry rather than bypassing Docs on a pinned run.
- **A stale tab appears to approve unseen text.** Bind every mutation to both IDs, invalidate confirmation on change, and rely on the server to reject stale references.

## Task list

Planning output for human review; these tasks do not authorize implementation.

- [ ] **Story: Review documentation from run detail**
  - [ ] **Task: Add the Docs tab and render the proposal**
    - **Description**: Add the universal Docs tab, Summary link at the gate, and manifest-based file diff viewer.
    - **Acceptance criteria**:
      - [ ] Switching from an active review to legacy, question, or file-issue runs keeps Docs selected, explains why no review exists, and shows none of the previous run's content or actions.
      - [ ] Added, changed, and deleted files have readable, complete hunks, including quoted paths and literal markup. Loading, inactive review, and parse failure cannot expose an approval action over an old or partial diff.
    - **Dependencies**: Autocatalyst #219.
  - [ ] **Task: Connect docs feedback and decisions**
    - **Description**: Reuse feedback navigation and confirmation; derive decision presentation from the authenticated principal and docs feedback, and send the displayed reference with every mutation.
    - **Acceptance criteria**:
      - [ ] Posting a comment stays at the gate; Request changes batches open docs feedback and starts one revision.
      - [ ] Tests distinguish own and other addressed items, unknown identity, declined items, and originator-only confirm and reopen. A server block overrides the UI estimate and reconciles the feedback list.
      - [ ] A changed proposal, late response, or held apply cannot authorize an unsafe decision. A replaced proposal requires fresh confirmation; no decision is replayed automatically.
    - **Dependencies**: Task: Add the Docs tab and render the proposal.
- [ ] **Story: Enroll and advance runs safely**
  - [ ] **Task: Pin and project the workflow variant**
    - **Description**: Add the migration and enrollment selector, compose Docs edges, and project pinned progress and recorded activity.
    - **Acceptance criteria**:
      - [ ] Only newly enrolled feature, enhancement, bug, and chore runs show Docs progress. Question and file-issue paths do not change.
      - [ ] Both creation paths persist the pin; restart and recovery retain it, and migrated PR-phase runs finish without a docs binding.
      - [ ] Progress and Activity distinguish preparation, a fresh review attempt, a failure, and a verified empty skip.
    - **Dependencies**: Autocatalyst #219.
  - [ ] **Task: Package compaction and guard Docs admission and entry**
    - **Description**: Sync the released canonical skill and use dispatch-compatible readiness checks at admission and each implementation approval into Docs.
    - **Acceptance criteria**:
      - [ ] The built runtime contains the released skill. Missing skill, route, or compatible provider produces typed, safe `409 docs_not_ready` responses without partial creation or gate advance.
      - [ ] Separate integration cases prove that a renewed approval after PR revision and an approval after enrollment is turned off still check readiness for pinned runs. Both succeed at the same occurrence after repair.
    - **Dependencies**: Task: Pin and project the workflow variant; Micromanager #69.
  - [ ] **Task: Present retryable readiness errors in the web app**
    - **Description**: Handle the typed refusal in Start Run and in the implementation decision, preserving the operator's context and showing category-specific remediation.
    - **Acceptance criteria**:
      - [ ] Component tests cover skill, route, and provider messages and the safe fallback on both surfaces.
      - [ ] A refused start preserves input and creates no run handoff. A refused approval shows no advance and leaves the same implementation gate retryable. Both require a manual retry.
    - **Dependencies**: Task: Package compaction and guard Docs admission and entry.
- [ ] **Story: Verify publication and rollout**
  - [ ] **Task: Exercise Docs and readiness through the connected web app**
    - **Description**: Drive browser review and readiness flows through the production-path backend with a scripted producer. Inspect published contents and PR identity.
    - **Acceptance criteria**:
      - [ ] Nonempty and revised approvals publish exactly the reviewed docs with the implementation in one PR. The earlier diff is not applied and no human docs apply before approval.
      - [ ] A verified empty proposal advances with no human decision. A legacy PR run finishes after upgrade, and a Docs run returning from human PR revision updates the original PR.
      - [ ] A broken route refuses implementation approval without advance; after repair, manual approval from the same gate enters Docs. A refused Start Run remains retryable and succeeds after repair.
    - **Dependencies**: Task: Connect docs feedback and decisions; Task: Present retryable readiness errors in the web app.
  - [ ] **Task: Verify real readiness and document rollout**
    - **Description**: Smoke-test the real route before general activation. Record upgrade and recovery instructions, update the agent code map and operating notes, and propose the Docs tab addition to the run-detail concept through docs approval without changing the universal-tab rule.
    - **Acceptance criteria**:
      - [ ] An upgraded isolated installation resolves the real route, invokes canonical compaction, and reaches the expected review or verified skip through the web workflow.
      - [ ] Guidance explains updating an active routing table, recovering a stale review versus a stale base, and disabling new enrollment while preserving support for pinned runs.
    - **Dependencies**: Task: Package compaction and guard Docs admission and entry; Task: Exercise Docs and readiness through the connected web app.
