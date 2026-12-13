---
created: 2026-12-13
last_updated: 2026-12-13
status: approved
issue: 253
specced_by: autocatalyst
---
# Enhancement: Record test assertion changes made by repairs

## Parent feature

[Repair workflow](feature-repair-workflow.md) (#231) uses the shared repair lane to edit and review a candidate, then returns it through the existing integration, verification, and review steps. This enhancement adds evidence to the repair edit record without changing those steps or their decisions.

## What

For every completed edit occurrence in the shared repair lane, record which recognized test files the repair changed and retain bounded before-and-after excerpts. Highlight possible assertion removals, loosenings, and bypasses in a read-only report across selected runs. Distinguish repairs that made no committed edit, repairs whose committed edits changed no recognized test files, and repairs with missing or incomplete evidence.

## Why

A repair can make a check pass without fixing the underlying problem. In the reported case, pausing the system under test hid the moment when errors occurred, narrowing a zero-errors requirement. The operator found it by reading the diff. Record the evidence first so operators can judge what changed and measure how often they see this pattern before deciding whether another safeguard is warranted.

## User stories

- An operator can trace test edits to the repair attempt, edit occurrence, and candidate that produced them, even if the repair stopped before publication.
- An operator can inspect removed and added test lines side by side and judge whether a repair weakened what the test checks or observes.
- An operator can compare selected runs without treating unsupported or missing evidence as a clean result or confusing a heuristic signal with confirmed weakening.

## Design changes

*(Added by design specs stage — frame as delta on the parent feature's design spec)*

Add a read-only operator report over existing run history. The report takes a nonempty list of run IDs and shows attempt rows with their edit occurrences and commit ranges. No change to web Activity, pause summaries, reviewer prompts, approval controls, or verification displays.

```mermaid
flowchart TD
    A[Operator selects run IDs] --> B[Read authorized run steps]
    B --> C{Evidence available?}
    C -->|Full or partial| D[Show coverage, paths, and signals]
    C -->|Missing or unreadable| E[Show reason or unread run count]
    D --> F[Inspect before and after excerpts]
    D --> G[Compare counts across attempts]
    E --> G
```

Show the lane and attempt, edit occurrence IDs, round and commit range, file paths, before/after line numbers and excerpts, and reasons for incomplete coverage. Use **Possible removal**, **Possible loosening**, and **Possible bypass**, not **Test weakened**. Show **No recognized test files changed** only for fully scanned committed ranges with no matching paths; show **No committed repair edit** separately when custody proves that. For signal-eligible test edits with no cue, show **No v1 signal found in captured lines**, not a verdict that the test was unchanged. For paths outside v1 signal support, show **Excerpts only — no v1 signal rules**.

Group by `(runId, laneId, attempt)` and count each finished attempt once overall and at most once per observed signal category. Report the **v1 signal rate among eligible complete attempts**: divide the number of eligible complete attempts with at least one v1 signal by the number of eligible complete attempts. Eligibility requires complete edit evidence and either no recognized test paths changed or every changed recognized test path supports v1 signals. Show the numerator, denominator, and the number of eligible attempts with no recognized test changes; show no rate for a zero denominator. This is a rate of recorded cues, not confirmed weakening.

Show **Complete — excerpts only** and **Complete — mixed signal support** counts beside the rate. Both describe complete diff evidence, but neither enters the numerator or denominator. Show any signals on a mixed-support or partial attempt in that attempt's own bucket. List ongoing or waiting attempts outside finished totals. A failed run read yields an incomplete report, not a zero count. A successfully read run with no recorded repair is a distinct result.

## Technical changes

### Affected files

*(Populated during tech specs stage — list files that will change and why)*

- `packages/core/src/orchestrator.ts`, `packages/core/src/repair-lane.ts` — collect from host-owned edit provenance and carry an optional versioned record on the `repair_edit` checkpoint.
- `packages/core/src/convergence-engine.ts` — verify the host commit callback boundary and preserve existing changed-path and review behavior. Evidence is not a convergence-round input or reviewer result.
- `packages/core/src/pr-publication.ts`, `apps/control-plane/src/publication-git.ts` — add a separate bounded, read-only Git comparison using the existing publication workspace binding.
- `packages/persistence/src/repair-lane-repository.ts` — preserve evidence under the existing checkpoint transaction; cover history and attempt grouping in integration tests.
- `packages/api-contract/src/`, `packages/core/src/control-plane-service.ts` — define and project validated evidence on the existing run-steps read without making old history invalid.
- `packages/sdk/src/` and operator documentation — provide and document the report helper using the existing authenticated client and selected run IDs.

### Changes

*(Added by tech specs stage — frame as delta on the parent feature's tech spec)*

#### Scope and baseline

This spec is based on `72b2537`, including [repair session retries and exact-candidate verification](enhancement-repair-session-retries-and-candidate-verification.md). An **attempt** spends a lane budget slot; a **round** is an implementer/reviewer cycle inside an edit occurrence. Relaunches of a role within a round are not new edits. Cover the shared `repair` lane for all triggers, not ordinary builds, the legacy CI worker, system integration commits, or verification commands. Do not backfill history or reconstruct old evidence from a current branch. Historical shared-lane edits without this record are unavailable; legacy-only history is outside coverage.

Keep the host-owned checkpoint boundary in [ADR-019](../adrs/adr-019-persistence-layout.md) and the existing review and step contracts in [ADR-026](../adrs/adr-026-in-step-convergence-review.md) and [ADR-027](../adrs/adr-027-step-contract-verification.md). Do not add a repair gate, change reviewer input or findings, route dispatch, or alter test behavior based on the report. No model classifies edits. Keep lane, round and session budgets, verification receipts, hold and cleanup rules, PR publication, and feedback settlement unchanged.

#### Capture and custody

1. Use the host-recorded `hostCommits` entries from `commitRepairRound`: `round`, `parentSha` and `sha`. Read the exact parent-to-candidate range, not the live index, worktree, PR diff, or branch ref. Bind the read to the same repository, run, lane, attempt and edit occurrence, and validate full object IDs and parentage. The reviewer's cumulative diff can include earlier edits and is clipped without a completeness contract. Neither it nor its capped changed-path list is the evidence source.
2. Collect before closing the edit, after the host commit records are durable, even if review fails or rejects a committed candidate. Perform Git reads outside the run mutation lock. Attach the evidence only to the source checkpoint in the existing guarded close. Use a single two-second capture budget per edit occurrence and honor cancellation. On timeout or failure, retain completed ranges and mark gaps; do not change the transition, retry, verdict, or hold. If optional evidence fails validation, omit it so it reads as unavailable. Do not suppress errors from required checkpoint writes.
3. For a retained conflict resolution, check the source and target as first and second parents against the recorded integration occurrence. Limit the comparison to the host-recorded conflict paths, not all first-parent changes. If that set includes recognized test paths, show available first-parent excerpts as partial with `merge_attribution_uncertain`; do not assign attributed signals from them. If the path set or binding cannot be proved, mark the range unavailable. If a validated, complete conflict set has no recognized test paths, report no recognized repair test paths for the resolution, not a statement about target-side edits.
4. Do not diff uncommitted or discarded edits. Record `no_commit` only when guarded settlement proves that no host commit was made in the occurrence. On cancellation, crash, or stale ownership, do not enrich a retired occurrence. Persisted commits without evidence remain unavailable after restart. Never substitute another occurrence's commits on resume. Treat an unreconciled journal as unavailable. Deduplicate ranges by `(editStepId, round, parentSha, sha)`.

#### Record and bounds

Add optional `testEditEvidence` to the `repair_edit` wrapper, not to strict `convergence` or verification payloads. Version 1 contains `version: 1`, occurrence coverage (`complete`, `partial`, `unavailable`, or `no_commit`), reason codes, and ranges. Each range contains the round, two full SHAs, coverage (`complete`, `partial`, or `unavailable`), reasons, and path entries. Each path contains its repository-relative path, change type (`added`, `modified`, `deleted`, or `type_changed`), signal support (`eligible` or `excerpts_only`), a set of possible signal labels, and excerpts with side (`before` or `after`), positive line number, and text. Determine signal support from the original path using the v1 extension rule below. The enclosing checkpoint supplies identity. Use stable reason codes such as `missing_record`, `invalid_record`, `range_unavailable`, `diff_error`, `capture_timeout`, `path_limit`, `excerpt_limit`, `unsupported_content`, `redacted`, and `merge_attribution_uncertain`.

Enumerate changed paths from the object-to-object comparison before applying retention limits. Version 1 recognizes case-sensitive files in `test/`, `tests/`, `__tests__/`, or `spec/` path segments, basenames with `.test.` or `.spec.`, `test_*.py`, `*_test.py`, and `*_test.go`. This path rule is not test discovery. Represent a rename as deletion and addition and match both paths independently. Test helpers outside these conventions and observation changes outside recognized test files are not measured. Treat failed path enumeration as unavailable, not empty. For binary, non-UTF-8, submodule, or symlink content, record `unsupported_content` and keep safe path metadata where available.

Read at most 1 MiB of Git output per edit occurrence. Retain at most 50 matching path entries, 120 changed-line excerpts, 512 UTF-8 bytes per excerpt, and 48 KiB serialized evidence including metadata. Process ranges in round order, then paths in bytewise order. Within each path, prioritize eligible signal hunks, then original hunk order. Keep both sides of a replacement together when they fit. Retain other changed lines within the limits so operators can inspect setup and observation edits. If too long, retain a UTF-8-safe excerpt prefix with a truncation marker or omit it. Do not emit exact path totals unless enumeration finished. Reserve room for coverage and omission markers so clipping is never silent.

An occurrence with proved absence of host commits is `no_commit`. For a committed edit, coverage is complete only when all expected ranges were scanned and all matching paths and relevant changed text are represented without omissions, redaction, or unresolved attribution. A fully scanned range with no recognized test files is usable, complete evidence. A safe attributable path, excerpt, or confirmed empty range counts as usable evidence; an ambiguous merge excerpt is also usable for inspection, but never complete or signal-bearing. If coverage is incomplete, record `partial` when usable evidence remains and `unavailable` otherwise. Missing, invalid, or unknown-version evidence reads as unavailable, even if no commit can be inferred from the remaining fields. Signal support is separate from capture coverage: an excerpts-only text path can have complete evidence.

#### Version 1 signal rules

Mark recognized test paths ending in `.js`, `.jsx`, `.ts`, `.tsx`, `.mjs`, `.cjs`, `.mts`, or `.cts` as signal-eligible. All other recognized paths are excerpts-only. The rules are case-sensitive, line-based cues, not a parser or framework detection. Use changed hunk sides from a zero-context Git diff with the Myers algorithm and indent heuristic disabled. Trim leading and trailing horizontal whitespace for matching. The grammar below permits spaces and tabs between tokens; optional semicolons are allowed for whole-line forms. Do not infer intent from multiline expressions, comments, or surrounding control flow.

- **Possible removal.** Recognize a whole-line `expect(subject).matcher(args)` assertion. The subject is an ASCII identifier (`[A-Za-z_$][A-Za-z0-9_$]*`) or a dot-separated chain of such identifiers. The matcher is one identifier; its arguments must fit on the line and contain no nested parentheses. The form does not include `.not`, `.resolves`, or `.rejects`. First cancel identical trimmed assertion lines pairwise, as a multiset, between deleted and added lines in the same file and range; this excludes unchanged text moved within a file. Label an unmatched deletion only if its hunk contains no unmatched added assertion of this form. Require a fully scanned safe file diff to prove that a matching move was absent, and a retained full deletion line to display the signal.
- **Possible loosening.** In the same hunk, after canceling identical lines, require exactly one deleted and one added recognized assertion for the same subject. Subjects match when the identifier chains match exactly after removing horizontal whitespace around dots. The only weakening pairs are `toBe(n)` → `toBeLessThan(m)` when `n < m`, and `toBe(n)` → `toBeGreaterThan(m)` when `n > m`. Both values must be single decimal safe-integer literals matching `-?(0|[1-9][0-9]*)`. Equality, the reverse bound, other matchers, and ambiguous pairings receive no loosening label. Retain both full lines to display the signal.
- **Possible bypass.** Recognize only an added line beginning with `it.skip(`, `test.skip(`, `describe.skip(`, `xit(`, or `xtest(`; an added whole line `return` or `return;`; or an added whole-line, zero-argument `pause()` or `receiver.pause()` call with optional leading `await`. A receiver is the same simple identifier chain as a subject. Do not count `sleep`, timer changes, other skip forms, or a pause call with arguments. Within the same file and range, cancel identical trimmed bypass cue lines between before and after so moving one is not a new cue. Require the full added cue line to display the signal. A return or pause cue does not prove that an assertion was skipped or that observation was weakened.

Use only complete, safe lines to decide labels. Do not infer a deletion, unique pair, or new cue from a clipped hunk or an unread portion of a file that could affect the decision. An otherwise partial occurrence may still carry a label supported by a fully scanned file or hunk and retained supporting excerpts. Adding or changing path recognition, signal eligibility, or a signal pattern requires a new evidence version. Do not silently reinterpret v1 records or pool rates across rule versions.

#### Attempt aggregation and read surface

Join historical edit occurrences to authorized `repair_attempt` Activity using the run, lane and attempt IDs. For finished counts, use the existing terminal attempt semantics, including stopped and superseded attempts. If the attempt is ongoing or waiting on a continuation, show the observed evidence separately. Use the following precedence for each finished in-scope attempt, after deduplication:

1. If history proves that the attempt never entered edit, show **Did not enter edit**. If it has edit occurrences and all are `no_commit`, show **No committed repair edit**. Both are outside the rate. Never infer either outcome from missing evidence on an existing edit occurrence.
2. Otherwise ignore `no_commit` occurrences for coverage. If every remaining occurrence is `complete`, classify the attempt as `complete`. A `no_commit` occurrence alongside a `complete` occurrence does not change that result.
3. Otherwise, if any remaining occurrence is `complete` or `partial`, classify the attempt as `partial`. Both `complete` plus `partial` and `complete` plus `unavailable` yield `partial`, regardless of where a signal appears.
4. Otherwise classify the attempt as `unavailable`; no usable evidence remains. This includes `no_commit` plus `unavailable`.

For each complete attempt, evaluate signal eligibility over all changed recognized test paths in all its ranges and occurrences. If the set is empty or every path is `eligible`, put the attempt in the rate denominator. If the nonempty set contains only `excerpts_only` paths, classify it as **Complete — excerpts only**; if it contains both types, classify it as **Complete — mixed signal support**. Exclude both subgroups from the denominator. Non-test paths do not affect this classification. Never infer eligibility from only the visible paths of a partial or unavailable attempt.

Union attributed labels from usable occurrences for the row and its own bucket totals. Increment the rate numerator only for a denominator-eligible attempt with a nonempty label union. A JS/TS cue on a mixed-support attempt stays visible but does not enter the numerator. Likewise, an eligible cue on a partial attempt appears only in the partial bucket, even if it comes from a complete occurrence.

Keep versioned JSON in existing RunStep storage; no migration or backfill. On `GET /v1/runs/:id/steps`, expose validated evidence as an optional typed field for repair edit occurrences and remove the nested copy from the public generic checkpoint. Invalid or unknown versions do not invalidate a run-step response. The SDK reads `listRunSteps` once per distinct requested run, plus existing run reads if needed for terminal status. Preserve stable ordering and report unread runs without disclosing their contents. Reports require neither live Git objects nor scratch. Do not add a network endpoint or service account permission.

Use literal path handling and disable external diff and text conversion; never execute repository code during capture. Treat paths and excerpts as untrusted plain text. Normalize unsafe control characters and apply existing reviewed-evidence secret masking before persistence, including to display paths. Mark redacted or suppressed material incomplete rather than retaining a raw copy. Do not send source excerpts, paths, or raw Git errors to logs, telemetry, prompts, or pause payloads. Log capture failures with safe reason codes and run and occurrence IDs only; no new alerts.

#### Spec-ahead refresh and release boundary

Evidence extraction, optional checkpoint storage, and the report can ship together independently of #236 once the following assumptions are checked against then-current main. Capture needs host-owned Git objects, not an available verification executor, check logs, or a passing receipt. Do not enable host verification or widen network or sandbox policy for this work.

| Refresh after #236 or any newer main change | What to revise only if the contract changed |
| --- | --- |
| `#dispatchLaneEdit`, `commitRepairRound`, `repairHostCommits`, and `PublicationGitPort` | Confirm the journal still records the validated parent/head before reviewer launch and the same read-only repository binding exists. If provenance moves, revise range selection, parent validation and merge attribution fixtures at the new source. |
| `recordEdit`, lane `move`, `repair_edit`, `/steps` projection, and repair Activity | Confirm close, cancellation, retry and restart preserve occurrence and attempt identity. If shape, ownership fence or projection moves, revise field attachment, the schema adapter, grouping and compatibility fixtures. Preserve the v1 meaning. |
| `run-verification.ts`, `native-verification.ts` or its #236 replacement, and `#settleLane` | Confirm declaration pin, tested candidate, handoff, holds, and last-check continuation. An executor-only change needs fixture refresh, not an evidence schema change. If the new contract changes which occurrence proves the repair range, revise the custody join, attachment and non-interference tests. Never substitute a verification receipt for Git evidence. |

A path-only record would hide assertion context, while storing the cumulative reviewer diff would mix ranges and retain more source than needed. The bounded comparison preserves provenance and enough context for human judgment. Keeping capture coverage and signal eligibility separate prevents a well-recorded but unclassified test edit from lowering the reported rate.

#### Testing plan

Use deterministic Git fixtures for the v1 rule families and near misses, same-file moves, multiline or unsupported forms, additions, deletions and renames, conflict resolution with unrelated target changes, binary and redacted content, and every budget limit. Include successful empty scans and denied, missing, and timed-out ranges. Use SQLite-backed lane fixtures for reviewer exhaustion, retries, stale closure and restart. Compare dispatch and settlement with capture success and failure. Use multi-run report fixtures with mixed occurrence coverage, excerpts-only and mixed-support attempts, old and corrupt checkpoints, denied reads and reclaimed workspaces. No live model, project verification executor, or external publication is needed for CI.

## Task list

*(Added by task decomposition stage)*

Planning only. This list is for `spec.human_review` and does not authorize implementation.

- [ ] **Story: Preserve bounded evidence for each repair edit**
  - [ ] **Task: Refresh the repair and verification contracts**
    - **Description**: Recheck the baseline touchpoints and release boundary on then-current main, including any #236 change. Bring any necessary contract revision back for targeted spec review.
    - **Acceptance criteria**:
      - [ ] Identify the authoritative parent/head pair, checkpoint writer and exact verification receipt reference; document any schema or custody delta without widening scope.
    - **Dependencies**: None
  - [ ] **Task: Extract bounded test-edit evidence**
    - **Description**: Add the pinned Git reader, path matcher, safe excerpts and versioned cue rules without changing repair reviewer inputs.
    - **Acceptance criteria**:
      - [ ] Fixtures cover a removed `expect` assertion, an unchanged assertion moved within a file, both valid integer weakening pairs, equal and reversed bounds, and a different subject or ambiguous pairing.
      - [ ] Fixtures recognize every listed bypass form, including `await server.pause()`, and exclude moved cues, `sleep`, `pause(1)`, unsupported skip syntax, and non-JS/TS paths. Non-JS/TS text still yields excerpts with `excerpts_only` support.
      - [ ] An empty scan differs from missing objects, timeout, masking, unsupported content and truncation. No signal relies on omitted or clipped lines.
      - [ ] Merge fixtures exclude unrelated target-only files and do not count ambiguous conflict text as attributed weakening.
    - **Dependencies**: Task: Refresh the repair and verification contracts
  - [ ] **Task: Attach evidence under the existing edit fence**
    - **Description**: Store the optional v1 record in the guarded source checkpoint, including committed edits that do not converge.
    - **Acceptance criteria**:
      - [ ] Checkpoint fixtures distinguish no commit, no matching paths, partial capture and unavailable capture after restart.
      - [ ] Reviewer relaunch does not duplicate evidence; retries and resumed occurrences stay separate; canceled and stale owners cannot attach evidence to a newer step.
      - [ ] Capture success, timeout or failure leaves dispatch, review, verification, retry and publication decisions and budget charges unchanged in paired fixtures.
    - **Dependencies**: Task: Extract bounded test-edit evidence
- [ ] **Story: Measure test edits across runs**
  - [ ] **Task: Expose and aggregate authorized repair evidence**
    - **Description**: Project validated evidence on the existing steps read and add the SDK report with separate attempt coverage and rate eligibility.
    - **Acceptance criteria**:
      - [ ] A `complete` plus `partial` fixture yields one partial attempt, shows a signal from the partial occurrence, and adds zero to both rate counts.
      - [ ] A `complete` plus `unavailable` fixture yields one partial attempt, shows a signal from the complete occurrence, and adds zero to both rate counts.
      - [ ] A `no_commit` plus `complete` fixture with only signal-eligible test paths and a signal yields one eligible complete attempt and adds one to both rate counts.
      - [ ] A complete attempt that changes only `queue_test.go` appears in **Complete — excerpts only**, retains its excerpts, and adds zero to both rate counts.
      - [ ] A complete attempt with a JS/TS signal in one occurrence and a `test_queue.py` edit in another appears once in **Complete — mixed signal support**, displays the signal, and adds zero to both rate counts.
      - [ ] A complete committed edit with no recognized test paths adds one to the denominator, zero to the numerator, and one to the displayed no-recognized-test subtotal. A report with only excluded attempts displays no rate.
      - [ ] All `no_commit`, all `unavailable`, and `no_commit` plus `unavailable` fixtures land in their specified buckets. Multi-run fixtures deduplicate attempts and ranges, exclude ongoing attempts from finished totals, keep legacy or corrupt history readable, and flag denied runs without disclosing evidence.
      - [ ] The report works after workspace reclamation and triggers no writes, approvals, verification or dispatch.
    - **Dependencies**: Task: Attach evidence under the existing edit fence
  - [ ] **Task: Document report use and limitations**
    - **Description**: Document the authenticated report call, coverage and eligibility counts, v1 rules, and checkpoint locations.
    - **Acceptance criteria**:
      - [ ] Operator guidance includes a multi-run example that distinguishes a possible signal, no recognized test changes, incomplete evidence, and complete evidence excluded because the rules do not cover every changed test path.
      - [ ] Agent context and the code map identify the capture, custody, schema and report touchpoints.
    - **Dependencies**: Task: Expose and aggregate authorized repair evidence
