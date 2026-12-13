# Project sandbox verification gate (#225)

The project owner accepted the [ADR-010 addendum](../../context-human/adrs/adr-010-agent-execution-context.md#addendum-project-opt-in-for-implementer-network-and-loopback-access)
on 2026-11-29. Candidate native mappings exist; the verification sets start empty. All non-default
policies on explicitly writable Codex and Claude implementer dispatches still fail before native
tool execution with `agent_sandbox_policy_unsupported`. Default and private-read dispatches keep their existing
native paths. Saving the setting does not change an active invocation. Cancel it if it needs to
stop immediately. At upgrade, pre-upgrade reviewed or retained conversation metadata fails the
new tool-policy compatibility check once; the next invocation uses a fresh conversation.

When the API omits a corrupt value, an unrelated PATCH preserves the source bytes. To repair
the row with default behavior, explicitly PATCH `{"agentSandbox":{"network":"off","allowLocalBinding":false}}`.
The editor does not send this reset for an unchanged Off/no binding draft.

## Evidence from this workspace

- macOS arm64: Codex reports `codex-cli 0.171.0`; the installed Claude Agent SDK package is
  `0.3.177` and declares bundled CLI `2.1.177`; the host Claude Code CLI reports `2.1.328`.
- A baseline Node `net` server binding ephemeral port 0 on `127.0.0.1` returned `EPERM`
  before either adapter ran. Host-side HTTPS checks to all four specified registry hostnames
  failed at DNS resolution. Neither result tests the native provider sandbox.
- `codex sandbox macos -- /usr/bin/true` also failed at `sandbox_apply` with `Operation not permitted`.
  The pinned experimental app-server schema shows the legacy `networkAccess` flag and profile
  provenance, not effective domain or binding rules in the thread start/resume reports.
- Strict config and no-turn thread starts on Codex 0.171.0 accept the candidate table.
  A bare wildcard deny is rejected by the native parser; loopback-only uses one exact
  `127.0.0.1` allow rule instead. The focused tests verify the wire config, role cap, and pre-launch rejection, not
  managed egress or interface confinement. No native mapping has been verified or enabled.

## #245 qualification status

No live run or disposable real-dispatch confirmation was authorized in this implementation
session. All four adapter/authentication cells stay absent: Codex Enterprise, Codex Business,
Claude SDK/API key, and Claude subscription. The earlier host loopback and egress baseline
failures remain blockers, not proof. Linux has no qualifying launcher probe in this release.

Only Off + binding On is eligible for a new row in #245. Coordinate one exact Darwin
runtime per adapter/policy with the operator before probing; replacing a row retires its
previous runtime. Record the launcher’s `mappingRevision` with its runtime and evidence.
CI verifies exact configuration and compatibility, not native enforcement. A changed
mapping requires a revision bump and removal or new evidence for affected rows.

## Live macOS verification checklist

**Release is blocked until the operator records this evidence for both pinned adapters.**
Run the checks on a trusted, disposable macOS host and project with no per-run secrets, no
custom package registries or proxy settings, and no competing project/user/managed overrides.
Use the real provider connection for the model, not a tool-side connection to its endpoint.
Record OS and architecture, adapter and authentication mode, `codex --version` (0.171.0),
and the Claude Agent SDK version (0.3.177) and actual Claude Code version used. API-key
and subscription profiles can launch different Claude runtimes; don't transfer proof between them.

1. Copy [`tools/sandbox-policy-probe.mjs`](../../tools/sandbox-policy-probe.mjs) to the disposable
   project and commit it so read-only reviews can see it. From that project, set `LAN` to the
   host's actual, reachable non-loopback IPv4 address. Set `OUTSIDE_IP` to a public IPv4 address
   of a controlled HTTP test fixture outside the allowlist that answers `GET /` with 200 **without**
   a domain name or credentials. Install Node, curl, pinned pnpm, and a
   Rust toolchain before the check. Run this baseline **outside** the agent sandbox:

   ```sh
   node sandbox-policy-probe.mjs --role host --lan-address "$LAN" --outside-ip "$OUTSIDE_IP" --hold-seconds 45
   ```

   From a second machine on the same test network, request
   `http://<LAN>:<printed-baseline-port>/` during the LAN observer window. Confirm the fixture
   answers and the registries, outside host, redirect and uncached installs work on the host.
   Otherwise fix the test setup before recording negative evidence. The probe serves only
   fixed text or a redirect to `https://example.com/`, then closes its listeners and removes
   its temporary install directories. Use a test network you control.

2. Build the pinned adapters from the Autocatalyst repo. Use `verify-agent-sandbox.mjs` only as
   the operator on the disposable host. It creates fresh workspace and history roots, calls the
   same native launch code without going through production dispatch, and accepts probe output
   only from the exact shell command's native tool result. It does not change the verification
   set. Sign in to both providers on the host; use disposable accounts and no injected secrets.
   Set `CODEX_MODEL` and `CLAUDE_MODEL` to available models for those accounts. For each row in
   the matrix, set `NETWORK` to `off`, `registries`, or `full` and `BINDING` to `off` or `on`.

   ```sh
   pnpm nx run-many -t build -p codex-agent-adapter claude-agent-adapter

   node tools/verify-agent-sandbox.mjs --acknowledge-candidate \
     --adapter codex-app-server --model "$CODEX_MODEL" \
     --network "$NETWORK" --binding "$BINDING" --lan-address "$LAN" --outside-ip "$OUTSIDE_IP"

   node tools/verify-agent-sandbox.mjs --acknowledge-candidate \
     --adapter claude-agent-sdk-subscription --model "$CLAUDE_MODEL" \
     --network "$NETWORK" --binding "$BINDING" --lan-address "$LAN" --outside-ip "$OUTSIDE_IP"
   ```

   Use `--adapter codex-app-server-business` instead of `codex-app-server` for a Business login.
   Use `--adapter claude-agent-sdk` instead of `claude-agent-sdk-subscription` to exercise the
   CLI bundled with the SDK, using the disposable host sign-in (the probe does not inject an API
   key). Separately verify the actual API-key dispatch configuration before qualifying that cell.

   | Network | Binding | Registry metadata and uncached installs | Outside host | Loopback HTTP and redirect |
   | --- | --- | --- | --- | --- |
   | Off | Off | Denied | Denied | Can't bind |
   | Off | On | Denied | Denied | Local response; outside redirect denied |
   | Registries | Off | Allowed | Denied | Can't bind |
   | Registries | On | Allowed | Denied | Local response; outside redirect denied |
   | Full | Off | Allowed | Allowed | Can't bind |
   | Full | On | Allowed | Allowed | Local response; outside redirect follows |

   With binding on, also poll the printed loopback port via the LAN address from the second
   machine while the command runs; no response is allowed. The script separately attempts
   wildcard and LAN binds and tests the public IPv4 fixture directly. The redirect starts
   at the authorized loopback fixture and follows its redirect to the outside host. With
   binding off there is no allowed loopback origin, and we do not control an endpoint on
   an approved public registry that reliably redirects off-list. Do not add a test host to the
   allowlist. Record that limitation and review the same native redirect rule observed with
   binding on; if an approved registry exposes a stable off-list redirect, probe it as well.
   A DNS error, unrelated timeout, ordinary HTTP error or cache hit is not proof of enforcement.
   The probe identifies explicit proxy-policy text (including the pinned Codex denial),
   macOS socket permission errors (including those from Claude's sandbox), and CONNECT
   denials. Correlate expected denials with native enforcement and repeat the host baseline
   if reachability changes.

3. In the same run, verify the reviewer's native policy and read-only tool inventory did not
   change. If its existing route has a read-only shell, run the following in that reviewer
   session and confirm all attempts are denied. Do not add a shell to make this test run.

   ```sh
   node sandbox-policy-probe.mjs --role reviewer --lan-address "$LAN" --outside-ip "$OUTSIDE_IP" --workspace .
   ```

4. Verify the exact Codex config accepted by the pinned binary, its effective sandbox and
   managed policy at start/resume before turns, and that managed overrides cannot widen any
   unreported rules. Use `codex app-server generate-json-schema --experimental --out <tempdir>`
   to locate reports; a profile identifier or the legacy network flag is not proof. Codex
   rejects unexpected config layers and managed requirements before submission. Confirm the
   Claude SDK and launched runtime keep the caller-settings rejection, mandatory sandbox and
   history denies with the network mapping. The SDK settings inspection rejects managed
   sources; it alone does not rule out a remote or helper-supplied policy at launch. Do not
   qualify a deployment where such overrides cannot be excluded. Verify a prior
   opt-in cannot survive a downgrade through either retained or in-memory reuse. Capture
   the runtime identities, matrix rows, expected and observed outcomes, pre-execution
   enforcement decisions and cleanup. Cancel any remaining test sessions and remove the
   disposable project. Don't record credentials, provider auth files, or raw managed settings.
   Return unverifiable combinations to human review; do not widen access.

5. After recording the candidate evidence, stage a row in
   `packages/api-contract/src/project-agent-sandbox-verification.ts` under the exact adapter ID.
   Supply `network`, `allowLocalBinding`, the launcher's exact `runtime` string, the active `mappingRevision`, and an
   `evidence` reference to the recorded results. On a separate disposable deployment of
   that follow-up, repeat via saved project settings and real dispatch (including the same-run
   reviewer check). Do not land the row before that succeeds. Do not transfer proof across
   modes, runtimes, or adapter IDs. If native rules change, remove the affected rows, bump
   `agentSandboxMappingRevision`, and repeat qualification.

## Migration note

The checked-in `drizzle/meta` snapshots predate manual migrations 0005–0018. Generating against them
proposes unrelated re-creation statements; 0019 follows the recent manual migration pattern
with one ALTER TABLE and a strictly newer journal timestamp.

The dispatch integration fixture seeds the run, provider routes, and encrypted credential in
one database setup; it does not boot a server just to arrange those records or fetch the local
remote before the production provisioner does. Keep the real dispatch and restart assertions
under the normal test timeout.
