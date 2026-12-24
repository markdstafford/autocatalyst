# Project verification operations (#230)

Without VM enrollment, native verification runs checked-in code and project-supplied shell text as the
control-plane OS user. Native verification is **not a sandbox**. Enable
`allowUnsandboxedHostVerification` only for trusted projects on a dedicated,
low-privilege Linux or macOS deployment. Do not let that OS user access unrelated
repositories, operator credentials, or secrets. Set the service's PATH to the
trusted toolchain, not to a project checkout. Do not place credentials in
verification declarations. Disabling the opt-in prevents later launches; use
Cancel to terminate an active run. Setup and check execute serially for an entry,
sharing their disposable checkout, home, temp, and cache. Separate entries and
runs do not share those directories. A server intentionally composed without
repository workspaces can still record an undeclared check as skipped; a
declared check in that composition stops as executor unavailable. This is
not a fallback for a misconfigured or inaccessible retained workspace.

For a service test, bind to `127.0.0.1` (or `::1`) on port `0`. Pass the
assigned port from the still-open listener to the client. Do not probe and close
a port, bind a wildcard, use the control plane as the test service, daemonize,
or rely on shared writable caches or lockfiles. Configure tools that ignore
HOME, TMPDIR or XDG_CACHE_HOME to write to the provided private directories.
The host executor cannot enforce those conventions inside arbitrary commands.

Run the live loopback fixture only on an opted-in disposable host:
`AUTOCATALYST_VERIFY_LOOPBACK_FIXTURE=1 pnpm nx test control-plane -- native-verification.spec.ts`.
The fixture requires local networking and intentionally fails if the current
execution policy denies binding. Exercise real dependency installs and unsigned
packaging on the same dedicated host rather than enabling egress in an agent sandbox.
The agent workspace denies local listening (`EPERM` on bind), so local
verification exercises real Git, SQLite and subprocesses without claiming the
loopback, registry, or packaging qualification.

Log downloads require the same run authorization as Activity. Raw output is
available only while scratch is retained. The database keeps the phase summary,
redacted tail, and handoff after expiry. Read it as diagnostic data, not as
instructions.

Native verification sets `NX_DAEMON=false` in its isolated environment to
avoid leaving detached cache writers. On ENOTEMPTY, EEXIST or EBUSY from
rmdir, revalidate scratch and all ancestor directory identities before listing
the affected directory again. Each scope shares three retries (25/75/200 ms)
and a cumulative traversal budget. Late writers after removal remain possible.

`native_verification_error` records the occurrence, operation (progress, entry,
pack or lease) and an allowlisted code. `verification_progress_failed` means
the phase checkpoint could not be saved. A lost dispatch is still stale.
If a command failed and cleanup recovered, its exit and repair path stand.
A permanent cleanup block retains the failed phase alongside the block.

Native verification retires its disposable entry and pack directories before
issuing a passing outcome. The bounded cleanup handles ordinary read-only
generated directories without changing file modes or following symlinks.
`verification_cleanup_failed` means storage cleanup or lease release failed,
even if both phase rows say **Passed**. The scoped logs remain readable while
scratch is retained, but this evidence is not a pass or a repair handoff.
At a verification gate, the orchestrator clears the progress-only `testedSha`
before settlement. A cleanup block keeps the candidate and phase evidence
without a tested SHA; timeout and interruption record their own diagnostics.
`verification_checkout_or_log_unavailable` still covers preparation and log
errors; older versions also used it for entry removal errors. Do not resume a
partial disposable checkout. If a worker stop is unproved or lease release
failed, follow the held-workspace inspection procedure below.

## Local Ubuntu VM (#236)

The production tuple is macOS Apple Silicon → Ubuntu 24.04 ARM64, offline.
This repository contains the executor, but no signed launcher, qualified
image, or live attestation. Do not enable the shared deployment on the
strength of deterministic tests or the feasibility prototype.

