---
created: 2026-11-29
last_updated: 2026-11-29
status: complete
issue: 219
specced_by: autocatalyst
---
# Docs compaction and the human review gate

## What

After a person approves an implementation, Autocatalyst can refresh the documentation affected by that change. It updates agent-owned context directly and presents an exact diff of proposed human-owned edits. A reviewer can approve that diff or send it back with feedback. Approved docs land on the implementation branch before final PR review, including when a person requests another round of work after the PR opens.

This feature delivers the backend and SDK contract. The steps run in workflows that explicitly include them. Built-in workflows keep their current paths until the separate web rollout.

## Why

The best time to update the docs is while the reason for the code change is still clear. Keeping the docs and code together reduces drift without treating implementation approval as permission to rewrite documented decisions. A change that needs no human-owned edits should not require another approval just to say so, but a person whose feedback was declined should still get a chance to review the decision.

## Personas

- **Enzo: Engineer** — Reviews implementation and checks that the proposed docs describe what the code now does.
- **Phoebe: PM** — Confirms that changes to the human-owned overview and decisions still reflect the intent she approved.

## Narratives

### Review the docs that ship with the code

Enzo approves a change to how runs resume. Autocatalyst updates the agent's code map and proposes changes to the workflow concept and central overview. Enzo sees that the overview implies all stopped runs resume automatically. He leaves a comment and requests changes without approving either edit.

Autocatalyst revises the proposal against the same approved implementation and records how it addressed Enzo's comment. Enzo approves the new diff; the old one can no longer be approved. Later, a finding at PR review sends the run back to implementation. Enzo approves that revised implementation and reviews a new docs proposal before the same PR is updated.

### Keep a small fix moving

Phoebe approves a small fix that changes no documented behavior. Compaction updates an agent-owned note and reports explicitly that no human-owned edits are needed. With no docs feedback to review and the expected branch head still in place, the run records that it skipped the docs gate and moves on without asking Phoebe for another approval.

Phoebe can see the recorded no-change outcome even after the gate has exited. The agent note is part of the change at PR review, and the ordinary PR review still takes place.

## User stories

**Review the docs that ship with the code**

- Enzo can read the exact human-owned diff and see which implementation revision it describes.
- Enzo can comment without immediately sending the run back, then request one revision over all open docs feedback.
- Enzo can see the disposition of each item, including declines when the revised diff is empty.
- Enzo can approve the replacement without approving another proposal or applying it twice.
- Enzo can review updated docs before an existing PR receives newly approved implementation changes.

**Keep a small fix moving**

- Phoebe can let a validated empty proposal pass without an extra approval when there is no feedback to review and the branch matches the proposal's base.
- Phoebe can rely on agent-owned context being updated without a human-doc approval.
- Phoebe can distinguish a successful no-change result from pending or failed compaction and from a review blocked by branch drift.
- Phoebe can still review the whole change at the PR gate.
- Phoebe can return to a paused review after a restart without losing the exact diff.

## Goals

- Every proposal identifies one run, one producing occurrence, and one approved implementation revision. Approval applies only that proposal, once.
- A verified empty proposal with no outstanding feedback or new human-feedback declines incurs zero human pauses. Missing or invalid output never counts as empty, and branch drift blocks even an empty proposal.
- A docs revision starts one new `docs.update` occurrence with all open docs feedback and leaves the implementation approval intact.
- Each implementation approval in a docs-enabled workflow, including after PR-gate revise, requires its own docs gate outcome before publication. Existing CI repair still goes through fresh PR finalization without docs.
- Clients can tell whether the gate skipped an empty proposal, compaction failed, or a paused review needs branch remediation.

## Non-goals

- Web review UI or activation in built-in `feature`, `enhancement`, `bug`, or `chore` workflows. `question` and `file_issue` remain unchanged.
- Whole-repository maintenance, reimplementing the compaction method, or adding a per-run opt-out. The skill scopes its work to the change; ADR-029's configurable compaction depth is deferred. Implementation and convergence depth are not repurposed as compaction settings.
- Editing anything under `context-human/specs/`, including the current run's spec. The existing spec freeze at `pr.finalize` remains separate.
- Line-anchored docs comments, changing CI repair policy, or redesigning PR publication. This issue binds the docs-approved source to the guarded publication path, including in-place updates after human PR feedback.

