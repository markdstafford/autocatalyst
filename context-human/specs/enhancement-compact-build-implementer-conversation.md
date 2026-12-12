---
created: 2026-12-12
last_updated: 2026-12-12
status: approved
issue: 251
specced_by: autocatalyst
---
# Enhancement: Compact the build implementer’s conversation

## Parent feature

The [producing-step convergence loop](feature-producing-step-convergence-loop.md) runs separate implementer and reviewer sessions. This enhancement changes only normal build-implementer reuse from [reuse agent sessions](enhancement-reuse-agent-sessions.md). It uses the request-size evidence defined in [cache-aware session cost](feature-cache-aware-session-cost.md).

## What

When an accepted normal build implementer turn shows that a request reached the 150,000-input-token reuse budget, the next normal implementer round starts a new conversation with a compact summary of prior build work. The same handoff applies when the live conversation is unavailable, including after idle expiry, restart, or eviction. A guidance reply that commits a fresh continuation says the next implementer round will start fresh if it runs. Spec authoring, reviewers, repair, and publication review keep their existing conversation behavior.

## Why

In the #251 sample of 67 runs and 970 sessions, earlier rounds accounted for 31% of input tokens. Sixteen percent of implementer requests crossed the observed long-context price boundary near 272,000 input tokens; about three quarters of those would not have crossed without carried context. Provider compaction was observed only near 448,000 tokens. Starting fresh earlier should reduce expensive requests without losing the work a later round needs. Cost and convergence effects remain to be measured.

## User stories

- Phoebe can continue a build after a long pause without re-explaining work already recorded by Autocatalyst.
- Opal can tell when a guidance reply commits a fresh build continuation and see what happened once the implementer is dispatched.
- Enzo can compare long-context usage, cost, and convergence without changing spec authoring, review, or repair behavior.

## Design changes

*(Added by design specs stage — delta on the parent feature)*

```mermaid
flowchart TD
    A[Submit guidance at a normal build pause] --> B{Can the host commit a fresh continuation?}
    B -->|Yes| C[Reply promises a fresh start if the next build round runs]
    B -->|Not established| D[Return the ordinary reply without a conversation claim]
    C --> E[At dispatch, send current inputs and prior build handoff]
    D --> F[At dispatch, decide whether to reuse and report submission]
```

The existing reply gains an optional top-level `nextBuildConversation: "fresh"` field. Report it only on successful `guidance` at `implementation.awaiting_input` when the reply commits that choice for the normal build occurrence it opens. The field does not mean that a provider call has happened or that work is guaranteed to run. Omission means no promise, not “will resume.” A request for changes at `implementation.human_review` first enters pre-build integration, so its reply does not predict whether a later build launches or which conversation it uses. Automatic rounds have no human reply. For those paths and for losses discovered after reply time, use reviewed-conversation submission diagnostics to report the actual start. No new screen, control, or approval gate is needed.

## Technical changes

### Affected files

*(Populated during tech specs stage)*

| File | Change |
| --- | --- |
| `apps/control-plane/src/reviewed-live-conversations.ts` | Track the size decision on the existing exclusive in-memory lease; apply it at normal build admission and expose a read-only reply-time signal. |
| `apps/control-plane/src/reviewed-conversation.ts`, `apps/control-plane/src/server.ts` | Scope the policy, pass accepted-attempt usage to the lease, wire the guidance decision, and supply the fresh-only summary. |
| `packages/core/src/execution-run-unit-of-work.ts` | Pass normalized terminal usage to `ReviewedAttemptPort.finish` on the existing accepted attempt path. Do not change the retry loop or Session settlement order. |
| `packages/core/src/orchestrator.ts`, `packages/core/src/convergence-engine.ts`, `packages/core/src/layered-convergence-engine.ts`, `packages/core/src/reviewed-role-dispatcher.ts` | Select normal-build checkpoint history and pass trusted history and first-dispatch intent into the implementer role. |
| `packages/core/src/implementation-summary.ts`, `packages/core/src/reviewed-handoff.ts` | Read or reconstruct occurrence-local summary evidence and render it in the existing bounded handoff. |
| `packages/core/src/control-plane-service.ts`, `packages/api-contract/src/run-replies.ts` | Project and validate the optional reply field. `packages/api-contract/src/openapi.ts` registers the shared schema; verify the generated contract and SDK parsing. |
| `packages/execution/src/execution-entry-point.ts` | Owns fresh-handoff injection. If a normal-build path that returns no native turn suppresses the handoff, add a host-only opt-in for that fresh path; leave all other callers unchanged. |
| `packages/codex-agent-adapter/src/codex-app-server.ts`, `packages/codex-agent-adapter/src/codex-usage.ts`, `packages/execution/src/usage-normalization.ts`, `packages/core/src/session-pricing.ts` | Evidence and launch boundaries to verify. No production changes expected to provider configuration, usage normalization, or price calculation. |

