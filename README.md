# Autocatalyst

Autocatalyst runs an AI-led loop from a filed issue to a merged pull request, reserving human
attention for the decisions that compound: what to build, whether the spec is right, and whether the
result works.

## Status

Pre-implementation. The architecture decisions and concept docs are settled, and the build proceeds as
a sequence of issues, each a vertically complete capability that lands as one pull request.

## Documentation

`AGENTS.md` is the entry point and map. From it:

- [`context-human/spec.md`](context-human/spec.md) — the central technical overview.
- [`context-human/app.md`](context-human/app.md) — the product overview: what the system is and why.
- [`context-human/concepts/`](context-human/concepts/index.md) — the architectural contracts.
- [`context-human/adrs/`](context-human/adrs/index.md) — the architecture decision records.

## Run locally

From the repository root, run `pnpm install` and `pnpm nx build web`.

### Fake mode

Use fake mode to try the UI with scripted runs. It uses no model or GitHub calls.
The serve command resets the previous fake state. Start it in one terminal and
seed example runs from another:

```sh
AUTOCATALYST_CLIENT_DIR=apps/web/dist pnpm nx run control-plane:serve-fake
pnpm nx run control-plane:seed-fake -- --scenario all
```

Open http://localhost:4010 and connect with `fake-mode-token`.

### Real mode

Start the server with your own bearer token and database encryption secret:

```sh
mkdir -p .data .data/repos .data/workspaces
AUTOCATALYST_REAL_DISPATCH=1 \
AUTOCATALYST_CLIENT_DIR=apps/web/dist \
AUTOCATALYST_REPOS_ROOT=.data/repos \
AUTOCATALYST_WORKSPACES_ROOT=.data/workspaces \
CONTROL_PLANE_PORT=4010 \
CONTROL_PLANE_DATABASE_PATH=.data/control-plane.sqlite \
CONTROL_PLANE_BEARER_TOKEN="${CONTROL_PLANE_BEARER_TOKEN:?set a local bearer token}" \
CONTROL_PLANE_MASTER_SECRET="${CONTROL_PLANE_MASTER_SECRET:?set a database encryption secret}" \
pnpm nx serve control-plane
```

Connect with that bearer token and configure a project and provider profiles.
For subscription profiles, sign in on the server host and put the CLIs on its PATH:

| Provider | Adapter ID | Host login |
|---|---|---|
| `codex` | `codex-app-server-business` | `codex login` with a ChatGPT Business account. Use CLI 0.171.0. |
| `anthropic` | `claude-agent-sdk-subscription` | `claude auth login` with a Claude subscription. |

Give each profile an explicit model. Restart after saving the profiles, then
activate a routing table that references them. Subscription profiles reject API
credentials and gateway overrides.

#### Implementer sandbox

In **Settings → Projects**, open **Implementer sandbox** to request the settings below.
They apply only to subsequent writable Codex and Claude implementer sessions. Reviewers
and private-read sessions keep their existing restrictions.

| Network | Tool access |
|---|---|
| **Off** (default) | No external network access. |
| **Package registries only** | Only the public npm and crates.io registry hosts used for metadata, indexes, and downloads. |
| **Full outbound access** | Tools and their child processes can send data to arbitrary external destinations. |

**Allow local test servers** independently requests listen and connect access on
`127.0.0.1`, even when Network is Off. It does not publish a service or isolate tools
from other local services. Install scripts can read what an implementer can read,
including injected per-run secrets. Registry mode restricts destinations, not the
data sent to them. Leave both permissions off unless you trust the project and its
dependencies.

Saving a setting does not change a running session. Cancel the run to stop it now.
Conversations retained before this upgrade fail the new tool-policy compatibility
check once and start fresh rather than reuse old permissions.

If the selected provider cannot enforce a request, **Run detail → Summary** shows
the provider and both values. The editor lists unverified adapters for the selected
combination. Writable implementer runs routed to those adapters fail before tools run.
See the [macOS verification checklist](context-agent/wiki/project-agent-sandbox.md).

### Declared project verification

The shared service must set `AUTOCATALYST_VERIFICATION_HOST_FALLBACK=disabled`.
Run `node tools/check-shared-verification-policy.mjs` in its service environment
before upgrade or rollback. Keep the shared projects' host-execution flags off
for compatibility with older binaries. On dedicated deployments the default
`project_opt_in` permits unsandboxed execution only for opted-in projects.

`AUTOCATALYST_VERIFICATION_SANDBOX` defaults to `none`. On a qualified Apple
Silicon Mac, set it to `local_ubuntu_vm` and set
`AUTOCATALYST_VERIFICATION_QUALIFICATION_FILE` to the absolute path of the
operator's manifest. All entries must declare `platform: linux` explicitly.
Review Linux compatibility and stage offline inputs before editing a
declaration. Only future runs pin the edit. Missing qualification or staging
blocks checks; the service never switches an enrolled job to the host.

To suspend sandbox verification, persist `AUTOCATALYST_VERIFICATION_SANDBOX=disabled`
before restart. This also forbids native fallback. See the
[qualification and rollback checklist](context-agent/wiki/project-verification.md#local-ubuntu-vm-236).
Do not enroll the shared service until both regular verification and build
guidance checks pass through the live deployment. macOS guest verification
and online dependency provisioning are not supported by this executor.
To repair a corrupt saved setting, send an authenticated
`PATCH /v1/projects/:id` with an explicit replacement, for example:

```json
{"agentSandbox":{"network":"off","allowLocalBinding":false}}
```

GUI launches, LaunchServices, Keychain, and desktop-session steps remain manual.

## Contributing

Autocatalyst is in early development and is not accepting external contributions yet. See
[`CONTRIBUTING.md`](CONTRIBUTING.md).

## License

No license is granted yet; all rights reserved. A license will be added before the project opens to
outside use or contribution.
