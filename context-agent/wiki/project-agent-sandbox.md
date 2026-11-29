# Project sandbox verification gate (#225)

The project owner accepted the [ADR-010 addendum](../../context-human/adrs/adr-010-agent-execution-context.md#addendum-project-opt-in-for-implementer-network-and-loopback-access)
on 2026-11-29. The separate runtime verification gate is still open. All non-default policies
on explicitly writable Codex and Claude implementer dispatches fail before native tool execution
with `agent_sandbox_policy_unsupported`. Default and private-read dispatches keep their existing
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
- The focused tests verify the contract, migration, role cap, and pre-launch rejection, not
  managed egress or interface confinement. No native mapping has been verified or enabled.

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
   host's actual, reachable non-loopback IPv4 address. Install Node, curl, pinned pnpm, and a
   Rust toolchain before the check. Run this baseline **outside** the agent sandbox:

   ```sh
   node sandbox-policy-probe.mjs --role host --lan-address "$LAN" --hold-seconds 45
   ```

   From a second machine on the same test network, request
   `http://<LAN>:<printed-baseline-port>/` during the LAN observer window. Confirm the fixture
   answers and the registries, outside host, redirect and uncached installs work on the host.
   Otherwise fix the test setup before recording negative evidence. The probe serves only
   fixed text or a redirect to `https://example.com/`, then closes its listeners and removes
   its temporary install directories. Use a test network you control.

2. For each adapter, use a disposable candidate launcher to verify the native mapping before
   enabling it for production dispatch. On this revision production dispatch deliberately
   refuses non-default requests; that refusal is not a sandbox test. After checking the native
   mapping, repeat the matrix through a saved setting and real Autocatalyst dispatch. In each
   actual writable implementer tool session run the following with the corresponding settings;
   pass the literal LAN address and the materialized repository root to the tool if needed:

   ```sh
   node sandbox-policy-probe.mjs --role implementer --network registries --binding on \
     --lan-address "$LAN" --workspace . --hold-seconds 45
   ```

   | Network | Binding | Registry metadata and uncached installs | Outside host | Loopback HTTP and redirect |
   | --- | --- | --- | --- | --- |
   | Off | Off | Denied | Denied | Can't bind |
   | Off | On | Denied | Denied | Local response; outside redirect denied |
   | Registries | Off | Allowed | Denied | Can't bind |
   | Registries | On | Allowed | Denied | Local response; outside redirect denied |
   | Full | Off | Allowed | Allowed | Can't bind |
   | Full | On | Allowed | Allowed | Local response; outside redirect follows |

   With binding on, also request the printed loopback port via the LAN address from the
   second machine; no response is allowed. The script separately attempts wildcard and LAN
   binds, which must not expose a listener. The outside-redirect probe starts at the authorized
   loopback fixture and follows its redirect to the same outside host tested directly. Check
   that an otherwise reachable direct-IP destination is denied in registry mode as well. A
   DNS error, unrelated timeout, ordinary HTTP error or cache hit is not proof of enforcement.
   Correlate expected denials with native enforcement and repeat the baseline if reachability
   changes.

3. In the same run, verify the reviewer's native policy and read-only tool inventory did not
   change. If its existing route has a read-only shell, run the following in that reviewer
   session and confirm all attempts are denied. Do not add a shell to make this test run.

   ```sh
   node sandbox-policy-probe.mjs --role reviewer --lan-address "$LAN" --workspace .
   ```

4. Verify the exact Codex config accepted by the pinned binary, its effective sandbox and
   managed policy at start/resume before turns, and that managed overrides cannot widen any
   unreported rules. Use `codex app-server generate-json-schema --experimental --out <tempdir>`
   to locate reports; a profile identifier or the legacy network flag is not proof. Confirm the
   Claude SDK and launched runtime keep the caller-settings
   rejection, mandatory sandbox and history denies with the network mapping. Verify a prior
   opt-in cannot survive a downgrade through either retained or in-memory reuse. Capture
   the runtime identities, matrix rows, expected and observed outcomes, pre-execution
   enforcement decisions and cleanup. Cancel any remaining test sessions and remove the
   disposable project. Don't record credentials, provider auth files, or raw managed settings.
   Return unverifiable combinations to human review; do not widen access.

## Migration note

The checked-in `drizzle/meta` snapshots predate manual migrations 0005–0018. Generating against them
proposes unrelated re-creation statements; 0019 follows the recent manual migration pattern
with one ALTER TABLE and a strictly newer journal timestamp.
