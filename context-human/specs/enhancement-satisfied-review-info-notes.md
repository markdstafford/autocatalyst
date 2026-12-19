---
created: 2026-12-19
last_updated: 2026-12-19
status: approved
issue: 275
specced_by: autocatalyst
---
# Enhancement: Keep informational notes from satisfied reviews

## Parent feature

[Producing-step convergence loop](feature-producing-step-convergence-loop.md) records reviewer verdicts and advances reviewed work. This enhancement also uses the existing [structured agent step results](feature-structured-agent-step-results.md) capture path and the [repair workflow](feature-repair-workflow.md).

## What

A build, repair, or spec reviewer can approve a candidate with `status: "satisfied"` and attach `info` findings. Autocatalyst keeps those findings as read-only notes on the reviewed step and proceeds exactly as it would for the same approval without notes. A satisfied verdict with a `warning` or `blocker`, or with any other malformed data, still fails result validation; operators can see which schema fields failed and why.

## Why

The provider permits satisfied reviews with informational findings, but the execution boundary rejects them. That mismatch can stop a completed build or consume a repair attempt even though the reviewer approved the candidate. Keeping the notes preserves the reviewer’s context without turning an approval into work the implementer must close.

## User stories

- An operator can let an approved build, repair, or spec proceed without intervening just because the reviewer left a note.
- An operator can read each note in the run’s step history after the reviewed step advances.
- An operator can diagnose a malformed reviewer verdict from a schema path and message without opening the model’s result file.

## Design changes

*(Added by design specs stage — delta on the parent feature.)*

**Operator surface:** Read `steps[].reviewNotes` in the authenticated response to `GET /v1/runs/:id/steps`, on the step occurrence that owns the review: `implementation.build`, the `repair` edit occurrence, or `spec.author`. Notes remain readable after that occurrence closes. Each group identifies its altitude and round and lists the notes in reviewer order, including each note’s title, body, and `info` severity. Omit the field when there are no notes. There is no new web component, gate summary, or action.

Notes do not appear as open feedback and need no disposition. Existing feedback, checks, and human gates still have the same effect they would have had if the reviewer returned a satisfied verdict without notes. In particular, a note cannot close earlier feedback or bypass a gate.

## Technical changes

### Affected files

*(Populated during tech specs stage.)*

- `packages/api-contract/src/convergence.ts` and `run-step.ts` — define the info-only satisfied branches, optional round evidence, and the additive step-history response field.
- `packages/execution/src/provider-schema-projection.ts` — explain the status-dependent rules in the reviewer projection for both providers without changing transport envelopes.
- `packages/execution/src/execution-entry-point.ts` and `execution-boundary-events.ts` — render safe reviewer-only validation diagnostics from the issues already returned by `result-tolerance.ts`.
- `apps/control-plane/src/server.ts` and `packages/core/src/runner-event-consumer.ts` — wire the diagnostic log and keep the canonical failure classification on the existing work-result and public failure paths.
- `packages/core/src/implementation-build-context.ts`, `packages/core/src/spec-authoring-context.ts`, and `apps/control-plane/src/repair-prompt.ts` — align reviewer instructions with the contract.
- `packages/core/src/convergence-engine.ts`, `layered-convergence-engine.ts`, `spec-convergence.ts`, `implementation-summary.ts`, and `control-plane-service.ts` — retain reviewed-round notes, keep them separate from feedback, and expose the dedicated read projection.
- Contract, execution, and control-plane tests; `context-agent/wiki/code-map.md` and `context-agent/decisions/` — record the result boundary and note ownership alongside the implementation.

### Changes

*(Added by tech specs stage — delta on the parent feature.)*

#### Reviewer contracts and provider instructions

Extend only the `satisfied` branches of `reviewerResultSchema` and `specReviewerResultSchema`: `findings` may be omitted, empty, or contain one or more items with literal severity `info`. Validate severity on the item itself so a bad severity is reported at `findings[0].severity`, not just at the array. Do not filter, downgrade, or partially accept an array with a bad item. Keep strict fields and existing item rules: build and repair retain their existing finding shape and `verifiedRevisionFindings`; spec still requires `document` or `passage` scope, uses its existing optional `passageQuote` rule, and rejects model-supplied anchors. The `findings` verdict still requires a nonempty array and keeps its existing severity and feedback behavior, including for `info`. Keep existing provider-null normalization; do not widen the canonical branch to accept `null` or add new coercions.

