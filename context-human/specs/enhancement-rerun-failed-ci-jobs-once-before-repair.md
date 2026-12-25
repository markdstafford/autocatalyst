---
created: 2026-12-25
last_updated: 2026-12-25
status: draft
issue: 282
specced_by: autocatalyst
---
# Enhancement: Rerun failed CI jobs once before repair

## Parent feature

[Repair workflow](feature-repair-workflow.md) admits one automatic CI repair lane per pull request and head. This enhancement changes when that lane can start, after [the CI settle window](enhancement-wait-for-ci-checks-to-settle-before-repair.md), on both published and [draft pull requests](enhancement-draft-pull-request-at-build-convergence.md).

## What

After CI settles, Autocatalyst gives eligible failed jobs one rerun on the same commit before starting a repair. If the rerun clears the failures, the run continues without spending a repair attempt, and Activity keeps the original failures and their available output. If the rerun fails again, one repair gets evidence from both attempts. If the host cannot rerun the jobs or the rerun times out, Activity explains why and Autocatalyst falls back to repair when it can still verify the head and the failure evidence.

## Why

A flaky test can send a correct change into repair and exhaust the run's allowance without a useful edit. Host verification's rerun in #277 cannot help with tests that run only in CI. Giving those jobs one chance to repeat a failure avoids unnecessary repairs without hiding flaky results or waiting indefinitely for CI.

## User stories

- A run owner can continue on the same commit after a transient CI failure without spending a repair attempt.
- An operator can see the original check result and available output after a successful rerun or a reload.
- A run owner can get one repair informed by both attempts when a problem persists.
- An operator can tell whether Autocatalyst is waiting to request a rerun, is watching a rerun already started on the host, or has fallen back to repair and why.

## Design changes

