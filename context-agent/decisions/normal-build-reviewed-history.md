---
date: 2026-12-12
status: accepted
superseded_by: null
---
# Normal build reviewed history
**Decision:** Use only the reviewed live lease for normal build implementer continuity, and use durable occurrence evidence when that lease cannot be borrowed.
**Rationale:**
- A second history channel can silently defeat a committed fresh start. OpenAI Responses' scratch cache is separate from the reviewed lease.
- The destination occurrence owns first-dispatch intent; only durable round progress supersedes it.
**Constraints:** Keep spec authoring, reviewers, repairs, final review, and the disk retention allowlist unchanged.
**Rejected:** Clear scratch or veto reuse from run-wide counters — both escape the accepted attempt's custody and can affect other work.