### Changes

*(Added by tech specs stage — delta on the parent feature)*

#### Scope and lease ownership

Apply the policy only to the normal reviewed `implementation.build` implementer, across altitudes and occurrences. Use trusted workflow ownership, not the step label alone. Exclude legacy `ciRepair`, shared repair-lane work and marked repair continuations, `spec.author`, all reviewers, and `pr.finalize`. A normal build on a run that once had a repair is not automatically repair work. Preserve repair PR binding and adoption, reviewer independence, and final-candidate verification. Do not introduce or enable disk-backed transcript retention; the production retained-build allowlist is empty.

`createReviewedAttemptPort` checks ownership, workspace proof and generation, role and deliverable scope, route and launch policy, and applicable PR binding before claiming a lease through `ReviewedLiveConversations.open`. In-memory Codex reuse borrows the already-live thread; it does not call `thread/resume`. A fresh Codex conversation calls `thread/start` without a history handle. `thread/resume` is the separate disk-backed path. The adapter’s `ready` callback offers the resource after native completion but does not make it reusable. The unit of work records the Session before passing an accepted `advance` to `finish`. Required dispositions, workspace proof, ownership, and cancellation still gate settlement. Only an accepted and ready lease becomes idle and reusable; failed, refused, canceled, or `needs_input` implementer turns do not. Spec-author settlement remains deferred to existing artifact acceptance.

Attach the budget decision to that exact lease and accepted attempt. At the next otherwise compatible **normal** build admission, retire a marked idle lease with `input_budget`, close it through existing cleanup, and open a fresh lease with a new ID and no borrowed resource. Do not close it early: legacy CI repair shares the pool key and must still be able to adopt a compatible lease under existing rules. Repair does not apply the veto or contribute normal-build size evidence. Do not carry a previous turn’s decision to a replacement resource or treat a repair turn as a measured normal turn. Size rotation is an admission choice, not a retry. Keep active lease fencing, expiry, eviction, capacity, workspace invalidation, and stale-callback handling. A fresh round can establish a new reusable lease.

#### Request size and price bands

Use normalized usage groups from the accepted attempt with known billing identity. For each group, use `requestInputTokens` when exact, or the minimum of a valid `requestInputRange` when present. The range minimum is a proven lower bound on the merged requests, not a guessed request size. Take the maximum of these qualifying values and compare it to the named host budget of **150,000**, inclusive. A smaller later request must not hide a larger earlier request. An exact 149,999 or a range wholly below the threshold does not trigger rotation; an exact 150,000 or a range with `min >= 150,000` does. A range that straddles the budget does not trigger on its own, even if its maximum is above the budget. A qualifying exact sample or proven lower bound still counts in a partially observed attempt.

Label lower-bound decisions separately from exact measurements. Hints, ambiguous billing groups, prompt byte counts, context-window sizes, output tokens, Session input sums, and lifetime thread counters never trigger rotation. With only inconclusive ranges or hints, record `approximate_only`; with no usable size evidence, record `unknown`. Leave reuse to existing admission rules in both cases; do not substitute zero or reuse another attempt’s measurement. In Codex, exact samples come from validated counter deltas matched to the native `last` snapshot for the owned turn, not the thread’s lifetime `total`.

