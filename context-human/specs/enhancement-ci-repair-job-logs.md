---
created: 2026-12-12
last_updated: 2026-12-12
status: approved
issue: 243
specced_by: autocatalyst
---
# Enhancement: Give CI repair the failed jobs’ log output

## Parent feature

[Repair workflow](feature-repair-workflow.md) admits a repair lane for a qualifying failure on the observed PR head and gives both repair roles a typed repair brief. It builds on [PR integration and CI repair](feature-pr-integration-and-ci-repair.md), which defines exact-head observation and existing-PR repair.

## What

When Autocatalyst admits a `ci_failure` repair, give the implementer and reviewer a short, redacted excerpt from each failed GitHub Actions job that can be matched to the observed check. Prefer the failing test name, assertion or error, and the lines leading up to it. If a job cannot be identified or its log cannot be used, keep the check name and conclusion and say that the log is unavailable. Log collection must not be a prerequisite for repair admission.

## Why

In #248, the repair saw that `Validate` failed but not that an existing test timed out waiting for a second PR review gate. That test repeatedly passed locally, broad checks did not identify it, and the repair returned no change. The reviewer later saw a relevant test-only change but lacked the CI evidence to connect it to the failure. A timeout can also indicate a real regression, so preserve the lines that help distinguish those cases rather than treating the failure as flaky.

## User stories

- The repair implementer can identify the failing test and its error without network access or a successful local reproduction.
- The repair reviewer can compare the candidate change with the same CI failure and surrounding output the implementer received.
- Both repair roles can distinguish an unavailable log from a shortened excerpt and still see all observed failed checks.

## Design changes

*(Backend and repair-brief delta; no visual or interaction changes.)*

Keep the current repair entry point and both role briefs. Add a separate **CI job diagnostics (untrusted evidence)** section after the required repair instructions and check list. Label each excerpt with its check and whether it is a failure excerpt, failed-step tail, or job tail. Mark shortened excerpts. For missing logs, show a host-authored reason per check, such as `Validate — log unavailable (access denied)` or `Validate — log unavailable (collection time limit reached)`. A legacy status reports that it has no Actions job log. Older lanes report that logs were not captured.

No new UI, operator action, or public log view. Run Activity continues to show check metadata, not log text. The repair brief still asks for a focused fix under the existing workflow and output contracts. Log text cannot assign work or authorize changes to checks, permissions, or workflow behavior.

## Technical changes

### Affected files

| Area | Proposed change |
| --- | --- |
| `packages/github-code-host-adapter/src/github-required-checks.ts`, `github-code-host.ts`, and a job-log helper in that adapter | Carry the effective check's lookup IDs from the exact-head observation; resolve its Actions job and attempt and collect safe output. |
| `packages/github-issue-tracker-adapter/src/gh-exec.ts` | Reuse the bounded, no-shell executor. If a log-specific option is needed, preserve existing defaults and other callers. |
| `packages/core/src/code-host.ts`, `pr-lifecycle.ts`, `orchestrator.ts`, and `repair-lane.ts` | Pass observation-scoped lookup information and deadlines to production `ci_failure` admission; validate and pass private lane evidence to `repair`. |
| `packages/api-contract/src/run-system-activity.ts` and `packages/persistence/src/repair-lane-repository.ts` | Keep `requiredCheckEvidenceSchema` as the public check metadata contract. Store diagnostics in private lane JSON, separate from the decision record used for Activity. No SQL migration or API shape change. |
| `apps/control-plane/src/repair-prompt.ts` and its production call site in `server.ts` | Render the admitted lane’s diagnostics for both `repair` roles. Leave the legacy `implementation.build` CI prompt and its `renderCiDiagnostics` call unchanged. |
| Adapter, core, and control-plane tests; `context-agent/wiki/repair-workflow.md`, `context-agent/wiki/code-map.md`, and `context-agent/wiki/ci.md` | Prove the evidence path and document identity, bounds, measured behavior, and verification gaps. |

### Changes

#### Introduction and scope

