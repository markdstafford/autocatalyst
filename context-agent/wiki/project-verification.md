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
runs do not share those directories.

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
