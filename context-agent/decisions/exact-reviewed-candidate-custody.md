---
date: 2026-12-13
status: accepted
superseded_by: null
---
# Exact reviewed candidate custody
**Decision:** Keep exact continuation in existing occurrence checkpoints and transitions. Select the retained object from causal predecessors, and compare the decision inputs in the same SQLite write as the continuation.
**Rationale:**
- The build-review proof, pause diagnostic, implementation approval, fresh verification, finalization, and PR association establish different facts. None may stand in for another.
- The successful freeze descriptor makes the one allowed derived object reproducible from its parent blob. The freeze-failure hint remains ordinary Resume evidence only.
- Publication journals the read-only lookup and fences writes before they can begin. Attachment associates a numbered, pinned PR and opens one gate without manufacturing a push receipt.
**Constraints:** Ordinary recovery leaves earlier failed rows untouched; always compare the newest failure by occurrence index and follow the explicit continuation link. A claimed exact occurrence is not redelivered after a writer disappears. Host paths, binding digests, settlement reasons, and claims are not public checkpoint fields.
**Rejected:** Search by SHA, reuse a verification pass, or treat a remote head as host publication evidence — each can promote the wrong attempt or skip a required gate.