*(Added by design specs stage — frame as delta on the parent feature's design spec)*

```mermaid
flowchart TD
  A[Operator opens run Activity] --> B{Automatic CI repair state}
  B -->|Selected checks settling| C[Show existing settle message]
  B -->|Selected checks settled but workflow still running| D[Show workflow wait and original deadline]
  B -->|Rerun requested or observed| E[Show commit, rerun deadline and first failure]
  B -->|Rerun cleared failures| F[Keep first failure and output; continue normal review]
  B -->|Failed again, unavailable or expired| G[Show reason and normal repair outcome]
```

Reuse System Activity on the review occurrence. Show one stable entry per PR and head with the short head, original check names and conclusions, and a disclosure for redacted excerpts or an explicit unavailable reason. Use **Waiting for the workflow to finish before requesting a CI rerun**, **Waiting for the CI rerun to start**, or **CI rerun in progress**, with the applicable deadline. If an advanced attempt is observed without a confirmed request, say **Rerun observed on the code host**; do not claim to know who requested it. On verified success, show **CI passed after a rerun. No repair started.** On fallback, say why, for example **Code host rate-limited the CI rerun request. Autocatalyst will not request it again for this commit.** The separate repair trigger says whether a lane actually queued. Never label unavailable evidence as a pass, a failed rerun, or a queued repair.

Keep history after gate changes and reload. Show live waiting only for the matching open gate and head; an expired wait with no usable observation shows verification unavailable. On drafts, use the same active message in Summary and Activity in place of advice to run another batch to queue repair. Keep actual check state, coverage and approval requirements unchanged. Existing disabled and budget-exhausted messages explain that automatic reruns are not available in those cases. Add no button, countdown, notification or workflow step. Read-only refresh and draft approval checks cannot request a rerun or admit repair.

## Technical changes

### Affected files

*(Populated during tech specs stage — list files that will change and why)*

- `packages/core/src/code-host.ts` and `packages/github-code-host-adapter/src/{github-required-checks,github-code-host,github-job-logs}.ts` — add provider-neutral rerun operations, verify GitHub workflow and job attempts, and collect attempt-bound excerpts. Extend `packages/github-issue-tracker-adapter/src/gh-exec.ts` only as needed for bounded execution and safe response classification.
- `packages/core/src/{ci-repair-settle,pr-lifecycle,orchestrator}.ts` — keep the settle deadline; share the rerun checkpoint and decision policy across both gates and fence stale requests, observations and admissions.
- `packages/core/src/{repair-lane,ci-job-diagnostics}.ts`, `packages/persistence/src/repair-lane-repository.ts`, and `apps/control-plane/src/repair-prompt.ts` — validate linked attempt evidence, support timeout fallback, and supply the same evidence to both repair roles.
- `packages/core/src/{pr-system-activity,control-plane-service}.ts`, `packages/api-contract/src/run-system-activity.ts`, and the existing System Activity and draft check components in `apps/web/src/runs/` — expose and render the typed projection while stripping private rerun fields from generic checkpoints, events and action results.
- Extend GitHub adapter, core lifecycle and persistence tests, `apps/control-plane/src/pr-lifecycle.integration.spec.ts`, and web Activity and draft evidence tests. Update `docs/operators/real-dispatch.md` and the agent code map and decisions with implementation.

### Changes

*(Added by tech specs stage — frame as delta on the parent feature's tech spec)*

#### Verified baseline and scope

At `aa39e18`, `ci-repair-settle.ts` and its callers use one 30-minute service-clock deadline from the first accepted qualifying failure on a PR and head. They recover it across polls, restarts and gates. A fresh observation with no qualifying failure clears the live settle wait; pending checks do not block an otherwise valid CI admission after that deadline. `github-required-checks.ts` keeps the newest effective result per grouped check identity. `github-job-logs.ts` starts at the workflow's current `run_attempt`, searches that attempt and up to four older attempts for the exact check-run ID, then downloads the matching job log. It does not fetch by display name. The first failure still needs its own durable snapshot when a new result replaces it. PR reads use the project's code-host credential, not the issue-tracker or ambient login.

GitHub's failed-jobs endpoint targets a workflow run. The supplied observation of a stable run ID, higher `run_attempt`, new job IDs, carried-forward passes and a refreshed dependent job is consistent with the adapter's run grouping and attempt lookup. Do not infer execution from a changed ID or assume every dependent job refreshes. The observation and the installed OAuth scope are operational evidence, not live tests performed for this spec.

Keep #274's repair selection: all effective checks on published PRs, including optional checks, narrowed by exact-name `repairCheckNames` when configured; on drafts, use the gate's pinned names intersected with that filter. Keep branch-rule `requiredPending`, draft approval, existing repair caps and return paths, host verification (#277), and legacy admission unchanged. No retry counts, backoff, per-check configuration, repository changes or #280 assessment.

#### Select one safe rerun

Only authorized ticker or batch reconciliation can start this work, and only for a current run-owned head eligible for the existing CI repair lane. Keep gate, provenance, custody, workspace, policy, active-lane and budget guards. Terminal outcomes, draft target drift and confirmed published conflicts take precedence. No rerun when repair is disabled, budget is exhausted or the head already has a CI decision. This leaves some transient failures for the operator to rerun on the host, but keeps the feature a pre-repair check, not a general CI retry service. A live drop in eligibility ends the wait; it does not refund a consumed request.

Automatic rerun requires **all** selected qualifying failures to be verified `failure` or `timed_out` Actions jobs in **one** workflow run on the exact head, in the bound repository. Classify the full selected set before the evidence cap. Legacy statuses, non-Actions checks, `action_required`, `startup_failure`, unverified mappings and failures in multiple workflows bypass rerun and use ordinary repair with fresh evidence. Do not rerun a subset. The cost is that a transient failure alongside an unsupported check or a second failing workflow can still go straight to repair. Do not change the existing classification of repair-triggering failures.

If selected checks settle but that otherwise eligible workflow is affirmatively still running, wait for it to complete **only until the original #274 deadline**. This covers excluded jobs still running and brief lag in workflow status without adding a readiness timer. If the workflow completes and selected checks are settled at the decision poll, proceed to rerun eligibility. If it is still unfinished at or after the original deadline and selected checks are settled, bypass with `workflow_unfinished` and ordinary repair. If selected checks are still pending at that deadline, use the existing #274 settle-timeout path instead. Neither case starts a rerun window. If workflow readiness cannot be verified, it cannot authorize a write; on complete, current failure evidence, bypass with `execution_unverified` rather than extending the wait. Persist the readiness wait separately from the original selected-check wait and retain the original deadline across restart.

The filter selects evidence and repair triggers, not jobs for GitHub to execute. GitHub can rerun failed jobs and their dependents outside the filter in the chosen workflow. Excluded results do not become repair triggers. Excluded jobs can indirectly delay a request only while GitHub reports that the initial workflow is still running, within the original deadline; after the rerun starts, do not wait for excluded jobs if the selected results already decide the outcome. A selected summary is handled like any other check. Its verified new success clears it; its repeated or unchanged reported failure does not. Do not special-case names or infer a summary result from upstream jobs.

#### Code-host capability and permissions

Add optional provider-neutral operations to inspect failed-job rerun eligibility and progress, and to request a rerun using an opaque execution identity and expected attempt bound to the target, PR and exact head. Inspection returns verified execution state, attempt and check correspondence, or unsupported or unavailable. The request returns `accepted`, `refused` with a reason (`access_denied`, `rate_limited`, `resource_unavailable` or `request_refused`), `stale` for a failed pre-write guard, or `delivery_unknown`. A host without these operations bypasses rerun and keeps normal CI observation and repair.

For GitHub, verify repository, head, run ID, attempt number and check-to-job membership with bounded workflow and attempt job reads. Immediately before the write, recheck the current open PR and the workflow's expected completed attempt. Use `POST /repos/{owner}/{repo}/actions/runs/{run_id}/rerun-failed-jobs`; `201` means accepted, not started. If preflight finds a newer attempt, adopt it rather than sending. GitHub does not offer an atomic expected-attempt check for this request, so a human can still race the final read. Autocatalyst makes at most one POST for the bound head and never sends another to resolve the race.

Reuse the project secret reference. GitHub's [failed-jobs rerun endpoint](https://docs.github.com/en/rest/actions/workflow-runs#re-run-failed-jobs-from-a-workflow-run) requires `repo` for OAuth and classic personal access tokens, with repository write access. Fine-grained personal access tokens and GitHub App user or installation tokens need **Actions: write** on the target repository and authorization for the underlying user or installation. The reported OAuth install with `repo` and repository write access needs no change. Read-only installs keep normal repair; an operator can replace or reauthorize the credential or approve the app permission update and refresh its token to enable reruns. No startup requirement, mandatory grant or connection-test change.

Use explicit authentication or permission evidence for `access_denied`, such as `401` or a recognized provider authorization error. Do not treat every `403` as permissions. Use `rate_limited` for a definite rate-limit rejection such as `429` or a provider-confirmed rate-limit `403`; a `404` is `resource_unavailable`, not proof of a missing grant. Unclassified definite rejections are `request_refused`. Timeouts, lost responses and ambiguous server errors are `delivery_unknown`. Use structured arguments and map responses to safe codes; do not expose raw response bodies or stderr. Only `access_denied` points the operator to code-host credential permissions.

On **any definite refusal**, persist its reason and perform one bounded attempt reread before choosing fallback, including after restart. If it verifies an advanced attempt in the same workflow on the same head, adopt that attempt and keep the original rerun deadline. This takes precedence over the refusal message. Otherwise fall back without waiting out the rerun window, including for `rate_limited`; do not honor a retry-after value by resending. If the pass cannot fit the reread, make it in the next authorized pass; if the bounded reread is unavailable, use the first usable current check observation to decide, honoring any already-verified advancement. If only stale or unavailable CI evidence remains, defer admission, not the no-resend decision. Unknown delivery follows the bounded observation path until resolved or expired.

#### Durable decision and recovery

Use private JSON on existing review checkpoints, keyed by tenant, run, PR and exact head and recovered from matching review history. Keep origin occurrence, binding and selection, accepted read generation, original failure snapshot, verified workflow identity, baseline and observed successor attempts, deadline, request or refusal state and typed outcome. Keep the record when unrelated checkpoint fields change or a gate closes. Use existing CI observation and lane JSON on admission. No table, column, backfill or new scheduler. The checkpoint is not a repair decision or budget reservation.

1. Save check identity and conclusion on the first qualifying accepted failure observation. Before a POST, complete the bounded first-attempt snapshot with the failures present when the request is authorized. Collect redacted excerpts before the write within the existing diagnostic allowance; if the attempt already advanced, use verified historical attempt membership and exact check IDs. Missing output does not block a request. A prepared snapshot is not authority to write or repair.
2. A prepared record may resume after restart with fresh validation. Before calling the host, atomically move it to `request_started` using an open-occurrence checkpoint compare-and-set. Persist the baseline and separate deadline in that write. Only the winner may send, after checking binding, ownership and time again. Once that transition commits, recovery only observes, even if the process died before dispatch. A missed request falls back on the deadline with verified evidence rather than risking a duplicate. Provider I/O stays outside the mutation lock; fence late I/O by occurrence, head, checkpoint revision, selection and accepted read generation.
3. A higher verified attempt of the same workflow on the same SHA counts as a rerun, whether a person, Autocatalyst or an unknown actor requested it. Check current selected workflow identities before a write, not just failed names. If a selected workflow is already on attempt 2 or later when first inspected, conservatively count the head's opportunity as spent, even if that rerun targeted other jobs. Adopt and wait only when verified attempt history ties the rerun to an original selected failure; otherwise use fresh ordinary repair evidence with `already_rerun` and do not POST. If a person reruns while the original checks settle, retain the original anchor, adopt the verified attempt and preserve or reconstruct the first failure from verified evidence. Track progress even when the latest rollup contains no failure. A later manual attempt never resets the deadline or grants another write.
4. A consumed or bypassed opportunity persists across repeated polls, restart, filter changes and same-head draft promotion. A changed filter or stage invalidates the old live binding: use fresh evidence under the new selection without a second request or new wait. A new owned head gets its own evaluation. An external head does not gain authority. Cancel, merge, close and gate loss stop live work and fence late results. A confirmed conflict takes its existing route independently; if the same head returns, recover its marker and original deadlines, never a new opportunity. Do not cancel an already requested remote workflow.

#### Deadline and repair decisions

Use one separate **30-minute** rerun window for both start and finish, anchored at the first accepted decision to request or adopt a rerun after the initial wait releases, capped at the original settle deadline as the latest possible start. Keep that deadline across restart, refusal recovery and later manual activity. Do not dispatch at or after it. This deliberately gives queueing, setup and selected job execution the same allowance as initial settling, rather than timing out jobs whose CI-only test phase itself takes about 15 minutes. It is a fixed owner-approved tradeoff, not a claim about measured job durations. A rerun whose queueing, execution and result reporting exceed 30 minutes may still pass later, but will not hold repair past the deadline. The maximum policy wait is **60 minutes** from the first accepted failure (30 + 30), not a guarantee of wall-clock admission during downtime, missing reconciliation coverage or unreadable host state. Use the first authorized poll with usable evidence; no pass sleeps or extends its I/O budget.

- **Cleared:** Require fresh, complete, exact-head observations, verified successor success for the original failing checks and no selected qualifying failures or pending results. Missing checks and changed IDs are not a pass. If usable success is observed on the decision poll at the deadline, it wins over timeout. Keep the first failure visible and spend no repair attempt or lifetime slot. A later failure on an undecided head can start ordinary repair but cannot start another automatic rerun.
- **Failed again:** Once selected outcomes settle, admit once from current qualifying failures with linked first-attempt evidence. While original failing checks have not refreshed, wait only within the rerun deadline. A summary whose old failure is still present in a fresh rollup at expiry is a current failure, but label its successor as unrefreshed, not failed again. If the attempt never advanced and fresh failures remain, use `not_started`; if it advanced but results remain unresolved, use `not_finished`. Bypass and refusal are not rerun timeouts.
- **Expired without a current failure:** Allow one narrow exception. Require a fresh, complete exact-head check read and positive host evidence about the bound successor attempt. A retained selected failure may trigger fallback if its verified successor is pending, or if the verified successor workflow attempt is still incomplete and a complete attempt listing and check observation show no successor result for that previously mapped check. In the latter case mark it **not yet reported**, not pending or failed. This includes a missing pinned draft check whose upstream job is still running, even when that missing check is the only selected name. The original failed check must still belong to the unchanged selection and workflow, and there must be no newer terminal result for it. A missing check by itself, an ambiguous mapping, an unreadable or partial response, or an unrelated running workflow never authorizes repair. If evidence is unavailable at expiry, show that and make the first later usable decision without another wait. If a completed attempt has neither current qualifying failures nor proof for the timeout exception and did not verify a pass, record `not_cleared` and continue normal check and review rules.

At lane admission, validate any timeout exception against the persisted record, deadline, exact head, selection, verified attempt correspondence and accepted generation. Keep the transaction's deduplication and budgets authoritative. The exception permits draft admission without `ci.state: failed`; do not rewrite the draft result. The draft pre-edit read must revalidate the same qualifying unresolved proof or find a current eligible failure. A confirmed pass before editing follows existing clear handling; unavailable evidence, stale custody or changed policy blocks editing. A crash after recording a fallback and before admitting it must not drop it: use fresh proof and the existing atomic lane decision on the next authorized pass. Keep the original settle-timeout note only for an admission from the first settle phase with selected checks still pending. Rerun timeout admissions get the separate marker below; never emit both.

#### Evidence, safety and observability

Keep up to 20 bounded original failures on the review record, with their available logs, regardless of whether repair queues. Keep **up to 20 current failure records first** in the lane brief, using the existing stable ordering. Attach verified earlier identity, conclusion and optional excerpt to a matching record, rather than spending a second slot on the same check. Use spare slots for unmatched original failures; if none remain, give their omitted count and keep the complete bounded original snapshot in Activity. Correlate attempts using verified workflow/check correspondence, not display names alone. For timeout fallback, use remaining slots for qualifying retained failures, with the successor explicitly marked `pending` or `not_reported`; use these as primary trigger records when there are no current failures.

Keep the existing 2,048 UTF-8 bytes per excerpt, 8,192 bytes across lane excerpts, and 24 KiB for the framed and escaped prompt diagnostics block. Split excerpt bytes between attempts when both have usable output and lend unused bytes to the other; never drop current failure metadata to fit logs. Keep first- and second-attempt labels, missing or truncation notes, and the same snapshot for both roles. Preserve existing diagnostic call and time allowances. In the review checkpoint retain the typed outcome, head and verified attempt references for a future #280 assessment; no assessment or new gate here.

This enhancement explicitly supersedes the no-excerpts-in-Activity rule in [CI repair job logs](enhancement-ci-repair-job-logs.md) and [CI settle before repair](enhancement-wait-for-ci-checks-to-settle-before-repair.md) **only for redacted first-attempt excerpts on the authorized rerun Activity entry**. This is also the only new checkpoint copy of excerpt text; keep raw checkpoints private. No second-attempt text, raw logs, credential or action handles, or provider errors in Activity, streams, generic checkpoint projections or telemetry. Apply existing normalization and secret redaction before storing any excerpt; render escaped text and treat it as untrusted evidence, including in prompts. Use existing tenant authorization and Activity invalidation. Log changes in state, safe reason and elapsed time with run, PR and head; deduplicate unchanged polls. No new alerts, agent tools or codebase hooks (ADR-035).

#### Contract wording for owner approval

Approve these exact passages at `spec.human_review` before build. This draft does not edit contracts or frozen parent specs. Apply approved wording through existing human-owned docs review.

- `context-human/concepts/trackers.md`, after the repair observation contract: “A code host may support rerunning failed jobs on one verified workflow execution for the exact pull request head. The service uses the project's code-host credential and verifies the execution and attempt before requesting a rerun. After a definite refusal it rechecks the attempt before falling back; advancement counts as a rerun. A request with unknown delivery is observed, never resent.”
- `context-human/concepts/orchestrator.md`, under Recovery: “Automatic CI repair can wait for a candidate workflow to finish within the original settle deadline, then for one rerun per pull request and exact head. A verified rerun started outside the service counts. The separate 30-minute rerun deadline survives restart and later polls. The service records the request before sending it and does not replay it. At expiry, a retained failure may support repair only when fresh host evidence shows the linked successor check is pending or the verified successor workflow attempt is incomplete and the check has not reported. Terminal pull request state and confirmed conflicts take precedence.”
- `context-human/concepts/api.md`, add to the Steps read contract: “A review occurrence may include a `repair_ci_rerun` system Activity entry with stable `key`, UTC `timestamp`, `headSha`, `state`, and `firstFailures`. `state` is one of `waiting_for_workflow`, `waiting_for_start`, `running`, `passed`, `failed_again`, `bypassed`, `timed_out`, `not_cleared`, `superseded`. Optional `deadlineAt` is UTC and required for the three waiting or running states and for `timed_out`. `waiting_for_workflow` uses the original settle deadline; the other wait states use the rerun deadline. Optional `source` is `service_confirmed` or `host_observed`; omit it if neither acceptance nor advancement is known. `reason` is required for `bypassed` (`unsupported_host`, `ineligible_check`, `multiple_workflows`, `execution_unverified`, `workflow_unfinished`, `already_rerun`, `access_denied`, `rate_limited`, `resource_unavailable`, `request_refused`), `timed_out` (`not_started`, `not_finished`, `verification_unavailable`), and `superseded` (`binding_changed`, `conflict`, `run_ended`, `repair_unavailable`); omit it for other states. `firstFailures` contains at most 20 entries extending `RequiredCheckEvidence` (`kind`, `id`, `name`, `conclusion`) with `output`: either `{ status: 'available', text, truncated }` or `{ status: 'unavailable', reason }`. Unavailable output reasons are `unsupported_source`, `no_verified_match`, `access_denied`, `download_unavailable`, `empty_log`, `input_too_large`, `collection_timeout`, `collection_budget_exhausted`, or `excerpt_budget_exhausted`. Excerpt text is redacted, at most 2,048 UTF-8 bytes per entry and 8,192 bytes per Activity entry; `truncated` is a boolean. Only this typed projection may expose first-attempt excerpts; private rerun checkpoints and action identities are not projected.”
- `context-human/concepts/api.md`, replace the existing `ciSettleTimeout` passage: “A queued `repair_trigger` for `ci_failure` may include `ciSettleTimeout: { deadlineAt, checksStillPending: true }` only when admission uses the original settle window with selected checks still pending at or after its deadline. A queued `repair_trigger` for `ci_failure` may instead include `ciRerunTimeout: { deadlineAt, reason }` when admission uses the expired rerun window; `reason` is `not_started` or `not_finished`. Deadlines are UTC. Omit both markers from other triggers; never emit both. No route, authorization or SSE event type changes.”
- `context-human/concepts/run-detail.md`, under Activity: “Activity shows the current CI rerun wait on the matching review, keeps the first failure and its available redacted output after the rerun, and explains why repair falls back when the rerun cannot be used. This first-attempt disclosure is the only CI job-log exception in Activity. Draft Summary and Activity show the same wait without changing check results or approval requirements.”

#### Verification plan and tradeoffs

Use scripted hosts and a controllable service clock for adapter, policy and composed lifecycle tests. Assert exact POST, lane, attempt and lifetime ordinal counts. Race two reconcilers on persisted state and recreate the service over the same database at request boundaries. Use no live GitHub writes or real-time sleeps. Reusing the first deadline for the rerun would leave late requests too little time; blindly resending after a lost response could use two attempts. Prefer a possible missed rerun with a bounded fallback. The single-workflow rule avoids partial writes across workflows, and limiting the behavior to eligible repairs leaves disabled and exhausted runs to the existing operator path.

## Task list

*(Added by task decomposition stage; planning only, not authorization to implement)*

- [ ] **Story: Identify and rerun one verified workflow execution**
  - [ ] **Task: Add neutral rerun operations and GitHub bindings**
    - **Description**: Verify workflow and attempt identity, apply eligibility before evidence truncation, and classify bounded writes and refusals.
    - **Acceptance criteria**:
      - [ ] Unsupported hosts, legacy statuses, unsupported conclusions, mixed failures, multiple workflows and stale mappings cannot authorize a POST.
      - [ ] Scripted responses cover acceptance, explicit access denial, a non-permission 403, a hidden or missing resource, definitive rate limiting and unknown delivery. No provider payload leaks.
      - [ ] A refusal after a person's concurrent rerun adopts the advanced attempt and original deadline. Rate limiting with no advanced attempt falls back on fresh failures without a new wait or POST.
    - **Dependencies**: None
  - [ ] **Task: Collect and correlate bounded attempt evidence**
    - **Description**: Bind diagnostics to verified attempt job lists, keep current failures first and attach matched prior evidence without adding a record slot.
    - **Acceptance criteria**:
      - [ ] A new job ID cannot erase the original excerpt or substitute an unrelated same-name job; missing and truncated excerpts are distinguishable.
      - [ ] With 20 checks failing twice, the lane and both role briefs retain all 20 current failures and paired original conclusions within existing byte limits.
    - **Dependencies**: Task: Add neutral rerun operations and GitHub bindings
- [ ] **Story: Wait once before deciding on repair**
  - [ ] **Task: Persist and recover the head's rerun decision**
    - **Description**: Use review checkpoint compare-and-set, one durable request claim and both existing reconciliation paths. Keep the workflow-readiness hold inside the original deadline.
    - **Acceptance criteria**:
      - [ ] Selected jobs settled while the workflow is still running waits without a POST or lane, then reruns on workflow completion or falls back if still unfinished at the original deadline. Cover a filtered published PR and a draft.
      - [ ] Restart before the durable claim can send once; restart after the claim but before I/O never sends and falls back; restart after the POST or during the rerun observes without resending or losing fallback.
      - [ ] Competing polls and a manual rerun never add another POST; same-head promotion and filter changes do not reset the opportunity or deadline. A new owned head can get a fresh chance. Confirmed conflict, draft drift, cancel, merge, close and stale reads fence old work.
    - **Dependencies**: Task: Collect and correlate bounded attempt evidence
  - [ ] **Task: Decide pass, repeat failure and timeout**
    - **Description**: Use existing atomic lane admission and budgets, validate timeout exception evidence and recheck it before draft editing.
    - **Acceptance criteria**:
      - [ ] Deterministic published and draft runs cover fail-then-pass with no lane or spend, fail-twice with one lane and two attempts of evidence, and refusal or ineligible checks with normal repair. Disabled and exhausted runs send no request.
      - [ ] A summary that recovers passes; an unchanged reported failure cannot pass. A summary-only selection with a verified incomplete successor attempt and no summary result falls back at the deadline on both draft and published PRs, labeled not yet reported. A missing result without linked attempt proof never authorizes repair.
      - [ ] Exact boundary tests cover original settle timeout, rerun never starting, rerun never finishing, unavailable evidence and a verified pass on the decision poll. Rerun and settle timeout markers are mutually exclusive. Restart before the lane commit cannot lose a verified fallback or duplicate admission.
    - **Dependencies**: Task: Persist and recover the head's rerun decision
- [ ] **Story: Explain the rerun and keep the first failure visible**
  - [ ] **Task: Project authorized Activity and document operator access**
    - **Description**: Validate and render the approved Activity shape and separate timeout marker, update operator guidance and privacy tests, and maintain agent context.
    - **Acceptance criteria**:
      - [ ] Reload retains one historical entry, its first-failure excerpt after a pass, and distinct reasons for workflow readiness, access refusal, rate limiting and timeout. Draft Summary and Activity agree without changing approval.
      - [ ] Contract tests reject invalid state, reason, output and timeout combinations. Only authorized rerun Activity exposes redacted first-attempt excerpts; generic Steps checkpoints, events, actions and other CI Activity do not. Read-only refresh cannot request or admit.
      - [ ] Guidance explains credential grants, normal behavior for a read-only install, workflow-wide effects under a filter and why disabled or exhausted runs do not get automatic reruns.
    - **Dependencies**: Task: Decide pass, repeat failure and timeout