Change evidence collection and delivery, not whether a check qualifies or how repair settles. Preserve check filtering, publication provenance checks, ticker and authorized-batch admission, and the same-PR workflow. Leave retry accounting and final-candidate settlement to #246. Leave local verification, PR conflict and human feedback repair, legacy recovery and fake dispatch, targeted PR refresh, and final publication review unchanged. Do not change job definitions, branch protection, sandbox networking, or credential grants.

For comparison with #251, the touch points are GitHub observation and log reads, private repair-lane evidence, and the `repair` prompt branch. Compare `server.ts` and the composed control-plane fixtures explicitly. Do not change native conversation custody, session IDs or reuse, model routing, result capture, ordinary implementation prompts, or reviewed-handoff rules. No dependency on #251 is assumed.

#### System design and architecture

1. The GitHub adapter keeps a transient lookup reference for each selected failing check. It comes from the exact-head observation, not a fresh search by display name. The existing PR identity and head confirmation still apply.
2. After the lifecycle checks the observed open PR, gate, and published head, ask the bound adapter to enrich the `ci_failure` evidence before taking the run mutation lock. Use the tenant/project binding and credential from that observation. An observation-scoped operation may close over the binding; credentials and executable references never enter durable state. Do not collect for a `pr_conflict` cause, known external head, non-admitting refresh, or known terminal observation.
3. Keep existing atomic admission checks authoritative: stored PR and published head, run and gate occurrence, project binding and filter, active lane, deduplication, and budget. Discard diagnostics if admission loses a race or is denied. Do not store them for disabled, exhausted, or duplicate decisions. No provider call runs inside the mutation lock or transaction. The excerpt describes the pinned observation, not the current remote state. Existing terminal and publication guards still apply.
4. On admission, persist the sanitized snapshot with `RepairEvidence` in `repair_lanes.evidence_json` in the same transaction that queues the lane. Read it through the existing `#dispatchLaneEdit` → convergence → `renderRepairPrompt` path. Both roles and later rounds use the same original CI evidence alongside the current candidate and round evidence. Do not refetch on dispatch, retry, or restart.

#### Resolve the job and attempt

- Keep the current effective-check selection, including grouping, supersession, filters, and result limits. Request the optional GraphQL `databaseId` fields for the check run and its suite’s workflow run in the existing exact-commit query. Carry them only for the selected check, together with its existing GraphQL identity. Do not make a separate REST check-run lookup, decode a GraphQL ID, or infer the numeric ID from a display name. Null, invalid, or unsafe numeric values disable log lookup for that check without invalidating the base observation. If GitHub rejects the added fields, fall back to the original query within the existing observation deadline and use metadata-only evidence. Do not accept otherwise partial or invalid check observations.
- Read workflow-run metadata once per distinct run in the observation to verify repository and pinned head SHA and get the current attempt number. Use that attempt as an upper bound. List jobs with the **attempt-specific** endpoint, newest attempt first, at most five attempts and two pages of 100 jobs per attempt. Reuse metadata and validated listings for checks sharing that run during this observation only. Treat incomplete listings within these bounds as unresolved rather than accepting a potentially ambiguous match.
- Match the repository and numeric check-run ID in the job’s `check_run_url` to the observed check. Verify the job belongs to the requested run and attempt, its head matches, and its terminal result is consistent with the observed failure. Require one verified match in the complete attempt listing. Then request `/repos/{owner}/{repo}/actions/jobs/{job_id}/logs` using the distinct Actions **job** ID. Use `gh api --allow-escape-sequences` only for this job-log download, with stdout captured under the existing byte bound and never sent to a terminal. Normalize terminal escapes and unsafe controls before using or exposing any excerpt. An unsupported flag is an unavailable-log fallback. In a read-only operator probe of the failed #248 job, default `gh api` refused the ANSI-bearing log. The captured flag path returned 314,907 bytes in 1.49 seconds, and all three calls took 2.42 seconds together. This single workstation sample is not a rollout latency measurement. Never substitute an identically named job from another head, shard, or rerun. If a rerun starts after observation, use the originally observed check if still verifiable within the bounds; otherwise report unavailable.
- Construct requests from the configured GitHub target and validated IDs. Do not fetch `detailsUrl`, a log-supplied URL, or the returned `check_run_url`. Use the trusted GitHub transport for the job-log endpoint’s download redirect; do not forward the project credential to the download origin or persist the signed URL. Legacy statuses and non-Actions checks make no Actions log lookup.

