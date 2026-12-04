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
- A failed edit records its safe reason independently of any workspace hold. If the writer
  drained and the current claim still owns the exact candidate, the host aborts its retained
  merge or restores only affected tracked and new non-ignored paths under its Git lease.
  A verified clean candidate permits another attempt under the same lane cap and CI slot.
  Earlier host commits, ignored files, and scratch are preserved; ambiguous custody or cleanup
  stays held for inspection.
- Explicit admission drives the whole lane even when ordinary auto-dispatch is disabled.
  Continuations keep this behavior via the durable repair marker when the dispatch reservation
  hands off to the next occurrence. Unmarked successors still follow the ordinary dispatch mode.
- Repair uses the resolved repair-role profile but does not adopt live build conversation custody.
  It uses fresh session IDs in result filenames so a provider retry cannot reuse a prior file.
  The composed Codex wire test in `integration.spec.ts` proves separate role results and sessions,
  an exact verification receipt, and one new confirmed review gate on the same PR.
