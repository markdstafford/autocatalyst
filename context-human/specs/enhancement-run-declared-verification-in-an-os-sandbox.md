---
created: 2026-12-13
last_updated: 2026-12-13
status: approved
issue: 236
specced_by: autocatalyst
---
# Enhancement: Run declared verification in an OS sandbox

## Parent feature

[#230 — Merge the target branch and verify before human review](feature-merge-the-target-branch-and-verify-before-human-review.md) runs a project's pinned declaration against an exact candidate in a detached checkout. Its native executor runs project code as the service user with project opt-in. This enhancement adds a sandboxed executor for regular verification and advisory checks at [#245 build guidance pauses](enhancement-builder-loopback-and-pause-verification.md).

## What

The existing macOS control plane runs verification explicitly declared for Linux in a disposable, offline Ubuntu guest on the same Mac. A pre-staged service suite can bind and reach its own loopback listener without native host execution or a separate worker fleet. Activity names the executor and guest platform or explains why nothing launched. Enrolling the Mac does not silently move declarations that omit `platform` to Linux.

## Why

A detached checkout protects the live branch from ordinary test writes, but it does not contain unreviewed code running as the service user. A local Ubuntu guest gives the existing deployment a separate execution boundary without moving the control plane, its data or its credentials.

## User stories

- A project maintainer can run a pre-staged Linux service suite from the shared Mac without enabling host execution.
- A maintainer can see when a declaration needs an explicit Linux platform choice rather than having a macOS assumption reported as a code failure.
- An operator can distinguish an admission block from a valid skip and see which executor actually ran, including when answering a build guidance question.
- A deployment operator can qualify or withdraw a guest image and launcher independently of model or SDK releases.

## Design changes

```mermaid
flowchart TD
    A[Open Activity or build guidance] --> B{Verification decision}
    B -->|Valid pinned absence| C[Not run: no project verification declared]
    B -->|Guest admitted| D[Show executor, platform and phase progress]
    B -->|Admission denied| E{Verification placement}
    E -->|Required verification| R[Blocked: show reason]
    E -->|Build pause| P[Unavailable: show reason and keep guidance open]
    B -->|Eligible earlier PR pass| F[Reused: link to original verification]
    D --> G[Show result, tested SHA and scoped logs]
```

Reuse the verification card. Show **Ubuntu VM · Linux arm64 · local macOS host** and the image, policy revision and qualification ID in details. Retain **Native host execution (unsandboxed)** for explicit fallback on eligible installations. Distinguish selection from actual execution; do not relabel historical records or imply a new launch on reuse.

An omitted or `darwin` platform on the enrolled Mac produces the suite headline **Blocked** in required verification and **Unavailable** at a build pause. In both placements, show the platform-mismatch reason and the first offending entry in pinned declaration order. For example, show “Platform mismatch: ‘API tests’ does not declare a platform. Ubuntu verification requires `platform: linux` for every entry.” For explicit `darwin`, show that the named entry requires macOS but this executor runs Linux. Tell the maintainer to review Linux compatibility before changing the project declaration for a future run; do not suggest enabling fallback. The pause remains advisory and the guidance question still opens.

Reserve the suite headline **Not run — no project verification declared** for valid pinned absence. **Not run** may also appear on individual phases that never started, but it is not the headline for a platform block. A platform block neither satisfies a verification prerequisite nor creates a check failure. Keep existing failure diagnostics, redacted tails and authorized log links. No new project settings screen or per-entry bypass.

## Technical changes

### Affected files

- `apps/control-plane/src/config.ts`, `config.spec.ts` and `server.ts` — parse deployment settings and compose the VM backend. Document settings and platform migration in `README.md` and configure the managed shared service.
- `apps/control-plane/src/native-verification.ts` and `verification-lease.ts` — share exact-object checkout preparation, scoped logs and lease handling. Add the Mac launcher, Ubuntu supervisor, input-media format and serial protocol under `apps/control-plane/`, with a versioned image build recipe.
- `packages/core/src/run-verification.ts`, `orchestrator.ts` and `build-pause-verification.ts` — share platform admission across regular verification, repair checks and pauses. Keep `VerificationExecutionPort` and the existing execute, log, hold and custody semantics.
- `packages/api-contract/src/verification-activity.ts`, `apps/web/src/runs/verification-evidence.tsx` and its tests — add executor and effective platform evidence and typed no-launch details. Project a platform block separately from valid absence. No new endpoint, Project field or SQL migration.
- `packages/execution/src/agent-sandbox-policy.ts` — reuse its registry hostname constant as data only in later provisioning. Update `context-agent/wiki/project-verification.md` and `context-agent/wiki/code-map.md` with deployment, qualification, recovery and module locations when implemented.

### Changes

#### Release boundary and review decision

Follow the [workspace contract](../concepts/workspace.md), [workflow catalog](../adrs/adr-025-workflow-step-catalog.md) and [execution boundary](../adrs/adr-003-hosting-and-plane-boundary.md). Verification remains an Autocatalyst-owned system operation, not an agent session. Direct implementer-shell access stays in #263. #231 consumes the existing verification failure evidence only for actual settled command failures. No new workflow step, worker fleet or remote scheduler.

| Boundary | Release commitment |
| --- | --- |
| First release | The current macOS control plane executes declared Linux jobs locally in a disposable Ubuntu 24.04 ARM64 guest on a qualified Apple Silicon host. Offline setup and check support private loopback, exact candidate custody, scoped evidence and whole-guest cleanup. Qualify regular verification and #245 on the current deployment. |
| Deferred | Sandboxed macOS commands and unsigned packaging, online dependency provisioning and cold approved-registry installs, other host and guest architectures, and a standalone native Linux sandbox backend. ARM64 measurements do not qualify Linux x64 or stand in for its timings. |

The Ubuntu ARM64 namespace smoke test showed HTTP 200 over loopback and `ENETUNREACH` to a previously reachable non-loopback fixture. An inside wildcard bind did not expose a host listener. It did not test a VM, product dispatch, filesystem isolation, registries or packaging. On macOS 27.2.1, the tested deny-by-default Seatbelt profile blocked a synthetic file read but allowed the LAN fixture and wildcard/LAN binds. That is failed evidence, not a qualified alternative.

At `spec.human_review`, review the feasibility on the current Mac and service account, both VM interfaces, platform migration, upgrade and revocation, and retained versus deferred #236 acceptance. The first release retains localhost success, denial of host access, confined writes, scoped evidence and cleanup on the qualified Mac-hosted Linux tuple. It does not meet the original cross-platform and registry outcome. Before rollout, inventory omitted and Darwin platform entries as well as toolchain assumptions, networked scripts, credentials, extra mounts, host services and privileged packaging. Ask the operator whether to adapt incompatible workflows, leave them unavailable or commission a separately reviewed design. Do not relax the boundary to make a suite pass.

#### Prototype result and decision to proceed

A Mac-hosted Ubuntu 24.04 ARM64 prototype completed the full integration command of a real project from a pinned checkout. It installed staged dependencies offline, ran emitted-service HTTP cases with guest networking disconnected, returned a bounded result, and powered off. The group reported failures, including an unavailable native ARM64 dependency and service assertions. This confirms job transport and loopback feasibility. It does not qualify the product executor, prove the complete isolation boundary, or define a passing project-wide acceptance suite.

The owner approved implementation on December 13, 2026. The release gate requires a passing representative integration test and a passing real browser test through actual Autocatalyst dispatch. Use existing project verification declarations to select compatible tests. Changes to any consuming project's test suite, architecture support, or timing criteria are separate work. A deterministic fixture project can provide both release checks. Keep native macOS verification and online dependency provisioning outside this first release.

#### Deployment configuration and platform admission

Read the following from the control-plane service environment via `readControlPlaneAppConfig`. Never source settings from a checkout or expose them to the candidate. Use an absolute qualification path in operator-managed storage outside repositories, workspaces and scratch. Reject invalid enum values at startup. Missing or inconsistent configuration under a valid mode leaves the service up but blocks verification as specified below.

| Variable | Setting and upgrade behavior |
| --- | --- |
| `AUTOCATALYST_VERIFICATION_HOST_FALLBACK` | Unset defaults to `project_opt_in` for dedicated deployments. `disabled` forbids native verification even with a project opt-in. The managed shared deployment must set `disabled` before upgrade; its release preflight rejects missing or different values. Keep shared project flags off as protection against an older binary. |
| `AUTOCATALYST_VERIFICATION_SANDBOX` | Unset defaults to `none` (not enrolled). `local_ubuntu_vm` enrolls the Mac backend. `disabled` suspends admission on rollback and forbids fallback. An installed hypervisor or unused image does not enroll a deployment. |
| `AUTOCATALYST_VERIFICATION_QUALIFICATION_FILE` | Unset by default; required for `local_ubuntu_vm`. A configured path with `none` is inconsistent. `disabled` may retain the path for inspection. |

Check admission at existing before-build prerequisites and before execution. Valid pinned absence skips before executor selection. Corrupt pins and stale or held workspaces retain existing technical block reasons. Validate the whole pinned suite before booting any entry. Do not split a suite across executors or infer a platform from commands, paths or exit codes.

| State for a valid pinned declaration | Decision |
| --- | --- |
| Enrollment `disabled` | `verification_executor_unavailable` / `sandbox_disabled`; no native or guest launch. |
| Enrollment `none` with a manifest path | `verification_executor_unavailable` / `sandbox_config_invalid`. |
| Enrollment `local_ubuntu_vm`, any entry omits `platform` or declares `darwin` | `verification_platform_mismatch`; no VM boot or command launch. Record the first offending entry's index and name from the pin. Its detail is `guest_platform_not_explicit` for omission or `guest_platform_incompatible` for explicit Darwin. |
| Enrollment `local_ubuntu_vm`, every entry explicitly `linux`, no suitable launcher, image or qualification | `verification_executor_unavailable` / `guest_unavailable`. Removing files does not remove enrollment. |
| Enrolled VM qualification withdrawn or admitted identity changed | `verification_executor_unavailable` / `stale_policy`; no later phase or pass. |
| Qualified VM fails startup or isolation probes | `verification_executor_unavailable` / `guest_unhealthy`; never retry on the host. |
| Required staging missing or mismatched | `verification_executor_unavailable` / `staging_unavailable`; validate required bundle bindings for all entries before suite execution. |
| Eligible VM with matching platform and inputs | Use the guest regardless of the project host flag. |
| Enrollment `none`, no manifest path | Preserve #230 native platform matching, including omission meaning native to the host. Run only on supported native Linux or macOS with deployment policy `project_opt_in` and live `allowUnsandboxedHostVerification: true`. Otherwise return `verification_executor_unavailable`, with `host_execution_disabled` for the shared guard or `no_backend` for lack of native eligibility. |

Explicit `linux` uses the existing optional field; native defaults and the declaration schema are unchanged. An authorized maintainer may set it after reviewing compatibility. Only a new run that pins the change can use it. Enrollment, edits, Resume and Start over do not alter existing pins. Even a suite with earlier eligible Linux entries starts nothing if a later entry is incompatible. Both placements persist a blocked outcome with the typed reason and first offending entry; Activity labels it **Blocked** for required verification and **Unavailable** for a pause. Never persist it as a skip, failed phase, repair handoff or #231 repair attempt.

#### Host-managed VM and its two data interfaces

```mermaid
sequenceDiagram
    participant W as Regular slot or build pause
    participant H as Verification port and Mac supervisor
    participant G as Trusted Ubuntu supervisor
    participant J as Unprivileged entry
    W->>H: Admit pinned declaration and exact candidate
    H->>H: Reserve lease and validate image and input media
    H->>G: Boot offline with read-only virtio block input
    H->>G: Send expected input identity over virtual serial
    G-->>H: Verified media and readiness over virtual serial
    H->>G: Grant phase after live custody recheck
    G->>J: Run in disposable detached entry
    G-->>H: Bounded logs and phase result over virtual serial
    H->>H: Verify teardown and recheck custody and policy
    H-->>W: Settle only the reserved occurrence
```

Use a pinned Apple Virtualization.framework helper. Boot one VM per entry from a digest-checked image with a private disposable system disk. Pin boot configuration, guest supervisor and toolchain; never reuse writable state across entries or occurrences. Configure no NIC, bridged or NAT interface, host directory sharing, clipboard, agent socket, service forwarding or host credentials. The system disk belongs to that VM and is never read as result data. Besides private boot resources, expose exactly two job data interfaces: a read-only virtio block device for bulk input and a bounded virtual serial channel for bootstrap metadata, phase grants, logs and results. Neither exposes a host command, file or network API. Only the trusted guest supervisor can open these devices; the candidate has neither device nodes nor inherited handles.

**Read-only input media:** The host seals a private raw block image and attaches it read-only. Use a versioned binary envelope, not a partition table or mounted filesystem: a fixed header, bounded manifest, offset/length-delimited candidate object, declaration and staged bundle segments, and deterministic block padding. Include only necessary Git objects, not unrelated refs, credentials or host configuration. Bind the manifest to occurrence, entry, job nonce, exact full candidate SHA, declaration digest, bundle digests and qualification ID. The host checks finalized image size and digest before attachment and sends the expected length and whole-image digest as small serial bootstrap metadata, not through the media under verification. Use stable handles or a sealed launcher-owned path to prevent swapping the validated file.

The trusted guest supervisor reads raw bytes without automounting. Reject device size outside the qualified cap, inconsistent lengths or offsets, unknown versions, wrong job identity, digest mismatch or extraction beyond bounded file count and expanded size. Verify the whole image including padding and the component digests before extraction. Reject unsafe paths and unexpected file types; do not follow candidate symlinks outside the entry during extraction, verification or cleanup. Do not send readiness until the media and exact snapshot are verified. Rejection is a technical block (`verification_executor_unavailable` / `guest_input_invalid`), not a failed phase; no candidate command starts and an unproved teardown retains a hold. The Mac never mounts or extracts guest-written media.

**Execution:** Materialize an exact detached checkout with separate, read-only Git administration and no host Git state. Check HEAD, index, tracked bytes and modes against the trusted candidate before and after each phase. Run under an unprivileged identity with no privilege gain, minimal devices, a read-only OS and toolchain view, and only the disposable checkout and private home, temp and cache writable. Give each phase private loopback and no route outside its isolated environment. Restrict environment and descriptors. Use guest cgroups for whole-tree termination and proof of emptiness between setup and check. Phases share only their entry files, not processes or sockets. Qualify guest filesystem confinement separately from the VM's host boundary.

**Serial control and results:** Use versioned length-bounded frames with fixed message types, job nonce, phase and monotonic sequence. Accept only expected states and identities; reject duplicate, out-of-order, oversized, malformed or mismatched frames before persisting a result. Child output is data, not a protocol message or phase grant. Digests and framing detect mismatch, not compromise of the trusted supervisor. Derive the outcome from admitted phase results, host custody and verified teardown, not from a guest success claim or a SHA printed by a candidate.

#### Cleanup, evidence and revocation

Persist the host reservation before boot. Record launcher identity, OS process start token, VM/job nonce and occurrence in the workspace lease before granting execution. A single tracked supervisor owns the VM for its full lifetime. After any awaited progress write and before each phase grant, recheck the occurrence, exact workspace, pin, live authorization, qualification and cancellation under the lease. Recheck custody and policy before certifying a pass. A stale completion cannot advance a run.

Enforce monotonic boot and phase deadlines on the host. On timeout, cancellation, output limit or withdrawal, request job termination with the existing five-second grace, then force-stop the VM if needed. Stop the VM on normal completion too. A lingering phase worker makes cleanup fail even if the shell exited zero. Release the lease and remove storage only after host-observed VM stop and launcher exit. During graceful shutdown stop admitting jobs, drain active VMs, then close evidence storage. On restart reconcile exact journal and launcher identity, not a PID alone; stop an identifiable orphan or establish its death. Never replay interrupted commands. Unknown ownership or unproved teardown retains an inspection hold. Boot, input, protocol and custody failures remain technical blocks; a started command's nonzero exit with settled evidence follows the existing failure path.

Retain scoped host-owned logs, the 32 MiB phase cap, 8 KiB redacted tail, and existing authorization and retention. Record actual started phases, mode, host-selected executor identity, effective guest platform and architecture, host platform, qualification ID, staged-input digests and bounded no-launch details in RunStep evidence. Platform details come from the pinned entry, never from candidate output. Keep boot and command timings separate and attribute them only to the observed tuple. Service telemetry records occurrence, denial and cleanup without credentials, protected paths or raw output.

Preserve #230's exact declaration, candidate, target and repository checks and attested Docs/freeze exceptions. New reuse requires a still-admissible original executor; a guest pass must match current qualification, platform rules and staged inputs. Otherwise run a fresh eligible check or block without rewriting receipts. Apply the same rule before a new guarded publication write, not when merely adopting an existing side effect. #245 keeps the exact completed build receipt or bound starting commit and forwards only the linked pause's diagnostic evidence. A pause result never gates approval, triggers repair or attests publication.

The operator-owned qualification manifest records launcher build/signing identity, host OS build and architecture, service-account requirements, device configuration, Ubuntu release/kernel and architecture, image, toolchain and policy digests, and approved fixture results. Include the virtio block attachment and read-only mode, raw envelope version, media, manifest and extraction limits, serial protocol version and frame limits, and finite VM boot, CPU, memory and disk budgets. Check deployed identity at startup, launch and certification and monitor manifest withdrawal or loss. Changed interfaces, parsers, images, runtimes or policy require matching qualification, independent of model or SDK releases.

Withdrawal stops new grants, drains affected jobs and prevents new certifications. Rollback persists `AUTOCATALYST_VERIFICATION_SANDBOX=disabled` before restart. Missing files while enrolled also block. Neither restores native eligibility; both retain cleanup and log access. Changing to `none` is a separate authorized decision. Before rollback to a binary that ignores these settings, verify host opt-ins are off for affected projects and no guest still owns a workspace.

#### Offline staging and deferred capabilities

Stage immutable Linux ARM64 dependencies from an approved offline source or artifact fetch that does not evaluate candidate code, lifecycle scripts, project configuration or tests on a connected system. Bind a required bundle to the project, declaration, guest toolchain and dependency inputs such as the lockfile digest. Materialize scripts only inside the offline guest. Do not stage a service-user cache, package credentials or shared writable state. Dependency-free entries need no bundle; neither setup nor check gains egress if install fails.

Later online provisioning uses a separate trusted fetcher for reviewed artifacts with expected integrity, not a proxy reachable by repo scripts. Use exact `agentSandboxRegistryHosts`: `registry.npmjs.org`, `crates.io`, `index.crates.io` and `static.crates.io`. Require HTTPS with matching authority and certificate, validate redirects, reject unapproved authorities and non-public endpoints, and constrain DNS and connections to vetted addresses. Do not accept arbitrary candidate URLs, tunnels or credentials. Enable only after a real cold approved-registry install, negative redirect/DNS/TLS tests and proof that offline phases cannot reach the fetcher or network.

For macOS commands, later qualify a disposable macOS guest on Apple Silicon with no NIC, host sharing, host forwarding or host credentials. Qualify guest write confinement, teardown and required packaging on the actual host/guest tuple, including ad hoc `codesign`, `hdiutil` and a temporary guest-only keychain where needed. Do not rely on deprecated `sandbox-exec` or the failed Seatbelt profile. If packaging needs a host signing identity or privileged services, keep it unavailable pending operator review.

#### Integrated qualification and risks

- **Deterministic admission tests:** Cover dedicated and shared defaults and preflight, missing guest, all platform values, corrupt pin, stale policy and workspace, staging mismatch and rollback. Test a macOS-only omitted-platform command standalone and after an explicit Linux entry. Assert no boot, no failed phase, no repair handoff or #231 attempt, and advisory unavailability at #245. Live Project edits do not change the pin. Verify media size and offsets, digests, job identity, unsafe extraction and malformed serial frames; no grants on input rejection and no pass on invalid results.
- **Activity regression tests:** For both omitted and explicit `darwin`, render required and `build_pause` Activity records and assert the suite headline is exactly **Blocked** or **Unavailable**, respectively, with the mismatch reason and first offending entry. Include a mixed declaration with two offending entries to verify pinned order. Assert neither platform block renders **Not run — no project verification declared**. A valid pinned absence renders that headline; an unopened phase may still render its own **Not run** label without changing the suite headline. Check historical evidence and authorized log reads.
- **Live release gate:** On the current Mac under the deployment service account, run a clean, pre-staged explicit-Linux declaration through actual regular verification and #245 build-pause dispatch with host fallback off. Both placements must run and pass a representative service integration test and a real headless browser test in the Ubuntu guest. The integration test starts an HTTP service on ephemeral IPv4 loopback and asserts its response. The browser test launches a pre-staged ARM64 browser with its dependencies, loads a guest-loopback page, interacts with it, and asserts the resulting visible state. Keep the service, page assets, browser, and its fixtures available offline. Verify the exact candidate, declared commands, selected executor, guest platform, phase results, and teardown in the normal run evidence. Separately prove denial of access to host and LAN listeners, no external exposure from a wildcard guest bind, synthetic protected-file and credential denial, outside-write denial and intact checkout custody. Reject actual oversized raw input at host preflight and corrupted input using the real guest reader with the original expected digest. Show no grant, a technical block and verified teardown if boot occurred. Confirm the candidate cannot open input block or serial devices. Test timeout, cancellation, output cap, shutdown, withdrawal and forced restart with detached grandchildren; assert teardown or hold. Fakes and prototype results are not qualification.
- **Alternatives and risks:** Moving the control plane to Linux does not meet the deployment requirement. A native subprocess is not containment, and the Seatbelt test did not prove network isolation. Local virtualization adds boot time, storage and account prerequisites. Bound resource use, use a fixed raw input format rather than an additional input filesystem, and keep support narrow rather than downgrading on failure.

## Task list

*Planning only. The spec gate owns approval; this list does not authorize implementation or deployment.*

- [x] **Story: Prove the deployment is feasible**
  - [x] **Task: Collect the offline Ubuntu prototype result on the Mac**
    - **Evidence**: The prototype executed a real Linux ARM64 integration command from the target Mac and collected its result without network forwarding. The owner accepted this feasibility evidence and gave the go decision for implementation.
    - **Scope**: The integrated release checks below still need to pass. The prototype provides no release attestation.
- [ ] **Story: Admit only compatible verification without downgrading**
  - [ ] **Task: Wire enrollment and validate the pinned platform**
    - **Description**: Parse deployment settings and validate the whole pinned declaration at regular and pause admission. Require explicit Linux for every VM entry.
    - **Acceptance criteria**:
      - [ ] An omitted-platform macOS-only entry, including after an explicit Linux entry, causes no launch, check failure, repair handoff or #231 attempt. Both placements retain the typed reason and first offending entry; #245 still opens guidance.
      - [ ] Project edits affect future pins only. Dedicated non-enrolled defaults retain existing native opt-in; shared guard, missing guest, withdrawal and rollback never downgrade to native.
    - **Dependencies**: Task: Collect the offline Ubuntu prototype result on the Mac (go decision)
  - [ ] **Task: Report executor and guest evidence in Activity**
    - **Description**: Add typed executor identity, no-launch details and effective platform to existing views. Render a platform block separately from pinned absence.
    - **Acceptance criteria**:
      - [ ] Tests for omitted and Darwin entries show **Blocked** at required verification and **Unavailable** at a build pause, with the reason and first offending entry. Neither renders the absence label.
      - [ ] Valid absence retains its suite headline, and unopened phases may display **Not run** without masking a block. Historical records, authorized logs and actual ARM64 execution labels remain correct.
    - **Dependencies**: Task: Wire enrollment and validate the pinned platform
- [ ] **Story: Transfer inputs and run an isolated entry**
  - [ ] **Task: Build and validate read-only input media**
    - **Description**: Package candidate objects, declaration and staged inputs in the versioned raw virtio block format and validate it on the host and guest before a grant.
    - **Acceptance criteria**:
      - [ ] Enforce size, offsets, version, whole-image digest and job binding. Tampered, oversized and unsafe inputs block without starting candidate code.
      - [ ] The candidate cannot open the input device; there is no mounted input filesystem or host directory sharing. Exact detached custody remains host-bound.
    - **Dependencies**: Task: Collect the offline Ubuntu prototype result on the Mac (go decision)
  - [ ] **Task: Implement bounded supervisor control and phase isolation**
    - **Description**: Launch the pinned VM and use dedicated serial control and results. Limit guest files, network and process tree.
    - **Acceptance criteria**:
      - [ ] Real guest loopback works without a route to host or internet. Protected paths and devices are inaccessible and outside writes fail.
      - [ ] Child output cannot forge a result or issue a host command. No workers or sockets persist between phases and no writable state crosses entries.
    - **Dependencies**: Task: Build and validate read-only input media
  - [ ] **Task: Prove teardown and guard verification receipts**
    - **Description**: Add durable VM identity to the lease and recheck custody and eligibility at certification, reuse and publication.
    - **Acceptance criteria**:
      - [ ] Cancel, timeout, withdrawal, shutdown and restart prove VM termination or retain a hold. No replay or stale pass is possible.
      - [ ] Exact candidate and target checks remain in force, and build-pause evidence remains linked and diagnostic only.
    - **Dependencies**: Task: Implement bounded supervisor control and phase isolation; Task: Wire enrollment and validate the pinned platform
- [ ] **Story: Qualify and activate on the existing Mac**
  - [ ] **Task: Collect integrated live qualification evidence**
    - **Description**: Run the live matrix through the actual service and record host, guest, launcher, device format and policy identities.
    - **Acceptance criteria**:
      - [ ] Actual regular verification and #245 build-pause dispatch each pass the declared HTTP integration test and real browser test in the offline ARM64 guest. The service records the exact candidate, effective executor and platform, phase outcomes and teardown.
      - [ ] Live evidence covers containment, custody, teardown, revocation and restart.
      - [ ] Oversized media is rejected before attachment; corrupted media reaching the guest reader yields no readiness or grant, a technical block and verified teardown.
    - **Dependencies**: Task: Prove teardown and guard verification receipts; Task: Report executor and guest evidence in Activity
  - [ ] **Task: Document rollout and incompatible workflows**
    - **Description**: Document platform migration, staging, shared preflight, revocation and rollback. Inventory workflows and request operator decisions for material trust relaxations.
    - **Acceptance criteria**:
      - [ ] Shared host execution stays off during rollout and rollback. Omitted and Darwin declarations are not automatically relabeled.
      - [ ] Release notes identify the qualified Mac-hosted Linux tuple and track deferred #236 criteria separately.
    - **Dependencies**: Task: Collect integrated live qualification evidence
- [ ] **Story: Gate deferred capabilities on separate evidence**
  - [ ] **Task: Review approved-registry provisioning before enablement**
    - **Description**: In a later approved increment, qualify the trusted fetcher and immutable transfer without allowing guest egress.
    - **Acceptance criteria**:
      - [ ] A real cold approved-registry install passes, negative egress cases fail, and offline phases cannot reach the fetcher or network.
    - **Dependencies**: Task: Collect integrated live qualification evidence
  - [ ] **Task: Review macOS guest and packaging before enablement**
    - **Description**: In a later approved increment, qualify guest isolation, teardown and each advertised unsigned packaging workflow on the actual macOS tuple.
    - **Acceptance criteria**:
      - [ ] Live evidence covers both placements and promised packaging without exposing host credentials or services. Linux and failed Seatbelt evidence do not qualify macOS.
    - **Dependencies**: Task: Collect integrated live qualification evidence