## Design spec

This is an API review flow, not a web UI change. The current proposal is the docs review `Publication`. An authorized client reads its exact human-owned diff, lists docs feedback, and ties each decision to the review reference. Agent-owned edits are already on the branch and are not part of this review surface.

```mermaid
flowchart TD
    A[Approve implementation] --> B[Compact docs against pinned evidence]
    B --> C{Valid result?}
    C -- No --> F[Record compaction failure]
    C -- Yes --> D[Apply agent edits and record human proposal]
    D --> E{Empty and no feedback to review?}
    E -- Yes --> V{Review base still matches?}
    V -- Yes --> P[Record empty skip and finalize]
    V -- No --> S[Keep review paused for branch remediation]
    E -- No --> R[Review current proposal and feedback]
    R -- Request changes --> B
    R -- Approve exact proposal --> G{Review and branch still match?}
    G -- Stale branch --> S
    S -- Restore exact review base --> R
    S -- Return to implementation review --> A
    G -- Yes --> H[Apply approved proposal and finalize]
    H --> J[Open or update PR and enter PR review]
    P --> J
    J -- Human requests changes --> I[Revise implementation]
    I --> A
```

Saving feedback does not revise. Requesting changes closes the current review and returns to compaction; the replacement has a new reference. A stale proposal reference calls for fetching the current proposal. A stale branch calls for restoring the exact review base or returning to implementation approval, not refreshing the diff or resubmitting feedback to make drift acceptable. This also applies if Autocatalyst detects drift while trying to skip an empty proposal. An empty proposal with newly declined human feedback still presents the reasons and allows the originator to reopen the items.

## Tech spec

### Introduction and overview

[ADR-029](../adrs/adr-029-compaction-doc-update-step.md), the [docs model](../concepts/docs-model.md), and [Micromanager integration](../concepts/mm-integration.md) define ownership and compaction. Reuse typed REST, SQLite/Drizzle, the SDK, and the `Principal` policy seam (ADRs 004–009), plus existing model routing and result validation boundaries (ADRs 024 and 027). An **approval lineage** starts at one `implementation.human_review` approval occurrence. A **review base** is the exact run-branch head after any host-applied agent edits for the proposal; the approved implementation SHA does not move within that lineage.

### System design and architecture

```mermaid
sequenceDiagram
    participant C as SDK client
    participant O as Control plane / orchestrator
    participant DB as SQLite
    participant R as Runner / compaction skill
    participant G as Host Git port
    C->>O: Approve implementation
    O->>DB: Pin approval lineage and Git evidence
    O->>R: Invoke docs.update with pinned inputs
    R-->>O: Edits and feedback dispositions
    O->>G: Validate trees and prepare agent-only commit
    O->>DB: Journal agent apply if needed
    O->>G: Apply agent commit to run branch
    O->>DB: Store proposal and dispositions; enter docs gate
    C->>O: Read proposal and approve by reference
    O->>DB: Verify gate and journal exact human apply if needed
    O->>G: Apply stored proposal against review base
    O->>DB: Record gate outcome and bind post-docs source
    O->>G: Finalize from that source before publication
```

- **Core:** Implement `docs.update` and `docs.human_review` through the run mutation, feedback, and transition boundaries. The opt-in composition advances from implementation approval to `docs.update` → `docs.human_review` → `pr.finalize`, with docs revise returning to `docs.update`. In that composition, human PR revise returns to `implementation.build` and passes the implementation and docs gates again. Exercise this composition using a workflow fixture; do not change built-in workflow data.
- **Execution and host:** Register a versioned result contract, occurrence/attempt-scoped result capture, and `(docs.update, implementer)` routing. The control-plane context loader supplies pinned evidence. Only the host Git port writes commits or refs.
- **Persistence and API:** Keep immutable proposal bytes and apply evidence in the run's durable store. The `Publication` is the review surface, not another stored copy. Expose safe outcome metadata through existing run-step history.

### Detailed design