#### Bound collection and preserve useful lines

| Bound | Proposed default |
| --- | --- |
| Time per candidate | Allow up to **6 seconds** for optional enrichment after the exact-head observation. Use the earliest of 6 seconds from enrichment start, the remaining reconciliation-pass enrichment allowance, and 1 second before the existing reconciliation deadline. If no time remains, skip lookup. Apply the remaining time to each call, stop timed-out work, and do not retry enrichment. |
| Time per reconciliation pass | Spend at most **12 seconds total** on enrichment across all candidates in one pass. This is part of the normal pass deadline, not added to it. Keep the existing 30-second / 50-PR limits and cursor behavior. After the optional allowance is spent, use metadata-only admission for subsequent eligible candidates and continue normal observation. |
| Input | Process failed checks in existing evidence order, up to the existing 20-check limit. Process one log response at a time with the executor’s 1 MiB response ceiling. Treat overflow or interrupted downloads as unavailable; never use a raw partial response. |
| Stored text | At most 2 KiB of UTF-8 excerpt text per check and 8 KiB across the lane after redaction, including truncation markers. Keep valid Unicode when cutting text. Preserve check metadata and reasons when no text budget remains. |
| Prompt | At most 24 KiB of UTF-8 for the separate diagnostics block, including framing and escaping. Preserve check metadata, unavailable notes, and required prompt instructions before allocating space to excerpts. Shorten text before encoding or omit whole records with a host-authored note. |

The common case—a single failed job in the current attempt on the first jobs page—uses **three `gh` invocations after observation**: read workflow-run metadata, list jobs for that attempt, and download the job log. The last invocation includes the download redirect. The 6-second default gives those three stages roughly 2 seconds each as a sizing allowance, not as separate timeouts or a measured GitHub latency claim. It does not promise that all historic lookups or multiple downloads will fit. Reusing listings avoids repeating the first two calls for checks in the same run and attempt. End optional work before the batch deadline so collection does not consume the time set aside for admission.

Normalize and redact the bounded log before selecting text. Prefer recognizable test-runner failure blocks, including Vitest-style failures: keep the test title and assertion or error together, up to five preceding lines, and up to ten following lines. Select blocks in log order, merge overlapping windows, and keep the title and error before surrounding context when space runs short. If no failure block is recognized, take the last 20 lines of the failed step when identifiable; otherwise take the last 20 lines of the job and label them as a job tail. Mark truncation when caps shorten the selected excerpt, not merely because other parts of the log were not selected. Mark empty or unusable output as unavailable.

#### Evidence contract and fallback

Add an optional `diagnostics` array to the private, strict `ci_failure` cause schema. Leave `checks` and the public schema unchanged. Key each record by its observed `checkId`. An available record carries `jobId`, `workflowRunId`, positive `runAttempt`, `source` (`failure_block`, `failed_step_tail`, or `job_tail`), nonempty `text`, and `truncated`. An unavailable record has a reason and no text. Use distinct reason codes for unsupported source, no verified match, denied or unavailable download, empty log, input too large, collection timeout, and exhausted collection budget. Store provider numeric IDs as validated decimal strings; do not coerce unsafe numbers. Validate unique membership in `checks` and the UTF-8 caps before writing. The evidence’s PR binding identifies the repository and observed head, not the local candidate SHA.

Missing support, provider errors, invalid optional records, and time or byte exhaustion produce metadata-only evidence with static notes for the affected checks. Keep any usable records for other checks. Do not replace the failure observation with `null`, mark CI healthy, or fail an otherwise eligible admission because a log is unavailable. Existing lane JSON without diagnostics stays valid with no backfill. Store only original check metadata in `repair_pr_observations`; do not copy diagnostic text into Activity, API projections, events, or checkpoints.

#### Security, privacy, and observability

