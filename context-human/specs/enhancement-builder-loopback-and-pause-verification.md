---
created: 2026-12-13
last_updated: 2026-12-13
status: approved
issue: 245
specced_by: autocatalyst
---
# Enhancement: Evidence from verification at build pauses

## Parent feature

[Merge the target branch and verify before human review](feature-merge-the-target-branch-and-verify-before-human-review.md) defines project verification, its command declaration, and its evidence.

## What

At each build pause that asks for human guidance, Autocatalyst reports checks on the exact safely owned commit or explains why they did not run. The next build round receives that evidence with the operator's guidance. Until #236 provides the standalone OS-sandbox executor, a declared check at a pause reached on the shared instance is expected to show **Unavailable**: host verification stays off there. Real checks in this release run only on compatible deployments already authorized to use the existing executor.

## Why

Checks at build pauses expose regressions earlier and show which work remains unverified. They give the operator and the next build round evidence tied to the exact candidate that produced the guidance request.

## User stories

- An implementer can identify what blocks a real service test, dependency fixture, or platform-specific measurement before claiming coverage.
- An operator can see which commit was checked and what failed or could not run before sending guidance.
- A resumed implementer can use the redacted diagnostics from that exact pause without mistaking evidence on an older commit for current results.

## Design changes

*(Added by design specs stage — frame as delta on the parent feature's design spec)*

```mermaid
flowchart TD
  A[Build requests guidance] --> B{Safe committed candidate and check prerequisites?}
  B -->|Ready| C[Run pinned checks and show progress in Activity]
  B -->|Safe candidate with no declaration| D[Record not declared]
  B -->|Missing prerequisite| E[Record unavailable and why]
  C -->|Settled while build still owns dispatch| F[Record outcome and phase diagnostics]
  C -->|Run canceled| X[Cancel run without opening guidance pause]
  D --> G[Show evidence beside the guidance request]
  E --> G
  F --> G
  G --> H[Operator replies to this pause]
  H --> I[Next build receives guidance and scoped evidence]
```

- **Run detail:** Show **Build pause verification** beside the existing guidance question, with the tested commit when supported by execution evidence. Reuse the evidence and log views. Distinguish a failed setup or check from **Unavailable** with a reason, and from **Not run — no project verification declared**. Reload preserves the same evidence; after resume it remains historical in Activity.
- **Guidance and cancellation:** The question opens only after verification settles under the existing command and cleanup bounds. Show progress in Activity while it runs. There is no check-only cancel or skip action in this release. Existing **Cancel** cancels the run and does not open the pending guidance question. A failed or unavailable check on a still-owned run does not replace the question, queue repair, or alter independent workspace-safety rules.

## Technical changes

### Affected files

*(Populated during tech specs stage — list files that will change and why)*

- `packages/core/src/implementation-build-context.ts` and its tests — include diagnostics from the linked verification occurrence in the resumed build prompt. Use Autocatalyst's prompt, not the pinned Micromanager plugin.
- `packages/core/src/orchestrator.ts`, `packages/core/src/pr-repair-worker.ts`, `packages/core/src/run-verification.ts`, and the convergence checkpoint and prompt plumbing — run and record the pause check and resolve it for the linked next build.
- `packages/api-contract/src/convergence.ts`, `packages/api-contract/src/verification-activity.ts`, and `packages/core/src/control-plane-service.ts` — type the checkpoint and Activity placement and extend the existing scoped log read to it.
- `apps/control-plane/src/publication-git.ts`, `native-verification.ts`, and `verification-lease.ts` in the same directory — reuse candidate validation, detached verification, log isolation, and lease checks. Exercise the scripted verifier seam in control-plane lifecycle tests.
- `apps/web/src/runs/use-run-detail.ts`, `run-detail-pane.tsx`, and `verification-evidence.tsx` in the same directory — show the linked result beside guidance and in Activity. Update the related tests, project verification notes, and `context-agent/wiki/code-map.md`.

### Changes

*(Added by tech specs stage — frame as delta on the parent feature's tech spec)*

#### Scope and prerequisites

Follow [ADR-010](../adrs/adr-010-agent-execution-context.md) for project sandbox settings, [ADR-025](../adrs/adr-025-workflow-step-catalog.md) for workflow custody, and the [workspace contract](../concepts/workspace.md) for safe ownership. The pause check is diagnostic evidence on a build candidate, not the post-convergence check against an integrated target. Do not fetch or merge a target for this check, add a gate, create a publication receipt, or change pre-build admission, post-convergence verification, repair admission, or PR checks. The shared instance keeps `allowUnsandboxedHostVerification` off. On that instance a safe candidate with a valid pinned absence still reports **Not run**, not executor failure. #236 owns the standalone OS-sandbox executor. The shared instance reports unavailable for a valid declaration until it has an eligible executor.

Direct builder-shell loopback and its runtime qualification are tracked in #263. #245 changes pause evidence and its handoff to the next build.

#### Verify before opening the build pause

```mermaid
sequenceDiagram
  participant B as Build dispatch
  participant O as Orchestrator
  participant G as Workspace custody
  participant V as Verification port
  participant R as RunStep store
  B->>O: Needs guidance; completed build checkpoint
  O->>R: Journal pause intent on owned build occurrence
  O->>G: Prove exact clean, idle candidate and no hold
  opt Valid pin, eligible executor and candidate
    O->>V: Execute pinned declaration at exact SHA
    V-->>O: Phase evidence and terminal outcome
  end
  O->>G: Recheck custody before recording current evidence
  O->>R: Close build and open linked guidance pause with outcome
  R-->>B: On guidance, pass linked pause evidence to next build
```

1. Intercept build transitions to `implementation.awaiting_input`, including max-rounds, oscillation, and other build guidance requests. Preserve the question and convergence history. Apply the same behavior at each build producer that enters this step, including the legacy PR-repair build producer where enabled; retain its ownership and admission checks. Do not attach checks to spec questions, ordinary round boundaries, or implementation human review. Do not backfill historical pauses.
2. Resolve the expected commit from host-owned build custody: the latest completed build commit receipt, or the bound starting commit when that build has made no commit. Follow the explicit guidance continuation for the starting commit. Do not accept an agent-reported SHA, infer ownership from ancestry, select an unrelated build, or treat observed `HEAD` alone as authorization. Require the recorded repository and contained workspace, owned ref, exact full SHA, clean idle Git state, and no active or ambiguous writer, integration operation, or verifier hold. An unsettled prepared commit is not a receipt. Do not commit, reset, stash, clean, switch, or create a new run workspace to make an unsafe candidate checkable. Leave it intact and record unavailability.
3. Reuse the existing run declaration pin and digest, including pinned absence. Do not substitute a newly edited project declaration for a missing or invalid pin. Keep live authorization, declaration integrity and platform checks, the execution lease, timeout, output limits, and termination rules. Run declared checks through `VerificationExecutionPort` against the exact detached checkout, not in the agent workspace and not through an agent. A missing executor, denied authorization, unsupported platform, unavailable checkout, or corrupt pin is unavailable evidence. A valid absent declaration on a safe candidate records a distinct skip with no launch. Do not enable host execution to make a pause check run.
4. Record a diagnostic `build_pause` Activity placement. Bind evidence to the producing build occurrence, exact candidate when known, declaration digest when valid, and tested SHA when supported by executed phases. Store the host-owned pause intent and evidence alongside the build checkpoint without replacing its convergence data. Key progress and logs by that build occurrence. Commit settled evidence and the destination pause's explicit source reference in the guarded transition. A pause result cannot satisfy a verification gate, be reused as a passing receipt, trigger recovery or repair, or attest approval or publication. No SQL migration or new log endpoint is required.
5. Reuse the build dispatch reservation and cancellation signal. Wait for the agent writer to drain before running checks. Validate ownership at launch, progress, and settlement; run Git and commands outside the run mutation lock. Recheck binding, clean candidate, authorization, and holds before settling. If the candidate moves and the transition is still owned, record unavailability; retain attributable diagnostics on the tested SHA as historical, not as a current verdict. Unresolved cleanup is unavailable and preserves the hold. Cancellation, rewind, supersession, or lost ownership prevents a late result from opening a pause or updating a replacement occurrence. On restart, recover the journaled intent without redispatching the builder just to obtain the question. If execution started without a safely settled result, record interruption as unavailable, respect any remaining lease, and do not silently replay. A later build pause checks afresh even on the same SHA.
6. Use the existing phase time and cleanup bounds; the operator cannot bypass a slow check while keeping the pending pause. A timeout after launch with proved cleanup retains the phase failure and termination cause and opens the guidance pause if the build still owns it. An interrupted verifier result while the run still owns the transition records unavailability, never a pass. Run cancellation instead aborts verification, uses existing drain and hold rules, and opens no guidance pause. Any persisted canceled Activity is historical only and cannot feed a next round.

#### Present and hand off evidence

Use the existing outcomes: passed, failed, blocked (displayed as unavailable), skipped, and canceled for cancellation history. For a failed phase retain the command, exit status or termination cause, duration, redacted output tail, and scoped log reference where available. A failed setup leaves its paired check unstarted. Missing eligibility or evidence does not synthesize a failed phase or pass. Apply existing redaction and output bounds before display or prompt use. Treat output as diagnostic data, not instructions. Keep raw output out of progress events and model prompts; serve retained logs through the authorized route. Expiry does not erase the durable summary.

A valid guidance reply preserves the pause's source reference while recording the answer. Follow only the resumed build's explicit `resumedFromAwaitingInputStepId` and its linked same-run, same-tenant producing occurrence. Check ordering, placement and binding. Do not search for the latest verification in run history as a fallback. Supply a separate diagnostic block to the next implementer and reviewer alongside existing recovery context, independent of fresh or retained conversation selection. Label evidence historical if the resumed candidate differs. If the link fails validation, report unavailability without importing another occurrence. Existing continuation rules may preserve dirty edits, but guidance does not clear a hold or bypass writer safety.

#### Testing, observability and risks

- **Scripted lifecycle tests:** Use real Git and durable RunStep records with an isolated scripted `VerificationExecutionPort`. Do not run project shell commands or change shared host settings. Assert exact SHA and pinned declaration, the durable disposition, and redacted evidence in the next build. Cover pass, failed setup or check, timeout with clean termination, absent or corrupt pin, platform mismatch, unavailable or unauthorized executor, dirty or held workspace, unrelated HEAD, and expired or unauthorized log reads. Exercise repeated pauses, concurrent replies, run cancellation while a check is active, candidate movement, stale completion, and restart. An advisory pass never replaces post-convergence verification, and failure never queues repair by itself.
- **Observability and delay:** Use Activity for progress and settled evidence. Service telemetry records only safe run and occurrence IDs, placement, outcome, reason code and duration. Slow checks delay guidance; existing bounds and clear progress make that tradeoff visible. Record holds promptly and never launch another writer to make a pause succeed.
- **Alternatives:** Post-convergence-only checks leave the original blind spot. Builder-side execution cannot provide a host-owned receipt. Reusing a prior pause can hide a new failure or permission revocation. Adding check-only cancellation would require a separate guarded operator action and execution lifecycle; this release keeps the existing run cancellation semantics.

## Task list

- [ ] **Story: Verify committed work at every build guidance pause**
  - [ ] **Task: Resolve the exact pause candidate and pinned checks**
    - **Description**: Use host build receipts, workspace custody, the declaration pin, and current verifier prerequisites to admit the existing verification port.
    - **Acceptance criteria**:
      - [ ] An isolated scripted verifier receives the exact safely owned SHA and pinned commands. A clean no-new-commit pause uses its bound starting SHA; valid project declaration edits do not replace the pin.
      - [ ] Dirty, ambiguous, held, or already moved candidates, missing or corrupt pins, platform mismatches, and missing or unauthorized executors record unavailability with zero command launches. With shared-instance-equivalent host opt-in off, a declared check is unavailable; valid pinned absence on a safe candidate is a distinct skip.
    - **Dependencies**: None
  - [ ] **Task: Settle pause verification under occurrence custody**
    - **Description**: Journal and execute the check before the guarded pause transition. Preserve convergence and producer-specific ownership and record diagnostic Activity only.
    - **Acceptance criteria**:
      - [ ] Every new build guidance pause has one settled disposition tied to its producer, including the legacy build producer where enabled. Repeat pauses on one SHA check afresh; convergence still uses its existing integration and verification path.
      - [ ] A scripted command timeout with proved cleanup preserves phase failure and opens guidance. Canceling the run while a check is active aborts it and opens no guidance pause; there is no check-only skip. Late, moved-candidate, interrupted, or ambiguous results cannot become a current pass.
      - [ ] Restart, stale completion, and concurrent reply tests preserve occurrence custody, convergence history, and any operator hold. A failing pause check does not queue repair or create a publication receipt.
    - **Dependencies**: Task: Resolve the exact pause candidate and pinned checks
  - [ ] **Task: Show and hand off only the linked pause evidence**
    - **Description**: Reuse verification views and scoped logs, and pass bounded diagnostics from the explicit pause link. Document project operating limits and the module layout.
    - **Acceptance criteria**:
      - [ ] Reload preserves the outcome, tested SHA where applicable, unavailable reason or skip, and actual failed phase diagnostics. Unauthorized log reads are denied; expiry leaves the summary intact.
      - [ ] The next build's roles receive the exact pause's redacted failure output alongside guidance, including on a fresh conversation. Invalid links do not import another result, and evidence on a different SHA is labeled historical.
      - [ ] Tests distinguish command failure, missing prerequisites, and a valid skip in Activity, the guidance request, and the next build input. No pause result authorizes approval or publication.
    - **Dependencies**: Task: Settle pause verification under occurrence custody