Pricing selects the tenant rate revision effective at the Session start for the proven billing provider/model. Bands use inclusive `minRequestInputTokens`; request size includes fresh input, cache reads and cache writes where reported. Cache hits do not make a request smaller for band selection. `session-pricing.ts` may estimate a price from feasible bands, but its estimate does not drive reuse. The 150,000 budget is a fixed initial host policy, not a pricing setting or dynamic lookup. It leaves about 122,000 tokens of headroom against the cited band; verify the effective band in rollout analysis. Other models or rates, unobserved requests, large fresh prompts, and growth within a tool loop can still cross the band. This is not a hard limit, and it never interrupts a running turn.

#### Fresh handoff from durable work

Use the same handoff for rotation, 48-hour idle expiry, eviction, service restart, incompatible or missing leases, and existing safe pre-submit fallback. An empty pool after restart cannot distinguish restart from other missing state; the handoff does not depend on the cause. Keep current workspace and revision, applicable spec, guidance, findings and required dispositions, allowed work, and result contract authoritative. Append the summary only when no native history is borrowed, including the existing one-shot fresh fallback. The handoff never authorizes an otherwise blocked dispatch.

Include **every earlier normal `implementation.build` occurrence in the current build history**, plus persisted rounds from the current occurrence. Use same-tenant, same-run history and the durable occurrence index, not timestamps or round counters, to select and order occurrences. Begin after the latest `implementation.plan` before this build: normal revisions go through pre-build integration without re-entering plan, whereas a normal implementation start-over re-enters at plan. If a legacy history has no plan row, use the eligible normal-build rows in that history up to the current occurrence. Exclude legacy CI repair outcome occurrences and shared repair-lane occurrences even when the step name matches. Do not extend the existing convergence engine’s reviewer history or reuse its single `priorCheckpoint` as the only source for this handoff.

Read each eligible occurrence once. `orchestrator.ts` writes `cumulativeSummary` for the rounds of the just-completed occurrence, not for the whole run. Use a shape-valid stored summary when it covers that occurrence’s persisted rounds; otherwise reconstruct that occurrence’s contribution from its validated persisted rounds using `buildImplementationSummaryRoundInputs` and `buildCumulativeImplementationSummary`. Treat the current occurrence’s latest durable snapshot the same way; never append a round already represented in its summary or mix separate snapshots of the same occurrence. This is a dispatch-time projection, not a new summary writer. In-memory rounds may still supply existing review evidence but are not durable summary facts. Omit unreadable, malformed, or empty contributions without discarding valid ones; include a brief availability note when known prior work could not be summarized. A first build with no prior work gets no warning.

Share the existing 8,192 UTF-8-byte optional handoff cap. Render existing deduplicated open-finding and disposition evidence first. Then render the eligible occurrence contributions **newest to oldest** by occurrence index, with the current occurrence first when it has persisted evidence. Finish with lower-priority existing evidence such as redundant file-by-file history. Within each contribution use a fixed order: recorded decisions and changes, changed paths, validation, then follow-ups, omitting unavailable fields. Label past commits and checks as historical, not as proof of the current tree. Reuse existing redaction, stable ordering, and UTF-8-safe truncation. Keep the fitting prefix with an omission marker; do not skip an oversized newer contribution to fit an older one or truncate required instructions to make room. Do not change the repair diagnostics budget or other roles’ handoffs.

#### Reply contract and timing

`POST /v1/runs/:id/replies` acknowledges a run transition; it does not wait for provider admission. In the normal `#replyToAwaitingInput` branch, after validating the pause and excluding repair, inspect the exact live implementer slot read-only under the existing run mutation boundary. A known missing idle resource or a known budget veto permits a fresh choice. An active lease, unavailable inspection, or possibly incompatible lease does not. Do not treat inspection as a reservation. When choosing fresh, commit a host-only first-dispatch intent in the same destination checkpoint as the guidance continuation. Scope it to the destination build occurrence and its first normal implementer turn, including any existing safe fallback. Keep it until the first round checkpoints progress, not merely until launch is attempted. It survives restart before dispatch and is not inherited by other occurrences. At admission, do not borrow old history even if it has become available. This intent may allow a new lease under existing admission rules; it never bypasses ownership checks or authorizes replay of a possibly executed turn.

Project `nextBuildConversation` only after the matching transition succeeds. Keep request validation, authorization, stale-pause errors, and response classification unchanged. Leave the field absent on other replies, failed transitions, and indirect gate revisions. Do not wait on a provider or pre-admit a session to produce the response.

