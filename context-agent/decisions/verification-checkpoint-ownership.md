---
date: 2026-12-03
status: accepted
superseded_by: null
---
# Verification checkpoint ownership

**Decision:** Store the declaration pin, occurrence evidence and any repair handoff in host-owned RunStep checkpoints; reference the exact passing occurrence at review and publication.

**Rationale:** A guarded lifecycle transaction already closes one occurrence and opens the next. Saving the handoff in that write rules out an orphan handoff, duplicate replay, or advance without evidence.

**Constraints:** Commands and Git run outside the run mutation lock. The host commit is fenced by the reserved open occurrence. Logs are scratch artifacts, not receipts. Authorization is live even though declarations are pinned.

**Rejected:** A separate repair queue or phase log as the source of a receipt — neither belongs to this feature or proves a guarded terminal command outcome.
