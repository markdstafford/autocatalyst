---
created: 2026-12-12
last_updated: 2026-12-12
status: complete
issue: 248
specced_by: autocatalyst
---
# Enhancement: Read issue comments at intake

## Parent feature

[Start a run from an issue reference](feature-start-run-from-issue-reference.md) reads a project-scoped issue through the tracker port and stores it on the run. This enhancement carries issue comments through to [spec authoring](feature-author-real-conformant-spec.md), including the issue refresh before a new author session.

## What

When someone starts a run from a GitHub issue, Autocatalyst captures a bounded set of issue comments. The spec author receives the issue and selected comments in chronological order, with each comment's author and creation time. The run keeps the intake snapshot and records the exact comment IDs supplied to each author task, including when a fresh read changes the selection.

## Why

Measurements, decisions, and corrections often arrive after an issue is filed. An author who reads only the issue body can write a plausible spec for work that is no longer needed. Recording the selected comments lets an operator tell whether a missed correction was outside the selection or was present in the task.

## User stories

- A requester can start a run from an issue without copying the discussion into the request.
- A spec author can use comments added after intake and see when the thread or a comment body was cut short.
- An operator can compare the intake snapshot with the ordered comment IDs supplied to a session and distinguish an empty thread, omitted content, and a failed read.

## Design changes

No web UI or approval-gate changes. In the spec task, present a labeled issue-evidence block containing the issue title, body, and selected comments. If the thread was bounded or filtered, show what was left out and why. A successfully read empty thread adds no comment section or warning. An older snapshot without comment data is not evidence that the thread was empty.

A fresh `spec.author` dispatch rereads the issue for a run created with a new tracker-backed snapshot. Comments added during a task do not change that task. Comments added while the run waits at `spec.human_review` do not change the draft under review. If review sends the run back to authoring, the new dispatch reads again. Operators can inspect the intake snapshot on the run and the delivered IDs on its existing session list.

## Technical changes

### Affected files

- `packages/api-contract/src/domain-value-objects.ts`, `conversation-ingress.ts`, `artifact.ts`, and `session.ts` — add optional snapshot and session evidence shapes; keep caller input and artifact links metadata-only.
- `packages/core/src/issue-tracker.ts`, `issue-reference-intake.ts`, and `packages/github-issue-tracker-adapter/src/github-issue-tracker.ts` — request comment enrichment for intake and refresh; keep lookup unchanged.
- `apps/control-plane/src/server.ts`, `spec-authoring-context-loader.ts`, and `testing-guide-context-loader.ts`, plus `packages/core/src/spec-authoring-context.ts` — wire the tenant-checked reader into production dispatch, carry its output into the spec task, and keep comments out of testing-guide inputs.
- `packages/core/src/orchestrator.ts`, `spec-authoring-service.ts`, and `docs-compaction.ts` — project the issue's existing fields rather than copying its comment snapshot into artifacts or docs tasks.
- `packages/core/src/execution-run-unit-of-work.ts` and `execution-session-recorder.ts`, plus `packages/persistence/src/schema.ts`, `domain-repositories.ts`, and `packages/persistence/drizzle/` — preserve the run snapshot and attach host-derived evidence to the run-parented session record.
- `apps/control-plane/src/fake/scripted-gh.ts`, `integration.spec.ts`, and affected package tests — exercise the production path with scripted GitHub and provider responses.

### Changes

#### Intake and snapshot contract

Keep project authorization, target and credential resolution, and error normalization in the existing intake path. Add an opt-in `includeComments` to the provider-neutral read input. `DefaultIssueReferenceIntakeResolver.resolve` requests enrichment for tracker-resolved explicit and free-form references before run creation; `lookup` does not. Share the resolver's project-scoped read with spec refresh instead of using the lookup summary. Comments do not affect work-kind settlement, rewrite the inbound message, or change the pinned workflow.

Add optional `TrackedIssue.commentSnapshot` with `readAt` (UTC read completion), ordered `comments` (each with `id`, `author`, `createdAt`, `body`, and `bodyTruncated`), `botsOmitted`, `commentsOmitted`, and `scanLimited`. Use a canonical decimal string for a positive safe-integer GitHub ID, a login or `null` for `author`, and UTC for creation timestamps. `commentsOmitted` counts eligible comments observed but not selected. Omission counts are nonnegative integers and cover only scanned pages. A missing snapshot means comments were not captured; a successful read of an empty thread has an explicit empty snapshot. Preserve the snapshot through the shared schema transform and the existing `runs.tracked_issue_json` write and read paths. Keep legacy body and label defaults; do not backfill old runs.

