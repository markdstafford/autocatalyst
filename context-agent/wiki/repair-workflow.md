# Shared repair workflow

- `AUTOCATALYST_REPAIR_ATTEMPT_LIMIT`: positive decimal safe integer, default 2. A lane pins this
  value when admitted. A retry reserves its next attempt before dispatch; an interruption does
  not refund it. Change the setting by restarting the control plane; existing lanes keep their cap.
- `AUTOCATALYST_PR_CI_REPAIR_LIMIT`: nonnegative decimal safe integer, default 2. A qualifying
  undecided PR head spends one slot for the lifetime of that PR. Retries within that lane use no
  additional slots. Assigned legacy `pr_ci_repair_heads` ordinals count, including interrupted
  writes; a legacy decision without an ordinal does not. Changing the setting does not replay an
  existing decision or cancel a paid lane.
- Optional project `repairCheckNames` is a list of trimmed, case-sensitive exact names. Omission
  means all checks on create; on patch it preserves the filter. Patch null clears it. Requiredness
  does not decide whether a completed failure qualifies. A pending/neutral/skipped observation
  spends neither budget. PR eligibility still requires opt-in periodic or authorized batch
  reconciliation, an open exact gate, and the host-owned source head. Check now does not admit repair.
- **CI repair disabled / limit reached** leaves the original PR review open. A human can request
  changes there, using a separate lane without a CI lifetime charge. **Repair attempt limit
  exhausted** stops with a local, unpublished candidate. An authorized human's Resume never
  allocates another CI decision or in-lane retry: it verifies the preserved branch and final
  reviews before any existing PR update.
- Inspect a hold on the host before Resume: verify the old writer is gone, Git is idle, and the
  clean run branch descends from the recorded candidate. Do not fabricate a push receipt from
  the provider head. If a verified push was recorded but the provider still reports the old head,
  leave reconciliation running; it will confirm the new head without sending another push.
- An interrupted retained merge may need inspection of its source, merge parent, process lease
  and unmerged paths. Preserve completed run-owned commits and use the [verification custody
  procedure](project-verification.md#release-a-held-workspace) where applicable.
- A local conflict repair reopens the previously validated target object, even if the remote
  target has since advanced. Post-repair integration fetches the live ref and verification
  binds that result to the current lane attempt. Neither final review nor confirmation can
  substitute a verifier occurrence from an earlier attempt.
- Startup workspace and verification upgrades leave active lanes to repair recovery. Unclaimed
  steps can dispatch; a dead claimed writer without a verified push receipt must be inspected.
  The Git commit from one repair round is the next round’s candidate, even if verification or
  the runner fails later.
- A first-round non-human repair with no required feedback returns an empty dispositions array;
  well-formed unsolicited entries are discarded, never settled. Human batches and carried-forward
  findings still require valid dispositions.
- A repair role gets at most two guarded relaunches per round. Invalid/missing results,
  invalid required dispositions, and classified transient provider failures share that budget.
  The unit of work returns typed failures for shared repair instead of relaunching on its own.
  Each launch has a fresh session/result identity; only a valid verdict creates findings.
  Claude's repair path can preserve a proxy's independently observed transient HTTP status
  alongside a missing or invalid result. A missing result alone never implies an HTTP status.
- A reviewer relaunch keeps the exact SHA and diff and never cleans a dirty checkout. An
  implementer relaunch starts from the last host-owned baseline. For a retained conflict, the
  host holds the existing lease, checks the index and path scope, aborts, and recreates the
  same conflict before retrying. An undrained runner, changed claim or unproved cleanup cannot
  authorize another launch. Preserve ignored files, scratch and earlier host commits.
- Host commit provenance is written to the claimed edit occurrence before review. On drained
  session exhaustion or final code-round exhaustion with a new eligible commit, that occurrence
  pins a last check. The existing after/verify slots carry it on the same ordinal and compare
  live bindings without integrating a replacement SHA. Only a fresh exact passing receipt
  permits the special continuation; a prior exact failure is not rerun or recharged.
- An exact pass may return a local verification-failure lane to its pinned step or a CI lane
  to PR final review without a repair verdict. A known blocker, conflict review or required
  human disposition still stops with repair_review_required. Resume must re-enter repair for
  these obligations. Human reapproval, verification/publication attestation and confirmation
  still apply. A genuine failed check can spend the next code attempt; an undeclared check
  remains skipped and preserves the original stop cause. Session-only exhaustion uses
  repair_session_retries_exhausted, not repair_exhausted.
- Explicit admission drives the whole lane even when ordinary auto-dispatch is disabled.
  Continuations keep this behavior via the durable repair marker when the dispatch reservation
  hands off to the next occurrence. Unmarked successors still follow the ordinary dispatch mode.
- Repair uses the resolved repair-role profile but does not adopt live build conversation custody.
  It uses fresh session IDs in result filenames so a provider retry cannot reuse a prior file.
  The composed Codex wire test in `integration.spec.ts` proves separate role results and sessions,
  an exact verification receipt, and one new confirmed review gate on the same PR.

## Local repair prompt evidence (#246)

- Both roles receive the latest successful normal build's stored summary and the approved
  file-canonical spec's criteria from the edit baseline commit, each in its own 16 KiB block.
  A missing, draft, superseded or unreadable source does not authorize a scope change.
- Core validates the closed same-run verification occurrence, declaration digest, binding and
  failed phase before reading the recorded scratch key. Original and latest failures deduplicate
  by occurrence/command/phase. The control plane reuses native log containment and redaction,
  then quotes retained output under a separate 64 KiB limit. A missing file falls back to
  recorded phase evidence; oversized logs prioritize the latest failure with diagnostic space for
  the original. Nothing reads GitHub to replace a local log.

## Failed GitHub Actions job evidence

- Reconciliation enriches a production `ci_failure` observation only after seeing the open
  gate and the exact published head, and does it outside the run mutation lock. GitHub check-run
  and workflow-run database IDs come from the selected exact-commit checks. The observer's
  optional read closes over the bound project credential. No name search or check-run REST
  request: match the check-run ID in a complete attempt-specific listing and download via the
  distinct Actions job ID. Search at most five attempts and two 100-job pages per attempt.
- The optional candidate window is the earliest of six seconds, the unused part of the pass's
  12-second enrichment allowance, and one second before the existing 30-second deadline.
  Each call uses the time remaining; cached metadata and job listings live only in that observation.
  Logs are captured one at a time with the shared 1 MiB bound. Only the job-log request opts into
  captured ANSI; the extractor strips controls and redacts before it selects any text.
- Admission can still lose the gate or stored-head race, be disabled, exhaust the budget, or be
  deduplicated. Persist only an admitted lane's sanitized diagnostics (2 KiB per check and 8 KiB
  per lane) in `repair_lanes.evidence_json`. Keep `repair_pr_observations` and Activity metadata-only.
  Both roles get the stored snapshot as quoted untrusted data (24 KiB block including escaping).
  Restart, retries, and later rounds do not fetch logs again; pre-diagnostics lane JSON is valid.
  Missing Actions read access is an ordinary unavailable note, not a reason to grant permissions.