Keep the OpenAI and Claude object-root projections. Give `status` and `findings` descriptions that say `satisfied` allows only optional `info` notes and `findings` requires at least one item. The flat provider schemas describe but do not enforce the cross-field rule; canonical Zod validation enforces it. Preserve the strict transport’s nullable placeholders and the spec `response`/`needs_input` projection. Use the same rule in each reviewer prompt, including spec’s existing retry instructions: choose `findings` for issues that require a response, not `satisfied` with a warning or blocker. Tell reviewers to make note titles and bodies suitable for the operator and not to copy secrets or unpublished candidate excerpts into them.

#### Durable notes and step history

At the existing accepted-review write, derive notes only from a validated `satisfied` verdict. Persist the ordered `{ title, body, severity: "info" }` items as optional `notes` on the convergence round, separate from `findings`. Use both build engines’ existing guarded checkpoint writes and the repair lane’s `recordRepairReview` write under its existing ownership fence. For spec review, retain notes in the persisted intake after candidate identity is checked and move them into the private round state when the round settles. Preserve them across the existing resume path without appending a second copy of the same round. Do not publish notes from a rejected payload or a review whose candidate custody check failed.

Project notes from the owning occurrence’s checkpoint into `steps[].reviewNotes`, an optional array of `{ altitude, round, notes }` groups in stored round order. Read the build convergence checkpoint, the repair edit checkpoint’s nested `convergence`, or the spec checkpoint’s private round state as appropriate. Do not project from downstream handoff copies. Publish only the explicit note fields and round coordinates, not finding IDs, anchors, passage quotes, candidate text, scratch paths, or private state. Keep the spec audit and private role event projections free of raw note/result payloads; strip the new stored note field from generic checkpoint projections so this change does not add note text to transition events. The step-read route keeps its existing tenant authorization and response status codes.

Do not feed notes into feedback creation, open IDs, blockers, oscillation checks, dispositions, revision settlement, or repair-attempt decisions. With otherwise identical inputs, notes and no notes yield the same transitions. Reuse checkpoint JSON; the new fields are optional, so records written before the change still read without migration or backfill.

#### Failure diagnostics

On a `schema_validation_failed` from scratch capture, enable diagnostics only for the reviewer contract IDs on `implementation.build`, `repair`, and `spec.author`. Consume the Zod issues already returned by `validateStepResult`; do not change the generic validator or add a correction requester. Put the safe detail after `Execution failed: schema_validation_failed` in the internal execution-terminal reason and emit the same detail in one structured `reviewer_result_schema_validation_failed` log record with run ID, step, and schema ID. For example: `findings[0].severity: Expected severity "info" on a satisfied verdict.` Emit at most five issues and at most 512 characters of detail; indicate omission when space allows.

Render paths using known schema keys and numeric array indexes (`<root>` for an empty path; replace unknown key segments). Render each issue’s message with schema-owned text: use fixed messages for errors whose default Zod text echoes received values or unknown keys, with a fixed fallback for unrecognized issue codes. Never include the result JSON, raw issue objects, received literals, unknown key names, file paths, or transcripts. Mark the detailed failure with execution-owned terminal metadata so the consumer can retain the exact canonical failure reason and existing retry classification without recognizing a free-text prefix from the model. Do not expose the internal diagnostic metadata in public events or stored results. Non-reviewer failures and non-schema reviewer failures keep their existing reasons. Preserve existing spec retry and repair retry limits; no new retry or correction round is introduced.

#### Scope and verification

Do not change non-reviewer result capture or validation, PR finalization, feedback rules, or recovery of runs already failed by this bug. If implementation needs a non-reviewer capture or validation change, an unreadable legacy record format, or a general correction-round framework, stop for an operator `needs_decision` pause.

Use neutral fixtures and exercise actual scratch capture via `createExecutionEntryPoint` and `validateStepResult`; stub the provider or runner, not the validator or convergence result. Read the API after the reviewed occurrence closes and compare workflow and feedback behavior with a no-note control. For malformed results, cover warnings, blockers, a mixed array, invalid fields, and hostile extra keys or values. Assert the internal reason and structured log contain the applicable schema path and safe message without leaking fixture values. An older checkpoint without notes must still read through the API.

