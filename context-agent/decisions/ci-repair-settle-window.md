---
date: 2026-12-23
status: accepted
superseded_by: null
---
# CI repair settle window

**Decision:** Persist one 30-minute service-clock anchor for an undecided PR head in review checkpoint JSON, and record timeout evidence only with a queued CI decision.

**Rationale:**
- A later gate can recover the original deadline even after a rerun clears the failure or the same draft head is promoted.
- Draft and published generations fence both the provider result and the later diagnostics. Neither operation holds the run mutation lock.

**Constraints:** Only authorized reconciliation can start a window. Require fresh repair-scoped pending metadata and failures. Keep the lane transaction authoritative and the raw checkpoint and logs out of client projections.

**Rejected:** A timer or job timestamp — neither proves there is current evidence or authority to queue.
