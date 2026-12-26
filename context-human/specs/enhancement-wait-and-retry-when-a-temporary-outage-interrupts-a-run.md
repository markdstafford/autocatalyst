---
created: 2026-12-26
last_updated: 2026-12-26
status: draft
issue: 285
specced_by: autocatalyst
---
# Enhancement: Wait and retry when a temporary outage interrupts a run

## Parent feature

[Merge the target branch and verify before human review](feature-merge-the-target-branch-and-verify-before-human-review.md) brings a candidate up to date and checks it before review or publication. This change also applies to model steps in the [run workflow](feature-run-workflow-phases-and-expected-path.md). It builds on [host verification confirmation](enhancement-host-verification-confirmation.md), [repair session retries](enhancement-repair-session-retries-and-candidate-verification.md), and the [existing repair recovery pause](enhancement-continue-after-no-fix-repair.md).

## What

When a known temporary failure interrupts a run, Autocatalyst waits and retries the affected operation for a limited time. If a subscription provider needs attention, the run tells the operator what to fix and lets them continue the same step. If setup fails before a host verification rerun starts its check, the check's rerun remains unused. A parked run gives up its dispatch slot and verification lock. A restart does not reset the wait limit.

## Why

A brief outage can stop a healthy run, use its only verification rerun before a test starts, or send a healthy candidate to repair. Operators should be able to tell whether to wait, sign in, or investigate a permanent failure. Retrying must not duplicate a push or pull request change.

## User stories

- An operator can let a run recover from a short Git, code-host, or model launch outage without starting over.
- An operator can see why a run is waiting, when it can try again, and when it will stop waiting. The run appears under the matching waiting filter.
- An operator can fix a provider sign-in, account, or plan problem and continue the same step without approving work or replying to the model.
- An operator can keep the one host check rerun when setup fails and inspect the failure without starting a code repair.

**Delivery scope.** Use one shared wait protocol. Review the work in slices: durable waits with target and publication reads; model launch and provider attention; native rerun accounting. Defer disconnected-time accounting to a separate change, last. The first delivery does not satisfy that criterion. Keep #279 time limits, #282 CI rerun rules, #284 repair recovery, and existing repair and check attempt caps. Do not add settings, project hooks, or project output (ADR-035).

## Design changes