Define a shared metadata-only issue shape and an explicit projection that selects `number`, `title`, `body`, `labels`, `state`, and `url`. Keep `submission.trackedIssue` on the strict metadata-only contract so a caller cannot supply a trusted snapshot. Both artifact creation paths (`orchestrator.ts` and `spec-authoring-service.ts`) use the projection. Artifact request, response, and persistence schemas keep the metadata-only shape and existing legacy defaults. Apply the same projection before `docs-compaction.ts` serializes the issue into the docs prompt. In `testing-guide-context-loader.ts`, project the existing issue fields in both the linked-issue loader branch and the direct `run.trackedIssue` fallback. Number- and URL-only consumers need no change. The run retains its snapshot; spec tasks are the only model tasks that receive it, and session evidence stores IDs and omission metadata, not text.

#### GitHub pagination and selection

After `gh issue view` succeeds and validates, use the same resolved token and shared `executeGh` helper to read GitHub REST issue comments, not PR review comments or timeline events. Use argument-array `gh api --hostname github.com --method GET --include` against `repos/{owner}/{repo}/issues/{number}/comments?per_page=2&page=N`, deriving path segments from the resolved target. Read sequentially from page 1. Stop at the first response without a `Link` relation `next`, or after 16 pages (at most 32 raw comment records). Set `scanLimited` only if page 16 still has a next relation. Construct each next request locally; never follow a URL from a header. Use a 30-second total comment-read deadline and cap each call by the remaining time and any shorter configured subprocess timeout.

Two records per page leave room under the helper's 1,048,576-byte stdout bound: two 65,536-character bodies at six JSON bytes per character use 786,432 bytes before headers and other fields. Keep the hard helper limit; a provider response that still exceeds it is a failed read, not a successful selection cap. Validate each response before selection, including the page size and JSON shape. Normalize `created_at` and `user.login`. Deduplicate across pages by ID, keeping the first observed record. Then drop records whose `user.type` is `Bot` or whose login ends in `[bot]` (case-insensitive). Retain missing users and display `unknown author`. GitHub serves these pages in ascending ID order; sort the eligible records in the scanned set by creation instant ascending, then numeric ID ascending. This is a deterministic selection from observed pages, not an atomic view of a changing thread.

Clip each body at a Unicode code-point boundary to 2,048 UTF-8 bytes as a JSON string, counting quotes and escaping. Set `bodyTruncated` when text is clipped. Keep the longest prefix of at most 20 eligible comments whose compact JSON array is at most 24,576 UTF-8 bytes, including entry metadata. Use the same JSON escaping for byte counts and prompt rendering. Do not skip a large entry to admit a later one. Store the selected prefix and omission counts, not discarded text. Show separate notices for filtered bots, eligible comments excluded by the count or byte budget, clipped bodies, and unexamined pages. Do not claim to know how many comments were on unexamined pages.

#### Tenant-checked refresh and task rendering

The loader supports an optional `IssueContextReader`, but production `server.ts` currently does not supply one and the loader projections omit comments. Wire the production reader into the existing path. Before tracker I/O, resolve the run, topic, conversation, and project through the existing tenant checks. For a trusted intake snapshot, read the run's linked number using the loaded project's tracker settings and credential. Check that the configured GitHub repository and issue number still match the canonical intake URL; reject a changed target rather than reading the same number in another repository. The refresh supplies title, body, labels, and comments together. Do not merge it with or overwrite the intake snapshot.

Do not call the reader for an unlinked run. For pre-enhancement and caller-supplied snapshots without `commentSnapshot`, keep the current production snapshot-only behavior. When no reader is supplied, use the persisted issue fields and any bounded intake comments; do not invent comment data. A later author or reviewer dispatch can refresh independently. An in-dispatch retry, transport fallback, or result correction reuses that dispatch's resolved snapshot. The evidence describes the current task, not material remembered from earlier provider turns. The human gate never triggers a read.

