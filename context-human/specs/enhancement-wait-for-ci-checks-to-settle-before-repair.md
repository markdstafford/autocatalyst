---
created: 2026-12-23
last_updated: 2026-12-24
status: complete
issue: 274
specced_by: autocatalyst
---
# Enhancement: Wait for CI checks to settle before repair

## Parent feature

[Repair workflow](feature-repair-workflow.md) admits one CI repair lane per pull request and head. This enhancement changes when that lane can be admitted. It also applies to the [draft pull request review gate](enhancement-draft-pull-request-at-build-convergence.md), which uses the same lane and CI lifetime budget.

## What

When a check eligible for automatic repair fails, Autocatalyst waits for the other checks in the same repair scope to finish before opening a repair lane. One lane gets the failures from the observation that ends the wait, with diagnostics for those failures where available. If checks are still pending 30 minutes after the first qualifying failure is observed, the next authorized reconciliation with valid evidence can admit repair with the failures known then. Activity explains the wait and records when repair was queued with checks still pending.

## Why

Today, the first failure can open a lane while other checks are running. A second failure on the same commit cannot join that lane or open another one because admission is deduplicated by pull request, head, and cause. Finding it only after the repair is pushed can cost another full verification and CI cycle and spend another limited repair slot. Waiting before admission lets the repair address both failures without letting a hung check block it indefinitely.

## User stories

- A run owner can get one repair for failures that arrive at different times on the same head, on either a published or a draft pull request.
- An operator can tell whether repair is waiting for checks or has already been queued with an incomplete set of results.
- A project maintainer can limit repair to named checks without unrelated jobs delaying it.

## Design changes

Use the existing System Activity display on the current `pr.human_review` or draft `implementation.human_review` occurrence. Do not add a workflow step, control, notification, or countdown. While waiting, show **CI repair is waiting for checks on `<short head>` to finish. A later reconciliation can queue repair with the known failures at or after `<deadline>`.** Render the deadline as a time.

```mermaid
flowchart TD
  A[Operator opens the current review] --> B{Latest repair state}
  B -->|Checks still pending before the deadline| C[Show the head and deadline]
  B -->|Observation unavailable| D[Show unavailable, not passed or queued]
  B -->|Queued at or after the deadline with checks still pending| E[Show the repair trigger and timeout note]
  B -->|Queued after checks settled| F[Show the existing repair trigger]
```

On a draft, keep the CI result and per-check evidence unchanged: **Required checks did not pass** describes approval, not repair. When the open gate has a waiting entry for the exact candidate and the draft read is current, replace the `not_requested` repair note with **Automatic repair is waiting for checks to finish. Reconciliation will not queue repair while checks are still pending before `<deadline>`.** Apply this in both Summary and Activity. Keep any factual watcher-coverage message, but suppress its batch-reconciliation advice during the wait. If the draft read is invalidated or unavailable, show the existing unavailable guidance, not the wait copy. After admission, the closed draft gate shows historical CI only; it does not show live wait or recovery advice. The durable repair trigger is the record that repair was queued and, when applicable, timed out.

Show at most one waiting entry for the open gate. Remove it when no qualifying failure remains, the selected checks settle, the head or gate changes, or a repair decision is made. If the latest read is unavailable, use the existing unavailable message rather than implying that the last pending status is current. On a timed-out admission, keep **Repair queued with known failures; some checks were still pending when the settle deadline expired.** on the durable trigger entry, with its head, deadline, and existing failed-check list. The normal disabled, exhausted, and conflict messages remain unchanged. Check now on a draft does not queue repair, and passage of the deadline alone does not run reconciliation.

## Technical changes

### Affected files

- `packages/github-code-host-adapter/src/github-required-checks.ts` and `github-code-host.ts` — derive and return pending state for the repair selection from the same validated exact-head observation as failures.
- `packages/core/src/code-host.ts`, `pr-lifecycle.ts`, and `orchestrator.ts` — carry that state without changing `requiredPending`; apply one settle policy to published and draft admission before collecting diagnostics.
- `packages/core/src/repair-lane.ts` and `packages/persistence/src/repair-lane-repository.ts` — read existing decision and budget state before waiting; record timeout metadata with the queued trigger using existing JSON storage.
- `packages/core/src/pr-system-activity.ts`, `control-plane-service.ts`, `packages/api-contract/src/run-system-activity.ts`, and `apps/web/src/runs/pr-system-activity.tsx` — project and display the waiting and timeout states. Keep private settle checkpoint metadata out of client checkpoint projections, including step-result projections in the orchestrator.
- `apps/web/src/runs/draft-check-evidence.tsx`, `run-activity.tsx`, `run-detail-pane.tsx`, and `run-detail-summary.tsx` — use the matching Activity entry to render consistent repair guidance on both draft surfaces.
- Extend GitHub adapter and core reconciliation tests, control-plane PR lifecycle integration tests, and Activity and draft evidence rendering tests.

