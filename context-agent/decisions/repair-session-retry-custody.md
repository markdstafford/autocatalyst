---
date: 2026-12-12
status: accepted
superseded_by: null
---
# Repair session retry custody
**Decision:** Convergence counts repair-only relaunches while the lane claim owns cleanup, commit provenance, and exact last-check settlement.
**Rationale:**
- A transient or malformed session is not evidence that the code failed a check.
- Saving commit provenance before reviewer launch proves which object can be tested after the reviewer stops.
**Constraints:** Only replay drained, safe launches; keep the same round, lane and ordinal. Advance from a fresh exact receipt only when the trigger and known findings allow it.
**Rejected:** Stacking the unit-of-work retry loop with repair relaunches, or selecting a candidate from live HEAD after a failure.
