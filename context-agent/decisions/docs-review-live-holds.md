---
date: 2026-11-29
status: accepted
superseded_by: null
---
# Docs review holds
**Decision:** The existing active-proposal read returns a safe typed conflict for a pending apply or a recorded stale base that has not been restored.

**Rationale:**
- Activity is durable history, not a live lock; reconciliation can make the same review reference safe again.
- The host can verify its exact stored Git base on a read without accepting a new base or settling feedback.

**Constraints:** Reads remain tenant scoped, do not mutate custody, and do not make decisions authoritative; all unsafe writes still recheck under the run lock.

**Rejected:** Re-enable after any successful feedback read — it cannot prove custody. Permanently disable from Activity alone — it strands runs after repair.
