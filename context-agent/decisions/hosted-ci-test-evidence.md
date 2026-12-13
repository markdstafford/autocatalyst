---
date: 2026-12-13
status: accepted
superseded_by: null
---
# Hosted CI test evidence

**Decision:** Give each pinned pnpm/Nx invocation separate regular-file stdout and stderr descriptors with prefix-free streaming; replay after exit and join the verbatim streams for failure upload only.

**Rationale:**
- Nx 21.1.2 can explicitly exit before stdout drains on a pipe.
- Nx prefixes and cross-stream writes can split a line mid-marker; explicit stream sections avoid both during capture.
- File capture separates complete evidence from the byte-capped, inert Actions log.
- A separate status-gated upload can fail visibly without masking the test status.

**Constraints:** No additional dependencies or GitHub permissions; unchanged Nx test executors, selectors tracked in one assignment, and isolated runners. Hosted end-to-end qualification is required before rollout.

**Rejected:** `tee` after Nx — cannot recover writes that never reached its pipe.