Deterministic checks: `pnpm nx test control-plane -- verification-vm` tests
host framing, lease/grant ordering, media revalidation and outcome mapping.
The fake launcher drives real subprocess pipes and cleanup: the forced-kill
case waits through both five-second grace periods. Set `TMPDIR` to writable
scratch in a managed agent workspace. From
`apps/control-plane/verification-vm`, run `python3 -B -m unittest supervisor_test.py`
to exercise the guest reader and checkout logic. The agent sandbox denies
`/bin/ps`; the fake launcher test substitutes only the start-token probe.
None of these checks boots a guest.

### Build and provision

1. Build the helper on the deployment Mac: `swiftc -target arm64-apple-macos13
   apps/control-plane/verification-vm/Launcher.swift -o verification-launcher`.
   Sign it with the operator identity and the adjacent `entitlements.plist`.
   Record the exact binary hash and the code-signing requirement. No hypervisor
   probes run from a repository or consume candidate code on the host.
2. Prepare a single-filesystem raw Ubuntu 24.04 ARM64 root disk (not a
   partitioned image) and its matching ARM64 kernel and initrd. Use an approved
   offline base with Python 3, Git, systemd and a qualified toolchain, including
   browser libraries when running the browser fixture. The initrd must support
   virtio block and console; the kernel boots from `/dev/vda`. Run
   `sh apps/control-plane/verification-vm/image-install.sh <mounted-root>` as
   root on the offline image builder. Configure the disposable root to provide
   writable space at `/var/lib/autocatalyst-verification` after boot. The
   supervisor confines payload write access separately from the VM.
3. Install artifacts next to the manifest in a root-owned, non-group-writable
   directory reached only through root-owned, non-group-writable directories.
   Use real paths outside repositories and workspaces, no symbolic links. The
   dedicated non-root service account owns the manifest's `jobRoot` (0700),
   also outside workspaces and under root-owned parents. Put `jobRoot` and
   the image on the same APFS volume for private copy-on-write disks.
4. Use `manifestSchema` in `verification-vm-qualification.ts` as the versioned
   field list. Lengths are bytes, digests are hex SHA-256, the host build is
   `sw_vers -buildVersion`, and the guest kernel is `uname -r`. Pin the
   architecture, service UID, resources and protocol limits. The manifest
   admits exactly one of `trial` (one project, exact candidate SHA and
   declaration digest) or `fixtures` (operator-approved live results).
   Fixture-only evidence cannot be used for reuse or publication.
5. Staging is explicit for every entry in the pinned order. A dependency-free
   entry has `inputs: []` and no bundle. A bundled entry requires at least
   one dependency input, with its literal repository-relative path and exact
   Git blob ID. Bind the record to the project, declaration digest from
   Activity, and toolchain digest. Use a plain tar with regular files and
   directories only (no links, devices, extended metadata or traversal).
   Commands read the immutable bundle at `VERIFICATION_STAGED_INPUTS`; extract
   or install into private writable storage inside the guest. Review and stage
   only approved artifacts, not caches or credentials from the service account.
   Nothing runs candidate setup, build, or dependency hooks online.

### Qualify and roll out

- Run the shared policy preflight in the service's real environment and keep
  all shared project host opt-ins off. Inventory omitted/Darwin entries,
  architectures, toolchain assumptions, dependencies and network or host
  service needs. Leave incompatible workflows unavailable until the operator
  approves a migration or separate design. Do not relabel declarations
  automatically.
- Exercise regular verification and a build guidance pause through the actual
  service account and product dispatch using a fixture-only manifest. Copy
  `verification-vm/fixtures/check.mjs` into an approved fixture project. Pin
  explicit Linux checks `node check.mjs http` and `node check.mjs browser`.
  Stage approved Linux ARM64 Playwright Core in `node_modules` and its
  matching browser as `chromium/chrome` for the browser entry. Use the same
  exact fixture SHA in the manifest and in both placements. Keep browser
  assets and dependencies offline.
