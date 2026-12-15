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

**Constraints:** The approved spec authorized the neutral reproduction. The follow-up authorization permits design and tests but requires another human decision before replacing a runtime component, changing supported session behavior, or substituting a platform/storage guarantee. Use disposable fixture Git checkouts and subprocesses only. Hosted Linux CI discovers the spec through the existing control-plane suite; no hosted result or host qualification is implied by a local fixture pass. Still unqualified: macOS `/bin/ps -o lstart` and start tokens, descendant containment and termination, filesystem sync/rename durability, real provider binaries and SDKs, inherited handles and deferred writeback under real confinement, supervisor guarantees, and production permissions. #233 gets no custody prerequisite from this evidence; #263 policy and fallback behavior are unchanged.

**Rejected:** Retiring custody from a terminal result, immediate-parent exit, or clean Git; reusing a retained #205 receipt for a different writer; or enabling a host-only gate while ordinary agent launches still bypass it.

## Follow-up proof-path decision

The original two regressions and independent review of `24631cd8` remain the baseline. New tests establish where extending the current boundary would require a compatibility or platform decision:

| Invariant | Concrete evidence |
| --- | --- |
| An accepted idle turn can stay live for reattach, but it cannot keep a write grant across an inter-turn host commit. | In `checkout-writer-custody.integration.spec.ts`, the real live pool reuses the same Codex resource and App Server process across a host commit. Closing the borrowed resource prevents another turn (`transport_closed`), but its descendant still writes through a handle opened on turn one, even after removing pathname write permission. |
| Cancellation, transport failure, and the death of the service must not retire the last grant. | The same suite cancels or disconnects only after submission and handle-open acknowledgment. A separate test kills only the process that owns a disposable server/runner composition, then uses the real Git commit port in another process against the same checkout. Git accepts the legacy commit and the original handle still writes. None of these legacy paths produces proof. |
| A release receipt must apply to one actual checkout grant, not merely the same run. | `native-history-launch.spec.ts` tests stale retained writer evidence and shows that even a supported retained reservation in the same run and generation cannot supply launch authority for ordinary Codex. The existing v1 bridge has no between-turn revoke/regrant operation. |

**Design to review:** Reuse the short SQLite guard and one durable protected lease record. Bind a supervisor-issued write grant to the lease's exact checkout incarnation, owner token, operation and attempt before enabling writes; retain that binding across service loss. Accept only a trusted, restart-stable result for that exact grant: sealed before enablement, stopped with all write activity drained, or revoked with old handles and pending writeback unable to mutate later. Reacquiring after a live revoke must create a new grant bound to the next attempt. The guarded run records supply authority, not release proof. A host hook or filter needs the same confinement as the rest of its command unless it is proved unable to retain write access. The design cannot enroll an existing checkout or substitute an idle marker for an unknown writer.

**Alternatives requiring a human decision:**

1. Preserve reuse and inter-turn host commits: extend the trusted supervisor to cover ordinary launches and bounded host commands; add an exact per-turn revoke/regrant boundary for the live provider resource. This needs a qualified containment and revocation primitive. A process group or launchd job alone is already ruled out by the synthetic probes in [reviewed agent conversations](../wiki/reviewed-agent-conversations.md). A stop-only boundary, including a platform-specific process fence, would still not satisfy this alternative. The OpenAI sandbox also needs coverage for host-side writeback; a transport wrapper cannot establish it.
2. Approve cold handoff for enrolled writers: stop the entire qualified writer, drain scoped writes, then commit. A later turn starts fresh from the durable handoff. This removes supported writable in-memory reuse; the supervisor still needs reliable complete stop for ordinary agents and host helpers.
3. Keep a live grant until the resource retires: deny inter-turn host commits and cleanup until exact whole-resource stop. This preserves the live handle but blocks the current convergence sequence, which commits between turns; waiting for idle expiry does not resolve custody.

Do not build a partial admission or checkout release path while that choice is unresolved. These tests are negative evidence against existing release signals, not acceptance tests for an enrolled checkout, production activation, or #233.
