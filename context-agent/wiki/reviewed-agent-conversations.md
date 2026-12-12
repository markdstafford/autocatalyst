# Reviewed agent conversations

## Boundaries
- Only reviewed convergence supplies an occurrence and workflow to the continuity port. Router-selected profile and effective workspace policy are host inputs. A fresh dispatch without retention invalidates a prior exact-key slot; a different role or producing step cannot. The PR binding is separate from the scope digest.
- Slot admission requires both SQLite workspace generation and a host proof of the run directory, repo and scratch instances, linked worktree, and (in server composition) owning Git repository. A same-path replacement or explicit start-over fences prior completions. Do not infer handles from checkpoints, tool output, Sessions, or scratch.
- The runner hands native IDs back privately. Publish a handle only after current completion, result acceptance, attempt recording, and ownership recheck. Slot publication failure does not replace an otherwise accepted result.
- Scope custody is separate from workspace enrollment. The marker is host data outside the declared roots. Reclamation must not use PID absence as exit evidence. The existing guarded pruner leaves unknown writers untouched, including orphaned pre-handle scopes. Do not point `CODEX_HOME` or Claude config at a scope and call that confinement.
- Production reviewed dispatch and `pr.finalize` share the fresh-session resolver. For either built-in Claude auth path, match the SDK version, CLI version, OS, architecture and auth path against the independent release list before setting `persistSession: false`.
- `pr.finalize` never takes a slot or a handoff. Read the integrated commit copy and pinned diff under an attempt-specific scratch directory. Symlinks and gitlinks are described rather than followed. A result from a previous occurrence does not establish an attestation or a valid freeze.

## Disk-backed retention qualification

| Runtime/configuration | Evidence | Release status |
| --- | --- | --- |
| Codex App Server 0.171.0, enterprise and business account modes | Executable protocol fixtures verify persisted start, resume, and historical-event exclusion. A no-inference probe of the actual 0.171.0 binary in an empty isolated home verified `thread/resume` returns JSON-RPC `-32600` and the exact requested missing-rollout message. On macOS arm64, a disposable ChatGPT Business sign-in passed a live ephemeral turn, a persistence positive control, and exact recall in a new App Server process. | Fresh-only; no entry |
| Claude Agent SDK 0.3.177 bundled launch; subscription host CLI 2.1.328 | SDK-option fixtures verify explicit persistence, resume, root matching, replay exclusion, and the verified-fresh flag. A scoped subscription smoke test passed native no-write, a persistence positive control, and recall from a fresh SDK process. The bundled API-key path and production custody remain unverified. | Fresh no-history verified for subscription on macOS arm64; retention unqualified |
| Host transcript custody | Local production-composition fixtures verify exclusive leases, restart reconciliation, and refusal to reclaim on bridge-process exit or mismatched writer/group evidence. Previous disposable native tests passed scoped start and resume, but did not qualify this production supervisor, the cross-workspace filesystem boundary, or a whole-service restart. | No production retention admission |

The managed build sandbox denies loopback listeners (`EPERM`), and the round 2 network probe could not resolve `api.anthropic.com`. Do not infer the Claude non-persistence override from the SDK method signature, substitute the scripted launch for native inference, or enable a retained build without the exact host qualification. The unverified ordinary Claude path executes with shipped options and never imports or saves a reusable handle. Arm B blocks for unverified non-persistence.

The local macOS arm64 build resolved SDK 0.3.177 with subscription CLI 2.1.328 and bundled CLI 2.1.177. The live subscription smoke used the normal macOS home for Keychain access and a separate Claude config signed in through Anthropic. A tool-free fresh turn wrote no transcript, a persistent positive control wrote a transcript only under the scoped config, and a third turn in a new SDK process recalled the exact synthetic marker without receiving it in the prompt. The prior default-config smoke also left no transcript for its fixture workspace. These checks establish native subscription behavior for this build. They do not establish production isolation, same-role admission through the control plane, writer termination, or the matched comparison. No Anthropic API key was configured. The tested macOS arm64 Claude subscription build is listed for fresh non-persistence. The retention release list remains empty.


## Proposed tool isolation

Disposable permission tests on macOS arm64 showed that the pinned Codex App Server named permission profile could deny a synthetic history directory without revoking workspace reads for either role. Claude's built-in file denies and enforced Bash sandbox denied the same kind of probe. The adapters now apply these boundaries to protected fresh turns as well as retained turns. Dedicated provider sign-in homes are never inherited by fresh fallback or publication review. The control-plane launcher changes only the leased history paths; it never creates or copies sign-in credentials.

