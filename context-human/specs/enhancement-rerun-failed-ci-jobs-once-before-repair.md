---
created: 2026-12-25
last_updated: 2026-12-25
status: complete
issue: 282
specced_by: autocatalyst
---
# Enhancement: Rerun failed CI jobs once before repair

## Parent feature

[Repair workflow](feature-repair-workflow.md) admits one automatic CI repair lane per pull request and head. This enhancement adds a rerun after [the CI settle window](enhancement-wait-for-ci-checks-to-settle-before-repair.md), on both published and [draft pull requests](enhancement-draft-pull-request-at-build-convergence.md).

## What

After CI settles, Autocatalyst gives eligible failed jobs one rerun on the same commit when automatic CI repair is on, even if no repair attempts remain. If the rerun clears the failures, the run continues without a repair, and Activity keeps the first failures and their available output. If the failures persist, the host cannot rerun the jobs, or the rerun times out, Activity explains what happened. Autocatalyst starts a repair only if the evidence supports it and the run still has budget; otherwise it records the existing exhausted decision when a repair would have been warranted.

## Why

A flaky test can send a correct change into repair without a useful edit, or leave an exhausted run waiting for a person to rerun CI. Host verification's rerun in #277 cannot help with tests that run only in CI. One bounded rerun lets a transient failure clear without using a repair attempt or hiding the original result.

## User stories

- A run owner can continue on the same commit after a transient CI failure, even when there is no repair budget left.
- An operator can see the original check result and available output after a rerun or reload.
- A run owner can get one repair informed by both attempts when a failure persists and budget remains.
- An operator can distinguish rerun progress, rerun fallback and a repair that cannot start because the budget is exhausted.

## Design changes