## Local validation

- Use package-local pnpm exec vitest run for the repair, result-boundary, retained-log and
  custody fixtures in the code map. Set TMPDIR to the run's writable scratch in the managed
  build workspace so Git and SQLite fixtures can create temporary directories.
- The aggregate NX_DAEMON=false NX_ISOLATE_PLUGINS=false timeout 150s pnpm validate attempt
  did not establish a full CI pass here. The sandbox denied loopback listeners (EPERM) in the
  execution proxy, core SSE routes and SDK HTTP fixtures; two OpenAI skill/result fixtures
  also failed, and the aggregate command hit its time bound. Run the full Validate gate in
  the review clone or CI with its normal filesystem and loopback permissions.

## Operator recovery after no change or a safe timeout (#284)

- Each shared repair edit records the completed-check basis that its brief used. The verifier
  compares the integrated tree to that basis, not to the lane's original trigger. A legacy
  worker or a nonconverged last-candidate check does not use this shortcut.
- `repairRecovery` on the waiting occurrence owns the exact candidate, the continuation and
  separately retained failure. `repairRecheck` carries the consumed choice through integration
  and verification. Neither Verify nor CI observation debits an attempt; guidance does, once.
- CI Verify reads the target live. An unchanged published candidate can enter a provider-only
  wait; a moved target uses the local integrate / verify / review / publish path. Pending CI and
  ordinary review gates share PR/head rerun history. Terminal PR observations fence the current
  wait, including when repair admission is disabled.
- A tree-equal commit at a different SHA still needs a host recheck. If it times out without
  changing the candidate or bindings, the new decision carries the earlier CI binding, failed
  checks, diagnostics, and rerun status. The timeout stays the latest evidence and the next
  Verify still uses the host.
- Query the scoped steps/log endpoints for evidence; private checkpoints and rerun claims are
  not browser data. Use the shared repair scenarios in `publication-git.spec.ts` and the
  `ci-repair-rerun.spec.ts` journal tests for deterministic checks.
