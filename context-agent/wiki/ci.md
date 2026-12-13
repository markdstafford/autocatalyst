# Continuous integration

`.github/workflows/ci.yml` runs the `CI` workflow for pull requests targeting `main` and pushes to
`main`. Its single `Validate` job uses a fresh Ubuntu runner, Node.js 22, and the pnpm version from
`package.json` (`packageManager`). Node setup caches the pnpm store. Installation uses
`pnpm install --frozen-lockfile`, including the native `better-sqlite3` build allowed by
`pnpm.onlyBuiltDependencies`.

The job configures a git identity for temporary repository tests, then runs separate `Build`, `Lint`,
`Test`, and `Boundary checks` steps: `pnpm build`, `pnpm lint`, `pnpm test`, and
`pnpm test:boundaries`. Reproduce the complete gate locally with `pnpm validate` after installation.
The root validation script groups the Nx targets before running the same three boundary assertions.

Use top-level `import type` declarations for workspace-library types. Nx can mistake an inline
`import('…').Type` annotation for lazy loading, then reject static imports of that library
elsewhere in the project. The boundary diagnostic names the file that introduced the lazy edge.

Keep `vitest.shared.ts` limits intact: forks pool, at most two workers per project, and a 2048 MiB
heap per worker (PR #50). CI supplies no live-suite opt-ins or provider/GitHub credentials; live specs
skip by default. Checkout does not persist its read-only token in git configuration.

The control-plane `production reviewed Codex reuse` fixture polls for the second PR review gate
for up to 30 seconds after reconciliation. This wait covers asynchronous repair and republishing;
the 60-second test budget leaves time for setup and the remaining assertions on loaded CI workers.

The workflow grants only `contents: read`, pins actions to full commit SHAs with tag comments, cancels
superseded runs on the same ref, and limits the job to 20 minutes. The maintainer configures the
`Validate` check as required on `main` after its first PR run; workflow changes do not edit branch
protection. Do not switch to `pull_request_target` or add live credentials.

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