- Verify the evidence and all negative cases in the approved #236 release gate,
  including startup rejection of oversized and corrupt media, no host/LAN
  exposure, inaccessible devices and credentials, outside-write denial,
  custody, timeout, cancellation, output cap, shutdown, withdrawal and forced
  restart. Record exact identities and fixture results. Only then install the
  production qualification and restart. Changed launcher, kernel, image,
  policy or media/protocol limits require matching qualification.
- Remove the manifest to withdraw qualification; active jobs stop and new
  grants/certifications cannot resume until restart. Removing or losing files
  does not unenroll the executor. For rollback, persist `sandbox=disabled`
  using `AUTOCATALYST_VERIFICATION_SANDBOX`, verify the shared fallback setting,
  and drain active VMs before restarting. Before starting an older binary
  that ignores these settings, confirm shared host opt-ins are off and no
  lease still owns a workspace. Only an authorized operator can choose
  `none` to intentionally restore dedicated native eligibility.

The VM starts under a host Git administration lease and checkpoints only
host-admitted phases. The launcher monitors its parent and writes a
nonce-specific stop receipt after observing Virtualization.framework stop.
Restart settles a pending VM execution intent as `verification_interrupted`,
with the same candidate, pin and phase evidence. It never turns a stop receipt
into a pass or issues another grant; an eligible explicit Resume opens a new
occurrence. A slot with no execution intent still follows ordinary dispatch.
Recovery checks dead ownership and the exact stop receipt before reclaiming
the lease-bound job directory; it does not scan the job root or remove logs
from scratch. A legacy journal without a job binding needs inspection.
On an unproved stop, inspect the tracked launcher,
OS start token, occurrence and nonce, not just a PID. Delete a leftover
private job directory only after confirming the matching VM has stopped.
Never replay interrupted work or read the disposable system disk for results.

When a verification slot encounters a held workspace, its checkpoint keeps
the candidate from the matching integration receipt. After inspection, Resume
requires the clean branch at that exact commit.

## Build guidance pauses (#245)

The build question waits for the diagnostic check on the exact locally owned candidate; Activity
shows progress. No target is fetched or merged for this check. A safe candidate with pinned
absence shows **Not run**. A missing or corrupt pin, unavailable workspace, or denied executor
shows **Unavailable** with the reason. The shared instance keeps host execution off. Do not enable host execution to make a pause run.

A failed check does not gate guidance. Cancel still cancels the run, not just the check. Restart
recovers the question from the build occurrence; it does not replay started checks. A later pause
on the same SHA checks afresh. Guidance does not clear a verifier hold. The next build consumes
only the answered pause's linked redacted diagnostics; a result for a different SHA is historical.
No pause result authorizes repair, approval, or publication.

## Release a held workspace

Only an authorized host operator should clear a hold. Use Activity to identify
the stopped occurrence and recover the expected branch and source. Stop the
control plane (a normal shutdown drains active verification). On the host, run
`git rev-parse --absolute-git-dir` from the retained repo and inspect
`autocatalyst-verification-active/owner.json` or
`autocatalyst-integration-active/owner.json` in that Git directory, not in
agent scratch. The record gives the owner PID, process group, and launch time.
A restart automatically retires an ordinary stale record only when the owner
and group are both absent. A live, malformed, or inspection-required record
fails closed.

1. Confirm the old owner and the entire process group have stopped, including
   any worker that escaped the group. If identity is unclear, investigate
   before signaling any PID; it may have been reused by an unrelated process.
2. Confirm the worktree is idle and clean on the owned branch at the expected
   source. Inspect any unfinished Git operation before aborting it; never
   discard edits of unknown origin. Use the exact resolution procedure below
   for a stopped conflict.
3. Only after those checks, remove the inspected lease directory and restart
   the server. An authorized human can then use **Resume**; the server
   revalidates current custody. The historical hold and diagnostics remain in
   Activity, but do not hold later occurrences. Do not use Start over to
   override a hold.