#### Observability, privacy, and coordination with #246

Extend `reviewed_conversation_reuse` with the budget reason and safe evidence status; distinguish selection from actual submission using existing attempt correlation. Record whether the veto had exact or lower-bound support; do not report a range endpoint as an exact measurement. Do not infer `restart` from `no_prior`, and do not create a synthetic Session for a pre-launch choice. Preserve one Session per launched attempt under existing accounting. Do not expose native IDs, prompts, paths, summary text, or raw usage packets in the new diagnostics or reply. Existing access controls and the single run mutation authority remain in effect. There is no database migration.

Coordinate #251 with #246 before building either. Likely shared seams are `apps/control-plane/src/server.ts` and `reviewed-conversation.ts` for session admission, `packages/core/src/execution-run-unit-of-work.ts` for `prepare`/`finish`, retries and Session persistence, and `packages/core/src/orchestrator.ts` for occurrence ownership and continuation. `packages/execution/src/execution-entry-point.ts` and the Codex launch adapter are shared if either change touches fresh starts or refusal classification. Keep the builds serial if they overlap; rebase the second and rerun both scripted regression suites. #251 does not change `packages/core/src/pr-repair-worker.ts`, the repair lane store, retry eligibility, Session persistence semantics, or final-candidate verification in `pr.finalize` and `apps/control-plane/src/publication-git.ts`.

#### Testing and rollout

- **Lease and evidence:** Extend `reviewed-live-conversations.spec.ts` and `reviewed-conversation.spec.ts` with controlled clocks, small capacity, and scripted leases. Cover exact 149,999 and 150,000; a larger exact request followed by a smaller one; cached input; partial evidence; a normalized merged range with minimum 150,000 and no exact size; a range wholly below the budget; a range straddling it; and totals or hints alone. Assert decisions and evidence labels. Cover rejected and stale callbacks, close and replacement, exact-key isolation, and unchanged first repair adoption. Verify high-usage spec authoring still resumes after canonical acceptance and reviewers still follow their own lease rules.
- **Dispatch and reply:** Extend the scripted production reuse fixture in `apps/control-plane/src/integration.spec.ts` and the injected reply fixture in `interactive-run-replies.e2e.spec.ts` or its equivalent. Assert actual new versus borrowed resources and inspect the prompt. Test rotation, 48-hour expiry, restart with intact SQLite and Git state, eviction, intermediate snapshots, unavailable summaries, and one existing safe fallback. Use at least three eligible build occurrences with distinct summary evidence: under the cap all appear once, including a round-only current snapshot; over the cap required inputs stay intact and newer occurrence evidence survives before older evidence. Add an earlier pre-plan contribution and a repair contribution that never appear. Test the reply field with missing state, a resource appearing after the reply, and restart between reply and dispatch. Check omitted claims after indirect, stale, and repair replies. Use `execution-run-unit-of-work.spec.ts` and `reviewed-execution-dispatcher.session-persistence.spec.ts` to protect refusal, cancellation, retry, and Session accounting. No model calls or provider credentials in CI.
- **Local evidence:** Source review only; the authoring checkout has no installed workspace dependencies. Focused execution is unverified. In the prepared operator clone, use direct package-local Vitest for the lease, dispatch, and reply cases. If a command stalls, stop it and record the command and unverified cases for the operator; do not report a pass.
- **Post-rollout:** Compare matched normal builds by task class or starting revision, review depth, provider/model, configuration and rate bands. Include at least 30 settled runs per cohort before drawing a directional conclusion; retain failures and escalations in the denominator and list runs still open at a fixed cutoff separately. Report convergence without escalation to the same implementation review gate, round counts, and validation failures. Report exact per-request long-band crossings where evidenced, classify bounds and unknowns separately, and compare list-price cost per run with pricing coverage and a fresh/resumed breakdown including failed attempts. Aim for fewer crossings and no observed convergence drop. Report sample sizes and uncertainty; investigate a decline or inconclusive comparison instead of claiming no regression or promising estimated savings. These are rollout measurements, not CI checks.

#### Alternatives and risks