#### Pin implementation evidence and invoke compaction

1. On each accepted implementation approval into docs, verify the identified run branch and its clean, idle checkout. Capture the full head commit and implementation approval occurrence in the transition. If the approved testing pass identifies a source revision, require a match. Pin the comparison base as a full commit ID: before the PR exists, use the run's provisioned base; after human PR revise, use the last host-confirmed published head of that same open PR. The latter is the baseline for the approved changes since the previous publication, not the current target branch or an unchecked remote ref. Capture the PR identity and prior published SHA on the return pass. Require that provenance, the exact open PR binding, and ancestry from the pinned base to the new approved implementation; fail closed if any cannot be verified. Do not silently reuse the prior lineage or fall back to a moving ref.
2. Provide the approved implementation revision and diff between the pinned Git objects, the available current spec or linked issue evidence, the relevant documentation snapshot, and docs feedback with IDs and prior dispositions. Missing optional spec or issue evidence is allowed; missing required Git evidence is a failure. A **docs** revise keeps that lineage's pins and uses the latest verified agent-context baseline in it. A **PR** revise followed by implementation approval creates a new lineage, even if the implementation bytes did not change. Do not admit other intervening commits as approved implementation.
3. After [Micromanager #69](https://github.com/markdstafford/micromanager/issues/69) delivers the skill, pin `mm:compaction` and its dependencies in `packages/execution/scripts/micromanager-selection.json` and the runtime catalog. Preserve the upstream bytes and references; verify the source and dist assets with the existing sync process. Runtime owns the invocation, permissions, and result transport. Fake mode injects scripted results into the same validation and apply path and works offline without the upstream release. Missing real-mode routing or skill fails explicitly; it is never a no-op.

#### Validate changes and persist the review

The result is a strict envelope with explicitly present `agentEdits`, `humanEdits`, and `dispositions` arrays. An edit supplies a canonical repo-relative `path` and `add`, `replace`, or `delete`; add and replace carry complete UTF-8 text, and delete carries no text. Check operation preconditions against the pinned tree and reject unchanged replacements or duplicate paths across the two lists. The host derives the old and new blob IDs and exact diff; model output cannot set Git refs, occurrence IDs, proposal IDs, or approval state.

Allow regular Markdown files under `context-agent/` for direct edits. Allow `context-human/spec.md` and regular Markdown files under `context-human/concepts/` and `context-human/adrs/` for review, including their indexes. The central overview may be added or replaced, not deleted. Reject `context-human/app.md`, `context-human/specs/`, `AGENTS.md`, and all other paths. Check both old and new tree entries and filesystem containment. Reject noncanonical paths, aliases, path collisions, symlinks or symlink ancestors, submodules, unexpected types or modes, and file/directory conflicts. Preserve existing regular modes and create new files non-executable; represent renames as an allowed delete/add pair. Limit an envelope to 100 edits, 1 MiB of combined before/after text, and a 2 MiB stored review diff. Reject oversized results rather than truncating what is reviewed.

Require exactly one disposition for each open docs item in the revision inputs: `fixed` with a nonblank summary or `declined` with a nonblank reason. Reject unknown, duplicate, missing, and cross-run or cross-target IDs. Use the existing tolerance path for correctable output. If validation still fails, reject the entire result before branch mutation or feedback settlement. On acceptance, `fixed` becomes `addressed` and `declined` becomes `wont_fix`; record the thread response and which human-originated items were declined by this producing occurrence.

Add an immutable `doc_diff_proposals` table with `id` as primary key; `tenant`, `run_id`, `producer_step_id`, `approval_step_id`, `created_at`, branch identity, `implementation_sha`, and `review_base_sha`; a versioned manifest with path, operation, nullable old and new blob IDs, and proposed text for additions/replacements; the exact UTF-8 unified diff; and a SHA-256 digest binding the canonical manifest to the review base. **The manifest and review diff contain only human-owned changes**, computed from the review base after agent edits to the proposed human tree. Agent apply evidence is kept in its own journal entry, not appended to the human proposal. Link run and step identifiers to their records; enforce one proposal per producing occurrence, index `(tenant, run_id)`, and do not backfill.

Atomically settle accepted dispositions, record the proposal on the producer checkpoint, and bind it to the destination gate occurrence. The active gate checkpoint selects the current proposal; neither latest-row order nor earlier approval can make a proposal current. A docs revision or a later approval lineage gets new occurrences and new proposal/journal records. Keep earlier rows as historical evidence, not as inputs authorizing another apply. Open docs feedback may carry forward, but a prior gate's accepted decision never does.

#### Gate, apply, and recovery

- **Decisions:** Compare both IDs in the review reference before acting and in the durable decision. `request_changes` requires at least one open docs item, creates none, and advances once to a fresh producer. A direct `feedback` reply creates one item and revises; standalone feedback creation does not revise. Include any feedback creation or reopening that causes revise in the same transition transaction.
- **Feedback and empty results:** On human approval, open items and unconfirmed `addressed` items block; confirm the approver's own addressed items only when approval completes. A host-only empty skip requires a validated proposal with zero human edits, no open or unconfirmed addressed docs items, and no human-originated docs item newly declined by that producer. A new decline stays visible with its reason and can be reopened by its originator. `wont_fix` does not block explicit human approval. An explicit approval for an empty proposal needs no Git commit. Before advancing on an empty skip, verify the exact review base and a clean, idle checkout under the run's mutation fence; a failed base check parks the gate as described below. No runner directive or operator step move can substitute for a verified skip or explicit approval.
- **Workspace checks:** Approval and actions that start a docs revise also require the exact review base head on the identified run branch and a clean, idle checkout. Any different head is stale, even if changed paths look unrelated. For approve, verify this before recording any apply intent and use an expected-old-head ref update for any write to catch a race. For revise, the next producer checks the pinned branch before invoking the skill. Neither path can admit drift as a new baseline.
- **Exact apply:** Build candidate trees in a private index from pinned Git objects and verify the complete path/blob/mode delta. Apply the agent-only candidate before entering review. For human approval use only the stored manifest; verify its digest and candidate delta match the stored review, then update only the run branch using an expected-old-head ref update. Synchronize and verify the checkout before downstream dispatch without overwriting unrelated files. Neither docs step pushes, switches branches, or changes the spec.
- **Durability:** Add a `docs_git_operations` journal with ID, tenant/run, owning occurrence and approval lineage, operation kind (`agent_apply` or `human_apply`), state (`prepared`, `completed`, `failed`), branch, expected parent, exact candidate commit/tree IDs, and durable input needed to settle the result. For agent apply store the validated proposal and dispositions; for human apply store the proposal, gate, approver, and feedback confirmations. Enforce at most one active operation per run and one completed effect per occurrence and operation kind. Claim before the ref update, fence competing decisions and workspace mutations, and complete the operation and its transition together after verifying the Git effect. Empty edit lists need no journaled Git write. Older journal rows cannot be settled into a new lineage.
- **Stale branch at a live gate:** If either the host's empty-skip check or a human approval finds that the branch or checkout no longer matches the review base, and no Git operation is uncertain, record durable `docs_review_stale_base` activity on the still-open gate. Approval returns `409 stale_docs_base`. The host-only check has no HTTP caller: it parks the run at `docs.human_review`, waiting on a human, rather than failing `docs.update` or retrying the skip. In both cases keep the same proposal readable and block approval and actions that revise until the host verifies the basis. Do not record `docs_skipped_empty`, write to the branch, confirm feedback, enqueue compaction, or dispatch finalization. Do not roll back agent edits already verified and settled.
- **Stale-base remediation:** An authorized host operator can preserve intervening work and restore the exact recorded branch head and clean checkout. The host verifies the restoration on the next action using the same review reference. Restoration alone does not advance the run or restart an automatic skip; a reviewer can explicitly approve the restored empty proposal under the ordinary feedback rules. To keep different branch contents, the authorized operator uses the existing `set-step` action to return to the earlier `implementation.human_review` on a verified clean run branch. That closes the old review, retires its reference, and requires fresh implementation approval and a new docs lineage. Without a clean verified basis neither action advances. A normal cancel remains available when there is no unresolved Git operation. `/recover` does not apply to this nonterminal pause.
- **Failed or interrupted apply:** If a write definitely did not take effect and the expected parent and clean checkout remain, leave the same human review retryable and report `docs_apply_failed` without confirmation or advance. If an effect is uncertain, return `docs_apply_pending` for competing actions and hold the run for inspection; do not reposition or start a new writer. On reconciliation, an exact candidate on the expected branch with verified tree and safely synchronized checkout settles the existing operation once. At the exact parent with no effect and a safe checkout, permit explicit human retry or resume the accepted agent work. A third head or ambiguous checkout retains the hold; the operator must first restore a verifiable parent or candidate checkout without discarding unrelated work. Do not infer approval from an unrecognized head or reset files automatically. A failed producer with no accepted operation may resume from pinned inputs; start-over that discards the basis must return through implementation approval. A paused proposal is restored from durable state, not scratch.

#### Bind each docs pass to finalization

Every advance from `docs.human_review` to `pr.finalize` records `approved` or `skipped_empty` and the exact post-docs source, tied to the gate, proposal, and implementation approval occurrence. Revise, remediation back to implementation review, and cancel do not create a publication binding. The first `pr.finalize` of **each** docs pass must use that source before target integration, attestation, or spec freeze. Refuse a missing, superseded, or mismatched binding. Target-refresh finalization is a continuation of that publication attempt and uses the existing guarded refresh evidence; it does not run docs again or bind to the previous cycle's docs gate.

On a human PR revise return pass, finalization includes the newly approved implementation and docs, and `pr.open` updates the existing PR through the same source branch. Verify the known PR identity and expected prior published head before updating; use a guarded expected-head push or verify a no-op at the exact attested candidate. Observe the same PR open at the candidate head before recording new publication provenance and a fresh PR gate. If the PR closed, merged, changed identity, or moved to an unexpected head, stop rather than opening a second PR or overwriting it. Preserve existing target integration, push receipt, and spec freeze checks. CI repair is a separate existing-PR path: it bypasses compaction, does not consume a docs binding, and still requires fresh `pr.finalize` and PR review under its existing guards.

#### API and SDK contracts

Use the existing `/v1` error envelope, schema-generated OpenAPI, and SDK auth and error handling. A review reference is `docsReview: { proposalId: string, gateStepId: string }`, with nonempty IDs. Docs decisions require a human principal. Keep other requests compatible; never treat a supplied docs reference as a decision at another gate.

| Operation | Request and success | Expected errors |
| --- | --- | --- |
| `GET /v1/runs/{id}/doc-diff-proposal` | `200` with `docsReview`, `producerStepId`, `implementationRevision`, `reviewBaseRevision`, `digest`, `diff`, and `files: {path, operation}[]`. **`diff` and `files` cover only the human-owned changes**; an empty proposal at a paused gate has `''` and `[]`. No scratch or worktree read. SDK: `getRunDocDiffProposal(runId)`. | `400` invalid params; `401`/`403` per policy; `404` inaccessible run or no active proposal, including after gate exit; `500` storage or invariant failure. |
| `GET /v1/runs/{id}/steps` | Existing `200` history and SDK read expose typed docs activity in `systemActivity`: `{kind: 'docs', code, key, timestamp, proposalId?}` on the owning step. Use a stable activity key; no diff content. The existing run-step stream delivers the same projection when the activity changes. | Existing params, authorization, and storage errors are unchanged. |
| `POST /v1/runs/{id}/replies` | Existing `approve`, `request_changes`, and `feedback` variants require `docsReview` at the docs gate. Direct feedback requires nonblank title and body and no anchor. `200` existing reply envelope with `advance` or `revise`, `target: docs`; only direct feedback creates a feedback ID. | `400` malformed payload; `401`/`403` per policy; `404` inaccessible run; `422` unsupported anchor; `409` missing/stale reference, wrong gate, stale base, no open docs feedback for revise, feedback blocked, or reconciliation pending; `500` apply or persistence failure. |
| `POST /v1/runs/{id}/feedback` | Add strict `{target: 'docs', docsReview, title, body}` with nonblank text. `201` existing feedback response; no transition. Existing list and thread reads return docs items and their dispositions. | `400` malformed payload or unsupported fields; `401`/`403` per policy; `404` inaccessible run; `409` inactive/stale review or pending apply; `500` persistence failure. |
| `PATCH /v1/runs/{id}/feedback/{feedbackId}` | Require the current `docsReview` for docs resolve/reopen. Preserve originator authorization. Reopen revises; resolve alone does not approve a human-owned change. `200` existing feedback response. | `400` malformed payload; `401`/`403` per policy; `404` inaccessible run or item; `409` stale/inapplicable transition, stale base for revise, or pending apply; `422` invalid lifecycle input; `500` persistence failure. |

Persist `docs_skipped_empty` on the closed docs gate in the same transaction that advances to finalization; include the validated proposal ID. This remains readable after the proposal route returns `404`. Persist `docs_review_stale_base` with the proposal ID on the open gate for either stale-base detection path, including the host-only skip; the proposal route still returns `200`. A producer that fails after bounded correction or execution retry transitions to `failed` with a safe run `failureReason` and producer activity: `docs_result_missing`, `docs_result_invalid`, or `docs_update_failed` for other dispatch/evidence failures. A queued or running producer has neither a failure outcome nor an empty-skip marker. Clients read the latest approval pass in run history; a successful skip from a prior pass does not describe the current one.

Use `stale_docs_review` for an obsolete gate or proposal reference; `stale_docs_base` for a request blocked by the paused branch mismatch; `docs_apply_pending` for unresolved journal effects; and `feedback_gate_blocked` with blocking IDs for outstanding feedback. An approval repeated after success returns a conflict without another commit or finalization. Wire the docs reference and activity types through the existing SDK methods. Logs are not needed to interpret any client-visible outcome.

### Security, privacy, and compliance

Scope reads and writes to the authorized tenant and run. Verify branch and workspace identity in the host. Compaction reads from the repo and returns data through the runtime transport; it cannot write the run branch or authorize edits. Treat issue text, feedback, repo text, and model output as untrusted. Avoid shell interpolation, external diff drivers, and content filters that can change the reviewed bytes. Expose diffs as text and keep proposal text, feedback, and file contents out of logs, SSE outcome metadata, public error messages, and metric attributes.

### Observability

Record content-free dispatch, result rejection, proposal, empty skip, revise, stale-base detection, stale decision, apply, and reconciliation events with run and occurrence IDs and stable codes. Track step latency, empty skips, failures, and holds separately through existing telemetry. Surface a held operation for operator inspection instead of repeatedly retrying it. No new backend or paging policy is required.

### Testing plan

- **Unit:** Test the strict schema, missing versus empty output, exact disposition IDs, ownership classification, path and type restrictions, bounds, and equality between the canonical diff and candidate delta. Check the feedback matrix, including empty output with a newly declined human item: the gate stays paused, shows the reason, and permits originator reopen; explicit approval can accept the decline.
- **API, SDK, and Git integration:** Use SQLite, local Git, and fake compaction through the production service. Show that mixed proposals apply agent edits directly but expose only human paths and text to the reviewer. Check stale and duplicate references, cross-tenant isolation, concurrent decisions, and frozen specs. After a clean empty skip, assert proposal `404` and durable `docs_skipped_empty` with the proposal ID; after missing or invalid output, assert terminal failure with its explicit code and no skip marker for that pass. Repeat a skip-history read after restart.
- **Drift on human approval:** Move the run head between proposal read and approval. Assert `409 stale_docs_base`, a still-open docs gate with stale-base activity, and no branch write, feedback confirmation, compaction retry, or finalization. Prove that revise cannot legitimize drift, restoring the exact clean base permits the same reference, and keeping the new head via `set-step` requires fresh implementation approval and retires the old reference.
- **Drift on host-only empty skip:** Produce a validated empty human proposal with no blocking feedback and at least one agent edit. Move the run head after the agent apply has settled and before the skip checks the review base. Without any client decision, assert the run waits on a human at `docs.human_review` with durable `docs_review_stale_base`, and the same empty proposal remains readable after restart. Assert no `docs_skipped_empty`, producer failure, further Git write, feedback confirmation, compaction retry, or finalization. Verify that no automatic skip fires after restoration, that explicit approval of the same reference succeeds after restoring the exact clean base, and that keeping the different head via `set-step` requires fresh implementation approval and retires the old reference.
- **Apply and recovery:** Inject failures before and after the ref update, restart before the transition, test an unknown third head, and re-materialize a paused workspace without scratch. Verify safe holds and settlement exactly once.
- **Workflow regression:** In the docs fixture, publish an approved first pass, request changes at PR review, revise implementation, and approve it again. Assert the new approval and producer IDs, the prior verified published head as the new comparison base, the new approved implementation SHA, and a fresh proposal/gate. Prove the old approval reference and journal cannot advance the second pass. Verify there is no finalization before the second docs outcome, then assert finalization starts from its exact post-docs head and updates the same PR with the new code and approved docs. Check initial finalization, unchanged built-in transitions, and CI repair bypassing docs through fresh finalization and PR review. Verify pinned assets and provider skill delivery independently once the real release is available.

### Alternatives considered

- **Approve whatever diff remains in the worktree.** This is easy to preview but permits approval to change meaning after drift or restart. Keep immutable bytes and build the applied commit from them.
- **Review docs at the PR gate only.** This avoids a distinct pause but conflates approving code with approving documented decisions. Skip the separate gate only when there is no human edit or feedback decision to review and the branch still matches the review base.

### Risks

- **Upstream release timing:** Micromanager #69 blocks real skill delivery, not backend contract work. Use the scripted path now and require verified pinned assets for real dispatch.
- **Git and SQLite cannot commit together:** Journal the exact operation before moving a ref, and reconcile only when the expected parent or candidate can be proven.
- **An open PR can move independently:** Recheck its identity and expected prior head on return publication, and stop on ambiguity rather than creating another PR.
- **A gate without a client could strand built-in runs:** Ship the API and SDK first. The separate web rollout can consume the contract before enabling the built-ins.

## Task list

- [ ] **Story: Produce a proposal from approved implementation**
  - [ ] **Task: Pin implementation evidence for each approval pass**
    - **Description**: Capture approval lineage, branch, comparison base and approved implementation SHA; load the pinned diff and available spec, issue, and feedback evidence.
    - **Acceptance criteria**:
      - [ ] Initial approval uses the resolved provisioned base; a return from PR revise pins the verified prior published head and fresh approved head.
      - [ ] Docs revise retains the pins; missing required Git evidence and unverified PR provenance fail closed.
    - **Dependencies**: None
  - [ ] **Task: Register the result contract and scripted runner**
    - **Description**: Route the docs implementer and wire occurrence-scoped capture through the standard result boundary.
    - **Acceptance criteria**:
      - [ ] Fake mode runs offline through production validation without the real skill.
      - [ ] Explicit empty output validates; missing arrays, invalid dispositions, and retired results cannot count as empty.
    - **Dependencies**: Task: Pin implementation evidence for each approval pass
  - [ ] **Task: Pin and verify the real compaction skill**
    - **Description**: Vendor the Micromanager #69 release and resolve it for real-mode docs dispatch.
    - **Acceptance criteria**:
      - [ ] Source and dist match an immutable upstream pin and materialize the required skill and references unchanged.
      - [ ] Real dispatch supplies pinned evidence; unavailable skill or routing fails explicitly.
    - **Dependencies**: Task: Register the result contract and scripted runner; Micromanager #69 release
- [ ] **Story: Store and expose exact human-owned diffs**
  - [ ] **Task: Validate paths and construct candidate trees**
    - **Description**: Check ownership, operations, containment, modes, and bounds; generate the exact human delta relative to the agent-updated review base.
    - **Acceptance criteria**:
      - [ ] Invalid paths, frozen specs, symlinks, submodules, aliases, and oversized results fail before any branch mutation.
      - [ ] The stored human-only manifest and diff match the exact candidate tree delta, including adds and deletes.
    - **Dependencies**: Task: Register the result contract and scripted runner
  - [ ] **Task: Persist proposals and journal agent apply**
    - **Description**: Add scoped durable records and apply validated agent edits before atomically entering docs review.
    - **Acceptance criteria**:
      - [ ] Agent edits land on the run branch with no human-owned edits before approval.
      - [ ] Gate selection and dispositions commit together, survive scratch loss, and cannot reuse a prior lineage's evidence.
      - [ ] An interrupted exact agent apply settles without duplicate commits; an unrecognized head does not advance.
    - **Dependencies**: Task: Validate paths and construct candidate trees
  - [ ] **Task: Expose proposal and outcome contracts through API and SDK**
    - **Description**: Add the scoped proposal read and typed run-step activity for empty skip, producer failure, and stale-base review.
    - **Acceptance criteria**:
      - [ ] The current read exposes only human-owned files and diff; inactive or inaccessible proposals return no data.
      - [ ] After the gate exits, history still distinguishes validated empty skip from missing output, invalid output, and other producer failure for the same pass.
    - **Dependencies**: Task: Persist proposals and journal agent apply
- [ ] **Story: Review, recover, and publish each approved docs pass**
  - [ ] **Task: Route docs feedback and revision**
    - **Description**: Bind comments, requests for changes, and originator lifecycle actions to the active review reference.
    - **Acceptance criteria**:
      - [ ] Standalone comments do not revise; request changes adds no item and dispatches once with all open docs items.
      - [ ] A new human-feedback decline is visible and reopenable even when the proposal is empty.
    - **Dependencies**: Task: Expose proposal and outcome contracts through API and SDK
  - [ ] **Task: Apply approved proposals or record a verified empty skip**
    - **Description**: Check the live reference, feedback, and expected branch; journal the exact apply or record why the gate did not need a human decision.
    - **Acceptance criteria**:
      - [ ] Only the approved diff reaches the branch, and stale or repeated approvals cannot create a commit or advance the run.
      - [ ] Empty auto-skip requires an explicit validated empty result, no outstanding feedback or new human-feedback declines, and an exact verified review base.
      - [ ] Apply failure does not confirm feedback or dispatch finalization; an exact verified post-apply recovery settles once.
    - **Dependencies**: Task: Route docs feedback and revision; Task: Persist proposals and journal agent apply
  - [ ] **Task: Recover a stale review base without adopting drift**
    - **Description**: Park the live gate on drift during a human decision or host-only empty-skip check, and support exact-base restoration or authorized return to implementation review.
    - **Acceptance criteria**:
      - [ ] Drift at approval returns `409 stale_docs_base`, persists `docs_review_stale_base`, and performs no branch write, feedback confirmation, or downstream dispatch.
      - [ ] A head change after agent apply but before empty skip leaves the same empty proposal readable at the human gate with durable `docs_review_stale_base`, no skip marker, no producer failure, and no finalization.
      - [ ] Restoration permits explicit retry of the exact review, not automatic skip. Keeping a different head requires a new implementation approval and a new reference. No repositioning bypasses unresolved journal custody.
    - **Dependencies**: Task: Apply approved proposals or record a verified empty skip
  - [ ] **Task: Bind docs output to finalization and PR return passes**
    - **Description**: Use the current lineage's exact post-docs source on entry to finalization and publish verified return passes onto the same PR.
    - **Acceptance criteria**:
      - [ ] The opt-in regression traverses PR revise, fresh implementation approval, and a second docs gate; stale bindings cannot skip that gate or update the PR.
      - [ ] Finalization sees the latest approved code and docs; an unexpected PR head stops rather than overwriting it or opening a duplicate.
      - [ ] Built-in workflow transitions are unchanged, and existing CI repair bypasses docs and enters fresh finalization and PR review.
    - **Dependencies**: Task: Recover a stale review base without adopting drift
  - [ ] **Task: Document docs review and recovery for maintainers**
    - **Description**: Update agent-owned code map and operational notes; route proposed human-owned updates for approval.
    - **Acceptance criteria**:
      - [ ] Notes identify routing, proposal and journal custody, the scripted fixture, status signals, and stale-base remediation.
      - [ ] The web rollout has the proposal and decision contract, and compaction rewrites no frozen spec.
    - **Dependencies**: Task: Bind docs output to finalization and PR return passes