## Host launch and restart verification

Use only an execution host with an existing supervisor that can isolate a native writer and **all** descendants, and preserve evidence independently of the control plane. Without that service, keep retention disabled. Configure `AUTOCATALYST_NATIVE_HISTORY_SUPERVISOR` as a canonical absolute path to its trusted executable bridge and `AUTOCATALYST_CODEX_BUSINESS_HISTORY_HOME` and/or `AUTOCATALYST_CLAUDE_SUBSCRIPTION_HISTORY_HOME` as separate canonical, owner-only homes outside the workspaces. Sign in through the vendor binaries while no service or other writer is active; do not point fresh login, an interactive client, or another service at these homes. The native lease will not replace an ordinary history directory. Do not delete an unverified marker or follow a history link by hand.

The bridge interface is `autocatalyst.native-history.v1`. The control plane runs it directly, not through a shell. It accepts:

| Invocation | Required host behavior |
| --- | --- |
| `describe PROVIDER HOME` | Return JSON with `protocol`, `provider`, `home`, canonical native `executable`, `version` (`0.171.0` or `subscription:0.3.177:2.1.328`), executable `sha256`, exact `confinement` identity, `historyToolIsolation: "all_launches"`, opaque `accountBinding`, `credentialRevision`, `storageNamespace`, and Codex `accountEmail`. Verify current first-party sign-in, account/organization, host policy and binary, rather than reading an unchecked configuration echo. Credential/account changes must change the binding or revision. Return no tokens. |
| `reserve WRITER GROUP TENANT RUN GENERATION` | Reserve this exact tuple durably for a single supervised launch. Return JSON with `protocol`, `writerIdentity`, `descendantGroup`, `tenant`, `runId`, `generation`, and `state: "reserved"`. |
| `run WRITER GROUP TENANT RUN GENERATION PROVIDER HOME SCOPE EXECUTABLE SHA256 CONFINEMENT ACCOUNT REVISION NAMESPACE -- ARGS...` | Verify the live reservation, home and scope ownership, binary, current account/binding/revision and confinement again. Launch the actual native process inside the supervised group exactly once, before it can fork or persist. Pass stdio to the native process without injecting bridge diagnostics into its protocol. Track it and descendants through EOF, signals, client disconnect, and control-plane crashes. Enforce that no agent tool or other writer can get at history, including via aliases, other provider homes, inherited subprocess metadata, or peer run roots. A tool sandbox that tests only the launching run's path does not qualify. |
| `seal WRITER GROUP TENANT RUN GENERATION` | Prevent future launch for this reservation; confirm the native writer and descendants really exited or that a known reservation was sealed without launching. Only then return the same tuple with `state: "sealed_and_exited"`. |
| `exited WRITER GROUP TENANT RUN GENERATION` | Read the durable sealed exit receipt, with the same fields as `seal`. Never mint a receipt for an unknown writer or on PID disappearance. If unavailable, return failure and leave the lease untouched. |

Use the host supervisor's inspection/termination mechanism to resolve an interrupted reservation. Restart recovery and guarded workspace reclamation use the same evidence; an unknown writer blocks only affected custody. Another run contending for the same dedicated home must go fresh until that lease is safe to release. A different home does not have to wait. Retain the bridge and its receipts while old scopes can still exist.

On the authorized host, set `AUTOCATALYST_LIVE_NATIVE_HISTORY=codex` or `claude`, `AUTOCATALYST_NATIVE_HISTORY_FIXTURE_ROOT` to an empty canonical disposable directory named `ac-native-history-*`, and `AUTOCATALYST_NATIVE_HISTORY_FIXTURE_MODEL` to an authorized model. Use a separately signed-in fresh configuration as well. Run:

```sh
pnpm nx test control-plane --skip-nx-cache -- native-history-launch.live.spec.ts
```

The fixture exercises the production lease composition and real adapters, recreates that composition before resume, verifies exact recall and a fresh independent role, and checks scoped deletion. Its test-only observation hook cannot add a production release entry. **Still required on the host:** restart the whole service with an active descendant, show the same receipt survives and unknown writers remain blocked, and resume a published slot after a clean service restart. For both roles and both providers, probe synthetic canaries in both homes, the current scope and a different run during protected fresh and retained turns, while confirming the intended workspace grants. Audit all local transcript paths with a persistence positive control; check the pinned Claude project lookup and no-write fresh override on the actual launch, role/tenant isolation, one Session per attempt, unchanged auth and approved tool policy, and guarded deletion. Record the exact passing build identity, or the specific failed check. The scripted helper used by the default test suite is not a trusted supervisor.