### Changes

#### Verified baseline and scope

At `6ba2866`, `github-required-checks.ts` computes `requiredPending` from effective checks marked required by the host. Failure selection instead uses `included(check)`; published lane reconciliation requests `allChecks: true` and applies the project's `repairCheckNames`. Waiting on `requiredPending` would miss pending checks on repositories without required checks and could wait on a required check excluded by the filter. The legacy repair worker uses `requiredPending` when a failure clears before claim and exposes it through outcome Activity. Keep its meaning.

Published reconciliation enriches failures before `repairLane.admit` and does not check pending state. The admission callback gives `conflictingTargetSha` precedence. Draft reconciliation calls `#observeDraft`, where `checkedDraftState` can report `failed` while another configured check is pending or missing. That path supplies `requiredPending: false` to enrichment and calls the lane store separately. It can store `ci.repair: 'not_requested'` on a failed review, which `DraftCheckEvidence` currently renders as batch-reconciliation advice. The UI change uses the existing Activity projection to replace that advice while waiting; it does not introduce a draft CI state or repair reason.

Both paths use the current lane repository, which keys a remote lane on `[PR ID, head SHA, cause, target key]`; the target key is empty for CI and is the pinned target SHA for conflicts. Neither this key nor the durable decision and legacy deduplication guards change. This delta uses the existing SQLite JSON and REST/SSE boundaries (ADR-004, ADR-005, ADR-006). It applies to current repair-lane admission, not legacy compatibility admission, which is disabled for new production work. No migration, backfill, new scheduler, polling configuration, cap change, verification change, or change to draft approval is in scope.

#### Select pending checks and failures together

Read the latest effective results for the exact head using the existing pagination, rerun grouping, snapshot validation, and failure classification. Add a separate optional `repairPending` boolean to `CodeHostCiObservation`. The GitHub adapter supplies it for complete `allChecks` repair observations, including a valid empty rollup. Absence means unknown to lane admission, never false. Preserve `requiredPending` and its existing consumers.

| Review gate | Repair selection | What counts as pending |
| --- | --- | --- |
| Published | All effective checks, whether required or not. With `repairCheckNames`, select only exact matching names, using existing case-sensitive matching after trimming. | Any selected non-completed check run or selected legacy status in `PENDING` or `EXPECTED`. A name absent from the rollup is not inferred from branch rules or `repairCheckNames`; the latter is a filter, not an expected-job list. |
| Draft | Names pinned by the gate's `requiredCheckNames`, intersected with `repairCheckNames` if set. Host branch-rule requiredness does not matter. | Any selected pending result as above, or any name in that intersection with no effective result yet. Test each effective result: a name with both a failed shard and a pending shard is still pending even if the draft summary labels it `non_success`. |

An excluded check, required or optional, does not delay repair. Draft approval still requires explicit success for every pinned name, including names excluded from repair. An unfinished job that depends on another job counts if the host reports it, or if it is missing under a selected draft name. If a job is neither reported nor expected under a selected draft name, the observation cannot account for it. Do not add workflow discovery or an extra grace period for unlisted jobs. A valid observation with no selected pending checks can therefore admit before an unseen job appears. Completed non-repairable results such as canceled or skipped are not pending and do not become repair triggers. Keep the existing 20-failure evidence cap; compute pending over the full selection before truncating evidence.

#### Start one durable window and reuse it

Use a fixed 30-minute window. This gives slow parallel jobs time to report after a fast failure while capping the wait at less than the roughly 35-minute extra verification and CI cycle reported in the issue. It is not a promise that every workflow will finish within the window. The window is separate from the 30-second batch deadline and provider read and log budgets. Never sleep in a reconciliation pass.

Start the clock when an authorized batch or ticker first accepts a complete observation with at least one qualifying failure on an eligible, run-owned head. Use the service clock, not a job start or completion timestamp: a rerun can replace that result, and not every source reports a reliable completion time. Under the existing run mutation guard, merge a private settle record into the review step's checkpoint JSON. Store the PR ID, exact head SHA, first-observed UTC time, deadline, and whether the latest accepted observation is waiting. Use the same clock seam for comparisons and tests. This record does not reserve an attempt or write a repair decision.

Reuse the deadline across polls and restart. If the same head returns to a later eligible gate without a CI decision, recover its earliest matching anchor from that run's review checkpoints, not the old gate's live waiting state. Match the same tenant, run, PR ID, and exact SHA. This includes a draft that passes the existing approval checks and is later promoted on the same SHA without a CI repair decision. Use the published selection and fresh evidence at the published gate, but keep the draft deadline even if the published selection is wider. If that deadline has expired and the first usable published observation contains both an eligible failure and pending checks, it can queue a timed-out repair immediately. Promotion to a different SHA does not inherit the anchor.