No current `schema_validation_failed` assertion is expected to flip. Keep the empty-reviewer and crossed-contract failures in `execution-entry-point.spec.ts`, the empty-reviewer failure in `result-tolerance.spec.ts`, and the unrelated artifact exact-reason assertion in `control-plane-service.integration.spec.ts`. Keep the PR-finalization blocker rejection in `execution-entry-point.spec.ts`; it exercises a different contract. Add positive satisfied-with-info cases rather than weakening these tests.

Before implementation is declared complete, run `pnpm nx run-many -t test -p api-contract execution core control-plane`. The authoring-time attempt could not start because this workspace has no installed Nx (`Command "nx" not found`); no tests are reported as passed. The project’s Autocatalyst verify step has no declared commands; CI **Validate** remains the test gate.

#### Alternatives and risks

Keeping the no-findings rule and tightening provider output would still discard useful notes. A correction round would add a retry for a verdict that should already be valid. Recording notes as ordinary feedback would block approval. Optional round evidence avoids all three; the main risks are note loss on checkpoint replay, accidental feedback creation, and disclosure from malformed diagnostics. The resume, gate, API, and redaction tests below cover those risks.

## Task list

*(Added by task decomposition stage. Planning only.)*

- [ ] **Story: Accept satisfied reviews with informational notes**
  - [ ] **Task: Align reviewer schemas, projections, and prompts**
    - **Description**: Narrow the optional satisfied-branch finding arrays to `info` and document the rule in both provider projections and all three reviewer prompts.
    - **Acceptance criteria**:
      - [ ] Both canonical schemas accept omitted and empty findings and accept multiple info notes; mixed arrays, warnings, blockers, and malformed items fail.
      - [ ] Spec scope, build revision verification, provider null handling, and the existing `findings` branch remain compatible.
      - [ ] Projection tests confirm the rule is described without changing the supported transport shapes.
    - **Dependencies**: None
  - [ ] **Task: Report bounded reviewer validation diagnostics**
    - **Description**: Format the reviewer-only Zod failure at scratch capture, wire the structured log, and preserve downstream canonical failure routing.
    - **Acceptance criteria**:
      - [ ] Real capture rejects a satisfied warning and blocker; the internal failure reason and log identify `findings[0].severity` and the expected `info` rule.
      - [ ] Multiple issues respect the five-issue and 512-character bounds; hostile keys and values do not appear in the diagnostic.
      - [ ] Existing `schema_validation_failed` assertions, retry classifications, and non-reviewer reasons continue to pass.
    - **Dependencies**: Task: Align reviewer schemas, projections, and prompts
- [ ] **Story: Keep notes visible without blocking approval**
  - [ ] **Task: Retain notes in reviewed-round checkpoints**
    - **Description**: Record satisfied notes in the existing guarded round writes for build, repair, and spec, including the persisted spec intake and resume path.
    - **Acceptance criteria**:
      - [ ] Notes persist in reviewer order and do not duplicate on resume; old checkpoints without notes remain readable.
      - [ ] Notes create no feedback rows or dispositions, and do not change blockers, existing open feedback, or repair accounting.
    - **Dependencies**: Task: Align reviewer schemas, projections, and prompts
  - [ ] **Task: Expose notes in authenticated step history**
    - **Description**: Add and populate `steps[].reviewNotes` from the owning occurrence; keep note text outside generic checkpoint and private role event projections.
    - **Acceptance criteria**:
      - [ ] Authenticated `GET /v1/runs/:id/steps` returns the exact titles and bodies with round and altitude on the correct closed occurrences; no-note and legacy rows omit the field.
      - [ ] The response exposes no new private candidate or scratch metadata, and cross-tenant access remains denied.
    - **Dependencies**: Task: Retain notes in reviewed-round checkpoints
  - [ ] **Task: Verify all three reviewer paths through capture and the API**
    - **Description**: Extend the production-path build, repair, and spec harnesses with neutral provider fixtures that return satisfied info notes; document the resulting module responsibilities and run the focused package tests.
    - **Acceptance criteria**:
      - [ ] Build, repair, and spec each accept the fixture through real scratch capture, and tests read its notes from `steps[].reviewNotes` after the occurrence closes.
      - [ ] Each notes case reaches the same next step or gate as its no-note control, with no new open feedback and no extra correction dispatch.
      - [ ] Focused package results are recorded, and the agent code map and decision record describe note custody and reviewer-only diagnostics.
    - **Dependencies**: Task: Expose notes in authenticated step history; Task: Report bounded reviewer validation diagnostics
