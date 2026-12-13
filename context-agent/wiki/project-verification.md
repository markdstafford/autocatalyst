# Project verification operations (#230)

Project verification runs checked-in code and project-supplied shell text as the
control-plane OS user. It is **not a sandbox**. Enable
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

## Build guidance pauses (#245)

The build question waits for the diagnostic check on the exact locally owned candidate; Activity
shows progress. No target is fetched or merged for this check. A safe candidate with pinned
absence shows **Not run**. A missing or corrupt pin, unavailable workspace, or denied executor
shows **Unavailable** with the reason. The shared instance keeps host execution off until a
standalone sandboxed executor is available (#236). Do not enable host execution to make a pause run.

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
