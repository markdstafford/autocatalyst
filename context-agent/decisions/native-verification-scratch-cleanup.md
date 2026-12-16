---
date: 2026-12-16
status: accepted
superseded_by: null
---
# Native verification scratch cleanup
**Decision:** Bound native teardown to the recorded scratch and invocation directory identities, after worker stop and before lease release; retry transient directory removal only after revalidating the owned path, and require successful retirement for a passing outcome.
**Rationale:**
- Recursive forced removal can fail on generated read-only directories after deleting siblings.
- A single cache write between enumeration and removal can make an otherwise successful attempt fail. Disable the Nx daemon and limit retries across the whole scope.
- Phase results and retained logs describe commands, not whether the executor safely finished.
**Constraints:** The native service trusts the configured project and requires worker stop before traversing scratch. Recover owner access via no-follow directory handles only. Bound the walk, reject foreign directory owners or devices, and do not touch sibling logs. Unproved worker stop preserves the hold; release failure is a cleanup block with inspection required.
**Rejected:** Unscoped permission changes and retrying arbitrary recursive removal — neither proves scope ownership or preserves external files and caches.