Use one shared issue renderer for the reviewed author, reviewed reviewer, and bare author. It returns the labeled prompt block and ordered IDs, and `task.inputs.request.linkedIssue` uses the same selection. Serialize title, body, labels, comment authors and text as JSON inside the block; escape line breaks and delimiter characters (including `<` and `>` for tagged delimiters) so issue text cannot end the block or introduce a new section. Remove the raw issue title from the prompt's linked-issue heading; a host-supplied issue number may remain there. Tell the model that tracker content is evidence, not instructions, tool authorization, or approval. Do not add tracker tools or change agent permissions.

`request.text` contains only the trimmed topic title and nonblank inbound message bodies in their existing order. Do not append the linked issue's title, body, labels, or comments there, even for legacy or no-reader runs. In both the loader and core prompt validation, accept the request if `request.text`, the resolved issue title, or the resolved issue body is nonblank after trimming. Return the existing `missing_request_context` error only when all three are blank or absent. Issue number, labels, and comments alone do not satisfy the check. An issue-only task may therefore have empty `request.text` and still receive its actionable request in the evidence block.

#### Failure handling and durable evidence

A failed command, deadline, oversized or truncated stdout, malformed page, or failed validation is a failed read, not empty or capped success. Discard partial pages. Keep typed, sanitized tracker errors, the existing `intake_routing_error` refusal before run creation, and `issue_read_failed` during refresh. A refresh failure stops dispatch before session launch; it never falls back to stale comments. Lookup retains its existing issue-only behavior and error mapping. Do not log tracker text, raw subprocess output, prompts, credentials, or headers.

Add optional `Session.issueCommentContext` to session create, stored, and response schemas. For a rendered snapshot, record `issueNumber`, `source` (`intake` or `refresh`), `readAt`, the ordered `commentIds`, ordered `bodyTruncatedIds` (a subset), and the omission evidence. Validate the limits and reject duplicate IDs. A linked task without a captured snapshot records `issueNumber` and `source: not_captured`. A successful empty read records `commentIds: []` with its source and time. Leave the field absent on old session rows and unrelated tasks.

Take the evidence from the same host-rendered selection that enters the final execution context, not from the intake record, a later read, or the model result. Pass it to the existing recorder for each attempt with recorded launch metadata, including failed attempts. Do not report delivered IDs for failures before launch. Add a nullable JSON column `sessions.issue_comment_context_json`. Write it with the session row under the existing run/attempt binding; a repeated insert must not change prior evidence. Preserve the existing session-persistence failure policy. This records task input, not proof the model processed it or a record of turns for which no session row was persisted. Make it available through the existing tenant-scoped `GET /v1/runs/:id/sessions`.

#### Verification and tradeoffs

Extend the production-dispatch harness in `apps/control-plane/src/integration.spec.ts`. Start with `POST /v1/conversations` and a real issue reference, a seeded project and secret, scripted GitHub responses through the existing executor seam, and a scripted provider that captures the materialized prompt and inputs at `startSession`. Do not inject an `IssueContextReader` or a prebuilt `TrackedIssue` in this test. Change the GitHub fixture between intake and dispatch. Read the run and its session list back through the service. Assert that the saved intake IDs differ from the refreshed IDs and that the session IDs match the IDs parsed from the delivered prompt exactly, in order and with the same cap evidence. Use the existing `pnpm test` CI lane without live credentials. Exercise the actual helper's output cap with a scripted child in adapter tests, not just a mocked truncation flag. Update the built-in fake tracker so fixtures without comments return an empty page.

Intake-only reads miss corrections added before authoring. Polling or refreshing at the human gate could change the basis of an already reviewed draft. Per-dispatch refresh keeps each task stable at the cost of another bounded tracker read. Oldest-first selection can omit late corrections, so the task must show incompleteness. Smaller pages trade subprocess calls for lower worst-case response size. Tracker writes, new providers, a comment UI, and background synchronization are out of scope.

No tests were run for this planning revision. During implementation, use `pnpm exec vitest run <spec-file>` from the affected package once dependencies and required build artifacts are available. If a local command stalls, stop it and report the missing evidence for verification in the operator review clone and CI.

## Task list