Keep a same-head anchor if the repair filter changes or a rerun supersedes all failing results. Remove the visible wait when no qualifying failure remains. If the rerun later reports a new qualifying failure on that undecided head at or after the original deadline, admit with a timeout note if checks are still pending, using only the current observation and the usual admission guards. A rerun with no current eligible failure cannot admit, even after expiry. A new owned SHA gets its own window; an unowned head cannot authorize repair.

#### Decide before enriching or admitting

1. Preserve terminal and ownership handling and the existing authorized admission entry points. A confirmed published `pr_conflict` follows its existing path independently of CI, even while CI is waiting or unreadable. Draft target drift and custody handling are unchanged; do not add a draft conflict trigger. A read-only refresh or draft approval check cannot start a window or admit repair. A newer accepted draft read can clear the live wait if it no longer supports it, without erasing the anchor.
2. For a CI candidate, require the current open gate and PR binding, complete check evidence for that head, valid pending metadata, and a nonempty eligible failure set. Keep existing outcomes for disabled, exhausted, and already-decided heads rather than showing a wait for work that cannot queue. Use a read-only check of existing decision and budget records before deferring; the lane transaction is authoritative. For draft repair, keep the failed draft review and exact candidate and policy guards.
3. If checks are pending and `now < deadline`, retain the waiting state and return without enrichment, lane admission, or a budget charge. Otherwise proceed with the failures from this observation only. If pending is true at or after the deadline, mark the admission request as a settle timeout. A settled observation at or after the deadline does not get a timeout note. A failed or incomplete read, missing pending metadata, or a snapshot with no qualifying failure never authorizes CI repair, even after the deadline. Preserve a matching anchor across read failures, show unavailable instead of waiting, and retry on a later authorized reconciliation. Never replay cached failures.
4. Collect diagnostics outside the mutation lock only after the observation passes the settle check. Reuse its exact-head diagnostic callback for the selected failures, preserve existing caps and time allowances, and retain established unavailable reasons when logs cannot be collected. Do not accumulate evidence across polls. Recheck the gate, bound head, observed filter, and observation freshness under the mutation guard before committing. Preserve the draft read-generation check and apply equivalent ordering to published CI reads so a late result cannot overwrite a newer accepted observation or admit after it. Discard diagnostics superseded while enrichment ran. Keep the pass deadline and the lane store's transactional binding, active-lane, hold, cap, and deduplication checks authoritative.
5. When a timeout queues a lane, write the deadline to the existing `repair_pr_observations.evidence_json` in the admission transaction and attach it to the queued CI trigger in Activity. Do not record a queued timeout for a disabled, exhausted, deduplicated, or stale admission. Leave prior decisions and evidence readable. If a poll cannot finish within its pass budget, a later authorized poll uses a fresh snapshot and the original settle deadline.

Both draft views use the typed `repair_ci_settling` entry from the same open step, only when its `headSha` matches the candidate and current failed draft observation. Do not infer a wait from `ci.repair: 'not_requested'`, the previous step, or the deadline alone. The renderer replaces the `not_requested` note and suppresses the coverage paragraph's batch advice only during the matching wait. Existing specific reasons and unavailable guidance retain precedence. No draft-review wire enum or checkpoint change is needed for this presentation.

#### Contract wording for owner approval

The following text is proposed for approval in this spec. Do not edit accepted concepts or frozen parent specs during authoring.

- **Code-host observation port** (`trackers` / `CodeHostCiObservation`): “A complete repair observation reports `repairPending` for the same effective selection used to select failures, before the evidence cap. It is true when any selected result is pending or when a selected, explicitly expected draft check has not reported. Omission means unknown to CI lane admission. `requiredPending` retains its existing branch-rule meaning.”
- **Steps API** (`GET /v1/runs/:id/steps`, `systemActivity`): “An open review occurrence may include one `repair_ci_settling` entry with `key`, UTC `timestamp`, `headSha`, and UTC `deadlineAt`. A queued `repair_trigger` for `ci_failure` may include `ciSettleTimeout: { deadlineAt, checksStillPending: true }` when the admission observation still reported pending checks at or after the deadline. Omit this field from other triggers. No route, authorization, or SSE event type changes.”
- **Run detail** (`run-detail`): “Activity shows a current CI repair wait on the open review occurrence and keeps a timeout note on the queued CI repair trigger if checks were still pending at admission. Draft CI evidence shows the current repair wait instead of suggesting batch reconciliation can queue repair while the window is still open. This does not change the CI result or approval requirements.”