The Codex live-launch fingerprint sorts object keys before hashing. The App Server can return the same MCP server map in different orders between `config/read` calls, which must not invalidate the idle thread. Values and array order still affect compatibility.

## Docker-free macOS probes

A disposable launchd job stopped an ordinary synthetic child when the parent exited. A child that started its own session survived the parent and wrote a marker before exiting. The native sandbox could deny all forks, but the tested process-information restrictions still allowed the child to start a new session. A launchd job or a POSIX process group alone cannot satisfy the current descendant-exit requirement while preserving provider tool execution.

A separate live test used the same signed-in provider builds and a unique synthetic marker. Codex kept an ephemeral App Server thread alive for two turns. Claude kept a streaming SDK query alive with `persistSession: false` and sent two turns. Both returned the exact first-turn marker on the second turn, and the tests found no newly saved transcript. This supports an in-memory continuity design that starts fresh after a server restart. PR #206 uses this mode by default for the verified Claude subscription build and pinned Codex sign-in adapters on reviewed work. It keeps one accepted conversation per tenant, run, step, and role, with worktree, route, account, tool and CI repair PR compatibility checks. The service holds up to 16 resources and evicts the least-recently accepted idle one under pressure; an all-active pool declines admission. Idle leases last up to 48 hours with a 15-minute workspace check. Terminal transitions (including cancel), workspace rematerialization/reset, failed proof, and shutdown retire leases. Late callbacks cannot reinstall a retired resource. Missing or incompatible context receives the ordinary fresh handoff, as does the first turn after restart. PR final review uses a fresh connection. The native on-disk release list remains empty.

### Session reuse across rounds and CI repair (#212)

- The first spec author can claim provisionally. The spec engine settles the lease only after it accepts the expected kind/path and exact dispositions, stages the candidate, and checkpoints it. The path joins the compatibility check at that point, not at provider schema validation. Rejected candidates start over cold.
- Build compatibility keeps the PR identity separate from the generation/role/route/tool-policy key. The repair worker provides the exact repository, branch, PR ID and number after verifying the open PR/head, local candidate and repair ownership. Each role can adopt that binding once; subsequent reuse requires the same binding. Final review stays fresh.
- Query `reviewed_conversation_reuse` by attempt ID. `resume_selected` is intent; `resume_submitted` means the adapter crossed the prompt submission boundary, not a verified response. A refusal carries a fixed reason (e.g. `workspace_unverified`, `transport_closed`, `transport_error`, `pre_submit_timeout`, `account_changed`, `launch_changed`); the fresh attempt points back via `fallbackFrom`. The opaque conversation ID comes from the host, not the provider. A proven pre-submit refusal does not create a Session. Evidence is operational only and never authorizes a publication.
- Claude live turns are resumed for usage accounting. The query retains request/message IDs privately to filter replay, and the same live query keeps the previous successful per-model counters. A resumed pass reconciles their monotonic differences against its owned requests. Without a valid baseline, or after replay or inconsistent counters, coverage remains partial or unavailable. No native IDs leave the query. Close rather than truncate the identity history.
- The control-plane wire fixture (`src/integration.spec.ts -t "production reviewed Codex reuse"`) exercises real two-root provisioning, two spec/build rounds, actual idle subprocess close and fallback, and first CI repair on the same local, simulated PR. It checks that final review is fresh on both publication attempts. The build reviewer uses a fixture adapter: Codex with a strict Read/Glob/Grep build-review policy still fails closed rather than gaining a shell. The pool unit tests advance 14 hours on a controlled clock and cover exhaustion, retirement and later exact-PR matches.

The opt-in `reviewed-live-conversations.live.spec.ts` uses the production reviewed port, a real worktree and SQLite, and the actual provider transports. It covers repeated spec/build roles, a fixture-bound repair and cold final review across occurrences. Set `AUTOCATALYST_LIVE_MEMORY_PROVIDER` (`claude` or `codex`), `AUTOCATALYST_LIVE_MEMORY_MODEL`, and an independently signed-in `CLAUDE_CONFIG_DIR` or `CODEX_HOME`. Run `pnpm nx test control-plane --skip-nx-cache -- reviewed-live-conversations.live.spec.ts` on the authorized fixture host. This is an adapter/port smoke, not a remote CI or service acceptance test.

**Open verification:** The historic #157/#164 Codex fallback was not reproduced against the actual signed-in provider. The deterministic fixture identifies its intentionally closed child's refusal, not the historical trigger. A full signed-in Autocatalyst run with disposable issue/PR, both providers, a real pause longer than one hour, an actual pre-submit outage, and repair/usage evidence still needs an authorized host. No provider inference or real PR operations were used for the #212 implementation validation.

