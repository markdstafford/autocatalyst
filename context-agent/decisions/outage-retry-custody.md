---
date: 2026-12-26
status: accepted
superseded_by: null
---
# Outage retry custody
**Decision:** Keep outage retries in the admitted occurrence, with retry eligibility local to the fetch, reserved native setup, or Codex role.
**Rationale:**
- A Git transport outage, a failed setup before an existing check rerun, and a lost model session are not new candidate failures.
- A Codex error is safe to relaunch only after drain and, where applicable, supervised fence release and repair rollback.
**Constraints:** Release the integration lease before waiting. Keep only one native rerun reservation and one repair code ordinal. Never reuse partial results or downgrade permissions. No persisted wait.
**Rejected:** Generic retries on Git or provider failure codes — those also cover ambiguous mutations and permanent failures.
