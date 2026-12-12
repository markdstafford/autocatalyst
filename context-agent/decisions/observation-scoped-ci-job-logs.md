---
date: 2026-12-12
status: accepted
superseded_by: null
---
# Observation-scoped CI job logs
**Decision:** Return an optional log reader on the exact-head observation, then persist only its validated, sanitized diagnostics with the admitted repair lane.

**Rationale:**
- The reader uses the same binding and credential without resolving either again or exposing them to a repair role.
- Admission stays authoritative after provider I/O; both repair roles read the resulting snapshot without a refetch.

**Constraints:** No provider I/O under the run mutation lock, no additional repair charge, and no log content in public Activity or the observation decision.

**Rejected:** A second lookup by check name — it can resolve another head, shard, or rerun.
