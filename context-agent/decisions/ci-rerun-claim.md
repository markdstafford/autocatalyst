---
date: 2026-12-24
status: accepted
superseded_by: null
---
# CI rerun claim
**Decision:** Persist an exact-head rerun claim on the open review occurrence before sending a failed-jobs request, and let the existing lane transaction decide the live budget after rerun resolution.
**Rationale:**
- Checkpoint CAS fences multiple reconcilers without putting host I/O under the run mutation lock.
- The rerun can clear a failure even with exhausted budget. A crash after the claim consumes only the rerun opportunity, not a lane or lifetime ordinal.
**Constraints:** The original settle deadline caps the start of the separate 30-minute window. The raw checkpoint and workflow/job references stay private; only the first redacted excerpts go to Activity.
- The approved host observation records carried-forward passes, but not their per-job attempt fields. Accept older rows in a complete GitHub attempt listing without using them as proof of execution in that attempt.
**Rejected:** Retry after an ambiguous result — GitHub has no atomic expected-attempt condition on the POST.
