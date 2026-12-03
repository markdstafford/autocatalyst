---
date: 2026-11-25
status: accepted
superseded_by: null
---
# PR publication and repair ownership
**Decision:** Keep initial publication attestation in step occurrences, and fence existing-PR repairs with SQLite occurrence/epoch comparisons and an expected-old-head Git push.
**Rationale:**
- A reviewed tree and a verified push receipt prove different things; neither a provider head nor publish intent establishes host provenance.
- Repairs can survive retries and restarts without replaying a claimed segment or reusing its original gate.
- A writer of unknown status holds only that run's workspace; terminal PR observations remain independent.
**Constraints:**
- Git, GitHub and SQLite cannot share a transaction. Save the verified Git push receipt before reading the PR again.
- The receipt keeps the same attempt publishing while the PR reports the old head or provides incomplete evidence. Startup and batch reconciliation can confirm it without replaying work or admitting another repair.
- Promote provenance and open one fresh gate in the same SQLite transaction, only after an exact PR observation and a recheck of the receipt, publishing claim and old marker. A verified terminal outcome takes precedence over head confirmation.
- For legacy re-finalization in `pr.open`, compare the prior marker at the gate commit. An unpromoted push receipt is reusable on Resume or target refresh only for the same PR and prior marker; an old publication's receipt cannot stand in for the new attested candidate.
- Present pinned review evidence as one attempt-local workspace. If the pin cannot be materialized, fail before launching the finalizer. A provider's working directory or sandbox mount must not point at the mutable worktree or the shared run scratch.
**Rejected:** Automatically relaunching a stale claim — it can compete with a previously started writer or resend a push.
