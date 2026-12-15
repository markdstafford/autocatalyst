---
date: 2026-12-14
status: accepted
superseded_by: null
---
# Checkout writer proof boundary (#270)

**Decision:** Keep checkout custody inactive at the evidence checkpoint; review an exact proof path for ordinary writable launches and host helpers before implementing admission.

**Rationale:**
- `checkout-writer-custody.integration.spec.ts` runs the server's cold dispatch composition through the real Codex adapter with a scripted App Server. A separate process opens a tracked file before the terminal result. The runner closes and the App Server exits, and the real legacy `commitFiles` moves HEAD while the handle is still open. The fixture then releases the barrier and observes a write through that same handle.
- The real ordinary `commitFiles` also returns after a test post-commit hook exits while the hook's descendant can still write. Host Git completion is not sufficient proof for supported commands that can invoke helpers. This is not evidence about every Git lane or helper setting.
- In `codex-app-server.ts`, only retained launches receive `supervisedProcess`; cold starts, retries, and fresh fallback do not obtain #205 proof that way. `native-history-launch.ts` checks `sealed_and_exited` against the exact retained writer, not against the checkout in general. `reviewed-live-conversations.ts` supplies a turn/resource lease, not a receipt revoking writes between turns. A stop-only extension would lose reuse.
- Review scope: bind the first write grant to one checkout incarnation and attempt, cover inherited handles and deferred writes, then prove stop or revocation/regrant without changing the isolation policy. Claude CLI/tool lifetimes, OpenAI sandbox worker and writeback, and native verification with ambient checkout access remain unproved by these fixtures.

**Constraints:** The approved spec authorizes the neutral reproduction, not expansion of the supervisor or activation of any host/provider gate. Use disposable fixture Git checkouts and subprocesses only. Hosted Linux CI discovers the spec through the existing control-plane suite; no hosted result or host qualification is implied by a local fixture pass. Still unqualified: macOS `/bin/ps -o lstart` and start tokens, descendant containment and termination, filesystem sync/rename durability, real provider binaries and SDKs, inherited handles and deferred writeback under real confinement, supervisor guarantees, and production permissions. #233 gets no custody prerequisite from this evidence; #263 policy and fallback behavior are unchanged.

**Rejected:** Retiring custody from a terminal result, immediate-parent exit, or clean Git; reusing a retained #205 receipt for a different writer; or enabling a host-only gate while ordinary agent launches still bypass it.
