---
date: 2026-12-27
status: accepted
superseded_by: null
---
# Implementer timeout custody
**Decision:** After the first eligible Codex implementer deadline, bind every remaining launch of that role dispatch to the stopped attempt's original two-root materialization.
**Rationale:**
- Keep active Git and scratch edits, not the lost native conversation or an earlier result file.
- The session's timeout and usage evidence describe the attempt, not whether the writer was proved stopped or the workspace can be used again.
**Constraints:** Reuse the existing relaunch budget and require writer stop, occurrence ownership, unchanged workspace proof and no hold. Keep repair rollback and operator/startup recovery separate.
**Rejected:**
- Provisioning in `keep` mode during an automatic timeout relaunch — it can recreate missing roots and silently discard in-progress work.
- Treating an empty Codex process group as proof after a forced kill: Codex 0.171.0 runs each command in its own group. A clean exit stops them; a `SIGKILL` leaves them writing to the workspace.
