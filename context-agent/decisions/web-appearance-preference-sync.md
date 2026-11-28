---
date: 2026-11-28
status: accepted
superseded_by: null
---
# Web appearance preference sync
**Decision:** Track the applied value, last observed stored value, and failed-write status separately for each Appearance or General field.
**Rationale:**
- A storage event re-reads the current record so a delayed event cannot apply its stale payload.
- A changed stored field wins locally. Unchanged fields retain an unsaved local edit. Save only the edited field, so a successful patch cannot silently persist another field's failed edit.
**Constraints:** Storage is guarded; a failed read is not record removal. Shell state, named views and credentials keep their existing ownership and tab behavior.
**Rejected:** Replace the provider snapshot on every event or serialize it on write. Either approach could discard an unrelated pending edit or overwrite data owned elsewhere.
