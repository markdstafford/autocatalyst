---
date: 2026-12-04
status: accepted
superseded_by: null
---
# Repair lane transactions

**Decision:** Persist lane admission and step transitions in one immediate SQLite transaction; claim each occurrence before its host or runner operation.
**Rationale:**
- Observations can race replies, and occurrence names alone cannot distinguish stale work from a later visit.
- CI lifetime slots and lane attempts protect different boundaries; retries must not consume a second lifetime slot.
- A verified push receipt can continue confirmation without relaunching any writer.
**Constraints:** Preserve legacy charged ordinals, keep Git and provider I/O outside admission transactions, and hold ambiguous interrupted work.
**Rejected:** Retargeting an ordinary build to simulate repair — it would inherit unrelated planning, feedback and approval behavior.