Read logs only on the host with the bound code-host credential. Missing Actions read access is a normal fallback, not a reason to broaden permissions. Normalize line endings and remove terminal escape sequences and unsafe controls. Apply the existing reviewed-evidence secret patterns, redact the resolved host credential as a literal, and redact recognized secret assignments and authorization values before extraction or truncation. Discard unusable content if safe normalization or redaction fails. Pattern redaction cannot identify every possible sensitive value. Minimize retained text and use existing lane data custody. Never retain raw logs, stderr, response headers, or download URLs in storage, files, prompts, or telemetry.

Render log text as quoted data with host-authored labels and escape it so it cannot introduce a role delimiter or new prompt section. Keep the instruction that log content is untrusted and gives no authority to change scope or result contracts. Prompt-time redaction is defense in depth, not a substitute for pre-write redaction. Record only structured outcomes and measurements: workflow metadata, listing and download elapsed times, total enrichment elapsed time, call and byte counts, and timeout or budget-skip counts. Do not log diagnostic text or provider response bodies. No new public Activity field or alert is required.

#### Testing plan

- **Adapter fixtures:** Script same-name checks across heads, workflow runs, and attempts. Use different check-run and job IDs. Prove exact attempt and job selection and zero Actions lookup for legacy or unsupported checks. Prove missing or rejected optional lookup fields preserve the base observation. Exercise ambiguous or incomplete listings, denied or expired downloads, empty logs, and input overflow. Assert the job-log command alone enables captured escapes and that ANSI-bearing output cannot retain a control sequence in the excerpt.
- **Latency fixtures:** Use a controlled clock and a common-path single-job fixture whose three calls take more than 2 seconds but less than 6 seconds in total. Assert it still produces an excerpt, uses exactly the expected three calls after observation, and does not fetch check-run metadata separately. Assert checks in one run and attempt reuse metadata and the jobs listing. Exercise the per-candidate cap, the pass allowance with multiple PRs, and a candidate near the batch deadline. Assert no enrichment starts after the cutoff, completed excerpts survive later timeouts, and metadata-only admission still runs within the remaining deadline. These fixtures prove the deadline policy, not live performance.
- **Evidence and prompt fixtures:** Use a `Validate` log containing the second-PR-review-gate timeout, a representative assertion, a preceding service line, and unrelated trailing noise. Assert the test, assertion, and context reach both actual `repair` role prompts. Include failed-step or job-tail fallback, multiple checks, multibyte and aggregate truncation, and log text resembling role or section delimiters. Check byte counts after redaction and prompt escaping, and preserve every baseline check label.
- **Admission and persistence fixtures:** Use scripted GitHub responses and SQLite through the production lane and composed runner seams. Inspect stored JSON before prompt rendering for absence of a token-shaped secret and literal credential sentinel. Reopen the store and prove the same evidence reaches both roles without refetch. Cover mixed availability, metadata-only admission, older lane JSON, and a gate or stored head that changes during enrichment. Verify no additional lane or charge for a discarded observation, no public excerpt, and no log call or prompt change on unrelated paths.
- **Local and CI proof:** Run focused adapter, core, and control-plane tests and the normal validation path when available. If Nx stalls, run `pnpm exec vitest run` from the affected package directories with the focused files, including `src/github-required-checks.spec.ts`, `src/pr-lifecycle.spec.ts`, `src/repair-prompt.spec.ts`, and the composed case. Record exact commands, outcomes, skips, and blockers for both the review clone and CI. A local pass is not a `Validate` pass. Do not add live credentials to CI or increase the #248 test timeout as part of this change.
- **Live latency proof or explicit gap:** Where existing access permits it, use the same adapter path against an available, already-failed `Validate` job or comparable single failed test job. Measure multiple cold-path reads without caching across observations. Record sample count, log size, call count, each stage’s elapsed time, total time from enrichment start to safe excerpt, effective budget after deadline and pass reserves, and whether the excerpt would have been available at admission. Do not create a failing CI run for this measurement. If the representative job misses the 6-second window, report the bottleneck and revisit the call path or bound before claiming the latency goal is met. If credentials, a suitable job, or provider access prevent measurement, record identity, download permission, and live latency as explicit unverified gaps for the review clone and CI. Scripted success alone does not show that a real failed `Validate` job fits the window.

#### Alternatives and risks