Provider-native compaction could preserve more context, but the current Codex adapter maps reasoning effort and does not expose a qualified compaction threshold. Launch config plumbing alone does not establish support or show that a compacted request stays below the band. Do not pass a speculative setting or add a model call. Always starting fresh would discard useful small conversations; Session totals would confuse many small requests with one expensive request. Rotation can still lose nuance and increase repeated work. Keep durable evidence available and measure convergence and total cost before calling the change successful.

## Task list

*(Added by task decomposition stage)*

- [ ] **Story: Rotate only oversized normal build conversations**
  - [ ] **Task: Pass proven request-size evidence to lease settlement**
    - **Description**: Pass normalized terminal usage from the accepted attempt and derive the budget decision from exact sizes and proven range minima without modifying billing.
    - **Acceptance criteria**:
      - [ ] Exact thresholds and merged range minima use inclusive comparison; below-budget and straddling ranges, hints, and totals cannot trigger rotation on their own.
      - [ ] A qualifying exact size or range minimum counts in partial evidence; diagnostics distinguish exact, lower-bound, inconclusive, and missing evidence.
      - [ ] Failed, canceled, refused, stale, and unaccepted attempts cannot publish a reusable lease or budget decision.
    - **Dependencies**: None
  - [ ] **Task: Rotate the marked idle lease at normal admission**
    - **Description**: Apply the stored decision at the existing lease boundary and record the sanitized reason.
    - **Acceptance criteria**:
      - [ ] An otherwise compatible marked lease rotates once at the next normal admission and closes without borrowing its handle; the fresh turn can establish a new lease.
      - [ ] Active fencing, expiry, eviction, and cleanup still work. Spec author, reviewers and repair ignore the budget; verified first CI repair can still adopt its compatible lease.
    - **Dependencies**: Task: Pass proven request-size evidence to lease settlement
- [ ] **Story: Preserve prior work and report a committed fresh continuation**
  - [ ] **Task: Render durable normal build summary on fresh dispatch**
    - **Description**: Collect all eligible occurrences in the build history, derive any missing occurrence summaries from persisted rounds, and supply the existing handoff with newest-first contributions.
    - **Acceptance criteria**:
      - [ ] Three or more eligible occurrences contribute once each under the cap; overflow favors newer occurrences and excludes pre-plan and repair evidence in both cases.
      - [ ] Resumed turns get no added summary. First build, missing or malformed evidence, current instructions, safe fallback, redaction, and byte limits follow the specified rules.
    - **Dependencies**: None
  - [ ] **Task: Commit and expose fresh intent for ordinary guidance**
    - **Description**: Bind the intent to the destination occurrence in the guidance transition, enforce it at admission, and expose the optional reply field.
    - **Acceptance criteria**:
      - [ ] The response promises fresh only when the transition commits it; the first eligible turn cannot borrow history even after deferred dispatch, restart, or later resource availability.
      - [ ] Stale or indirect replies and spec and repair paths make no claim. The optional field passes API, OpenAPI and SDK checks.
    - **Dependencies**: Task: Rotate the marked idle lease at normal admission; Task: Render durable normal build summary on fresh dispatch
- [ ] **Story: Verify behavior in scripted CI and measure rollout**
  - [ ] **Task: Exercise scripted dispatch and regression paths**
    - **Description**: Drive production seams with scripted adapters, controlled time, durable history, and the reply path; coordinate shared changes with #246.
    - **Acceptance criteria**:
      - [ ] Threshold, expiry, restart, eviction, unchanged spec reuse, and fresh reply cases prove the resource and prompt used without live calls.
      - [ ] Retry, accounting, repair, and final-candidate regressions pass. Record local verification gaps and update the agent code map and reviewed-conversation notes.
    - **Dependencies**: Task: Commit and expose fresh intent for ordinary guidance
  - [ ] **Task: Report matched rollout outcomes**
    - **Description**: Compare settled normal builds and report convergence, usage coverage, and cost using the rollout measures.
    - **Acceptance criteria**:
      - [ ] The report includes cohort sizes, exact, bounded, and unknown size coverage, band crossings, convergence, failures, and list-price cost coverage without substituting CI or projected savings for observed outcomes.
    - **Dependencies**: Task: Exercise scripted dispatch and regression paths; operator rollout
