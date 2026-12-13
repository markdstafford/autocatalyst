---
date: 2026-12-12
status: accepted
superseded_by: null
---
# Early draft occurrence custody

**Decision:** Use a host-owned occurrence journal for early writes and candidate CI; keep confirmed draft custody separate from the published-head marker.

**Rationale:**
- Git, GitHub, and SQLite have different failure and observation boundaries.
- A new candidate or new gate cannot inherit an older observation or testing pass.
- A shared head decision prevents pre-approval reconciliation and post-publication reconciliation from double-charging repair.

**Constraints:** No provider writes from model output; Git leases and receipts precede provider mutations; compare occurrence and exact head in the durable transition. Publication still requires the existing finalizer, verification, and Docs guards.

**Rejected:** A second PR at publication — loses the exact draft's identity, CI history, and repair accounting.