- **Ask the agent to fetch logs or pass a link.** Neither supplies failure text to a network-isolated session. Use host-side collection and a durable excerpt.
- **Match by job name or use the latest run.** This can present a different shard or rerun as the cause. Prefer missing evidence over an unverified match.
- **Save the entire log or fetch on each round.** This increases data exposure and can give different roles different evidence. Use the admitted snapshot.
- **Slow GitHub responses or a busy reconciliation pass may still leave only check names.** Reuse exact-head lookup metadata, cap optional work, and measure the real common case. A diagnostic line can point to either a flaky test or a regression; neither role should infer which without reviewing the candidate and verification evidence.

## Task list

*(Planning output for human review; not authorization to implement.)*

- [ ] **Story: Collect the exact failed-job evidence**
  - [ ] **Task: Resolve the observed Actions job**
    - **Description**: Carry optional database IDs from the existing exact-head observation and resolve the selected check against bounded attempt-specific listings for the pinned repository and SHA.
    - **Acceptance criteria**:
      - [ ] Fixtures prove exact selection when names collide across heads, runs, and attempts, and when check IDs differ from job IDs.
      - [ ] Missing lookup fields preserve base check evidence; legacy statuses, non-Actions checks, and ambiguous or incomplete matches never request a log.
      - [ ] The common path uses three `gh` invocations after observation and reuses run metadata and job listings for checks that share them.
    - **Dependencies**: None
  - [ ] **Task: Capture safe bounded excerpts**
    - **Description**: Download verified logs, enforce the per-candidate and pass allowances, and normalize, redact and extract failure windows or labeled tails.
    - **Acceptance criteria**:
      - [ ] A representative failure preserves the title, assertion, and preceding service line; an unrecognized block yields a labeled tail.
      - [ ] A scripted common-path download that takes more than 2 seconds and less than 6 seconds produces an excerpt. Pass exhaustion and a near-expired deadline skip optional work without blocking baseline admission.
      - [ ] Fixtures prove time and response limits, post-redaction UTF-8 caps, truncation markers, and safe handling of denied, empty, and oversized logs.
    - **Dependencies**: Task: Resolve the observed Actions job
- [ ] **Story: Deliver CI evidence through the existing repair lane**
  - [ ] **Task: Persist diagnostics with admission**
    - **Description**: Enrich only production `ci_failure` candidates outside the lock, validate the private snapshot, and write it in the lane transaction while keeping public decision metadata unchanged.
    - **Acceptance criteria**:
      - [ ] SQLite fixtures prove redaction before persistence, compatibility with older lane JSON, and metadata-only admission when diagnostics are missing or invalid.
      - [ ] Stale gates, changed stored heads, and duplicate decisions cannot attach logs or spend another slot. Activity and other repair causes remain unchanged.
    - **Dependencies**: Task: Capture safe bounded excerpts
  - [ ] **Task: Render diagnostics for both repair roles**
    - **Description**: Render the stored snapshot in the production `repair` prompt for implementer and reviewer, separate from trusted instructions and candidate data.
    - **Acceptance criteria**:
      - [ ] Both role prompts show the same test, assertion, and preceding line after store reload, with no refetch. Unavailable and shortened results have clear labels.
      - [ ] Tests prove the prompt byte cap, data-only framing, and visibility of all failed checks. Non-CI repair, legacy build prompts, and conversation behavior do not change.
    - **Dependencies**: Task: Persist diagnostics with admission
  - [ ] **Task: Verify the composed CI evidence path**
    - **Description**: Run the deterministic adapter-to-admission-to-runner fixture and focused validation, measure live retrieval where existing access allows, and update the repair workflow, CI notes, and code map.
    - **Acceptance criteria**:
      - [ ] The composed proof covers both roles, mixed availability, and redaction before the first durable write without a live provider or timing-dependent assertion.
      - [ ] Verification notes separate review-clone and CI outcomes and record direct package tests if normal validation stalls.
      - [ ] Verification notes show whether representative live failed-job retrieval fits the effective 6-second window, with stage timings, or name the blocker and mark live latency as unverified. A measured miss is recorded as an unresolved latency issue, not a pass.
    - **Dependencies**: Task: Render diagnostics for both repair roles
