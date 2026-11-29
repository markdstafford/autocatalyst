# Project sandbox verification gate (#225)

The approved enhancement spec does not accept the proposed ADR-010 addendum. While acceptance
is pending, storing a setting is allowed, but changing native settings to grant access is not.
All non-default policies on explicitly writable Codex and Claude implementer dispatches fail
before native tool execution with `agent_sandbox_policy_unsupported`. Default and private-read
dispatches keep their existing native paths. Saving the setting does not change an active
invocation. Cancel it if it needs to stop immediately.

When the API omits a corrupt value, an unrelated PATCH preserves the source bytes. To repair
the row with default behavior, explicitly PATCH `{"agentSandbox":{"network":"off","allowLocalBinding":false}}`.
The editor does not send this reset for an unchanged Off/no binding draft.

## Evidence from this workspace

- macOS arm64: Codex reports `codex-cli 0.171.0`; the installed Claude Agent SDK package is
  `0.3.177`; the available host Claude Code CLI reports `2.1.328`.
- A baseline Node `net` server binding ephemeral port 0 on `127.0.0.1` returned `EPERM`
  before either adapter ran. Host-side HTTPS checks to all four specified registry hostnames
  failed at DNS resolution. Neither result tests the native provider sandbox.
- The focused tests verify the contract, migration, role cap, and pre-launch rejection, not
  managed egress or interface confinement. No native mapping has been verified or enabled.

## What unblocks native changes

Record the human's separate ADR acceptance. On a macOS host that can run the required probes,
verify the six requested combinations on both pinned runtimes before granting access. Use the
approved spec's positive and negative probes, including denied redirect targets, non-loopback
bind/interface exposure, Full with binding off, and reviewer isolation. Inspect effective config
without treating mock echoes or unreported rules as evidence. Return any unverifiable combination
to human review; do not enable broader access to make a probe pass.

The checked-in `drizzle/meta` snapshots predate manual migrations 0005–0018. Generating against them
proposes unrelated re-creation statements; 0019 follows the recent manual migration pattern
with one ALTER TABLE and a strictly newer journal timestamp.
