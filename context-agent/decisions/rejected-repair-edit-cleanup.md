---
date: 2026-12-04
status: accepted
superseded_by: null
---
# Rejected repair edit cleanup

**Decision:** Retry a rejected edit only after the current repair claim proves the writer drained and restores a clean worktree at the exact last host-owned commit.
**Rationale:**
- The convergence failure is meaningful even when ambiguous Git custody independently forces a hold.
- A clean baseline with ignored-path evidence distinguishes disposable uncommitted changes from prior run work and local data.
**Constraints:** Use the integration lease and literal paths; never rewrite refs, discard accepted round commits, remove ignored files, or touch scratch. Close the failed attempt and reserve its retry with the existing lane transaction and CI lifetime slot.
**Rejected:** Resetting the whole checkout or relying on ancestry — either could discard work that the rejected round did not own.
