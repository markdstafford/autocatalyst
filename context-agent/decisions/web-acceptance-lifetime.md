---
date: 2026-11-28
status: accepted
superseded_by: null
---
# Web Acceptance lifetime
**Decision:** Bind Acceptance reads to the selected detail refresh generation and writes to the guide revision and open review occurrence.
**Rationale:**
- A review can recur without changing the guide revision. The active step ID retires edits and asynchronous completions from the prior pass.
- Each edit saves one item with both nullable fields. One in-flight PUT per pass orders whole-pass acknowledgements; a read that predates an acknowledged write cannot roll it back.
- Gate decisions drain local saves and feedback, then recheck the available action before replying. A server rejection can retain its confirmation across a refresh without leaving its original action enabled.
**Constraints:** The existing selected-run stream is the only invalidation source besides explicit reads and writes. The SDK PUT has no occurrence token. The control plane arbitrates concurrent clients.
**Rejected:** Store drafts in a tab or overlay — switching surfaces would lose pending edits or create two writers.