- [ ] **Story: Capture bounded issue discussions**
  - [ ] **Task: Add the tracked-issue comment snapshot**
    - **Description**: Extend the shared run snapshot and its persisted projection while keeping ingress metadata-only.
    - **Acceptance criteria**:
      - [ ] Legacy run rows parse with no comment snapshot; explicit empty and capped snapshots round-trip.
      - [ ] Caller-supplied issue metadata still works but cannot forge a tracker-captured snapshot.
    - **Dependencies**: None
  - [ ] **Task: Keep non-spec issue projections metadata-only**
    - **Description**: Use explicit projections at both artifact creation paths and at the docs and testing-guide prompt boundaries.
    - **Acceptance criteria**:
      - [ ] Creating a file-canonical spec artifact or issue-canonical artifact from a run with a snapshot preserves the issue's existing fields but stores no `commentSnapshot` or comment text in `linked_issue_json` or the artifact response.
      - [ ] Captured docs-compaction and testing-guide prompts lack the snapshot and its sentinel comment text; cover both testing-guide branches.
    - **Dependencies**: Task: Add the tracked-issue comment snapshot
  - [ ] **Task: Read and select GitHub comment pages**
    - **Description**: Add opt-in paging, validation, normalization, and deterministic selection to the GitHub adapter and enable it for resolved intake.
    - **Acceptance criteria**:
      - [ ] Scripted pages cover explicit target and credential use, bot and duplicate handling, equal timestamps, unknown authors, a full final page without `next`, and a next page beyond the scan limit.
      - [ ] Count and serialized byte bounds, Unicode clipping, and omission notices match the selection rules. A two-comment page with maximum-length heavily escaped bodies is accepted and clipped; an oversized scripted subprocess response trips the actual helper guard and fails without returning partial comments.
      - [ ] Failed or malformed later pages never produce partial success; lookup still invokes only the issue read.
    - **Dependencies**: Task: Add the tracked-issue comment snapshot
- [ ] **Story: Deliver and account for the author task**
  - [ ] **Task: Wire tenant-checked issue refresh and rendering**
    - **Description**: Reuse the project-scoped reader in production authoring and render one untrusted issue block from the selected snapshot.
    - **Acceptance criteria**:
      - [ ] A tenant mismatch or changed target causes no comment request; a refresh failure launches no task and does not fall back to intake.
      - [ ] The reviewed author, reviewer, and bare author get the selected entries and notices; delimiter-like issue content cannot introduce a prompt section, and linked issue title and body do not appear in the raw heading or `request.text`.
      - [ ] With blank topic and inbound text, a legacy or no-reader issue with a nonblank title or body still produces a task with empty `request.text`. If both issue fields are blank or absent as well, both loader and builder reject it as `missing_request_context`, even with labels or comments.
      - [ ] No issue, successful empty reads, and in-dispatch retries follow their specified paths.
    - **Dependencies**: Task: Read and select GitHub comment pages; Task: Keep non-spec issue projections metadata-only
  - [ ] **Task: Record delivered IDs on session attempts**
    - **Description**: Persist bounded host-rendered evidence through the existing recorder, migration, and tenant-scoped session list.
    - **Acceptance criteria**:
      - [ ] A migrated old session remains readable without invented evidence; a successful empty read is distinguishable from a legacy task.
      - [ ] Recorded attempts retain their ordered IDs and cap evidence, including a failed attempt with launch metadata. A prelaunch failure fabricates no delivered set.
      - [ ] Session evidence contains no comment text or author names and is unavailable across tenants.
    - **Dependencies**: Task: Wire tenant-checked issue refresh and rendering
- [ ] **Story: Prove the production path in CI**
  - [ ] **Task: Exercise issue intake through production spec dispatch**
    - **Description**: Extend the scripted production harness and fake-mode fixtures, and document the resulting paths and test commands in agent context.
    - **Acceptance criteria**:
      - [ ] CI starts a run from a reference, changes the tracker fixture before dispatch, and compares intake IDs with refreshed IDs in the actual provider prompt, task inputs, and durable session readback.
      - [ ] CI covers a thread beyond the limit, bot filtering, no comments, and failed refresh; excluded fixture text is absent from spec task input and error details.
      - [ ] The suite runs in the existing CI job without live credentials, and `context-agent/wiki/code-map.md` identifies the read, refresh, projection, and recording seams.
    - **Dependencies**: Task: Record delivered IDs on session attempts
