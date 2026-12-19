---
date: 2026-12-19
status: accepted
superseded_by: null
---
# Satisfied review note custody

**Decision:** Store satisfied info notes as optional reviewed-round evidence owned by the producing occurrence, and expose them only in authenticated step history.

**Rationale:**
- Separating notes from findings preserves feedback settlement, human gates and repair budgets.
- Spec resume copies carry private review state, so the recorded occurrence ID identifies the single row that may show each note.
- Execution can report bounded schema diagnostics internally while its terminal marker preserves the canonical failure reason and retry behavior downstream.

**Constraints:** Use guarded checkpoint writes and the repair lane fence; do not publish raw verdict fields, candidate details, note text in generic checkpoint or terminal projections, or model-controlled values in diagnostics. Optional fields require no migration.

**Rejected:** Store notes as feedback — introduces dispositions and gate effects. Change generic result validation or start a correction round — outside reviewer-only scope and changes failure handling.
