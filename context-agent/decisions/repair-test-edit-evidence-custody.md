---
date: 2026-12-13
status: accepted
superseded_by: null
---
# Repair test edit evidence custody

**Decision:** Capture v1 evidence outside the mutation lock from the live occurrence's durable host commit journal, then attach it only on guarded source close.
**Rationale:**
- Baseline refreshed at `34567c9` (#265): repair commit journaling still precedes reviewer launch; verification's VM lease/receipt path is independent of capture.
- Use raw NUL-delimited tree deltas for path/type selection and exact validated blob pairs for text. A literal tree pathspec can still include descendants after a file/directory swap.
- Retained merge provenance must agree with the owning integration record. Check both literal commit parents and suppress attribution on recognized conflict paths.
- The existing SQLite source close persists the wrapper atomically; /steps extracts the validated optional field. Keep the strict convergence result, reviewer diff, and event/prompt surfaces unchanged.
**Constraints:** Two seconds and one cumulative Git output allowance per occurrence; no replay after ownership loss, no executor or remote calls. v1 path/signal rules are immutable.
**Rejected:** Cumulative reviewer diff — mixed ranges, separate clipping and no completeness guarantee.