*(Added by design specs stage — frame as delta on the parent feature's design spec)*

```mermaid
flowchart TD
    A[Open run from list] --> B{Wait reason in detail}
    B -->|Temporary failure| C[See next try and limit]
    C --> D{Safe retry succeeds?}
    D -->|Yes| E[Same step continues]
    D -->|Limit reached| F[Run stops with a cause]
    B -->|Provider needs attention| G[Fix access on the execution host]
    G --> H[Select Continue]
    H -->|Access confirmed| E
    H -->|Still blocked| B
    B -->|Cancel run| I[Existing cancel confirmation]
```

- **Run list:** Keep the current step and in-progress status. Show **Waiting on system** or **Needs attention**, a short reason, the next try or **After you select Continue**, and the deadline. The waiting filter uses the displayed class, not the underlying step class. A stopped run shows its failure, not a stale countdown.
- **Run detail:** Show the operation, provider when applicable, safe cause, retry count and limit, and absolute next-try and expiry times. Example: **Cannot reach the target branch · Retry 2 of 6 at 10:04 · Stops retrying by 10:08.** Show **Waiting for a dispatch slot** if due but not admitted. Once a probe or retry runs, say so rather than showing it as still queued. A manual wait does not show a scheduled retry time.
- **Provider attention:** Show **Sign in to Codex/Claude**, **Switch to the account configured for this provider**, or **Use a plan allowed by this provider**. The operator uses the provider's normal sign-in on the execution host under the service account. Autocatalyst does not ask for credentials. **Continue** checks access; it is not a reply, approval, or guidance. Disable it while a probe is pending, during the probe cool-down, or for a viewer without permission. Keep **Cancel run** available to an authorized operator. Refresh detail after a stale action.
- **Host check rerun:** Activity shows the original failed check and separate setup diagnostics with **Check not started; rerun not used** when that is proved. Never show that label for an ambiguous launch. Do not offer code repair for a technical stop in rerun setup. If the rerun starts, use the existing attempt-2 rows and outcome labels for the actual check.

## Technical changes

### Affected files

*(Populated during tech specs stage — list files that will change and why)*

- `apps/control-plane/src/{publication-git,native-verification,reviewed-execution-dispatcher,server}.ts` — preserve safe signals, drain processes and release locks before parking, journal check launches, and restore waits before ordinary dispatch.
- `packages/core/src/{orchestrator,execution-run-unit-of-work,early-draft,pr-open-handler,pr-publication,pr-repair-worker,pr-lifecycle,pr-ci-repair,code-host,repair-lane,run-verification,build-pause-verification}.ts` — carry typed outcomes, including those in the live PR repair worker, and resume only the recorded operation. Update the repair convergence launch and settlement paths they use.
- `packages/persistence/src/{domain-repositories,repair-lane-repository,pr-ci-repair-repository}.ts` — claim and park the open occurrence, release repair ownership transactionally, and filter by effective waiting class before paging.
- `packages/github-issue-tracker-adapter/src/gh-exec.ts` and `packages/github-code-host-adapter/src/{github-code-host,github-required-checks}.ts` — preserve typed failures for covered reads without changing issue intake or write semantics.
- `packages/codex-agent-adapter/src/{codex-app-server,codex-auth}.ts`, `packages/claude-agent-adapter/src/{claude-agent-adapter,subscription-auth}.ts`, and execution provider failure types — distinguish launch, transport, protocol, sign-in, and configuration outcomes.
- `packages/core/src/{control-plane-service,routes,run-events}.ts`, `packages/api-contract/src/{run,run-operator-actions,run-events,verification-activity,openapi}.ts`, `packages/sdk/src/client.ts`, and `apps/web/src/runs/` — expose safe wait state, Continue, and setup evidence. Human-owned contract edits are listed separately below.

### Changes

*(Added by tech specs stage — frame as delta on the parent feature's tech spec)*

#### Introduction and overview

Baseline checked at `2de939dc`. `publication-git.ts` collapses failed `readTarget` and `readSource` calls to the same `null` as an absent ref. `orchestrator.ts`, `early-draft.ts`, and `pr-open-handler.ts` contain more than 40 such calls, including equality checks that interpret `null` as drift. The orchestrator also imports the live `pr-repair-worker.ts`: it stops as `repair_target_verification_failed` for an unreadable target and `repair_remote_unverified` for an unconfirmed PR read before publication. Its recovery path can also stop on unconfirmed observations. An integration fetch failure without a live process hold returns `target_unverified`; ordinary verification blocks at once as `verification_target_unavailable`, exact verification as `publication_unproved`. Neither reports the underlying cause. `pushCandidate` also collapses failed confirmation into `unverified`.

`codex-app-server.ts` conflates spawn failure, stdio closure, protocol error and rejected RPC in `process_launch_failed`. It drains or ignores stderr and drops exit code and signal. Claude uses the same error for missing SDK and premature active-turn EOF, though some transient failures have typed SDK or loopback-proxy evidence. `execution-run-unit-of-work.ts` sleeps inside dispatch for `transient_provider_failure` (two retries by default, after 2 s and 4 s) and returns separate `repairSessionFailure` evidence for repair. `provider_auth_failed` alone does not distinguish sign-in from a refused credential. Codex preserves typed missing/expired sign-in, account mismatch and disallowed plan; the Claude subscription probe reduces all failures to false.

Only a qualifying first check failure admits the native rerun. Native verification records attempt 2 before its setup; a failed setup returns `failed` and can admit repair. A project command's exit code or output does not establish an outage. `RunDispatchQueue` holds a slot until work settles; native verification holds a workspace lease and a project verification place. Reuse the checkpoint and guarded wake patterns from native admission and #284's `ci_check_pending` wait. Do not route through the #284 decision or change its rules. `domain-repositories.ts` currently filters by catalog steps with a special case for `ci_check_pending`; changing only the displayed status would misclassify both kinds of operation waits in filtered lists.

#### System design and architecture

```mermaid
sequenceDiagram
    participant A as Adapter or host verifier
    participant O as Orchestrator
    participant S as RunStep checkpoint
    participant Q as Dispatch queue
    A-->>O: Typed failure and safe continuation
    O->>S: Park the open occurrence with its deadline
    O-->>Q: Settle work and release slot
    Note over O,S: Startup restores wait; timer or Continue makes it due
    O->>Q: Admit when due
    Q->>S: Claim same occurrence and recheck custody
    Q->>A: Retry only the recorded operation
```

#### Detailed design: classify at the source

A ref read returns `found(fullSha)`, `missing`, or a typed failure. A PR lookup reports absence only from a validated success or definite provider not-found evidence where that lookup allows absence. A permission-masked 404 is not proof that a known PR vanished. A failure carries an allowlisted source, operation, cause and disposition (`retry`, `needs_attention`, or `stop`). The host separately checks whether retry is safe. Cancellation and custody holds take precedence.

| Source | Retry signals | Stop or ask a person |
| --- | --- | --- |
| Git `ls-remote` and integration fetch | Explicit command timeout, typed transient transport errno, or bounded C-locale Git/curl/SSH diagnostics for DNS failure, reset/refusal, timeout, or HTTP 408/429/500/502/503/504. Match a known transport diagnostic, not a bare number or word. Retry fetch only after the process group stops, the temporary ref is retired and no merge started. | Empty successful lookup or explicit missing fetch ref is `ref_missing`. Auth refusal, TLS trust or SSH host-key failure, malformed refs/replies and local custody errors stop. |
| GitHub PR and check reads | Typed subprocess timeout; known DNS/transport failure; HTTP 408/429/500/502/503/504; 403 only with explicit rate-limit evidence. Parse a bounded status/header or known `gh` diagnostic on the read path. Keep a valid `Retry-After` as a timing hint. The current `Could not resolve` mapping and broad `provider_unavailable` code are not reliable signals. | 401, ordinary 403, missing/inaccessible resources, missing CLI, malformed response and unsupported capability stop or use existing definite-absence paths. Do not change write handling. |
| Codex app-server | Spawn `EAGAIN`, `EMFILE`, `ENFILE`; bounded initialize timeout; pre-submission `EPIPE`, reset or confirmed unexpected stdio closure. For a terminal failure of the owned turn, allow structured `httpConnectionFailed`, `responseStreamConnectionFailed`, `responseStreamDisconnected`, or `responseTooManyFailedAttempts` only with absent or allowlisted transient HTTP status and a verified fixture from the pinned protocol. | Typed missing/expired sign-in, wrong account and disallowed plan need attention. Missing/unsupported binary, invalid protocol, unclassified RPC refusal, explicit permanent status, and bare mid-turn closure without corroboration do not retry. |
| Claude Agent SDK | Same typed spawn errno where exposed; terminal connection errno or allowlisted HTTP status; terminal `rate_limit`, `overloaded` or `server_error` correlated to the failing turn, or independently typed loopback transport/HTTP evidence for that turn. An SDK retry notice is not a terminal failure. | Missing SDK/binary, invalid result, unsupported configuration and uncorroborated EOF stop. For subscription, affirmative vendor logged-out evidence means sign-in; a proved account mismatch or explicit organization/plan restriction gets its own message. A failed/malformed probe is not proof of sign-out. A generic 401 or API-key refusal is not a sign-in pause. |

Unknowns stop because an exit code, generic error, silence or unrecognized protocol event cannot distinguish an outage from misconfiguration or ambiguous work. Use fixed causes: `dns_unavailable`, `connection_unavailable`, `operation_timeout`, `rate_limited`, `service_unavailable`, `launch_resources_unavailable`, `launch_transport_closed`, `model_transport_failed`, `ref_missing`, `access_refused`, `invalid_configuration`, `runtime_missing`, `unsupported_runtime`, `invalid_protocol`, `unknown_failure`, `setup_failed_before_check`, `sign_in_required`, `account_mismatch`, and `plan_not_allowed`. Inspect bounded diagnostics only in memory. Retain a normalized exit or signal category if useful, not raw process output or provider error text.

#### Detailed design: one persisted wait

Store a versioned private `operationWait` in the existing open RunStep checkpoint JSON. No new table, column, setting or scratch-based authority. Use one active wait per occurrence. Store mode (`retry` or `provider_attention`), state (`waiting`, `ready`, `claimed`), a bounded logical operation key, safe cause, first failure and next-try times, absolute deadline, consumed retries and cap, generation, and a typed continuation. Bind the continuation to tenant/run/step and to applicable role/round, repair decision and ordinal, command index, candidate/target, provider profile and effect journal. Reference existing checkpoint evidence rather than copying commands, diagnostics or credentials. Preserve unrelated checkpoint fields; old rows have no wait and require no backfill.

| Operation | Automatic retries after the initial failure | Admission limit |
| --- | --- | --- |
| Remote read or fetch | Six: 2, 4, 8, 16, 32 and 60 seconds after the preceding failure. Use the later of backoff and valid `Retry-After`. | Five minutes from first failure. No retry at or after the deadline. |
| Provider launch or safe terminal transient failure | Two: 5 seconds after the first failure, then 45 seconds after the first retry fails. | Five minutes from first failure. |
| Rerun setup preparation | Two: 5 seconds after the first failure, then 45 seconds after the first retry fails. | Five minutes from first failure. |
| Provider attention | No automatic probe. An authorized Continue requests one probe. Space probe starts by at least ten seconds and allow only one in flight. | 24 hours from the first provider-attention pause for the operation. |

The second model or setup retry is due about 50 seconds after a fast initial failure. That lets a 30-second outage clear without increasing the retry count. The first retry still covers a brief blip. This replaces the host's in-memory transient provider loop, including existing transient callers. In repair, provider outages use the same two relaunch slots per role and round, not two extra slots inside the convergence engine. Preserve existing eligible malformed-result and proved no-submit fallback behavior within the same relaunch accounting; neither refills it. Provider-internal retries stay inside the existing time limit; host recovery starts only after the prior call settles.

Persist absolute UTC times before yielding. Time offline and in the queue counts. The deadline bounds admission, not the duration of an admitted call; existing command and turn limits are unchanged. A failed admitted call cannot schedule another retry after expiry. Only completion and progress to a different logical operation clears the operation's budget. Restart, re-entering preflight, duplicate wake, changed cause, and a provider-attention detour do not refill it. Keep the original automatic retry deadline and count through an attention pause. A successful access probe releases the blocked operation if safe; it does not grant a fresh automatic retry budget. An unsuccessful probe leaves the original attention deadline in place, unless it proves a permanent refusal, which stops.

Commit park/claim by compare-and-set on the open occurrence, checkpoint and generation under the run mutation guard. Park repair and release its owner in the same transaction, preserving the ordinal, candidate, and any publication marker. Wait only once the relevant child or provider has stopped and workspace locks and verification places are released. If stop or cleanup cannot be proved, use the existing hold path. Settle the work promise; timers hold no dispatch slot and do not hold the run mutation lock.

Restore waits before native or repair startup redispatch. Rearm future wakes, admit due work at most once and settle expired waits without another call. At claim, check the deadline and consume the retry before I/O. After a crash at claim, count that retry. Re-admit only a proved read-only or unstarted continuation within its remaining budget; confirm journaled external effects read-only, or use existing interruption rules. A missing receipt is not proof of no effect. Before work, recheck authorization, open generation, workspace and lease state, and pinned inputs. Cancel or supersede invalidates the wake and aborts active work through existing cancellation. A result from a stale claim cannot advance the run.

#### Detailed design: remote reads and publication

- Migrate all dispatch-time target/source reads and integration fetches that gate build, verification, repair, testing-guide custody, draft create/sync/promotion, exact candidate refresh and PR finalization/open/update/confirmation. Explicitly include `orchestrator.ts`, `early-draft.ts`, `pr-open-handler.ts`, `pr-repair-worker.ts` and internal `publication-git.ts` push preflight and confirmation. A confirmed different SHA follows the existing drift path. Missing target uses the target-unavailable stop with `ref_missing`; missing source is valid only where the precondition permits absence.
- Migrate paired GitHub lookups by branch, reads by number, head/base/repository/open/draft/content validation, and required-check reads where they authorize or stop dispatch. Propagate typed read failures through `pr-lifecycle.ts`, the repair worker's `observe`/`inspect` and recovery paths, and any authorization callbacks. A transient failure is not `null`, drift, denial, clean CI or absence. Optional diagnostics and job logs do not park a run. Background refresh, #282 CI polling and #284 retain their schedules and deadlines; an unavailable read supplies no new evidence. A synchronous human gate preflight that cannot prove its binding returns a retryable `409` without accepting approval. Never queue approval for replay.
- In the live PR repair worker, persist the exact integration, pre-publication observation, or confirmation continuation on its current occurrence. Use a guarded park/reclaim transaction in the PR repair repository for the same decision and ordinal. Preserve the recorded built or reviewed candidate, refresh count, and any push receipt. Startup and legacy recovery must honor that wait before choosing the worker's interrupted/unverified stop. On wake, re-observe the bound PR and resume the read or fetch; do not re-enter the build or admit a repair. A post-push continuation is confirmation-only, even if the process crashed before recording acknowledgment.
- Once a write may have reached the remote, park confirmation, not the write. Before push, PR create, content update or promotion, persist the intended effect and exact binding. Extend existing journals only where markers are missing. Persist the Git update acknowledgment before the post-push read, distinguishing accepted update, already present, unchanged and unknown. After a wait, read source, target and matching PR identity/state/content as applicable. Keep existing custody requirements: a matching SHA cannot manufacture a push receipt, and an absent or stale read cannot authorize resending an uncertain write. Stop as unproved at the limit or follow the existing confirmed drift/terminal path. Issue a later distinct write only after earlier effects are resolved and current guards pass. Reuse validated model output for confirmation; do not rerun the model.

#### Detailed design: provider attention and repair accounting

Use the existing open occurrence: `spec.author` for spec, `implementation.build` for build, `repair` for repair, `implementation.testing_guide` for the guide, `docs.update` for docs and `pr.finalize` for PR model work. The live PR repair worker also runs model work at its existing build/finalize occurrences; it keeps that same occurrence and decision. Apply the same rule to other model steps using these adapters. `pr.open` and draft publication use remote-read waits, not AI sign-in, for GitHub access. Do not route through `spec.awaiting_input` or `implementation.awaiting_input`. Provider attention rejects run replies, including generic guidance, without advancing or storing a model input. Operators can continue only through the separate access check or cancel the run.

Resume only the interrupted role and round at a durable boundary. Use a new session ID and result slot. Keep validated results, committed work and review obligations. Verified conversation history may seed a new turn only when existing custody rules pass and the interrupted prompt is proved not submitted. Do not reattach to or resubmit an active turn. After submission, a fresh attempt requires proof the old process stopped, its local effects were restored to the recorded baseline or safely settled by existing repair rollback, and no external mutation may have occurred. Otherwise stop with the existing interruption/custody reason.

An outage does not open a lane, advance a repair ordinal, increment an admission counter, or supply a code failure. A pre-edit reservation stays available for its first edit when the provider or read recovers; represent an outage-only stop before any edit as unspent, not a spent code attempt. Keep any charge already earned by code work and retain its candidate. On exhaustion report a technical stop and its cause, not `repair_exhausted`. Preserve the existing cap and the rules that can admit the next code attempt.

#### Detailed design: native rerun preparation

Keep the initial failed check and reserve nominal attempt 2 for that command index. Distinguish `preparing`, `check_launch_intent`, and `check_started`. Write the intent before spawn; only starting the check spends the rerun. A definitive no-spawn result proves it remains unused. An ambiguous launch fences the allowance and cannot be retried automatically. Store bounded preparation diagnostics separately from the unique `(commandIndex, attempt, phase)` result rows, using existing protected log custody. Preparation neither certifies a pass nor supplies a repair handoff.

If attempt-2 setup exits normally nonzero before the check starts, retry preparation only after proving process stop, tracked state, log persistence and cleanup. Do not infer a network cause. Retire scratch and release the leases and place before parking. On wake, check occurrence, declaration, candidate, integration receipt and live target. Use fresh scratch under normal admission. Resume that command's preparation without rerunning the initial check or previous commands. If the budget expires or both setup retries fail, stop as `verification_rerun_setup_failed` with the rerun unused. No automatic code repair or fresh verification occurrence follows. An explicit recovery, if eligible, uses existing guarded recovery, not an automatic budget refill.

For setup timeout, cancellation, signal/output cap or custody failure, keep existing stop or hold rules and timings, but do not repair on that rerun's setup evidence. Record unused only when check launch is disproved. Startup restores **parked** preparation even though the original check ran; it does not relaunch a setup or check interrupted in flight. Initial setup policy is unchanged. Apply to native implementation/PR verification, repair and last-candidate verification, and build-pause diagnostics. Diagnostics stay attached to the original question and cannot admit repair. VM verification and CI reruns are unchanged.

#### API, filtering, security and observability

GET `/v1/runs` and GET `/v1/runs/:id` expose optional `operationWait`: mode, safe operation/cause, optional provider, state, `since`, `deadlineAt`, nullable `nextTryAt`, retry count and cap, and an opaque wait ID for the attention action. Only the bound open occurrence can supply the projection. No private checkpoint, provider or publication internals are serialized.

Derive one **effective `waitingOn`** value from authoritative state: terminal runs keep their terminal class; an active #284 CI wait keeps `system`; otherwise a valid open operation wait supplies `human` for provider attention or `system` for automatic retry; otherwise use the catalog. Keep the effective class while the claimed operation is settling, with a separate state label for active work. Use this same precedence for run list rows, detail, run events and `waitingOn` filters. In `domain-repositories.ts`, match the tenant/run/current open occurrence and versioned wait before filtering in SQL, before limit and cursor selection. Exclude overridden rows from their old catalog class. Preserve existing status and project filtering and let those filters combine with effective `waitingOn`. Use the same selected state for the list projection, preserve ordering and cursor format, and share semantics with the detail and event mapper. Emit a post-commit run invalidation on park, claim and clear even without a step change, carrying the effective class for that committed state. Do not use displayed `waitingOn` as reply or gate authority.

Add `POST /v1/runs/:id/continue-provider` with strict `{ waitId }` and a `202` response containing the projected run. Require existing operator authorization and a human principal. Check the generation and deadline under the run guard. Return `400` for invalid input, `401` for no authentication, existing visibility/policy `403`/`404`, and safe `409` for stale/expired/wrong-kind waits, a pending probe, or cool-down. Use standard sanitized service errors otherwise. Duplicate actions never dispatch twice. Register the SDK method and OpenAPI shape together.

Log parked, claimed, probe denied, resumed, expired and canceled with lifecycle IDs, provider kind, closed operation and cause, retry count and deadline. On exhaustion preserve the safe cause in run failure detail and logs; for example, target unavailable with `dns_unavailable`, or launch failed with `launch_resources_unavailable`. Never include raw stderr, response bodies, paths, account names, remote URLs, tokens or arbitrary provider codes in these events or wait payloads. Existing protected verification logs remain behind their existing access rules. Track wait durations and outcomes by source and safe cause without adding alerts or settings.

#### Testing plan, alternatives and risks

Use an injected wall clock and scheduler, scripted adapters and process fixtures, real SQLite restart tests, and web tests. Exercise production admission and checkpoint paths. Assert counts for model launches, edits, check launches and writes. Include races between cancellation, expiry, claim, restart and late results; exercise the push crash both before and after acknowledgment. Put sensitive sentinels in diagnostics and assert they are absent from wait logs, checkpoints, events and API payloads.

Sleeping inside dispatch would consume capacity and forget limits after restart. Reusing a human guidance step would confuse provider access with an approval or question. Replaying a whole step would risk duplicate effects. A small typed continuation costs more but makes that boundary explicit. Inventory covered read sites and test that no transient failure takes a drift path. Compare SQL filter results with detail and event projections so pagination cannot conceal a mismatch.

#### Deferred: disconnected time

The checkout pins Codex CLI 0.171.0 and Claude Agent SDK 0.3.177; the installed CLI version and SDK declarations match. Codex's local stdio `error`/`close` proves a client transport fault. The pinned binary includes response-stream error variants, and the adapter consumes `turn/completed`, but neither observation proves paired model disconnect/reconnect boundaries. Require pinned wire fixtures before classifying any structured turn code; a binary string is not a wire contract. Claude's `SDKAPIRetryMessage` gives attempt, `retry_delay_ms` and nullable `error_status`; its `SDKStatus` reports requesting or compacting, not reconnection. A retry notice describes one attempt, not a measured disconnected interval. Codex `watch` and Claude live `turn` use the existing per-turn timer (default 600,000 ms); Claude's fresh-query and live paths differ. No authenticated live outage was exercised for this spec.

Keep current timers. Retry only positively identified terminal failures at safe boundaries; parked time is between attempts, not time excluded from a running turn. Do not infer loss from silence or extend a turn using retry-delay hints. A separate follow-up must first qualify paired turn-bound loss/recovery signals or an authoritative measure of offline time. Only then specify a separate bounded exclusion and deterministic restart tests. If the providers cannot attest the interval, leave the criterion unmet rather than changing the timer.

#### Contract passages for owner approval

The owner approves the exact edits below before the build. The build copies them verbatim into the five listed concept files. No frozen spec or ADR changes. `api.md` changes because it describes the wait fields, the listing filter and the distinction between replies and operator actions.

**`context-human/concepts/orchestrator.md`, Recovery:** Replace the final paragraph beginning “If a run was waiting to verify” with:

> On startup, the service restores recorded operation waits with their original limits. This includes a wait to verify and a wait before a host rerun check starts, even if the first check already ran. It does not restart a command that was interrupted or may have started. Parked runs hold no dispatch slot or verification lock. After a write may have reached the remote, the service checks the result instead of sending the write again.

**`context-human/concepts/hitl.md`:**

1. Replace the opening paragraph under **Human-in-the-loop** with:

   > This concept explains how a person resumes a paused run and how an operator recovers a failed run. See `workflow` for review gates and `run` for step transitions. See `orchestrator` for dispatch and `execution-runtime` for restoring the workspace.

2. Under **One pause-and-resume mechanism**, replace the first paragraph, from “A run pauses whenever” through “involvement.”, with:

   > Review gates and model questions pause at a human step. The run shows what the person needs to act on. A reply is classified into a directive and the workflow decides the next step. Provider attention uses the same recorded operation wait as an automatic retry. It stays on the current work step and uses Continue, not a reply.

3. Under **The pause flavors**, replace the opening paragraph beginning “The flavors differ” with:

   > Each pause says why the run stopped and which action can continue it. The action depends on the kind of pause.

   After “The pause and the CI wait both survive a restart. Neither one holds a dispatch slot.”, insert:

   > A **provider attention pause** names the provider and says whether to sign in, switch accounts, or use an allowed plan. The operator fixes access with the provider outside Autocatalyst and selects Continue. Autocatalyst checks access before resuming the same step. This pause accepts no reply. Continue does not approve work or send guidance.

4. Under **Gates and `awaiting_input` carry the same waiting class**, replace the paragraph beginning “Every human pause” with:

   > Review gates and `awaiting_input` steps declare `waiting_on: human`. Their replies keep the rules for each step. A provider attention wait also shows that the run is waiting on a person, but it does not change the step's class or accept replies.

5. Under **Recovery is explicit**, replace the first paragraph, beginning “A run that has stopped”, with:

   > The service preserves non-terminal runs on startup. A recorded wait returns with its original limit. This includes a wait to verify and a wait before a host rerun check starts, even if the first check already ran. The service does not restart a command that was interrupted or may have started. Restoring a wait is not recovery of a failed run.

6. Under **Constraints and decisions**, replace the first bullet beginning “One pause-and-resume mechanism” with:

   > Gates and model questions use workflow steps and classified replies. Provider attention uses the recorded operation wait and the Continue action.

7. Under **Open edges**, replace the bullet beginning “An interactive credential prompt” with:

   > Autocatalyst does not collect provider credentials or embed provider sign-in. The operator fixes access outside Autocatalyst, then uses Continue.

**`context-human/concepts/run.md`, Steps and `waiting_on`:** Replace the paragraph beginning “The behavioral sets” with:

> The step catalog defines terminal steps, model steps and which steps can accept replies. A recorded wait does not change the catalog. A run with an automatic retry pending shows that it is waiting on the system. A provider attention wait shows that it is waiting on a person but accepts no replies. Continue checks access and resumes the same step. It does not approve work or answer a question.

**`context-human/concepts/api.md`:**

1. Under **Operator actions and feedback**, after the `request_changes` paragraph, insert:

   > `POST /runs/{id}/continue-provider` asks Autocatalyst to check access for the current provider wait. It takes that wait's `waitId` and returns `202` when accepted. A stale or ineligible wait returns `409`. This action is not a reply or approval.

2. Under **Reads and streaming**, replace “The listing filters by status and by project.” in the listing-row bullet with:

   > Run list rows and run detail include `operationWait` when an operation is waiting. It shows the reason, next try if scheduled, and deadline. The listing filters by status, by project and by the effective `waitingOn`. List rows, detail and run events show that same `waitingOn` value, even when the underlying step has a different waiting class.

**`context-human/concepts/workflow.md`, `build` is the closing implementation step:** Append:

> A host verification check still gets at most one rerun. If the rerun's setup fails before the check starts, the rerun remains unused. Autocatalyst may retry setup within a separate limit. It does not start a repair for that setup failure.

## Task list

*(Added by task decomposition stage)*

- [ ] **Story: Wait without losing the run**
  - [ ] **Task: Persist and restore operation waits**
    - **Description**: Add the typed checkpoint, guarded scheduler and restart handling. Park repair without changing its ordinal or retaining the writer.
    - **Acceptance criteria**:
      - [ ] Restart preserves the time due, deadline and consumed count; restart after expiry launches nothing.
      - [ ] With one dispatch slot, two runs can park and a third can run. Neither parked run holds a verification place or lock.
      - [ ] Duplicate wake, cancellation during wait or claim, and late outcomes cannot advance stale work.
    - **Dependencies**: None
  - [ ] **Task: Project and filter effective waiting state**
    - **Description**: Update SQL filtering before pagination, shared read/event semantics, API types and existing list/detail status views.
    - **Acceptance criteria**:
      - [ ] With multiple cursor pages containing parked and ordinary runs, `human`, `system`, `ai`, and their combined filters return matching rows without omitting overridden rows or including them in the old class. Include #284 CI waits, clear/cancel and terminal rows.
      - [ ] Status and project filters still work alone and in combination with effective `waitingOn` across pages.
      - [ ] List rows, detail and events agree through park, claim and settlement. List and detail show the reason, next try or manual action, and deadline without exposing the checkpoint.
    - **Dependencies**: Task: Persist and restore operation waits
- [ ] **Story: Retry remote reads without repeating publication**
  - [ ] **Task: Classify and park target and source reads**
    - **Description**: Introduce typed Git observations and migrate target/source and integration guards.
    - **Acceptance criteria**:
      - [ ] A temporary target failure then success continues the same step; repeated failure stops at the earlier cap with the safe cause.
      - [ ] Missing branch, true SHA drift and refused credentials do not wait. A fetch parks without a live process or private ref.
    - **Dependencies**: Task: Persist and restore operation waits
  - [ ] **Task: Confirm publication after a failed read**
    - **Description**: Carry typed GitHub read outcomes through publication and preserve effect intent/acknowledgment before confirming remote state.
    - **Acceptance criteria**:
      - [ ] Outage immediately after a push leads to read-only confirmation and exactly one push. A crash before acknowledgment cannot manufacture a receipt.
      - [ ] Ambiguous create/update/promotion or mismatched remote state cannot cause a blind second write. CI and human gate semantics are unchanged.
    - **Dependencies**: Task: Classify and park target and source reads
  - [ ] **Task: Resume live PR repair reads**
    - **Description**: Park the PR repair worker's transient fetch, target and PR observations on the current occurrence. Reclaim the same decision and resume the recorded pre-publication or confirmation operation.
    - **Acceptance criteria**:
      - [ ] In `pr-repair-worker.ts`, the target read fails then succeeds, including across restart, without a new repair attempt, repeated build or repeated review. The PR observation path also tolerates a temporary failure.
      - [ ] A parked post-push worker observes only; a permanent absence or mismatch takes the existing stop path. The repair's ordinal, admission count and published receipt remain intact.
    - **Dependencies**: Task: Confirm publication after a failed read
- [ ] **Story: Recover model launch and provider access**
  - [ ] **Task: Preserve safe model failure signals**
    - **Description**: Add narrow Codex and Claude classifications using typed process, turn and auth fixtures for pinned versions.
    - **Acceptance criteria**:
      - [ ] Launch resource failure is distinct from missing SDK/binary, bad protocol, generic EOF and refused credentials. Diagnostic sentinels never leak.
      - [ ] Sign-out, wrong account and plan restriction remain distinct from a failed probe and API-key refusal.
    - **Dependencies**: None
  - [ ] **Task: Resume safe model attempts on the shared budget**
    - **Description**: Replace in-memory transient sleeps, share the two relaunch slots with repair, and resume only a guarded role and round.
    - **Acceptance criteria**:
      - [ ] Under an injected clock, fast launch failures at 0 and 5 seconds recover on the retry at 50 seconds after a 30-second outage. Persistent failure stops after two retries with the safe cause; a missing SDK launches no retry.
      - [ ] No new repair attempt is charged for an outage. Ambiguous interrupted turns do not replay, and existing caps and turn durations are unchanged.
    - **Dependencies**: Task: Persist and restore operation waits; Task: Preserve safe model failure signals
  - [ ] **Task: Continue after provider attention**
    - **Description**: Add the protected access check and UI copy on the existing work occurrence.
    - **Acceptance criteria**:
      - [ ] Signed-out spec, build, repair, testing guide, docs and PR model calls pause on their own occurrences and resume there after sign-in. Ordinary replies, guidance and approvals do not continue them.
      - [ ] A stale or concurrent Continue, probe failure, restart, cancellation and expiry cannot refill a budget or bypass authorization.
    - **Dependencies**: Task: Resume safe model attempts on the shared budget; Task: Project and filter effective waiting state
- [ ] **Story: Preserve an unstarted host rerun**
  - [ ] **Task: Separate rerun preparation from check launch**
    - **Description**: Journal preparation and launch separately, keep setup diagnostics and use the shared wait without rerunning attempt 1.
    - **Acceptance criteria**:
      - [ ] Setup fails at 0 and 5 seconds and can recover at 50 seconds, starting exactly one rerun check. Permanent setup failure stops within budget with the rerun unused and no repair handoff.
      - [ ] Restart restores parked preparation without repeating the original check. Restart at an ambiguous launch, timeout, cancel and cleanup failure cannot replay a possibly started check or admit repair from setup evidence.
    - **Dependencies**: Task: Persist and restore operation waits
  - [ ] **Task: Verify integration and copy approved contracts**
    - **Description**: Run the focused adapter, persistence, control-plane and web suites. Copy the owner-approved edits and update the agent code map and durable notes.
    - **Acceptance criteria**:
      - [ ] Production-seam coverage includes restart, cancel, slot/lease release, filtered pages, after-push observation, live PR repair reads, every attention position and rerun launch accounting.
      - [ ] Each approved edit appears verbatim in the five named concepts and conflicting wording is removed as specified. No project changes, settings, CI rerun rules or command/turn time limits change.
    - **Dependencies**: Task: Resume live PR repair reads; Task: Continue after provider attention; Task: Separate rerun preparation from check launch

Disconnected-time accounting follows separately after provider signal qualification. It is not an implementation task in this delivery.
