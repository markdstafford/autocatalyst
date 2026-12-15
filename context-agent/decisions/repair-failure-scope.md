---
date: 2026-12-15
status: accepted
superseded_by: null
---
# Test failure scope before repair

**Decision:** Capture a bounded target-to-candidate diff before shared verification repair and require both repair roles to check causal scope and independent failure evidence.

**Rationale:**
- The review diff starts at the repair baseline. It cannot explain what the original change affected.
- A green rerun can conceal a new race. Require independent evidence plus an unaffected code path before treating the case as unrelated.
- Existing or unavailable logs can leave scope uncertain. In that case require a demonstrated cause before editing.

**Constraints:** Reuse the existing bound, read-only Git port and sanitization. The excerpt can be missing or partial. No new network authority or account access. This is a role instruction, not a deterministic classifier or an automatic issue writer.

**Rejected:** Blocking every edit to a previously untouched test file would block legitimate coverage and test fixes for affected behavior.