*(Added by design specs stage — frame as delta on the parent feature's design spec)*

```mermaid
flowchart TD
  A[Operator opens run Activity] --> B{CI rerun state}
  B -->|Selected checks settling| C[Show existing settle message]
  B -->|Selected checks settled but workflow still running| D[Show workflow wait and original deadline]
  B -->|Rerun requested or observed| E[Show commit, rerun deadline and first failure]
  B -->|Rerun cleared failures| F[Keep first failure and output; continue normal review]
  B -->|Failed again, bypassed or expired| G[Show rerun outcome and any queued or unavailable repair]
```

Reuse System Activity on the review occurrence. Show one stable entry per PR and head with the short head, original check names and conclusions, and a disclosure for redacted excerpts or an explicit unavailable reason. Use **Waiting for the workflow to finish before requesting a CI rerun**, **Waiting for the CI rerun to start**, or **CI rerun in progress**, with the applicable deadline. If an advanced attempt is observed without a confirmed request, say **Rerun observed on the code host** without attributing it to a person. On verified success, show **CI passed after a rerun. No repair started.** On fallback, show the safe reason, for example **Code host rate-limited the CI rerun request. Autocatalyst will not request it again for this commit.** The separate repair trigger says whether a lane actually queued or the budget was exhausted. Never label unavailable evidence as a pass, a failed rerun or a queued repair.

Show the same progress and pass messages with an exhausted budget. Do not show a terminal exhausted decision for the head while its rerun is pending; if the resolved rerun still warrants repair, show the existing exhausted message and no lane. If automatic repair is off, keep the existing disabled behavior and do not start a rerun. Keep history after gate changes and reload, but show live waiting only for the matching open gate and head. On drafts, use the same active message in Summary and Activity in place of advice to run another batch to queue repair. Actual check state, coverage and approval requirements are unchanged. No new button, countdown, notification or workflow step. Read-only refresh and draft approval checks cannot request a rerun or admit repair.

## Technical changes

### Affected files

*(Populated during tech specs stage — list files that will change and why)*

- `packages/core/src/code-host.ts` and `packages/github-code-host-adapter/src/{github-required-checks,github-code-host,github-job-logs}.ts` — add neutral rerun operations, verify workflow and job attempts, and collect attempt-bound excerpts. Extend `packages/github-issue-tracker-adapter/src/gh-exec.ts` only as needed for bounded execution and safe response classification.
- `packages/core/src/{ci-repair-settle,pr-lifecycle,orchestrator}.ts` — share settle and rerun policy across both gates, separate rerun eligibility from lane budget, and fence stale requests, reads and admissions.
- `packages/core/src/{repair-lane,ci-job-diagnostics}.ts`, `packages/persistence/src/repair-lane-repository.ts`, and `apps/control-plane/src/repair-prompt.ts` — validate linked attempt evidence and timeout fallback, preserve atomic repair accounting, and supply the same evidence to both repair roles.
- `packages/core/src/{pr-system-activity,control-plane-service}.ts`, `packages/api-contract/src/run-system-activity.ts`, and the existing System Activity and draft check components in `apps/web/src/runs/` — define, expose and render the typed projection; strip private fields from generic checkpoints, events and action results.
- Extend adapter, core lifecycle, persistence, control-plane PR lifecycle and web tests. Update `docs/operators/real-dispatch.md` and the agent code map and decisions. In `context-human/`, the only implementation changes permitted are the approved passage in `concepts/workflow.md` and any update to this spec.

### Changes

*(Added by tech specs stage — frame as delta on the parent feature's tech spec)*

#### Verified baseline and scope

At `aa39e18`, `ci-repair-settle.ts` and its callers use one 30-minute service-clock deadline from the first accepted qualifying failure on a PR and head. They recover it across polls, restarts and gates. A fresh read without qualifying failures clears the live wait; pending checks do not block an otherwise valid admission after the deadline. `github-required-checks.ts` keeps the newest effective result per grouped check identity. `github-job-logs.ts` starts from the workflow's current `run_attempt`, searches that attempt and up to four older attempts for the exact check-run ID and downloads the matching job log. It does not fetch by display name. The first failure still needs a durable snapshot when a new result replaces it. PR reads use the project's code-host credential, not the issue-tracker or ambient login.

GitHub's failed-jobs endpoint targets a workflow run, not a named check. The supplied host observation of a stable run ID, higher `run_attempt`, new job IDs, carried-forward passes and a refreshed dependent job is consistent with the adapter's run grouping and attempt lookup. Do not infer execution from a changed ID or assume every dependent job refreshes. The observed rerun and installed token's reported scope are operational evidence, not live tests performed for this spec.

Keep #274's repair selection: all effective published checks, including optional checks, narrowed by exact-name `repairCheckNames` when configured; on drafts, use the gate's pinned names intersected with that filter. Keep branch-rule `requiredPending`, draft approval, repair caps and return paths, host verification (#277) and legacy admission unchanged. No retry counts, backoff, per-check configuration, codebase changes or #280 assessment.

#### Separate rerun eligibility from repair admission

Only authorized ticker or batch reconciliation can start this work, on a current run-owned head. Keep gate, provenance, custody, workspace, policy and active-lane guards. Terminal outcomes, draft target drift and confirmed published conflicts take precedence. Use current `ciAvailability` as follows in both draft and published paths, including settle planning and preservation of an existing live wait:

| Current availability | Rerun policy | Repair decision |
| --- | --- | --- |
| `eligible` | Apply the same settle and single-rerun policy as for an exhausted head. | Admit through the existing transaction only if a resolved outcome warrants repair and budget remains. |
| `repair_budget_exhausted` | Apply the full settle and single-rerun policy. Continue observing if a positive budget becomes exhausted during a wait or rerun. | A verified pass leaves no decision, lane, attempt or lifetime ordinal. On verified repeat failure, bypass or timeout that warrants repair, record the existing `repair_budget_exhausted` decision and message with no lane, attempt or lifetime ordinal if still exhausted. |
| `repair_disabled` | No automatic rerun, including when the limit is zero. If switched off while waiting, stop the live rerun wait without cancelling an already requested host workflow. | Preserve the existing disabled path with fresh evidence. |
| `repair_deduplicated` or `unavailable` | No new request. Never reset a consumed opportunity when guards change. | Keep the existing decision or defer while the guards cannot be verified. |

Today `#prepareCiRepair` exits before settle planning for `repair_budget_exhausted`, and the draft path can set `budget_exhausted` before trying a rerun. Treat exhaustion as eligible for rerun planning, not lane admission. In both paths defer the budget decision and terminal budget message until the rerun resolves or is bypassed and admission has usable evidence. Do not write a `repair_pr_observations` decision just to remember an exhausted budget; it would mark the head decided. At fallback, re-read current availability and let the existing lane transaction commit the appropriate current decision. If budget became available, a lane can queue; if it became exhausted, record only the exhausted decision. Do not manufacture a repair or exhausted decision from a CI read outage. The rerun checkpoint never reserves budget.

#### Select one safe rerun

Automatic rerun requires **all** selected qualifying failures to be verified `failure` or `timed_out` Actions jobs in **one** workflow run on the exact head in the bound repository. Classify the full selected set before capping evidence. Legacy statuses, non-Actions checks, `action_required`, `startup_failure`, unverified mappings and failures in multiple workflows bypass rerun and follow the ordinary repair decision with fresh evidence. Do not rerun a subset. A transient failure alongside an unsupported check or a second failing workflow can therefore still lead to repair. Keep existing failure classification for repair itself.

If selected jobs settle but the otherwise eligible workflow is affirmatively still running, wait only until the original #274 deadline. Keep this readiness wait separate from the selected-check wait, with the same anchor across restart. If the workflow completes and selected checks are settled at the decision poll, proceed to rerun eligibility. If the workflow is still unfinished at or after the original deadline and selected checks are settled, bypass with `workflow_unfinished`. If selected checks are still pending at that deadline, follow #274's existing settle-timeout path instead. Neither bypass starts a rerun window. Unverified workflow readiness cannot authorize a write; with complete current failure evidence, bypass with `execution_unverified` rather than extending the wait.

The filter selects evidence and repair triggers, not jobs for GitHub to execute. GitHub can rerun failed jobs and their dependents outside the filter in the chosen workflow. Excluded results do not become repair triggers. Excluded jobs can indirectly delay the request while the initial workflow is still running, within the original deadline; after rerun starts, do not wait for excluded jobs if selected results already decide the outcome. A selected summary is like any other check: a verified new success clears it, and a repeated or unchanged reported failure does not. Do not special-case names or infer results from upstream jobs.

#### Code-host capability and permissions

Add optional provider-neutral operations to inspect rerun eligibility and progress and to request a failed-jobs rerun. Bind an opaque execution identity and expected attempt to the target, open PR and exact head. Inspection returns verified attempt, execution state and check correspondence, or unsupported or unavailable. Request results are `accepted`, `refused` with a reason (`access_denied`, `rate_limited`, `resource_unavailable` or `request_refused`), `stale` for a failed pre-write guard, or `delivery_unknown`. Hosts without the capability bypass rerun and keep normal CI observation and repair.

For GitHub, verify repository, head, run ID, attempt and check-to-job membership using bounded workflow and attempt job reads. Immediately before the write, recheck the exact open PR and the workflow's expected completed attempt. Use `POST /repos/{owner}/{repo}/actions/runs/{run_id}/rerun-failed-jobs`; `201` means accepted, not started. If preflight finds an advanced attempt, adopt it instead of sending. GitHub does not provide an atomic expected-attempt check for this request. A person can race the final read, but Autocatalyst makes at most one POST for the bound head and never sends a second one to resolve the race.

Use the existing project secret reference. GitHub's [failed-jobs rerun endpoint](https://docs.github.com/en/rest/actions/workflow-runs#re-run-failed-jobs-from-a-workflow-run) requires `repo` for OAuth and classic personal access tokens with repository write access. Fine-grained personal access tokens and GitHub App user or installation tokens need **Actions: write** on the target repository and underlying authorization for that user or installation. The reported OAuth install with `repo` and repository write access needs no change. Read-only installs keep working. To enable reruns, an operator can replace or reauthorize the credential, or approve the app permission update and refresh its token. No startup requirement, mandatory grant or connection-test change.

Use explicit authentication or permission evidence for `access_denied`, such as `401` or a recognized authorization error; not every `403` is a permission refusal. Map a definite rate-limit rejection such as `429` or a provider-confirmed rate-limit `403` to `rate_limited`, `404` to `resource_unavailable`, and other definite rejections to `request_refused`. Treat ambiguous server errors, timeouts and lost responses as `delivery_unknown`. Use structured arguments and sanitized classifications. Only `access_denied` points the operator to credential permissions. Never expose raw responses or stderr.

On any definite refusal, persist its reason and perform a bounded attempt reread before choosing fallback, including after restart. Adopt a verified advanced attempt of the same workflow on the same head and keep the original deadline; this takes precedence over displaying refusal. Otherwise fall back without waiting out the rerun window, including for rate limiting. If the reread does not fit in the current pass, make it in the next authorized pass; if the bounded reread is unavailable, decide on the first usable current observation, honoring any verified advancement. No refusal or retry-after value authorizes another write. Unknown delivery is observed within the rerun deadline, never resent.

#### Durable decision and recovery

Use private JSON on existing review checkpoints, keyed by tenant, run, PR and exact head and recovered from matching review history. Keep origin occurrence, binding and selection, accepted read generation, original failure snapshot, verified execution identity, baseline and observed successor attempts, deadline, request or refusal state and typed outcome. Preserve the record when an unrelated checkpoint field changes or a gate closes. Use existing CI observation and lane JSON on admission. No table, column, backfill or scheduler.

1. Save check identity and conclusion on the first qualifying accepted failure observation. Before a POST, complete the bounded first-attempt snapshot with the failures present when the request is authorized. Collect excerpts before the write within the existing diagnostic allowance. If the attempt already advanced, use verified historical attempt membership and exact check IDs. Missing output does not block the request, and a prepared snapshot alone authorizes neither a write nor repair.
2. A prepared record can resume after restart with fresh validation. Atomically change it to `request_started` by open-occurrence checkpoint compare-and-set before calling the host, persisting baseline and deadline in that write. Only the winner may send, after checking binding, ownership and expiry again. After that transition commits, recovery only observes, even if the process died before dispatch. A missed request falls back with verified evidence at expiry rather than risking a duplicate. Keep provider I/O outside the mutation lock and fence late I/O by occurrence, head, checkpoint revision, selection and accepted read generation.
3. A higher verified attempt of the same workflow on the same SHA counts whether requested by a person, Autocatalyst or an unknown actor. Inspect current selected workflow identities before a write, not just failed names. If a selected workflow is already on attempt 2 or later when first inspected, conservatively count the opportunity as spent. Adopt and wait only when verified attempt history ties it to an original selected failure; otherwise use fresh ordinary repair evidence with `already_rerun` and do not POST. If a person reruns while checks are settling, keep the original anchor and preserve or reconstruct the first failure from verified evidence. Track the adopted attempt even if the latest rollup no longer contains a failure. Later manual attempts do not reset the deadline.
4. A consumed or bypassed opportunity survives repeated polls, restart, filter changes and same-head draft promotion. A changed filter or stage invalidates the old live binding: use fresh evidence under the new selection without a second request or new wait. A new owned head gets its own evaluation; an external head gains no authority. Cancel, merge, close and gate loss fence late results and stop live work. A confirmed conflict takes its existing route independently; if the same head returns, recover its marker and original deadlines. Do not cancel an already requested remote workflow. A positive budget becoming exhausted does not invalidate the rerun binding or stop observation.

#### Deadline and repair decisions

Use one separate **30-minute** rerun window for start and finish. Anchor it at the first accepted decision to request or adopt a rerun after the initial wait releases, capped at the original settle deadline as the latest possible start. Persist it before the write, never dispatch at or after it, and do not reset it on restart, refusal recovery or later manual activity. This gives runner queueing, setup and CI-only tests the same allowance as initial settling rather than ruling out jobs whose test phase itself takes about 15 minutes. It is a fixed tradeoff, not a measured estimate. A rerun taking longer may pass later but cannot hold a repair past its deadline. Maximum policy wait is **60 minutes** from the first accepted failure (30 + 30); downtime, missing coverage or unreadable state may delay the first usable decision poll, not extend the window. Do not sleep inside a pass or extend its I/O budget.

- **Cleared:** Require fresh, complete exact-head observations, verified successor success for the original failing checks and no selected qualifying failures or pending results. Missing checks and changed IDs do not prove success. Verified success on the expiry decision poll wins over timeout. Keep first-attempt evidence even when no lane is created. This path does not record an exhausted decision even if no budget remains. A later qualifying failure on the same undecided head can proceed to the ordinary repair decision but cannot start another automatic rerun.
- **Repeat failure, bypass or timeout with current failures:** Once selected results settle, use fresh qualifying failures and linked earlier evidence. Wait for delayed successor results only within the deadline. A summary whose old failure still appears in a fresh rollup at expiry remains a current failure; label its successor unrefreshed, not failed again. At expiry use `not_started` if the attempt is verified not to have advanced, or `not_finished` if it advanced and results are unresolved. Refusal and bypass are not rerun timeouts. Apply the live budget decision only now, so an exhausted head records exhaustion once instead of opening a lane.
- **Timeout without current failures:** Require a fresh, complete exact-head check read and positive host evidence about the bound successor attempt. A retained selected failure can support the repair decision if its verified successor is pending, or if the verified successor workflow attempt remains incomplete and a complete attempt listing and check observation show no successor result for that previously mapped check. Label the latter **not yet reported**. This includes a missing pinned draft check whose upstream job is still running, even when that check is the only selected name. Require unchanged selection and execution binding, and no newer terminal result for that check. A missing check by itself, partial data, an ambiguous mapping or an unrelated running workflow never authorizes fallback. If evidence is unavailable at expiry, show that and make the first later usable decision without a new wait. If a completed attempt neither verifies a pass nor supplies a qualifying failure or the timeout proof, record `not_cleared` and continue normal review and check rules.

Validate the timeout exception against the saved rerun record, deadline, exact head, selection, verified attempt correspondence and accepted generation inside the existing lane decision transaction. The exception permits a draft repair decision without `ci.state: failed`; do not rewrite the actual draft result. If a lane queues, the draft pre-edit read must revalidate qualifying unresolved proof or find a current eligible failure. Confirmed pass follows existing clear handling; unavailable evidence, stale custody or changed policy blocks editing. A crash between recording fallback and deciding admission must not drop the fallback: recheck fresh proof and use the atomic existing decision on the next authorized poll. `ciSettleTimeout` retains its original meaning for a queued repair from the settle phase with selected checks pending; the new rerun timeout marker is separate and applies only to a queued repair, not a budget-exhausted decision. The separate rerun Activity entry still records timeout on exhausted runs.

#### Evidence, safety and observability

Keep up to 20 original failures with available output in the review checkpoint even when no lane is created. In the lane brief, keep up to **20 current failures first** in existing stable order. Attach a matching original identity, conclusion and excerpt to the same record, using verified correspondence rather than display names. Use spare slots for unmatched original failures and report omitted counts when necessary. On timeout fallback use qualifying retained failures as trigger records if there are no current failures, or in remaining slots when there are; mark the successor `pending` or `not_reported`. Keep current failure metadata ahead of excerpt text.

Keep the existing 2,048 UTF-8 bytes per excerpt, 8,192 bytes across lane excerpts and 24 KiB framed and escaped prompt diagnostics limit. Split excerpt bytes between attempts when both are available and lend unused bytes to the other. Keep attempt labels and missing or truncation notes, use the same snapshot for both roles and preserve diagnostic call and time allowances. Retain the typed outcome, head and verified attempt references for #280 to read later; do not assess a pass here.

This enhancement replaces the no-excerpts-in-Activity rule of [CI repair job logs](enhancement-ci-repair-job-logs.md) and [CI settle before repair](enhancement-wait-for-ci-checks-to-settle-before-repair.md) only for redacted first-attempt excerpts on the authorized rerun Activity entry. This is the only new checkpoint copy of excerpt text; keep the raw checkpoint private. Do not expose second-attempt output, raw logs, credential or action handles, or provider errors through Activity, generic checkpoints, streams or telemetry. Normalize and redact before storage, render escaped text and treat it as untrusted evidence in prompts. Reuse tenant authorization and Activity invalidation. Log state changes with run, PR, head, safe reason and elapsed time, not check output. No new alerts, tools or codebase hooks (ADR-035).

#### Activity schema

Define the following in `packages/api-contract/src/run-system-activity.ts`. These are implementation requirements, not changes to the concept API document. Existing routes, authorization and SSE event types remain unchanged.

- `repair_ci_rerun` has stable `key`, UTC `timestamp`, `headSha`, `state` and `firstFailures`. `state` is `waiting_for_workflow`, `waiting_for_start`, `running`, `passed`, `failed_again`, `bypassed`, `timed_out`, `not_cleared` or `superseded`. Optional UTC `deadlineAt` is required for the three waiting or running states and `timed_out`. `waiting_for_workflow` uses the original settle deadline; `waiting_for_start`, `running` and `timed_out` use the rerun deadline. Optional `source` is `service_confirmed` or `host_observed`; omit it if neither acceptance nor advancement is known.
- `reason` is required for `bypassed` (`unsupported_host`, `ineligible_check`, `multiple_workflows`, `execution_unverified`, `workflow_unfinished`, `already_rerun`, `access_denied`, `rate_limited`, `resource_unavailable`, `request_refused`), `timed_out` (`not_started`, `not_finished`, `verification_unavailable`), and `superseded` (`binding_changed`, `conflict`, `run_ended`, `repair_unavailable`). Omit it for all other states. `repair_unavailable` means the active rerun lost permission to continue because automatic repair was disabled, the head acquired a CI decision, or a non-budget authority guard definitively failed and no more specific reason applies. A positive but exhausted budget never sets this reason. A temporary CI read outage does not itself supersede a rerun.
- `firstFailures` contains at most 20 entries extending `RequiredCheckEvidence` (`kind`, `id`, `name`, `conclusion`) with `output`: either `{ status: 'available', text, truncated }` or `{ status: 'unavailable', reason }`. `truncated` is boolean. Unavailable reasons are `unsupported_source`, `no_verified_match`, `access_denied`, `download_unavailable`, `empty_log`, `input_too_large`, `collection_timeout`, `collection_budget_exhausted`, or `excerpt_budget_exhausted`. Redacted text is at most 2,048 UTF-8 bytes per excerpt and 8,192 bytes per Activity entry. Private checkpoints and action identities are not projected.
- A `repair_trigger` with `code: 'repair_queued'`, `cause: 'ci_failure'` and a `headSha` may include `ciRerunTimeout: { deadlineAt, reason }` if admission uses the expired rerun window. The deadline is UTC; `reason` is `not_started` or `not_finished`. Leave `ciSettleTimeout: { deadlineAt, checksStillPending: true }` unchanged. The two markers are mutually exclusive; omit both for other causes and non-admissions, including exhaustion. A bypass or refusal does not emit a rerun timeout marker.

#### Owner-approved concept passage

During implementation, append the following exact paragraph at the end of **The pull-request phase and `revise`** in `context-human/concepts/workflow.md`:

> When automatic CI repair is on and CI fails, Autocatalyst reruns the failed jobs once before it starts a repair. Each commit gets one rerun, and a rerun that a person started counts as that one. If the jobs pass, the run continues without a repair. If they fail again, can't be rerun or don't finish within 30 minutes, a repair can start if the run has repair attempts left. Draft and published pull requests follow the same rule.

This is the only approved concept change. Leave `trackers.md`, `orchestrator.md`, `api.md` and `run-detail.md` unchanged. Implementation edits no other file in `context-human/` apart from this spec.

#### Verification plan and tradeoffs

Use scripted code-host responses and a controllable service clock for adapter, policy and composed lifecycle tests. Race reconcilers and restart against the same persisted state at request boundaries. Assert POSTs, CI decision rows, lanes, attempts and lifetime ordinals, not just final messages. Run the exhausted pass, repeat failure and refusal cases for **both draft and published** PRs, including the absence of a head decision before resolution. Cover timeout and a positive budget becoming exhausted during the rerun. Use no live GitHub writes or real-time sleeps.

Reusing the first deadline would give late reruns too little time. Resending after a lost response could consume two attempts; prefer a possible missed rerun and bounded fallback. The single-workflow rule avoids partial writes across workflows. Letting exhausted runs rerun incurs the same bounded CI load and wait as for runs with budget, but can clear a transient failure without operator intervention or a lane. Disabling automatic repair still disables automatic reruns.

## Task list

*(Added by task decomposition stage; planning only, not authorization to implement)*

- [ ] **Story: Identify and rerun one verified workflow execution**
  - [ ] **Task: Add neutral rerun operations and GitHub bindings**
    - **Description**: Verify workflow and attempt identity, classify eligibility before evidence truncation, and map bounded request results to safe codes.
    - **Acceptance criteria**:
      - [ ] Unsupported hosts, legacy statuses, unsupported conclusions, mixed failures, multiple workflows and stale mappings cannot authorize a POST.
      - [ ] Scripted responses distinguish acceptance, explicit access denial, non-permission 403, unavailable resource, rate limiting and unknown delivery without leaking provider payloads.
      - [ ] Refusal after a person's concurrent rerun adopts the advanced attempt and keeps the deadline. Rate limiting without advancement falls back on fresh evidence without another wait or POST.
    - **Dependencies**: None
  - [ ] **Task: Collect and correlate bounded attempt evidence**
    - **Description**: Bind diagnostics to verified attempt job lists, keep current failures first and attach matching first-attempt evidence without adding a check slot.
    - **Acceptance criteria**:
      - [ ] New job IDs do not erase the original excerpt or substitute an unrelated same-name job. Missing and truncated output remain distinguishable.
      - [ ] With 20 checks failing twice, both role briefs retain all 20 current failures and paired original conclusions within existing byte limits.
    - **Dependencies**: Task: Add neutral rerun operations and GitHub bindings
- [ ] **Story: Wait once before deciding on repair**
  - [ ] **Task: Persist and recover the head's rerun decision**
    - **Description**: Use checkpoint compare-and-set and one durable write claim for both review gates; keep workflow readiness inside the original deadline.
    - **Acceptance criteria**:
      - [ ] A filtered published PR and a draft with selected jobs settled but an unfinished workflow wait without a POST or lane, then rerun on verified completion or bypass at the original deadline.
      - [ ] A restart before the claim can send once; after the claim but before I/O it never sends and can fall back; after a POST or during a rerun it observes without resending or losing fallback.
      - [ ] Competing polls and a manual rerun do not add a POST. Same-head promotion and filter changes do not reset the opportunity or deadline. A new owned head gets its own chance. Conflict, drift, cancel, merge, close and stale generations fence old work.
    - **Dependencies**: Task: Collect and correlate bounded attempt evidence
  - [ ] **Task: Defer the budget decision until rerun resolution**
    - **Description**: Let `eligible` and `repair_budget_exhausted` use the same settle and rerun path; finalize non-pass decisions through the existing transactional budget check.
    - **Acceptance criteria**:
      - [ ] On both draft and published PRs with exhausted positive limits, fail-then-pass requests once, continues and records no CI repair decision, lane or spend. Fail-twice and refusal each request once, then record the existing exhausted decision and message once with no lane, attempt or lifetime ordinal.
      - [ ] An exhausted run preserves the settle wait, records no terminal budget decision during rerun, and records exhaustion after a verified timeout without a lane. Running out of budget mid-rerun does not supersede it; the final decision uses the budget at admission.
      - [ ] Disabled repair, including limit zero, and already-decided heads send no request. Unavailable evidence cannot authorize an exhausted decision or a lane.
    - **Dependencies**: Task: Persist and recover the head's rerun decision
  - [ ] **Task: Decide pass, repeat failure and timeout**
    - **Description**: Validate fresh outcomes and timeout proof for ordinary admission and draft pre-edit checks.
    - **Acceptance criteria**:
      - [ ] With budget available, draft and published tests cover fail-then-pass with no spend, fail-twice with one lane and linked evidence, and refusal or non-rerunnable checks with ordinary repair.
      - [ ] A summary that recovers passes; an unchanged reported failure cannot pass. A summary-only selection with a verified incomplete successor and no summary result falls back at expiry, labeled not yet reported. Missing results without linked attempt proof never authorize repair.
      - [ ] Exact boundaries cover the original settle timeout, rerun never starting, rerun never finishing, unreadable evidence and a pass on the decision poll. Timeout markers are mutually exclusive, and restart before admission neither drops fallback nor duplicates the decision.
    - **Dependencies**: Task: Defer the budget decision until rerun resolution
- [ ] **Story: Explain the rerun and keep the first failure visible**
  - [ ] **Task: Project authorized Activity and document operator access**
    - **Description**: Implement the typed Activity schema and separate timeout marker, update privacy tests and operator guidance, and add only the approved concept passage.
    - **Acceptance criteria**:
      - [ ] Reload preserves one historical entry and its first-failure output after a pass. Exhausted runs show the same progress, then a pass or the existing exhausted message as appropriate. Draft Summary and Activity agree without changing approval.
      - [ ] Schema tests reject invalid state, reason, output and timeout combinations. Only authorized rerun Activity exposes redacted first-attempt excerpts. Read-only actions cannot request or admit.
      - [ ] Guidance explains credential grants, read-only fallback, workflow-wide effects under a filter, reruns despite an exhausted budget, and no reruns when repair is disabled or the head is already decided. The exact approved paragraph is added to `context-human/concepts/workflow.md`; no other `context-human/` file changes except this spec.
    - **Dependencies**: Task: Decide pass, repeat failure and timeout