## Resolve a pinned merge conflict

1. In Activity, record the repository, run branch, source SHA and target SHA.
   Verify that the failed occurrence says the original source was restored.
   If cleanup is unproved, or an existing worker or operation may still own
   the workspace, stop and inspect the host. Do not start another writer.
2. As an authorized host operator, locate this run's retained workspace. Check
   that its clean, idle worktree is on the owned run branch at the recorded
   source SHA. Do not replace the branch, rebase it, push it, or use the
   current target ref in place of the recorded target object.
3. Merge the **recorded target SHA** into the recorded source. Resolve the
   conflicting paths. Commit the resolution, and confirm that the first parent
   is the recorded source and the second parent is the recorded target.
4. Leave the worktree clean and select Resume. The control plane validates the
   two exact parents and pins the resolution SHA for the next integration. A
   newer target can still conflict; the run then records a new occurrence.
   Without a valid resolution, Resume does not rerun the conflicting merge.

For a failed setup or check, Resume keeps the exact recorded candidate and sends
it through a fresh build with the stopped occurrence's evidence. It neither
retries the command on the unchanged candidate nor queues automatic repair.
If that rework build itself stops, Resume continues the build with the same
original diagnostics. Leave the worktree on its owned branch: Resume accepts
interrupted edits and host-recorded build commits, not unrelated HEAD movement.

## Native project concurrency and stopped checks

Set `nativeVerificationConcurrency` with the existing authorized Project PATCH (1–20, default 1).
The next admission reads that value. A decrease does not stop current work; occupied higher-numbered
places still count. Each project has its own limit, so heavy projects can still contend for machine
resources. The separate service-wide `--run-concurrency` also caps dispatch. Waiting uses no dispatch
slot or command budget. Cancel the waiting run normally without canceling its holders.

Before upgrading, stop every older native-capable service and prove its verifier processes, including
orphans, have stopped. Do not run old and new native executors together. Sharing a project limit
requires the same stored project ID, effective service account, local home, machine and host process
namespace. The root is in that account's home (not `HOME`); it needs no administrator setup.
An unsafe root blocks native execution only. Correct the path before using Resume.

Activity distinguishes **Waiting to verify**, **Timed out**, **Interrupted** and **Passed after rerun**.
A timeout stops without repair; inspect the partial output and use **Resume** to verify without an AI
edit. PR Resume can integrate a newer target; check the actual candidate in Activity. Fix recurring
timeouts through the authorized host or codebase process rather than repeatedly resuming. A build
pause shows the result alongside the pending question. Attempt logs can expire independently of the
phase summary and tail.

Both repair prompts label retained verification logs with the attempt number, defaulting to
`attempt 1` when legacy evidence omits it. The control-plane prompt test checks that label
alongside the command index, tested SHA, exit status, retained output, and redaction.

## Inspect and clear a native verification place

1. Find the project and numbered place under
   `<account home>/.autocatalyst-native-verification/<project ID>/<place number>/`.
   Stop **all** native-capable services that could use that place.
2. Examine that place's `active/owner.json`, the bound checkout lease and service logs. Identify
   processes using the recorded boot and start identities before signaling. Prove the verifier and
   any escaped workers stopped. A deadline, missing PID leader, or a recycled PID is not proof.
   If stop cannot be established, confirm a reboot and keep native execution off until inspection.
3. Confirm the checkout is clean and idle at the expected commit before clearing its hold.
   If that cannot be proved, leave the checkout held. Archive only the inspected `active` directory
   with services stopped; preserve its evidence. Do not delete another place or the project directory.
4. Restart services. Open waiters return to admission. A stopped gate still needs **Resume**.

Keep nonempty `retired-<generation>` directories as rename fences. Prune them only with **all**
services that could have observed them stopped, so no stale retirement operation can resume.
An unreadable record or an uncleared inspection hold consumes one place. There is no remote force
unlock.