### Normal build rotation and durable handoff (#251)

- Only the ordinary workflow owner marks an implementer turn as normal build work. An accepted
  idle lease rotates on the next otherwise compatible normal admission at an exact request size
  or proven range minimum of at least 150,000 input tokens. The lease is not closed early: the
  legacy repair owner can still adopt it, and repair settlement clears the size decision. A
  smaller later request does not hide qualifying evidence. Session totals, pricing estimates,
  and hints cannot trigger rotation. No retention entry was added.
- Read `reviewed_conversation_reuse` by attempt ID: `input_evaluated` logs `inputEvidence` and
  `rotateNext` only after accepted live settlement; selection with `input_budget` repeats the
  evidence class. `fresh_submitted` and `resume_submitted` come from native prompt boundaries,
  not the queue or the guidance reply. `no_prior` is not restart evidence.
- Normal guidance can return `nextBuildConversation: "fresh"` after committing the destination
  checkpoint's private `firstBuildConversation` intent. It is not a reservation or a submission.
  The marker survives restart and pre-round verification rework writes, and a completed round
  checkpoint replaces it. Other replies do not forecast later dispatch.
- Cold normal implementer launches use the latest durable snapshot of the current occurrence
  and each earlier normal build after the latest plan. Keep legacy CI repair intervals and
  marked shared-lane steps out of this projection. Render findings/dispositions first, then
  newest occurrence summaries, then redundant history. Never treat a prior check or commit
  as current-tree evidence. A legacy prior checkpoint can remain available to reviewers even
  if it predates the latest plan or belongs to repair; only eligible prior-checkpoint rounds
  and current rounds feed optional implementer round evidence. OpenAI Responses scratch handles
  are not a fallback for a missing reviewed lease; the execution runner suppresses that
  separate memory channel for this role.
- Re-run both scripted suites after integrating #246. No #246 ref or landed #246 change was
  identified in this checkout; this change leaves retry eligibility, Session write order,
  repair-lane writes, and final-candidate verification unchanged. Provider launch changes
  attach diagnostics at the existing submission boundary only.

**#251 verification:** Package-local `pnpm exec vitest run` passed the production Codex
reuse matrix and injected guidance/revision cases in `apps/control-plane/src/integration.spec.ts`
(13 selected), reviewed admission and Session persistence, spec convergence, legacy repair
guidance and shared-lane publication, core convergence/accounting/handoff, execution, OpenAPI,
SDK reply parsing, and scripted Codex/Claude usage/launch checks. The OpenAI mocked-HTTP and
model-memory cases passed (6 selected). Production source type-check, `git diff --check`, and
the GitHub issue/PR boundary scripts passed.

Broader checks are not all green in this sandbox. The full SDK client suite could not bind
loopback for its two live-HTTP fixtures (`EPERM`). The full OpenAI adapter suite had two
failures in the scratch-only skill fixtures (“passes skill mounts” and “emits runtime skill
and prompt-shape diagnostics”); rerun those with writable fixture roots. The ESLint execution
boundary did not return when running `NX_DAEMON=false NX_ISOLATE_PLUGINS=false pnpm test:boundaries`;
stopped it and ran the two GitHub boundary scripts directly. No live provider or production
cohort was used. Band crossings, convergence and cost remain operator rollout measurements.

The prepared checkout rechecked the lease, reviewed admission and Session persistence suites,
18 injected production reuse and reply cases, core convergence, repair, accounting and
handoff, and execution, OpenAPI and filtered SDK reply suites. Set `TMPDIR` to a writable scratch
directory for package-local Vitest. For the integration file use
`pnpm exec vitest run src/integration.spec.ts -t 'production reviewed Codex reuse|run replies integration'`
from `apps/control-plane`; a broader `session` filter also selected a live-network SSE fixture
and was stopped. The budget and expiry cases seed a valid pre-plan convergence checkpoint
to verify that its disposition and path evidence cannot leak into the optional handoff.
The budget guidance case proves that a reply can commit a fresh continuation while the
marked resource is still idle, before the eventual `input_budget` submission.
The Codex wire and usage suites, production source type-check, and five publication cases
selected with `-t 'repair guidance after restart|local verification|before build conflict|non-required CI|later PR conflict'`
also passed.
The combined control-plane run with unfiltered `publication-git.spec.ts` did not return
and was stopped; this did not re-verify the rest of that suite.

## Run the isolated Claude native fixture

