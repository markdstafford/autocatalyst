---
created: 2026-12-13
last_updated: 2026-12-13
status: draft
issue: 236
specced_by: autocatalyst
---
# Enhancement: Run declared verification in an OS sandbox

## Parent feature

[#230 — Merge the target branch and verify before human review](feature-merge-the-target-branch-and-verify-before-human-review.md) runs a project's pinned verification declaration against an exact candidate in a detached checkout. Its native executor runs project code as the service user and requires project opt-in. This enhancement changes how those commands run, including their diagnostic use at [#245 build pauses](enhancement-builder-loopback-and-pause-verification.md).

## What

Autocatalyst prefers a qualified operating-system sandbox for declared verification. Tests can start and reach their own localhost services without seeing the control plane, its files, or its credentials. Activity identifies the executor that ran the suite or explains why no command launched. The first release supports pre-staged offline suites on qualified Linux deployments. It does not enable networked setup or claim sandboxed macOS support.

## Why

A detached checkout protects the live branch from ordinary test writes, but it does not contain unreviewed code running as the service user. On the shared installation, native verification stays off. A sandbox lets projects run service tests before review and at build guidance pauses without granting access to the host account.

## User stories

- A project maintainer can run a pre-staged suite with real localhost HTTP without opting into trusted-host execution.
- An operator can see whether an occurrence ran sandboxed, ran under the existing explicit host exception, reused an earlier result, or did not start.
- An operator answering a build guidance question can see diagnostic verification on the exact build candidate without treating it as approval or publication evidence.
- A deployment operator can enable or withdraw a qualified executor without changing the model, SDK, or project declaration.

## Design changes

```mermaid
flowchart TD
    A[Open verification Activity or build guidance] --> B{Verification decision}
    B -->|Valid pinned absence| C[Not run: no project verification declared]
    B -->|Execution admitted| D[Show executor and phase progress]
    B -->|Admission denied| E[Blocked or Unavailable: reason and no launch]
    B -->|Eligible earlier PR pass| F[Reused: link to original verification]
    D --> G[Show existing result, tested SHA and phase logs]
```

Reuse the verification card in Activity and beside the #245 guidance question. Show labels such as **Linux sandbox · Bubblewrap · arm64** and **Native host execution (unsandboxed)**. For a sandbox, show the policy revision and qualification ID in the details. Distinguish a selected executor that could not start from one that ran a phase. Before selection, show the unavailable reason, not an executor badge. Reuse links to the original occurrence and does not imply a new launch. Do not relabel historical native results or infer identity for old records that lack it.

Keep failed-phase details, redacted tails and authorized log links. An ineligible executor or missing required staging blocks required verification; at a safe build pause it shows **Unavailable** and still presents the guidance question. Valid pinned absence is **Not run**. There is no project settings UI change or per-entry bypass. Operators see a remedy such as qualifying the deployed host or staging dependencies, never a prompt to enable native execution on the shared installation.

## Technical changes

### Affected files

- `apps/control-plane/src/config.ts` and `config.spec.ts` — parse and test service bootstrap configuration for native fallback, sandbox backend mode and the qualification manifest location. Document the variables in `README.md` and configure them in the shared installation's managed service environment.
- `apps/control-plane/src/server.ts`, `native-verification.ts`, and `verification-lease.ts` — compose the selector, retain the native fallback, and share trusted checkout, log and lease handling. Add a separate Linux launcher and supervisor under `apps/control-plane/`.
- `packages/core/src/run-verification.ts`, `orchestrator.ts`, and `build-pause-verification.ts` — use shared admission and execution for regular slots, repair checks and build pauses. Keep the port and existing occurrence, workspace and publication fences.
- `packages/api-contract/src/verification-activity.ts` and `apps/web/src/runs/verification-evidence.tsx` — add executor evidence and unavailable details to existing projections and cards. No new endpoint, Project field or SQL migration.
- `packages/execution/src/agent-sandbox-policy.ts` — reuse the existing registry hostname constant as data for later provisioning, without changing the agent sandbox's enforcement or settings.
- `context-agent/wiki/project-verification.md` and `context-agent/wiki/code-map.md` — record qualification, staging, recovery, rollback and module locations when implemented.

### Changes

#### Scope and release boundary

Follow the [workspace contract](../concepts/workspace.md), [workflow catalog](../adrs/adr-025-workflow-step-catalog.md), and [execution boundary](../adrs/adr-003-hosting-and-plane-boundary.md). Verification remains an Autocatalyst-owned system operation behind `VerificationExecutionPort`, not an agent session. #263 owns direct localhost and verification access from an implementer's native shell; do not route that shell through this executor or change its permissions. #231 consumes the same failure evidence. No cross-host scheduling, new workflow step, or change to declaration syntax or candidate pinning is in scope.

| Boundary | Supported after qualification | Still unavailable on the shared installation |
| --- | --- | --- |
| First release | Bubblewrap on explicitly qualified Linux host tuples, starting with Ubuntu 24.04 ARM64. Dependency-free or operator-pre-staged entries use private loopback with no external network. Existing `setup`, if present, also runs offline. Regular slots and build pauses use the same backend. | macOS, unqualified Linux tuples, uncached online installs, registry egress and workflows requiring native macOS packaging or host services. |
| Later enablement, separately reviewed | Networked provisioning and macOS are independent qualification tracks. Each needs its own live evidence and operator approval. | No partial sandbox, broad egress, per-entry exception or native downgrade when an enrolled sandbox lacks a capability. |

On disposable Ubuntu 24.04 ARM64, an unprivileged child in a disconnected network namespace served HTTP 200 on `lo`. The previously reachable non-loopback HTTP fixture failed with `ENETUNREACH` after isolation, and a wildcard bind did not expose a host listener. This did not exercise the integrated executor, filesystem containment, registries or packaging. On disposable macOS 27.2.1, a deny-by-default Seatbelt profile blocked a synthetic protected read but allowed the LAN fixture and wildcard/LAN binds. That is failed qualification evidence, not a supported baseline.

At `spec.human_review`, decide whether to release Linux offline verification first or wait for the outstanding macOS and approved-registry capabilities. Review both later designs and evidence requirements now, regardless of that decision. Inventory existing declarations before rollout. If a workflow needs networked scripts, extra mounts, private credentials, host daemons or privileged packaging, ask the operator whether to leave it unavailable, adapt it, or commission a separately reviewed design. Do not relax the boundary or switch modes to make it pass. Keep #236's cross-platform and cold-registry outcomes outstanding after a Linux-only release.

#### Deployment configuration and upgrade

Read these variables from the control-plane service environment in `readControlPlaneAppConfig`; they are not project settings, candidate environment variables or model inputs. Read backend mode and fallback policy at startup. Load the qualification from an absolute path in an operator-managed location outside writable repositories, workspaces and scratch. Pass the parsed configuration to server composition; do not read service configuration from a checkout.

| Variable | Values and defaults |
| --- | --- |
| `AUTOCATALYST_VERIFICATION_HOST_FALLBACK` | `project_opt_in` (default when unset) preserves existing native authorization on deployments with no sandbox enrolled. `disabled` forbids all native verification, even with a project opt-in. Neither value permits native execution instead of an enrolled sandbox. |
| `AUTOCATALYST_VERIFICATION_SANDBOX` | `none` (default when unset) means explicitly not enrolled when no manifest path is configured. `bubblewrap` enrolls the deployment and requires a matching qualification. `disabled` suspends sandbox admission after withdrawal or rollback and forbids native fallback. Reserve new backend values for later releases. |
| `AUTOCATALYST_VERIFICATION_QUALIFICATION_FILE` | Unset by default. Required in `bubblewrap` mode. Its presence with `none` is inconsistent, not permission to run native. In `disabled` mode it may remain configured for inspection; no executor is admitted. |

Reject invalid enum values at startup rather than defaulting them. Inconsistent enrollment settings leave the server available but block declared verification. On an existing dedicated or single-user installation with no new configuration, the default pair is `none` and `project_opt_in`; the existing project flag remains sufficient on a supported native OS and no project migration is needed. The service does not guess whether an installation is shared. The managed shared deployment must explicitly set `AUTOCATALYST_VERIFICATION_HOST_FALLBACK=disabled` before starting the upgraded service, and its release preflight must reject missing or different values. Keep shared project host flags off as well, since an older binary would ignore the environment guard. Test both the bare-install defaults and the shared deployment baseline, including a shared project with the flag set to `true`.

#### Admission, execution and reuse

```mermaid
sequenceDiagram
    participant W as Regular slot or build pause
    participant A as Admission and custody
    participant E as VerificationExecutionPort
    participant S as Backend supervisor
    W->>A: Validate declaration, occurrence and candidate custody
    A-->>W: One selected executor or no-launch reason
    W->>E: Execute exact SHA under live authorization
    E->>A: Acquire lease and revalidate before each phase
    E->>S: Launch detached phase and capture bounded output
    S-->>E: Exit and proof the whole job stopped
    E-->>W: Outcome, phases and any hold
    W->>A: Recheck binding and settle only the reserved occurrence
```

Use one host-side admission service at existing before-build prerequisites and before execution. Keep the port's `execute`, `readLog` and workspace-hold semantics. A safe, valid pinned absence skips without selection. A missing or corrupt pin never becomes absence or falls back to current project settings. Known custody failures retain their reasons. Any explicit entry platform mismatch blocks the suite with `verification_platform_mismatch`; do not route it to another host.

For a valid matching declaration, apply the following ordered decision. All denials here return `verification_executor_unavailable` with the detail shown, and launch no project command. Test the decision independently of which binaries happen to be installed.

| Deployment state | Decision |
| --- | --- |
| Mode `disabled` | Block with `sandbox_disabled`, even if the manifest is missing and both native permissions would otherwise allow execution. |
| Mode `none`, manifest path configured | Block with `sandbox_config_invalid`. |
| Mode `bubblewrap`, missing configuration or manifest, unreadable or malformed manifest, unsupported host, missing backend binary or no matching qualification | Block with `unqualified_host`. An enrolled backend remains enrolled when its files are removed or corrupt. |
| Mode `bubblewrap`, withdrawn qualification or changed admitted policy/identity | Block with `stale_policy`. |
| Mode `bubblewrap`, matching qualification but runtime probe or isolation startup fails | Block with `backend_unhealthy`. Never retry on the host. |
| Qualified `bubblewrap`, required staging missing or mismatched | Block with `staging_unavailable` before starting any entry. |
| Qualified `bubblewrap`, prerequisites satisfied | Run the suite sandboxed regardless of the project host flag or deployment fallback setting. |
| Mode `none`, no manifest path, host fallback `disabled` | Block with `host_execution_disabled`, even if the project opts in. |
| Mode `none`, no manifest path, host fallback `project_opt_in` | On supported native Linux or macOS, run native only with live `allowUnsandboxedHostVerification: true`; otherwise block with `no_backend`. |

An installed Bubblewrap binary or an unreferenced manifest on disk does not enroll an installation. On Linux, an installed-but-unqualified binary is therefore irrelevant in `none` mode, but `bubblewrap` mode without qualification blocks even with project opt-in. macOS has no first-release sandbox backend; on a non-enrolled dedicated macOS deployment the existing opt-in can still authorize native execution. Neither case can enable native execution on the shared installation.

Bind the selected executor and policy to the occurrence, not to the lifetime of the run. Under the existing lease, and after any awaited progress write, recheck the reservation, exact workspace binding, live authorization, cancellation and backend identity before each phase. Recheck custody and policy before certifying a pass. Never switch executor within an occurrence. Revocation of native project opt-in prevents later native launches; cancel stops active work. An enrolled deployment observes manifest withdrawal or loss during execution, stops affected jobs and refuses certification. No stale completion advances a run.

Keep #230's exact candidate, target, repository and declaration checks and the attested Docs/freeze exceptions. For a new reuse decision, require a sandbox pass to match the currently admitted qualification and staged input digests, or a native pass to still be admissible as native. Otherwise run a fresh eligible check through the existing path or block; do not rewrite historical approvals or evidence. Use the same evidence check before a new guarded publication write without changing recovery that only adopts a side effect already performed. #245 binds the exact completed build receipt or bound starting commit and forwards only the linked pause's redacted diagnostic evidence. A pause result cannot satisfy a gate, trigger repair or attest publication. Do not replay an interrupted pause check on restart.

#### Linux containment and checkout custody

Use a trusted Bubblewrap binary and launcher on a qualified deployment with supported unprivileged user namespaces and delegated cgroup v2 job control. Do not require a privileged control-plane service, setuid Bubblewrap, or a startup path that drops an isolation layer. Use fresh mount, user, PID, IPC and network namespaces for each phase. Bring up only private loopback: no host interface, default route, bridge, broker socket or inherited network descriptors. Check namespace and mount invariants before releasing the candidate shell. Tests bind loopback port `0`; a wildcard bind inside a disconnected namespace must not expose a host listener.

Start from an empty mount view. Expose a versioned read-only runtime and toolchain, minimal safe devices and private PID-scoped `/proc`. Do not expose host root, real home, host `/proc`, `/sys`, runtime sockets, the SSH agent, keychains, service files, other workspaces, run scratch or leases. Use a clean environment and trusted executable search path. Inherit only the needed standard I/O pipes. Drop capabilities and privilege gain, prevent creation or joining of further namespaces, and apply qualified kernel-interface restrictions and per-job process, memory and writable-space bounds. If any required isolation or quota fails to initialize, do not invoke candidate code.

Reuse trusted exact-object checkout preparation. Give each entry a disposable detached checkout and private home, temp and cache. Expose its independent `.git` metadata read-only, never host Git state or shared writable objects. Mount only the intended writable directories, with no paths aliasing other host storage. Reject unsafe paths, unsupported entries and staging escapes; do not follow candidate links when validating or cleaning up. Check detached HEAD, index, tracked bytes and modes against host-owned expected state after each phase, without executing repo helpers on the host or trusting candidate Git configuration. Setup and check share only their entry files, not processes or sockets. Never clean or repair the live workspace to make a candidate runnable.

#### Staging and approved registries

For the first release, an authorized operator stages immutable, integrity-checked dependencies outside execution from an approved build or offline source. Bind a required bundle to the project, pinned declaration, platform/toolchain and dependency inputs such as the candidate lockfile digest. Validate those bindings before any entry starts and copy the contents into private entry storage. Do not import a service user's cache, credential files, Git config, sockets or shared writable state. Dependency-free entries require no bundle. If a command tries to download while offline, record the command's failure as phase evidence. Prove a realistic clean, lockfile-driven offline install and service integration suite before enablement.

For later networked provisioning, use a separate trusted artifact fetcher, not a proxy reachable by repo scripts. Fetch only reviewed lockfile-derived artifacts from an operator-authorized manifest with expected integrity. Reuse the exact `agentSandboxRegistryHosts` list: `registry.npmjs.org`, `crates.io`, `index.crates.io` and `static.crates.io`. Require HTTPS and matching authority and certificate; canonicalize and validate every request and redirect. Reject other authorities, IP literals, arbitrary tunnels, credentials and unexpected ports. Enforce the fetcher's own DNS and connection policy: reject loopback, link-local, private and other non-public endpoints, and connect only to the vetted address for that request. Do not send arbitrary candidate URLs, headers or script output. Stage verified bytes into the offline job, not network access or process state. Before offering provisioning, prove a cold install from an approved real registry, deny alternate destinations and redirect/DNS/TLS bypass cases, and show that setup and check cannot reach the fetcher or the network. Private registry credentials, arbitrary Git dependencies and scripts requiring other hosts stay unavailable pending separate review.

#### macOS qualification design

Do not ship the failed Seatbelt profile or depend on deprecated `sandbox-exec` for the network boundary. The proposed later backend is a disposable macOS guest on a qualified Apple Silicon host, using a pinned Virtualization.framework launcher and guest image. Boot without a virtual network interface, shared folders, host credential or keychain integration, or host service forwarding. Keep loopback inside the guest. Transfer pinned candidate and staged dependencies as bounded, verified artifacts, not a writable host mount. A trusted guest supervisor launches the test under an unprivileged identity with a read-only toolchain/base and write access only to the entry checkout and private directories. Qualify that guest filesystem policy separately from VM isolation. Bound and validate output and custody data at the host boundary. Stop the guest and prove the job is gone on completion, timeout, cancellation and crash recovery. Retain only disposable entry data across phases; no guest worker survives from setup to check.

Require live results on the actual supported host/guest OS and architecture before registering the backend. Qualify required unsigned packaging separately, including ad hoc `codesign`, `hdiutil`, and a disposable guest-only keychain where needed. Do not grant access to host signing identities, keychains, shared mounts or privileged helpers. If isolation, teardown or packaging cannot be demonstrated, leave that capability unavailable. A Linux guest is not a substitute for the macOS toolchain.

#### Process lifetime, evidence and operations

Attach the trusted Linux launcher to a dedicated cgroup before candidate code can fork. Keep cgroup management outside the sandbox and persist the supervisor/job identity in the host-owned lease before releasing the shell. Use monotonic timeouts and the existing five-second TERM grace, followed by whole-cgroup kill if needed. Verify the job is empty before proceeding, releasing the lease or removing entry data. Reap processes and drain output within bounds. An exited shell with a lingering worker is a cleanup failure, not a pass. On graceful shutdown, stop admitting jobs, cancel and drain them before closing evidence storage. On restart, use durable job identity, not a reused PID, to confirm death or terminate the exact orphan. Unknown ownership or cleanup retains an inspection hold and blocks new writers.

Use a deployment-owned qualification manifest with active or withdrawn status. Record backend and launcher build, Bubblewrap version and binary identity, native OS release and kernel build, architecture, policy revision and digest, runtime/toolchain digest and required host facilities. For macOS also record guest OS and image identity. Attach fixture revisions, dated sanitized results and operator approval under a qualification ID. Match the host and probe required facilities at startup. Revalidate at launch and certification, and monitor the active manifest for withdrawal or loss while jobs run. Requalify changes to the boundary. Model names, SDK releases, agent flags and project commands cannot confer eligibility.

To withdraw qualification, mark the manifest withdrawn and verify admission has stopped and affected jobs have drained. For rollback, persist `AUTOCATALYST_VERIFICATION_SANDBOX=disabled` in the managed service environment before restart. Removing the manifest or binary while still enrolled also blocks. Neither path restores native eligibility, and both retain log access and job recovery. Changing `disabled` to `none` is a separate operator decision to remove enrollment, not a rollback step. If rolling back the binary to a version that does not understand these settings, first disable native verification via the older version's project flags and verify that no prior job still owns a workspace.

Keep host-owned scoped logs, the 32 MiB per-phase cap, 8 KiB redacted tail, and existing authorization and retention. Record execution mode (`os_sandbox`, existing `native_unsandboxed`, `none` or `reused`), trusted executor identity, staged-input digests, bounded unavailable detail and actual started phases in the existing RunStep evidence. Read historical records without requiring new fields. Launch or preparation failures and unproved cleanup remain technical blocks. A started command that propagates a filesystem or network denial as a nonzero exit produces normal failed-phase evidence and the existing failure path. Preserve cancellation and later phases' not-run state. Log structured selection, denial, cleanup and hold events by occurrence without credentials, protected paths or raw output.

#### Testing, alternatives and risks

- **Deterministic tests:** Cover the complete configuration and admission table, including unset dedicated defaults, explicit shared defaults, shared preflight rejection, live project opt-in revocation, installed-but-unqualified Bubblewrap with and without enrollment, opt-in macOS, missing manifest after enrollment, withdrawal, and rollback to `disabled` with both native permissions true. Include malformed config, stale workspace and policy, corrupt pin, staging mismatch, held workspace and interrupted pause. Assert zero project launches on failed admission, no downgrade on launch failure, guarded reuse and publication, unchanged repair evidence, and compatible historical Activity and log reads.
- **First-release live gate:** On disposable Ubuntu 24.04 ARM64, run the integrated executor with fallback disabled against clean repos through regular verification and #245. Use a pre-staged dependency suite that binds port `0` and consumes real HTTP 200. Prove concurrent entries cannot see each other's listeners or writable state, and an inside wildcard listener is unreachable from the host. Show synthetic control-plane loopback and LAN fixtures are reachable outside and denied inside. Attempt protected home, key, SSH socket, database and credential reads and outside writes, including symlink paths. Assert denied or hidden resources, no secret bytes or external writes, unchanged live checkout and host metadata, and redacted failed-phase evidence. Exercise real cancellation, timeout, output cap, graceful shutdown, supervisor restart and escaped process-group grandchildren. Assert no pass or lease release if whole-job cleanup cannot be proved. Use synthetic credentials; fakes and namespace-only probes do not qualify a backend.
- **Later live gates:** Repeat integrated containment and lifecycle tests on each advertised macOS tuple, then prove each advertised packaging capability. Require cold-cache registry evidence and negative egress tests before activating provisioning. A failed later gate keeps that capability off; investigate any shared boundary defect before continuing Linux rollout.
- **Alternatives and risks:** A clean native subprocess is not containment, and agent adapter qualification does not cover a system launcher. Seatbelt alone and proxy environment variables do not prove network isolation. A Linux VM could provide a stronger boundary but adds image and worker operations; qualify the actual namespace implementation for the initial target. Bound resource use, keep deployment support narrow, and withdraw qualification rather than weakening policy when the kernel, launcher or toolchain changes.

## Task list

*Planning only. The spec gate owns approval; this list does not authorize implementation or deployment.*

- [ ] **Story: Select and report a verification executor**
  - [ ] **Task: Define bootstrap configuration and shared admission**
    - **Description**: Parse the service environment and apply the admission table at regular prerequisites, repair checks and build pauses behind the existing port.
    - **Acceptance criteria**:
      - [ ] An unchanged dedicated deployment with supported native OS, no enrollment and a live project opt-in still verifies. The managed shared deployment defaults to explicit `disabled` host fallback and rejects missing or different configuration before rollout; an opted-in shared project launches no native command.
      - [ ] Qualified sandbox execution wins without opt-in. Tests distinguish installed-but-unenrolled Bubblewrap from enrolled-but-unqualified Bubblewrap, and dedicated opt-in macOS from shared opt-in macOS.
      - [ ] Missing or malformed enrolled qualification, stale policy, failed startup, withdrawal, and rollback to `disabled` never launch native code, even with both fallback permissions present.
    - **Dependencies**: None
  - [ ] **Task: Record executor identity in Activity**
    - **Description**: Add typed identity and unavailable details to progress and settled checkpoints and show them on the existing cards.
    - **Acceptance criteria**:
      - [ ] Regular and pause views distinguish sandboxed, native, unavailable, not run and reused results after reload.
      - [ ] Selection is not shown as a command launch, and historical records and authorized log reads still work.
    - **Dependencies**: Task: Define bootstrap configuration and shared admission
  - [ ] **Task: Fence verification receipts and reuse**
    - **Description**: Recheck live executor eligibility and exact workspace custody at launch, certification, reuse and guarded publication.
    - **Acceptance criteria**:
      - [ ] Stale policy or workspace cannot certify a pass or authorize publication; exact target and attested Docs/freeze checks remain in force.
      - [ ] An inadmissible native or obsolete sandbox pass cannot be reused, and build-pause evidence remains diagnostic only.
    - **Dependencies**: Task: Define bootstrap configuration and shared admission
- [ ] **Story: Run and contain an offline Linux job**
  - [ ] **Task: Prepare confined entries and offline inputs**
    - **Description**: Share exact detached checkout and log preparation, validate required staged bundles, and prepare per-entry files and immutable custody data.
    - **Acceptance criteria**:
      - [ ] Invalid paths, unsupported entries and missing or mismatched required bundles block before any command starts.
      - [ ] Setup outputs reach only that entry's check; tracked mutation fails the phase without changing the live repo or host evidence.
    - **Dependencies**: None
  - [ ] **Task: Enforce the Linux mount and network policy**
    - **Description**: Add the trusted Bubblewrap boot path with the qualified runtime, private mounts and namespaces, and pre-exec isolation checks.
    - **Acceptance criteria**:
      - [ ] Real loopback HTTP passes while host listeners and non-loopback fixtures are unreachable.
      - [ ] Protected synthetic files and sockets cannot be read, outside writes fail, and an isolation startup failure never invokes the shell.
    - **Dependencies**: Task: Prepare confined entries and offline inputs
  - [ ] **Task: Drain and recover sandbox process trees**
    - **Description**: Add host-supervised cgroup tracking and lease identity, and wire termination, withdrawal, shutdown and orphan recovery.
    - **Acceptance criteria**:
      - [ ] Cancel, timeout, output limits, withdrawal, graceful shutdown and normal exit with a lingering worker leave no detached descendant alive.
      - [ ] Restart never replays an interrupted command; unproved identity or cleanup retains the workspace hold.
    - **Dependencies**: Task: Enforce the Linux mount and network policy
- [ ] **Story: Qualify and release the offline increment**
  - [ ] **Task: Capture live Linux qualification evidence**
    - **Description**: Run the integrated first-release matrix and realistic pre-staged suite on a disposable Linux deployment; record exact backend, OS, architecture, policy and runtime identities.
    - **Acceptance criteria**:
      - [ ] Regular verification and #245 pass with shared-equivalent fallback disabled, with live evidence for containment, custody and cleanup.
      - [ ] Stale identity or missing isolation facilities prevent launches; sanitized results identify the qualified tuple for operator review.
    - **Dependencies**: Task: Record executor identity in Activity; Task: Fence verification receipts and reuse; Task: Drain and recover sandbox process trees
  - [ ] **Task: Document and verify activation and rollback**
    - **Description**: Document defaults, shared service configuration, staging, withdrawal and recovery. Inventory declared workflows and obtain an operator decision before any proposed material relaxation.
    - **Acceptance criteria**:
      - [ ] Shared rollout verifies the environment guard and project flags before startup. Rollback preserves `disabled` enrollment, keeps native execution off and retains cleanup and log reads.
      - [ ] Operators can identify why macOS, cold online installs and incompatible workflows remain unavailable; #236's outstanding criteria are tracked.
    - **Dependencies**: Task: Capture live Linux qualification evidence
- [ ] **Story: Gate later capabilities separately from the offline release**
  - [ ] **Task: Review approved-registry evidence before enabling provisioning**
    - **Description**: In a later approved increment, qualify the trusted fetcher and staged artifact transfer without exposing egress to repo scripts.
    - **Acceptance criteria**:
      - [ ] A cold install from an approved real registry passes and live negative cases deny unapproved authorities and redirect, DNS and TLS bypasses.
      - [ ] Offline phases cannot reach the fetcher, external network or control plane; provisioning stays off until separately approved.
    - **Dependencies**: Task: Capture live Linux qualification evidence
  - [ ] **Task: Review macOS isolation and packaging evidence before enablement**
    - **Description**: In a later approved increment, qualify the disposable guest and each advertised toolchain capability.
    - **Acceptance criteria**:
      - [ ] Both verification placements have live evidence on the named host/guest tuple for loopback HTTP, protected-data denial, no host or LAN access, bounded writes and whole-job teardown.
      - [ ] Every advertised unsigned packaging workflow passes without host credentials or services; the failed Seatbelt profile is not accepted as proof.
    - **Dependencies**: Task: Define bootstrap configuration and shared admission
