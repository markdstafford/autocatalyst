---
created: 2026-12-13
last_updated: 2026-12-13
status: complete
issue: 266
specced_by: autocatalyst
---
# Enhancement: Shorten Validate with parallel hosted CI

## Parent feature

[PR integration and CI repair](feature-pr-integration-and-ci-repair.md) uses GitHub check results to distinguish a verified failure on the published PR head from pending or stale results. This enhancement changes how repository CI produces the required `Validate` result, not how Autocatalyst consumes it. The current workflow is `.github/workflows/ci.yml`.

## What

Give contributors a faster `Validate` result on pull requests targeting `main` and pushes to `main` without reducing coverage. Keep one required check that passes only when all validation work succeeds. Show useful test output in the normal Actions job log and make the complete output of a failed test command downloadable, with enough information to identify the exact job and revision.

## Why

The successful [#265 run](https://github.com/markdstafford/autocatalyst/actions/runs/49153252773/job/151204758983) took 9m 34s, including 6m 44s for Test. The preceding successful [main run](https://github.com/markdstafford/autocatalyst/actions/runs/49082246857/job/150979655952) took 8m 55s, including 7m 05s for Test. On #265, `web:test` took 2m 27s and `control-plane:test` finished about 3m 16s after web. Running these workloads independently can shorten the wait without dropping tests, but can also increase runner time because the original job counted overlapping tests within a single runner's duration.

The [first #265 run](https://github.com/markdstafford/autocatalyst/actions/runs/49151026491/job/151197693334), on head `d59a463692dfaba19e78524b70e7d24a1c4d41fa`, also showed a diagnostic gap: the hosted log ended mid-record at roughly 64 KiB of buffered Nx output. A neutral reproduction with Nx 21.1.2 lost the final assertion when the formatter exited with stdout still buffered on a pipe. Draining stdout or saving the assertion independently preserved the diagnostic; a downstream `tee` cannot recover bytes that never reached it.

## User stories

- A contributor can get one required verdict sooner without having to combine individual job results.
- A maintainer can see the failure in the job log, download the complete transcript, and match it to the exact job, attempt, and head.
- A maintainer can compare the shorter wait with the total runner time it costs, without mistaking an omitted suite for a speedup.

## Design changes

*(Delta to the existing GitHub Actions and PR check surfaces; no Autocatalyst UI changes.)*

The PR still shows one required check named `Validate`. The Actions run shows three work jobs: **Control-plane tests**, **Web tests**, and **Build, lint, and package tests**. `Validate` reports each job's conclusion. Each work job reports test results in its ordinary log. If a test command fails, the maintainer can also download the matching transcript from the run's artifacts. The job displays an error if it cannot save or upload that evidence.

A superseded or manually canceled run appears as **Canceled** in Actions. If cancellation occurs before a verdict, any completed `Validate` check for that canceled attempt must report failure or cancellation, not skipped, neutral, or successful. If GitHub stops the run before publishing a verdict, the missing check must leave the requirement unsatisfied. Cancellation does not rewrite an already completed verdict. A superseding run derives its verdict from its own work jobs, not from the superseded attempt.

## Technical changes

### Affected files

- `.github/workflows/ci.yml` — split the hosted work, wire the required verdict, and upload diagnostics on test failure.
- `tools/ci/` — add a shared target assignment, graph parity check, dependency-free capture helper, and neutral qualification fixtures as needed. Do not add an Nx test target for this tooling.
- `context-agent/wiki/ci.md` and `context-agent/wiki/code-map.md` — record the job and build inventory, evidence lookup, qualification results, and timings.

### Changes

#### Scope and baseline

Follow [ADR-002](../adrs/adr-002-monorepo-tooling.md). This change is repository CI only. Do not change product repair behavior, declared project verification, local validation commands, branch protection, event coverage, or the approved build slot. Do not use `nx affected`, test sharding, self-hosted runners, unreviewed dependencies, or different Vitest worker settings. Splitting slow control-plane fixtures, evaluating sharding, and auditing shared inputs such as `vitest.shared.ts` and CI-only scripts for a later affected-only strategy are follow-ups. Keep the full suite on `main`.

The inventory below comes from the locally available `origin/main` (`34567c9a632066bebc9b1f5e4c4c3bdef71cc915`), using the tracked project definitions, workspace manifests, build settings, and test consumers. Before changing CI, verify the inventory against the current `main` Nx project and task graphs with dependencies installed. Report drift for review rather than silently dropping, adding, or reassigning coverage in this change.

#### Hosted partition and build inputs

| Job ID | Named Nx test targets | Build inputs and other checks |
| --- | --- | --- |
| `control-plane-tests` | `control-plane:test` | Its declared `build` dependency produces `apps/control-plane/dist`, including `src/main.js` and `src/fake/seed-fake.js` used by the subprocess fixture. Follow `^build` for the package closure below. |
| `web-tests` | `web:test` | No separate build prerequisite was found for this target. Vite resolves SDK and API contract to source, and the gallery production-build test builds into its own temp directory. Prove on a clean runner that `web:test` passes without a prebuilt `apps/web/dist` or package outputs. `web:e2e` has different build prerequisites and is not part of the existing gate. |
| `package-checks` | `anthropic-direct-adapter:test`, `api-contract:test`, `claude-agent-adapter:test`, `codex-agent-adapter:test`, `core:test`, `execution:test`, `github-code-host-adapter:test`, `github-issue-tracker-adapter:test`, `openai-agent-adapter:test`, `openai-direct-adapter:test`, `persistence:test`, `sdk:test` | Keep `pnpm build` for the whole workspace, including `apps/web/dist`; then `node packages/execution/scripts/sync-micromanager.mjs --upstream --dist`, `pnpm lint`, the 12 package tests, and `pnpm test:boundaries` (execution, GitHub issue-read, and GitHub PR boundaries). `execution:test` includes the Node sync-script tests before Vitest. |

The control-plane manifest lists all 12 packages in the third row. Its compiled subprocess resolves their built package exports, unlike Vitest's source aliases. The build closure produces each package's `packages/<project>/dist`. Preserve API contract, core, and SDK root exports and declarations, the `dist/src` exports where declared, and execution's copied `dist/src/skills/assets`. Core's build consumes the API contract and execution declarations; SDK's build consumes the API contract declarations. `execution:build` includes `execution:verify-skills`; it does not replace the full job's separate upstream/dist fidelity check. Let Nx order builds. Do not transfer `dist`, `node_modules`, or Nx task caches between jobs.

Keep explicit selectors in one checked-in assignment that all three job invocations and the parity check read. On **every** covered PR and `main` push, run the parity check in `package-checks` after the frozen install and before the build or tests. Compare the assignments with the current resolved Nx project graph's `test` targets. Print counts and identify missing, unknown, and duplicated targets; fail `package-checks` and therefore `Validate` on any mismatch or graph-read error. Check the actual task plans during qualification to rule out a `test` task also being scheduled as a prerequisite in a second job. The initial complete-run counts must be **1 + 1 + 12 = 14** on both triggers. A future target added without an assignment must fail CI, not silently disappear from coverage.

Run the three work jobs independently on GitHub-hosted `ubuntu-latest` without cross-job fail-fast. An upstream prerequisite error or workflow cancellation may prevent work from starting, but cannot produce a passing verdict. Keep the existing test commands, include patterns, default live-test skips, and `vitest.shared.ts` fork pool (1–2 forks, 2048 MiB heap per worker).

Each work job checks out the same event revision with `persist-credentials: false`, uses the existing SHA-pinned checkout/pnpm/Node actions, Node 22 and the repository's pnpm version, retains the pnpm store cache, sets the same neutral git identity, and runs `pnpm install --frozen-lockfile`. Preserve the 20-minute work-job timeout. Keep workflow name `CI`, the `pull_request` and `push` filters for `main`, `contents: read`, and workflow concurrency `${{ github.workflow }}-${{ github.ref }}` with `cancel-in-progress: true`. Do not add `pull_request_target`, credentials, token grants, or branch-protection edits.

#### Required verdict

Keep job ID `validate` and display name `Validate`. Run it as a fourth, lightweight GitHub-hosted Ubuntu job with `timeout-minutes: 2` and no checkout, install, or artifact download. Declare the three work jobs as direct `needs`. Set `if: ${{ always() }}` on both the job and its verdict step so dependency outcomes and cancellation do not cause a conditional skip. Pass GitHub's `cancelled()` value and all three explicit `needs.<job-id>.result` values to the step. Print the named results and exit nonzero unless cancellation is explicitly false and every result is exactly `success`. Do not use `continue-on-error` or `!cancelled()` as a scheduling condition on either the aggregate or its verdict step.

| Situation | Required outcome |
| --- | --- |
| All three dependencies succeed on a live run | `Validate` succeeds. |
| Any dependency fails, is skipped, is canceled while the workflow remains live, or has a missing or unexpected result | `Validate` runs and fails. Other work jobs can finish and upload their evidence. |
| Whole workflow is canceled before a verdict | The workflow shows **Canceled**. If the verdict step runs with cancellation already in effect, it fails explicitly. If GitHub terminates the job, the check shows **Canceled**. No skipped, neutral, or successful verdict may satisfy the requirement; if no verdict is published, it remains unsatisfied. |

Verify the required check on GitHub, including a manual cancellation on the current PR head before fan-in, cancellation around the verdict, and supersession under the unchanged concurrency group. Keep `always()` limited to the verdict-only job, which has no setup or external calls to hold up cancellation. If GitHub can mark an unfinished canceled run as satisfying the check, or retaining the context requires a protection change, do not ship the design. Record the observed behavior and return the contract decision to spec review.

#### Failure evidence and privacy

Capture stdout and stderr at the producer boundary for the actual test invocation in each job. Start with explicit non-interactive Nx streaming output directed to a regular runner-local file, not to a downstream `tee` or directly to the Actions console. Wait for the producer to exit and capture to finish. Prove the pinned Nx and pnpm path preserves the full output. If an inner executor still drops bytes, capture at that boundary or drain its output before it exits, then repeat the same end-to-end proof.

After capture, write a bounded excerpt to the ordinary **work-job log** on both success and failure. Show the target and result summary; on failure include the final assertion or error and surrounding lines. Reserve room for the last assertion or error block before filling the excerpt with a tail, cap the excerpt at 16 KiB, and label any shortening. If no assertion block is recognized, show the failed command and captured tail. Normalize terminal controls and render test text as inert data so it cannot emit Actions workflow commands. The excerpt does not replace the unabridged failure artifact. The aggregate's own log reports upstream job outcomes, not their transcripts. Artifact ingestion and any further repair integration are follow-ups; do not infer that existing repair sees a work-job assertion just because it appears in that job's log.

Preserve the original test command's nonzero status as the test step outcome even if replay and upload succeed. Use a separate failure-path upload step keyed to that outcome, including in the package job. Do not mistake a setup or build failure for a test that ran. If the transcript is missing, empty on failure, or unwritable, emit a visible missing-evidence error. If upload fails or finds no file, fail the upload step visibly and leave the work job and `Validate` failed. Claim evidence is available only after upload succeeds. Whole-run cancellation or runner loss can interrupt capture or upload; do not promise an artifact in those cases.

Use a reviewed, full-SHA-pinned GitHub artifact action with **7-day retention** and missing files treated as errors. Upload only the full test transcript and a small identity manifest from a dedicated runner temp directory. Name the artifact by work-job key, workflow run ID, and run attempt. Record repository, event, job key and display name, run ID, attempt, target selection, command exit status, PR head SHA (or push SHA on `main`), and actual checkout SHA from `git rev-parse HEAD`. The PR checkout can be a merge commit; do not label it as the PR head. Match the job key/name against the Actions job record for the same run and attempt and record the numeric job ID or URL in qualification evidence. No new job API permission is needed. Do not substitute another job or attempt.

Use neutral fixtures without credentials or real user data. Do not dump environments, workspace contents, test databases, or other files to logs or artifacts. Leave product repair code, prompts, and permissions unchanged.

#### Qualification and measurement

- Verify successful PR and `main` push paths with all 14 exact test targets, the full build, lint, fidelity, and boundary checks. Verify that the control-plane subprocess runs from built output and web tests pass on a clean checkout without prebuilt outputs. Prove that adding a neutral `test` target without an assignment fails the in-workflow parity check and blocks `Validate`. Keep that temporary fixture out of normal CI.
- In authorized hosted qualification, inject a temporary neutral failure through each distinct production capture path, including the package multi-target path. Emit more than 64 KiB of known, numbered output before a unique final assertion. Check that the final assertion appears in the ordinary failing job log without downloading anything. Download the artifact and match the complete marker sequence and assertion, exact job record, run and attempt, event head, and checkout SHA. Verify that the actual test command exits nonzero and both the work job and `Validate` fail. Verify that a successful run still shows test output in its job log. Exercise a missing transcript and an upload failure; both must be visibly reported as missing evidence.
- Exercise failure, skip, and dependency cancellation with the aggregate still live, as well as missing and unexpected results. Use controlled verdict fixtures for states that cannot be isolated in a live run. Qualify whole-run cancellation and the required-check presentation on GitHub itself, not only with fixtures. Keep failure injection out of normal CI.
- Compare the old and new workflows on equivalent source trees and lockfiles, with only CI wiring different and neutral failure injection disabled. Use at least two successful matched pairs on the same event type and hosted runner class. Record runner image, cache state, event/head and checkout SHA, run links, and attempts. Separate cold and warm results or label unmatched conditions. Treat the historical durations as context, not matched samples.
- For each sample, record workflow wall time from creation to completion, queue and checkout/setup/install time where available, each job's start-to-completion duration including the aggregate, and exact target counts. Sum **job durations** excluding queue time, not target durations: the old Test step includes Nx overlap on a single runner, while overlapping work jobs each occupy their own runner. Record each job's test phase and the per-target start and finish times where available so the report can distinguish separated test overlap from repeated setup or builds. Do not infer a target's start time from its finish order. Mark unavailable fields rather than inventing them. Report matched before/after wall-time and summed-runner-time deltas, the observed critical path, and the actual result against the **5–6 minute** initial target. A miss does not justify weakening coverage or evidence requirements.

#### Alternatives and review decisions

Independent jobs repeat setup and the control-plane build closure to avoid serializing all three jobs behind a full build and artifact handoff. Keep independent starts for this change. A downstream `tee` alone cannot repair lost producer output. `nx affected` and sharding change the execution or coverage strategy and are out of scope.

**Sizing scenario, not a forecast:** The old workflow counted overlapping Nx targets once in the single job's elapsed time. The new total counts each work job in full, not just added setup and build time. For example, assume 5.5–6 minutes for the control-plane test plus 2 minutes of setup and build, roughly 3.5 minutes for web including setup and its observed 2m 27s test, 5–6 minutes for the full package job, and about 15 seconds for the aggregate. That would be roughly **16–18 runner minutes**, about **80–100% more** than a nine-minute single-job reference. The control-plane path alone would take about **7.5–8 minutes before the verdict and queue time**, so 5–6 minutes is not guaranteed. The control-plane and package durations in this scenario are assumptions, not measurements; the historical finish gap does not establish the control-plane duration, and the historical workflow times are not matched runner-time measurements.

**Decision for spec review:** Decide whether that plausible cost and latency trade-off warrants the planned hosted qualification. No production spend allowance is implied by this scenario. Keep any allowance provisional until matched results exist. Before shipping, record the measured wall-time benefit and summed runner-time increase and obtain an explicit spec-review decision for substantial added spend or any required-check contract change. If the matched runs do not show a latency reduction, return the design to review rather than presenting it as a speedup. The 5–6 minute benchmark remains a target, not a pass/fail gate. If the control plane still determines completion time, record that finding and leave fixture splitting and sharding to follow-up work.

## Task list

*(Planning only. Autocatalyst pauses at `spec.human_review`; this list does not authorize implementation.)*

- [ ] **Story: Preserve coverage with a shorter hosted gate**
  - [ ] **Task: Verify and enforce the target and build inventory**
    - **Description**: Verify the project and task graphs and the app build consumers. Use one explicit target assignment for job invocations and graph parity, and run parity in `package-checks` before build and tests on both triggers.
    - **Acceptance criteria**:
      - [ ] Evidence lists all 14 target names, their owning jobs, and the build prerequisites and outputs for both app test jobs.
      - [ ] Parity accepts the 1/1/12 partition and fails on a missing, duplicate, or unknown target or unreadable graph. An unassigned target added in qualification fails `package-checks` and `Validate`.
    - **Dependencies**: None
  - [ ] **Task: Wire hosted work jobs and the required verdict**
    - **Description**: Split CI into three independent hosted jobs, retain the full checks in the package job, and add the two-minute fail-closed `validate` job.
    - **Acceptance criteria**:
      - [ ] Both triggers use the same partition and retain setup, cache, frozen install, permissions, worker limits, and concurrency settings.
      - [ ] The verdict succeeds only for three successful dependencies without cancellation. Failure, skip, canceled dependency, and missing or unexpected results fail it.
      - [ ] GitHub qualification confirms one required `Validate`, a canceled workflow on manual cancellation or supersession, and no satisfying verdict from an unfinished canceled attempt.
    - **Dependencies**: Task: Verify and enforce the target and build inventory
- [ ] **Story: Recover complete evidence from a failed test**
  - [ ] **Task: Capture, report, and upload failed test output**
    - **Description**: Capture at the producer boundary in every work job, replay a safe bounded excerpt in the ordinary job log, preserve the test command's status, and upload the full failure transcript with its identity manifest.
    - **Acceptance criteria**:
      - [ ] A neutral hosted failure emits more than 64 KiB before its final assertion. The assertion appears in the ordinary failing job log and the artifact; the artifact includes the complete transcript and matches the exact job, attempt, and head.
      - [ ] Passing runs still report test output. The real failing command, work job, and `Validate` fail; capture or upload errors visibly report missing evidence. Artifacts expire after seven days and contain no secrets or real user data.
    - **Dependencies**: Task: Wire hosted work jobs and the required verdict
- [ ] **Story: Measure the latency and runner-time trade-off**
  - [ ] **Task: Qualify the workflow and record results**
    - **Description**: Compare equivalent-tree hosted runs, document qualification and gaps in the CI wiki, and record decisions required at spec review.
    - **Acceptance criteria**:
      - [ ] Evidence shows successful coverage for both triggers and reports comparable wall, queue/setup where available, per-job, and summed runner times with run links and exact target counts. It sums job durations so the old single-runner test overlap is not double-counted.
      - [ ] The report separates measured results from the sizing assumptions, identifies the observed critical path, and compares actual time with the 5–6 minute target without changing acceptance.
      - [ ] The measured trade-off is recorded; substantial added runner spend and any required-check contract change have an explicit spec-review decision before rollout.
    - **Dependencies**: Task: Wire hosted work jobs and the required verdict; Task: Capture, report, and upload failed test output
