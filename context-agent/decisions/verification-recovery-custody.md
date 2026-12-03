---
date: 2026-12-03
status: accepted
superseded_by: null
---
# Verification recovery custody
**Decision:** A process lease in host Git administration proves current workspace ownership; the stopped occurrence, not the lease, records the historical hold and rework evidence.
**Rationale:** Restart can retire a proven-dead owner without changing evidence. An inspected hold can be released through authorized Resume, and a stopped pre-build integration cannot discard an already adopted source.
**Constraints:** A live or unknown owner blocks new writers. Re-entering publication requires the attested local head and, if applicable, the existing PR's unchanged published head. Start over cannot replace an approved base with a different default commit.
**Build continuation:** The stopped build may retain dirty edits, but its branch must be idle at the integrated pin or a host-recorded commit from that build. Write the exact prepared object to the occurrence before the branch CAS; until the completion receipt, either exact side of that CAS is recoverable after interruption. Do not treat arbitrary descendants as run-owned work.
**Rejected:** A sticky flag on any historical step — it cannot distinguish a live process from an already inspected stop.