#### Observability, safety, and limits

Use the existing Activity invalidation hint when visible wait state changes. Repeat polls with unchanged waiting state do not add Activity rows or send another wait-state hint. API readers see the same state after reload. Use only the safe head, timestamps, and existing redacted failure summaries in Activity. Keep job excerpts in lane evidence, not in Activity or logs. Reuse tenant checks and existing host credentials; the wait grants no new authority. No new alerting or metrics are needed.

Appending failures to a queued lane was rejected: it requires changing a durable repair snapshot while a worker may be claiming it, and still cannot guarantee that a late failure joins before editing. A host-time-only deadline was rejected because latest-effective rerun results can replace the timestamp used as the anchor. Waiting can delay a lone failure, and a late or unreported job can still miss the lane. The fixed deadline and timeout note bound and explain those tradeoffs. Unreadable CI remains an observation problem, not permission to repair from stale evidence.

## Task list

- [ ] **Story: Determine when the repair check selection has finished**
  - [ ] **Task: Report repair-scoped pending state**
    - **Description**: Compute pending from the same validated, effective check selection as failures, and carry the optional boolean to both reconciliation paths without changing `requiredPending`.
    - **Acceptance criteria**:
      - [ ] Scripted adapter tests cover required and optional checks, no required checks, exact-name filters, pending legacy statuses, and a valid empty rollup.
      - [ ] Draft tests cover a selected missing name, an excluded missing or pending name, and a failed shard with another shard pending under the same name.
      - [ ] Superseded results do not count, pending beyond the 20-failure cap still counts, and unreadable or partial data cannot report settled.
    - **Dependencies**: None
- [ ] **Story: Admit one repair from the latest usable observation**
  - [ ] **Task: Persist and apply the settle window**
    - **Description**: Add the shared checkpoint-backed decision and use it before diagnostics in published and draft reconciliation. Keep existing locks, generation checks, pass deadlines, and transactional guards. Use a fake clock and fake code host for admission scenarios.
    - **Acceptance criteria**:
      - [ ] A fast failure plus another pending check admits nothing and downloads no logs. After the later failure, exactly one lane contains both failure IDs and both available diagnostics. Repeat polls do not add a decision, lane, or charge.
      - [ ] Prove the same wait without branch-required checks and on the draft path. A selected draft name that never reports and a published check that never finishes each release the wait at the exact deadline with current failures; one millisecond before it they do not.
      - [ ] Recreate the service over the same persisted records partway through a wait and assert the original deadline. Filter changes do not extend it; a new owned head does not inherit it. A newer observation fences an older one even if its diagnostics finish later.
      - [ ] Start a wait on a draft, let its checks pass, and promote the same PR and SHA through the existing approval path without a CI decision. After the original deadline, a fresh published observation with an eligible failure and a pending check outside the draft selection queues immediately with a timeout note and only published-observation evidence.
      - [ ] After expiry on an undecided head, a rerun that supersedes the old failure with pending results queues nothing. When a rerun check fails while another remains pending, admit immediately with the original deadline, a timeout note, and only the current failure and diagnostic; do not include the superseded failure.
      - [ ] Failed reads before and after expiry never admit from stale evidence. The next complete observation uses current results. Disabled, spent, and already-decided CI keys keep their existing outcomes.
      - [ ] A confirmed published conflict is processed while checks are pending; read-only refresh, draft approval, terminal handling, and draft custody rules remain unchanged.
    - **Dependencies**: Task: Report repair-scoped pending state
- [ ] **Story: Explain the wait and preserve the reason for timeout**
  - [ ] **Task: Project settle state in Activity and draft CI evidence**
    - **Description**: Expose one live waiting entry, replace draft repair guidance in both views during the wait, and persist and render the timeout note on the queued CI trigger. Use the existing Activity refresh path and update the agent code map for affected modules.
    - **Acceptance criteria**:
      - [ ] After reload, the open gate shows one waiting entry with the same head and deadline. An unavailable observation, cleared failure, replaced head, or closed gate does not show a stale waiting entry.
      - [ ] In both draft views, a same-head `not_requested` review with a matching wait shows the deadline and failed CI result, but neither source of batch-reconciliation advice, including when periodic watching is off. A mismatched or invalidated wait does not override existing applicable guidance. After timed-out admission, the closed draft view shows historical evidence without live advice, and the queued trigger shows the timeout note.
      - [ ] A queued timeout survives reload with the known failed checks, deadline, and explicit pending marker. Settled admissions, conflicts, non-admissions, and older rows do not show the note.
      - [ ] API and rendering tests assert the additive shapes and copy and verify that private checkpoint metadata and job excerpts are not exposed through Activity.
    - **Dependencies**: Task: Persist and apply the settle window