Run once with `AUTOCATALYST_LIVE_CLAUDE_NON_PERSISTENCE=api_key` and once with `subscription` on an authorized host. Use a clean home on a disposable test account or VM for this fixture. On macOS under an existing desktop account, changing HOME can break Keychain login. To smoke-test the subscription path there, keep the normal home and sign in to a separate CLAUDE_CONFIG_DIR through the official CLI. Set `AUTOCATALYST_CLAUDE_FIXTURE_HOME` to that process's `HOME` and `AUTOCATALYST_CLAUDE_FIXTURE_MODEL` to a model the test account can use. Start with `CLAUDE_CONFIG_DIR` unset, no alternate provider settings or user tools/hooks, and empty project histories in both config directories.

- API key: supply `ANTHROPIC_API_KEY` through the test host's secret mechanism. Uses the lockfile-resolved SDK and its bundled CLI.
- Subscription: put the host `claude` CLI on `PATH`. Sign in normally with the authorized test account for both the default config and `$HOME/.autocatalyst-claude-fixture-scope`. Do not copy credentials or transcripts from a working account.
- Run `pnpm nx test claude-agent-adapter --skip-nx-cache -- claude-non-persistence.live.spec.ts`. Cache must be bypassed so a skipped default run cannot stand in for evidence. Dispose of the fixture home only after its native processes exit; the positive controls intentionally leave disposable histories.

The fixture calls the real adapter with a unique harmless prompt, requires a tool-free reply after native execution, and checks both project history directories without reading transcript contents. For each namespace, shipped fresh options must write a transcript as a positive control. Record the reported SDK, native CLI, auth path and outcome with the host configuration, not a credential or transcript. This fixture qualifies only the non-persistence behavior of the tested launch, not retention, production confinement, or a benchmark arm.

## Local verification
- Build: `pnpm nx build control-plane`.
- Core: `pnpm nx test core -- reviewed-handoff.spec.ts execution-run-unit-of-work.spec.ts layered-convergence-engine.spec.ts orchestrator.spec.ts pr-repair-worker.spec.ts pr-finalize.spec.ts`.
- SQLite: `pnpm nx test persistence -- agent-conversation-repository.spec.ts domain-migrations.spec.ts pr-ci-repair-repository.spec.ts`.
- Runtime: `pnpm nx test execution -- workspace-conversation-custody.spec.ts workspace-pruner.spec.ts execution-entry-point.spec.ts agent-orchestrator-runner.spec.ts`.
- Provider boundaries: `pnpm nx test codex-agent-adapter -- codex-app-server.spec.ts codex-usage.spec.ts`; `pnpm nx test claude-agent-adapter -- claude-agent-adapter.spec.ts claude-usage.spec.ts`.
- Control plane: `pnpm nx test control-plane -- reviewed-conversation.spec.ts reviewed-execution-dispatcher.spec.ts publication-git.spec.ts spec-convergence.integration.spec.ts`.
- Production launch composition: `pnpm nx test control-plane -- native-history-launch.spec.ts`. The build, boundary tests, focused lint and focused provider, SQLite, workspace lifecycle, publication and convergence suites passed; the opt-in host test was skipped. The host qualification and matched comparison remain open.
- Round 2 reran the control-plane build, the two reviewed-dispatch suites (38 tests), the Codex wire/usage suites (28 tests), and the Claude adapter suite (71 tests) and lint. The native fixture skipped by default and rejected an opt-in with no fixture home before dispatch. These results do not qualify either runtime.
- No public API contract changes. The broader server test that calls `listen(127.0.0.1)` cannot run in this sandbox; use an authorized host for it.

## Matched comparison — not run

A (continuity): the production launch composition is wired, but no exact host has passed release qualification. B (fresh with handoff): run the same reviewed task and handoff with the internal `benchmarkArm: 'B'` port; it skips slot activity, and Claude blocks if the actual launch lacks verified non-persistence. C (shipped): run the pre-implementation revision `c85eca1` separately, not with slots merely disabled. No measured time, cost, quality, or resume counts are reported. Scripted tests do not count as benchmark samples.

Before release, qualify exact enabled configurations for both providers and complete matched spec and implementation cases. Use the same starting revision of each work fixture, tasks, feedback, validation, routing, auth, inference settings, and pricing revision within each comparison. Rotate arm order and log cache state, optional-block byte counts, gate arrivals and non-arrivals, actual fresh/resume/fallback counts, elapsed times, tool calls/repeated work, disjoint usage and price coverage, and observed/missed findings against the case oracle. Preserve failed samples. A vs B isolates continuity; B vs C isolates prompt/handoff changes; A vs C is the total change.
