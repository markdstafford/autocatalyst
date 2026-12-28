# Continuous integration

`.github/workflows/ci.yml` runs `CI` for pull requests targeting `main` and pushes to `main`.
Three independent `ubuntu-latest` work jobs check out the event revision, with checkout credentials
not persisted, Node 22, pnpm from `packageManager`, a pnpm store cache, a neutral git identity, and
`pnpm install --frozen-lockfile` (including the approved native `better-sqlite3` build).
There is no cross-job transfer of outputs or task caches. The workflow grants only
`contents: read`, pins action SHAs, cancels superseded runs on the same ref, and times each
work job out after 20 minutes. Local validation is unchanged: `pnpm validate`. Keep the
existing fork pool (1–2 workers, 2048 MiB each) and default live-suite skips.

Use top-level `import type` declarations for workspace-library types. Nx can mistake an inline
`import('…').Type` annotation for lazy loading, then reject static imports of that library
elsewhere in the project. The boundary diagnostic names the file that introduced the lazy edge.

## Hosted job and build inventory (#266)

| Work job | Nx `test` projects | Other work |
| --- | --- | --- |
| `control-plane-tests` (Control-plane tests) | `control-plane` | Build `control-plane:build` first so a failed build does not reach the test step. Nx still follows the test target's declared `build` dependency and can reuse its result within the job. |
| `web-tests` (Web tests) | `web` | No prebuild. Vite aliases SDK/API contract to source. The gallery production-build test uses its own temp output. `web:e2e` is not part of this gate. |
| `package-checks` (Build, lint, and package tests) | `anthropic-direct-adapter`, `api-contract`, `claude-agent-adapter`, `codex-agent-adapter`, `core`, `execution`, `github-code-host-adapter`, `github-issue-tracker-adapter`, `openai-agent-adapter`, `openai-direct-adapter`, `persistence`, `sdk` | Graph parity after install; `pnpm build` (including `apps/web/dist`); upstream/dist Micromanager fidelity; `pnpm lint`; tests (including execution's sync-script Node tests); `pnpm test:boundaries`. |

`tools/ci/test-assignments.json` supplies all three exact Nx selectors and the parity checker.
`node tools/ci/check-test-parity.mjs` queries the resolved graph via
`nx show projects --with-target test --json`; a graph error, missing, unknown, or duplicate
selection fails before the package build. The normal inventory is **1 + 1 + 12 = 14**.

The control-plane subprocess fixture calls `apps/control-plane/dist/src/main.js` and
`dist/src/fake/seed-fake.js`. Its compiled imports use built exports from the 12 packages above.
API contract, core, persistence and SDK export from `dist/index.{js,d.ts}`; the other packages
export from `dist/src/index.{js,d.ts}`. Nx orders the `^build` closure (including the declarations
needed by core and SDK). `execution:build` also runs `execution:verify-skills` and copies
`dist/src/skills/assets`. That does not replace the package job's upstream/dist check.

In a sandbox checkout that reuses an installed dependency tree, mirror the package-local links,
not just the root links. `openai-agent-adapter` needs the locked Zod 4 while the workspace root
uses Zod 3. Linking the adapter to the root Zod can exhaust the TypeScript build heap; restoring
its package-local link lets `control-plane:build` finish without a tracked dependency change.

The required job ID remains `validate` (displayed as **Validate**). It runs only the
fail-closed verdict, with three direct dependencies and a two-minute timeout. The job and the
`verdict` step use `!cancelled()`, so workflow cancellation can stop either without hiding
failed or skipped dependency results when the workflow is still live. The report fails unless
all three results are exactly `success`. The final step explicitly fails on
`always() && steps.verdict.outcome != 'success'`; it is not a cancellation detector. Keep
status functions in `if`, not step `env`. The aggregate neither reads nor forwards work-job
evidence.

## Finding failure evidence

Look in the failing work job's **Test** step for the named targets, status and bounded replay.
`run-tests.mjs` invokes pnpm/Nx with `stream-without-prefixes` and TUI disabled. Each output
stream goes directly to its own regular file; on failure they are joined, intact, as labeled
stdout and stderr sections of one transcript (not a cross-stream chronology). Do not replace
this with a pipe or `tee`: Nx 21.1.2 can exit with pending writes on a pipe. Its prefix formatter
can also insert a break within a marker, and merging the descriptors at the producer can
split a line with a write from the other stream. Replay neutralizes terminal controls and
Actions commands and reserves space within 16 KiB for the final recognized assertion/error.

A failed invocation preserves its exit status. The **Check failure evidence** step requires
both nonempty files before upload. **Upload failure evidence** attaches only `transcript.log`
and `manifest.json` for seven days as `ci-test-<job-key>-<run-id>-<attempt>`. The manifest
includes the display name, target selection, event head and actual checkout SHA (on a PR the
checkout may be a merge commit). Look up the Actions job by name in that exact attempt and
record its numeric job ID or URL; the workflow does not need an extra API grant. Check the
upload step before assuming the artifact exists. A build/setup failure does not schedule test
evidence, and cancellation/runner loss can interrupt either capture or upload. No artifact is
fed into product repair by this change.

The control-plane `production reviewed Codex reuse` fixture polls for the second PR review gate
for up to 30 seconds after reconciliation. This wait covers asynchronous repair and republishing;
the 60-second test budget leaves time for setup and the remaining assertions on loaded CI workers.

## #266 qualification and measurement

**Local baseline and drift check.** The locally available `origin/main` is
`34567c9a632066bebc9b1f5e4c4c3bdef71cc915`. Its test, build and lint plans and all three
partition test plans were resolved with pnpm 10.12.1, installed Nx 21.1.2 and the matching
lockfile on macOS/arm64 (Node 24.22.3). The frozen offline install could not obtain a missing
tarball, so the run reused the installed dependency tree from an equivalent lockfile in a
scratch export. The old and split test plans have the same 14 exact `test` tasks, with no
duplicate test prerequisite, and the build/lint plans add no test task. The control-plane plan
has 13 build tasks and `execution:verify-skills`; web has no prerequisite. The current branch
also passes resolved parity. Adding a temporary real Nx `ci-parity-fixture:test` in the
scratch tree produced 15 resolved targets and failed parity as missing, then the fixture was
removed. A web run with no app or package `dist` passed 104 files / 1,412 tests on the scratch
export. The control-plane build produced both subprocess entry points on the implementation tree.
Full build (including web), lint, and all three boundary checks passed. The upstream/dist
fidelity command could not resolve `github.com`; its upstream comparison remains unverified.

**Local evidence and verdict exercises.** After installing workspace dependencies,
`node --test tools/ci/ci.test.mjs` passed ten tests. The verdict checks parse the actual YAML,
verify both cancellation conditions and the final outcome guard, and exercise the failure
step and the report for success, failure, skip, canceled dependencies, and missing or
unexpected results. The check for both cancellation conditions rejected the old job-level
`always()`; the status-function check previously caught the invalid `env` placement.
The suite also exercised nonzero status preservation, missing/empty evidence, and inert
bounded replay. A scratch
run of each pinned Nx production selector with a temporary neutral Vitest assertion
confirmed all 4,096 numbered markers in order, the separate stderr marker, exit 1, and
the final assertion in its transcript and ordinary replay. The three full test transcripts
were 296,309 bytes (control plane), 284,679 bytes (web), and 433,412 bytes (packages);
all replays were under 16 KiB. The three fixture-bearing projects in the scratch export
temporarily selected only that fixture; the package invocation still selected all 12
projects. A subsequent unmodified web run through the capture wrapper reported 104 files /
1,412 passing tests in its replay and produced no failure manifest. These are local producer
checks, not hosted coverage or artifact verification.

**Hosted cancellation probes (#268).** The repair feedback records these disposable runs:

- [49164405356](https://github.com/markdstafford/autocatalyst/actions/runs/49164405356):
  canceling during the verdict left **Validate** successful with the old job-level `always()`;
  the final `cancelled()` guard did not run.
- [49203716579](https://github.com/markdstafford/autocatalyst/actions/runs/49203716579):
  canceling before fan-in yielded a canceled **Validate** check run from the required
  GitHub Actions app (`15368`).
- [49203716064](https://github.com/markdstafford/autocatalyst/actions/runs/49203716064):
  canceling during the verdict yielded a canceled **Validate** check run from the same app.

The last two probes used the job and step conditions and outcome guard above, with timing
delays only in the disposable workflows. They do not qualify the repaired candidate itself.

**Remaining GitHub qualification.** Check successful PR and main push runs for the full
inventory. On authorized disposable qualification runs, copy
`tools/ci/fixtures/ci-transcript.spec.ts` into one selected project's `src/` at a time
(control plane, web, and one package such as API contract); never keep it in the active target
paths. Expect all 4,096 numbered markers, the stderr marker, and the unique assertion in the
transcript; the assertion must also appear in the normal failing job log. Check exact
job record/attempt and both SHAs, test and verdict failures, and evidence errors for missing
transcript or failed upload. Use a temporary unassigned target to confirm hosted parity blocks
Validate. Test manual cancellation before fan-in and around verdict, job failure/skip/cancel
with a live aggregate, and supersession on the same ref. Confirm an unfinished canceled
attempt cannot satisfy the required check. Fixtures cannot establish GitHub's behavior here.

**Hosted timing and rollout (pending).** The cancellation probes do not provide matched runner
samples or artifact qualification. The previous 9m 34s (PR #265) and 8m 55s (main) successful
runs are historical context, not matched comparisons.
Use at least two successful before/after pairs on equivalent trees and lockfiles, same event
and runner class. Record links/attempts, image, cache state, head/checkout, queue time,
checkout/setup/install, test phases and exact target counts. Record actual target timestamps
only when available. Compare creation-to-completion wall time and the sum of job durations
(excluding queue, including Validate), not per-target durations. Report the measured critical
path and comparison to 5–6 minutes. Do not claim a measured speedup or ship on these local
results alone: return a non-improvement or required-check contract change to spec review and
get explicit review for substantial added runner spend.

## #243 CI repair job diagnostics verification (2026-12-12)

Review clone (macOS/arm64, Node 24.22.3; `TMPDIR` pointed at the run's writable scratch):

| Directory | Command | Outcome |
| --- | --- | --- |
| `packages/github-code-host-adapter` | `pnpm exec vitest run src/github-required-checks.spec.ts src/github-code-host.spec.ts` | 52 passed. Exact IDs, attempt and page bounds, mixed availability, timeout, and UTF-8 limits. |
| `packages/github-issue-tracker-adapter` | `pnpm exec vitest run src/gh-exec.spec.ts` | 8 passed. Default behavior, opt-in GraphQL validation errors, download denial and overflow. |
| `packages/core` | `pnpm exec vitest run src/pr-lifecycle.spec.ts src/convergence-engine.spec.ts` | 98 passed. Pass allowance, one-second reserve, invalid records, and unrelated paths. |
| `apps/control-plane` | `pnpm exec vitest run src/repair-prompt.spec.ts src/publication-git.spec.ts` | 50 passed. Quoted block, restart from SQLite, metadata-only/disabled/exhausted admissions. |
| `apps/control-plane` | `pnpm exec vitest run src/integration.spec.ts -t 'recovers from a refused preflight'` | 4 passed, 51 filtered. The build/kill=false case drives real repair dispatch through both role prompts after checking the first durable write and a stored-head race. |
| Root | `pnpm test:boundaries` | Passed all three assertions. |
| Root | `NX_DAEMON=false NX_ISOLATE_PLUGINS=false pnpm nx run-many -t build -p github-code-host-adapter github-issue-tracker-adapter core persistence control-plane` | Passed for all five packages and their dependencies. |

`NX_DAEMON=false pnpm validate` stalled on Nx startup. With local links to installed dependencies,
pnpm's module metadata available, and `NX_DAEMON=false NX_ISOLATE_PLUGINS=false pnpm validate`,
build and lint ran. Full validation exited 1: localhost listeners were denied (`listen EPERM`)
in execution/core/SDK/control-plane tests, the linked dependency tree lacked `parse5` for the
control-plane API docs suite, and two OpenAI skill/observability fixtures failed (one classified
provider failure and one `result_path_outside_scratch_root`). The focused commands above bypass
those failures, not the production repair seam. Against #251's touch points, the server change adds a
safe measurement sink; the existing repair renderer consumes the stored evidence. In the composed
fixture the conversation, routing, session, handoff and result-capture assertions are unchanged.

The adapter clock fixture advanced by 1.3 s per stage (3.9 s total, three calls, 6 s initial
window). The pass fixture proves a 12 s aggregate allowance and the last-second admission reserve.
These are policy tests, not measurements of GitHub. The approved spec's earlier #248 operator
probe was one sample (314,907 bytes; download 1.49 s; 2.42 s across three calls).

**Live/CI gaps:** No cold-path samples in this review clone: `gh auth status` could not resolve
`api.github.com` or verify a usable active credential. Representative job identity, Actions log
permission, redirect behavior and live retrieval/excerpt latency under the effective window
remain unverified. No CI `Validate` result was observed in this build round. CI intentionally
receives no live credentials, so its tests cannot close those live gaps.
