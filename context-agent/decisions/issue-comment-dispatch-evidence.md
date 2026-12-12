---
date: 2026-12-12
status: accepted
superseded_by: null
---
# Issue comment dispatch evidence
**Decision:** Retain the tracker-captured intake snapshot and bind each session's evidence to the host-rendered issue block for its logical role dispatch.
**Rationale:**
- Intake and refresh answer different questions: what the run captured and what the task received.
- Result correction, transport retry and fallback must not change the issue evidence for an attempt at the same task.
**Constraints:** Refresh only trusted snapshots after tenant and canonical-target checks. Persist ordered IDs, not bodies or authors, with recorded launches. Non-spec payloads remain metadata-only.
**Rejected:** Read from the run at session-recording time — this would misattribute refreshed or retried task inputs.
