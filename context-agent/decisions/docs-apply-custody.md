---
date: 2026-11-29
status: accepted
superseded_by: null
---
# Documentation apply custody
**Decision:** Use the live occurrence checkpoint to select an immutable proposal, and journal the exact Git candidate before updating the run ref.
**Rationale:**
- Git and SQLite cannot commit together; a prepared candidate makes exact reconciliation possible.
- Separating agent and human applies keeps the reviewed diff bound to only human edits.
**Constraints:** Serialize decisions under the run mutation lock; advance only after verified checkout and transactional settlement. An unknown head stays held. Restoration does not re-run an empty skip.
**Rejected:** Approve the live worktree or latest proposal row — neither identifies the bytes that a reviewer actually saw.
