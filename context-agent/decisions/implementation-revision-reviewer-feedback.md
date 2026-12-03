---
date: 2026-12-03
status: accepted
superseded_by: null
---
# Implementation revision reviewer feedback
**Decision:** A human implementation-gate revision reopens earlier reviewer findings for verification, not automatic settlement.
**Rationale:**
- The closed gate's revision marker distinguishes a human revise from an operator jump. Before markers, a human reply finalized a testing pass in the transition transaction. Use that receipt only when it names the exact gate and guide revision on a contiguous path back to a converged build. Set-step never finalizes a pass; a legacy edge without a receipt remains ambiguous.
- The reviewer verifies each original ID on a clean committed HEAD. A fix requires the current implementer's concrete disposition; independent verification can establish that the concern no longer applies. A clean verdict or bare decline is not evidence.
- Persist the fully converged settlement receipt before the first feedback write. Recovery can replay it only against the same clean commit and with the original history still in scope.
**Constraints:** Scope rows to the run, tenant, implementation target and model origin. Exclude CI repair history. Use the dispatch guard and status CAS with a single system thread entry. Do not weaken approval or backfill a waiting gate.
**Rejected:** Bulk-close earlier model feedback on a satisfied verdict — the verdict does not say which historical concern the revision fixed.
