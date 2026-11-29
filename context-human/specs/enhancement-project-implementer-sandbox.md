---
created: 2026-11-29
last_updated: 2026-11-29
status: approved
issue: 225
specced_by: autocatalyst
---
# Enhancement: Project opt-in for implementer network and loopback access

## Parent feature

[Project and credential setup](feature-project-and-credential-setup.md) lets operators create and edit tenant projects. This enhancement adds one setting to that flow and extends the [Project management API](feature-project-management-api.md) and the existing [Codex](feature-codex-sdk-app-server-adapter.md) and [Claude](feature-runner-connection-layer-claude-agent-adapter.md) runner paths.

## What

An operator can let a project's writable Codex and Claude implementer sessions reach approved package registries or opt in to unrestricted outbound destinations. A separate switch lets the implementer start and connect to a local test server on `127.0.0.1`. Reviewers and private-read sessions remain read-only with no tool network or local binding. Projects that do not opt in keep today's behavior.

## Why

On an Accomplice Tauri run, the implementer could neither fetch a missing dependency nor start a local test server. The reviewer kept asking for evidence the sandbox prevented the implementer from producing, and the run escalated for oscillation. A project can opt in to the access needed to produce that evidence without granting it to reviewers or other projects. Launching the built desktop app remains a manual operator step.

## User stories

- An operator can enable registry downloads and loopback tests for one project without changing other projects.
- A writable implementer can add npm and crates.io dependencies and show evidence from a local HTTP test without reaching other hosts in registry mode.
- An operator can intentionally choose full outbound access or turn off either permission for subsequent sessions.
- A reviewer can inspect implementation and test evidence without receiving write access, network access, or local binding from the project's setting.

## Design changes

*(Added by design specs stage — frame as delta on the parent feature's design spec)*

```mermaid
flowchart TD
  A[Settings / Projects] --> B[Add or edit a project]
  B --> C[Choose implementer network and local binding]
  C --> D{Save result}
  D -- Failed --> E[Keep selections and show the existing save error]
  E --> C
  D -- Saved --> F[Show saved settings for subsequent sessions]
```

Add an **Implementer sandbox** group to the existing add and edit form. Use the existing form controls and save flow. **Network** offers **Off**, **Package registries only**, and **Full outbound access**. **Allow local test servers** is a separate checkbox, available even when Network is Off. Explain that the controls do not affect reviewers or private-read sessions and that local binding is for loopback testing, not publishing a service.

New projects and projects with no setting in the response display Off and an unchecked box. Edit shows saved values; Cancel discards changes. Show a persistent warning when Full outbound access is selected: commands and dependency install scripts can send data, including injected secrets, to external hosts. An unchanged form does not write the setting. Saving stores the request; it does not probe the provider or change an active session. If the provider cannot enforce the request, show the failure in the existing failed run's **Run detail → Summary** panel. Name the provider and show both requested values; do not suggest a less restricted retry.

## Technical changes

### Affected files

*(Populated during tech specs stage — list files that will change and why)*

- `packages/api-contract/src/project.ts`, public exports, and OpenAPI registration — expose the shared strict setting in project requests and responses.
- `packages/core/src/project.ts`, `packages/core/src/domain-repositories.ts`, `packages/persistence/src/schema.ts`, `packages/persistence/src/domain-repositories.ts`, and `packages/persistence/drizzle/` — store the optional value and distinguish missing from corrupt data at dispatch.
- `packages/sdk/src/client.ts` and SDK tests; `apps/web/src/projects/project-draft.ts`, `project-editor.tsx`, and form tests — round-trip and edit the setting.
- `apps/control-plane/src/server.ts` and `packages/execution/src/materialized-environment.ts` — resolve trusted session policy; keep the registry host list in one shared execution module.
- `packages/codex-agent-adapter/src/codex-agent-adapter.ts`, `codex-app-server.ts`, and `packages/claude-agent-adapter/src/claude-agent-adapter.ts` — map and verify the native policies.
- `packages/execution/src/failure-reasons.ts`, `packages/core/src/safe-failure-reason.ts`, and Run detail Summary tests — carry and display the sanitized unsupported-policy reason through the existing run failure path.
- Project API integration, dispatch, and adapter tests; operator docs, the proposed ADR-010 addendum, and `context-agent/wiki/code-map.md` — verify and document the change.

### Changes

*(Added by tech specs stage — frame as delta on the parent feature's tech spec)*

#### Overview and scope

Build on [ADR-008](../adrs/adr-008-config-model.md), [ADR-010](../adrs/adr-010-agent-execution-context.md), the [execution runtime contract](../concepts/execution-runtime.md), and #205's retained-history protections. Network means access from session tools and their child processes, not the runner's connection to its model provider. Do not change provider sign-in, direct calls, other agent adapters, host-side tracker or Git operations, credential injection, or workspace boundaries. Custom registries, Git dependencies that need other hosts, GUI launches, LaunchServices, Keychain, and desktop-session access are out of scope. #224 is not a dependency.

#### Data and API contract

Add `projects.agent_sandbox_json` as nullable SQLite `TEXT` with no default, backfill, or index. SQL NULL means absent. The optional `agentSandbox` is a strict object with two required fields: `network: 'off' | 'registries' | 'full'` and `allowLocalBinding: boolean`. Omitted on create means absent; omitted on PATCH leaves the stored value untouched. A PATCH containing only `agentSandbox` is valid and replaces the whole object. Send `{"agentSandbox":{"network":"off","allowLocalBinding":false}}` to return to default behavior. Reject `null`, partial objects, extra keys, non-boolean values, and unknown modes with the existing `400` validation envelope before any write. Use the shared schema in project entities, internal create inputs, public create and update requests, and SDK responses.

Extend `POST /v1/projects` (`201`), `PATCH /v1/projects/:id` (`200`), and `GET /v1/projects` and `GET /v1/projects/:id` (`200`). Responses include valid configured values and omit the field when absent. Keep existing authorization and errors, including non-model write restrictions (`403`), tenant-scoped not-found (`404`), and duplicate-create conflict (`409`). No new routes or role powers. Older clients can omit the field from writes; older strict response decoders may reject records with the new field, so update the SDK and web client alongside the server.

**Corrupt stored values.** Decode the column into three internal states: absent (SQL NULL), valid (JSON that passes the shared schema), and corrupt (any other non-null value, including malformed JSON and JSON `null`). The public project projection omits `agentSandbox` for a corrupt row. Both GETs still return `200` for authorized reads, and the list returns all otherwise valid rows with their own settings intact. An otherwise valid PATCH that omits the setting succeeds, preserves the corrupt bytes, and omits the field in its `200` response. A valid explicit replacement, including a reset to Off/no binding, repairs the row and returns the new value. Never return the corrupt bytes. Keep the corruption state available separately to trusted dispatch from the same project read; do not add it to the public schema or silently collapse it into the absent state internally.

#### Resolution and effective policy

```mermaid
sequenceDiagram
  participant P as Control plane
  participant D as Project store
  participant E as Execution materialization
  participant A as Codex or Claude adapter
  P->>D: Resolve run's tenant-checked project
  D-->>P: Project and decoded sandbox state
  P->>E: Resolve policy for trusted role and access mode
  E->>A: Materialized toolPolicy with effective sandbox policy
  A->>A: Recheck role and access mode; enforce native policy
```

Use the project resolved through the run's topic and conversation with tenant checks. In `server.ts`, use the internal sandbox state from project resolution and the dispatcher's trusted role and access mode to set `MaterializedExecutionEnvironment.toolPolicy` before conversation preparation or adapter launch. Preserve the policy across materialization wrappers. Absent setting, no project for non-workspace work, or missing or unknown role yields no opt-in. Existing project resolution failures remain failures. A corrupt setting selects Off/no binding for a Codex or Claude session and emits a structured warning with category `project_agent_sandbox_invalid` and the tenant, project, and run identifiers. Continue with the default policy; do not treat corrupt bytes as permission input or log them. If reuse cannot enforce the resulting default, reject reuse as for any policy downgrade.

Do not take permission input from prompts, repository files, model output, or provider profile overrides. Adapters independently cap access to Off/no binding unless the session is explicitly a writable `implementer`. This covers reviewers, reviewed-spec private-read paths (including implementer authors), docs compaction, testing guide, PR finalization, and read-only snapshots. Preserve existing unsupported read-only routes rather than adding capabilities to make them launch.

| Project network | Writable implementer, binding off | Writable implementer, binding on |
| --- | --- | --- |
| `off` | No outbound tool network or local server binding; today's default | No external outbound network; loopback listen and connect only |
| `registries` | Outbound only to approved registry hosts; no local server binding | Same registry access plus loopback listen and connect |
| `full` | Unrestricted outbound destinations supported by the provider; no local server binding | Same outbound access plus loopback listen and connect |

Local binding does not authorize a service reachable from a non-loopback interface. The supported local target is `127.0.0.1`; this spec does not require IPv6. Do not claim that native loopback access isolates the session from other services already on the host. Network access and local binding are independent: do not substitute full access for loopback-only or use a permissive network flag for `full` with binding off if it also grants listening.

For `registries`, use one execution-owned list of exact hostnames: `registry.npmjs.org`, `crates.io`, `index.crates.io`, and `static.crates.io`. Verify package metadata, index, tarball, and redirect destinations against public npm and crates.io workflows. Add only separately documented download hosts those workflows require, with rationale and tests in the same module. Do not allow suffix wildcards, redirects to unlisted hosts, direct IP destinations, or a broader proxy route in registry mode. The model connection still works in every mode. Do not add a network-capable tool to a read-only route to test the policy.

#### Native enforcement and session reuse

- **Codex CLI 0.171.0:** Keep the retained profile's base, roots, temp exclusions, and denies. For `registries` and loopback-only, enable the selected profile's managed network proxy and use exact domain rules (deny external destinations for loopback-only). Map binding through the native `allow_local_binding` setting. Use the same resolved policy at `thread/start`, `thread/resume`, and `turn/start`. For `full`, enable network access (`sandbox_workspace_write.network_access: true` on an applicable legacy workspace-write path; equivalent on the protected profile). Keep managed enforcement where needed for binding or confinement. After thread start or resume and before submitting a turn, compare the effective sandbox network flag and available managed policy reports to the requested mapping, retaining existing filesystem, approval, profile, identity, and workspace checks. An echoed profile name or `networkAccess: true` alone does not establish allowlist enforcement.
- **Claude Agent SDK 0.3.177:** Build runner-owned `settings.sandbox.network` using `allowedDomains` and `allowLocalBinding`. Use the exact registry list for `registries`, no external destinations for `off`, and the verified native all-destinations mapping for `full`. Preserve `enabled`, `failIfUnavailable`, `allowUnsandboxedCommands: false`, the history read/edit and filesystem denies, the read-only tool surface, and host-side result capture. Reject competing caller sandbox settings, including the SDK's separate `sandbox` option. Do not let settings sources, tool grants, or an unsandboxed fallback widen policy. Both fresh and retained launches must preserve the mandatory confinement.
- **Verification gate:** Confirm the exact Codex profile `domains` shape, `allow_local_binding` placement, effective-state reporting, and macOS behavior on the pinned build. Confirm Claude's deny-all, full, and local-binding behavior on its pinned SDK and runtime. Type declarations, mock echoes, and fields in a binary are not proof of enforcement. In particular, prove that binding does not expose the server on a non-loopback interface and that `full` with binding off still blocks listening. If the runtime or host cannot enforce a combination or a managed override changes it, fail before agent tool execution. A live-verified native mapping may use pin-checked config where not every rule is reported, but reject launch if an override can widen an unreported rule and cannot be excluded. Do not count an unsupported combination as complete; return to human review before changing provider or combination scope.
- **Reuse:** Resolve project policy for each new invocation; an active invocation keeps its original policy. Include the effective policy and resolved rules in native launch compatibility. If retained or in-memory reuse cannot prove enforcement under the current policy, reject reuse before tool submission. Use a fresh, equally confined launch or fail closed; never retry under the old policy. To stop an active session immediately, cancel it rather than changing the setting.

#### Security, failure reporting, and observability

Project writes use existing tenant-scoped authorization. This setting grants no new filesystem roots or tools and leaves #205 protections unchanged. Package lifecycle scripts can run next to injected per-run secrets and read whatever the implementer can read. Registry mode constrains destinations, not what an allowed host can receive. Loopback access can interact with host-local services. Full outbound access permits exfiltration to arbitrary destinations. Keep permissions off unless the project needs them and the operator trusts its code, dependencies, and host. Reviewers inspect implementer or host evidence without repeating blocked network operations.

For an unverified or unsupported policy, fail the run through the existing sanitized failure path before tools run. Use diagnostic category `agent_sandbox_policy_unsupported`; persist this operator-facing `failureReason` for the failed run: `<Provider> cannot enforce agentSandbox (network=<mode>, allowLocalBinding=<boolean>). The agent session did not run tools.` For example: `Codex cannot enforce agentSandbox (network=registries, allowLocalBinding=true). The agent session did not run tools.` Construct the reason only from the fixed provider labels `Codex` and `Claude`, the three validated modes, and the binding boolean. Extend the safe failure reason handling to accept only that finite set of messages. Preserve the reason through dispatch and the run transition so the run API and existing Run detail Summary show it even after reload. Do not use raw provider text, suggest an unrestricted retry, or downgrade this failure to a transient retry.

Record successful selection and failure metadata using existing structured logs: adapter, step, role, mode, binding flag, and failure category when applicable. Do not log environment values, raw stored settings, provider config, credentials, or request URLs. No new telemetry service or alert policy is required.

#### Testing and release evidence

- **Contract through UI:** Migrate an existing database without rewriting its rows. Verify create, reads, PATCH, omission, replacement, reset, invalid request rejection, and tenant and model-principal protections. Seed malformed JSON and schema-invalid stored values directly; verify `200` GET/list/PATCH omission for the corrupt row, valid siblings unchanged, no-write preservation of the column on unrelated PATCH, and repair on valid explicit PATCH. Assert the raw value never appears in responses. Test form defaults, independent controls, full-access warning, no-op save, and retry with the draft intact.
- **Dispatch and adapters:** Exercise all six configured combinations plus the absent setting for both adapters and for writable implementers, reviewers, and private-read implementers. Cover missing roles, representative private-read steps, tenant/project isolation, competing native settings, fresh and retained/in-memory paths, policy changes, and protected history and filesystem regressions. With a corrupt fixture, assert Off/no binding reaches both adapters, `project_agent_sandbox_invalid` is logged without the stored value, and reuse cannot preserve a prior opt-in. For unsupported policies on each adapter, assert no tool submission, the exact safe reason with provider and both values on the failed run API response, and the same text in Run detail Summary. Assert no raw provider content or broader-access retry advice appears.
- **Live macOS proof:** On both pinned adapters use a disposable project, no per-run secrets, and uncached public package metadata and downloads. With `registries` plus binding, show `cargo add` and `pnpm add` succeed; a server listens on `127.0.0.1` and a same-session client gets the expected response; and policy denies a known-reachable host outside the list and a redirect outside the list. Verify the server is not reachable over a non-loopback interface, and verify the other boundaries in the matrix, including Off with binding and Full without binding. On the same run, verify the reviewer still cannot write, bind, or use network through adapter policy and, where the route already exposes a read-only shell, denied tool probes. Record the runtime versions and expected and observed results, and clean up the server. An integration test or reproducible manual record is sufficient; a cache hit or an unrelated DNS failure is not.

#### Alternatives and risks

A single network switch is simpler but couples local tests to arbitrary outbound access. Host-side package installs can fetch a dependency but move package scripts outside the session sandbox and do not prove that the implementer can run local tests. Use independent per-project controls with native enforcement. Native config acceptance can differ from effective enforcement; block release if real-runtime evidence does not support the mapping. If registry hosts change, document and verify new destinations before extending the shared list.

#### Proposed ADR-010 addendum for human approval

> Keep ADR-010's declarative execution context and trusted-single-host premise. Default session tools to no network and no local binding. An authorized project operator may request registry-only or full outbound access and loopback testing independently for writable Codex and Claude implementers. Reviewers and private-read sessions remain read-only and offline; filesystem and retained-history isolation are unchanged. Registry restrictions reduce destinations, but dependency install scripts still run alongside injected per-run secrets. Full outbound access permits exfiltration to arbitrary destinations, and loopback can expose host-local services to the tool process. Treat the opt-ins as explicit trust decisions, not hosted multi-tenant hardening. Reject policies the selected sandbox cannot enforce.

The addendum is proposed, not accepted. Submit it for human approval early. Once the normal implementation gate permits work, capability checks and config work that grants no access may proceed while approval is pending. Human acceptance of the addendum is required before implementing access-granting adapter changes and before merging or releasing this enhancement. Approval of this spec alone is not ADR acceptance. Runtime acceptance evidence remains a separate release requirement.

## Task list

*(Added by task decomposition stage)*

- [ ] **Story: Confirm the sandbox boundary**
  - [ ] **Task: Obtain human approval of the ADR-010 addendum**
    - **Description**: Submit the proposed default, role restrictions, trust assumptions, and fail-closed behavior for a human decision before work that grants access.
    - **Acceptance criteria**:
      - [ ] Record explicit human acceptance separately from spec approval; until then do not mark the addendum accepted.
      - [ ] Do not start access-granting adapter changes, merge, or release while the decision is pending or rejected.
    - **Dependencies**: None
  - [ ] **Task: Verify pinned native sandbox capabilities**
    - **Description**: Confirm the real config shapes, effective-state evidence, and macOS behavior for all six combinations on the pinned runtimes.
    - **Acceptance criteria**:
      - [ ] Record native mappings and positive and negative live results, including loopback-only, Full without binding, and no non-loopback exposure when binding is on.
      - [ ] Return an unsupported or unverifiable combination to human review rather than substituting broader access.
    - **Dependencies**: None
- [ ] **Story: Configure sandbox access per project**
  - [ ] **Task: Persist and expose the project sandbox setting**
    - **Description**: Add the strict value, additive migration, repository and service mapping, OpenAPI, and SDK round trips.
    - **Acceptance criteria**:
      - [ ] Existing rows migrate without backfill and omit the field. Valid create, get, list, setting-only PATCH, omission, replacement, and reset round-trip.
      - [ ] Malformed requests return `400` with no write; authorization and tenant isolation still pass.
      - [ ] Malformed JSON and schema-invalid stored data are distinguished from absent internally. Authorized GET/list and unrelated PATCH return `200` and omit only the corrupt setting; unrelated PATCH preserves the bytes and an explicit valid PATCH repairs the row.
    - **Dependencies**: None
  - [ ] **Task: Add sandbox controls to project setup**
    - **Description**: Add the selector, checkbox, help text, and full-access warning to the existing create and edit form.
    - **Acceptance criteria**:
      - [ ] Defaults, saved-value loading, independent selection, and no-op save behave as specified.
      - [ ] Failed saves keep the draft; reset persists Off and no binding without changing unrelated settings or credentials.
    - **Dependencies**: Task: Persist and expose the project sandbox setting
- [ ] **Story: Enforce project access at agent launch**
  - [ ] **Task: Materialize trusted per-session policy**
    - **Description**: Resolve the tenant-checked project and dispatcher access scope into `toolPolicy` and supply the shared registry host list.
    - **Acceptance criteria**:
      - [ ] Both target adapters receive the policy for writable implementers; reviewers, private-read sessions, unclassified roles, and unrelated projects receive no opt-in.
      - [ ] Absent or explicit default retains the old policy; corrupt storage selects that same policy and emits the sanitized `project_agent_sandbox_invalid` warning.
      - [ ] The shared list covers documented hosts without wildcards.
    - **Dependencies**: Task: Persist and expose the project sandbox setting
  - [ ] **Task: Enforce policy in Codex**
    - **Description**: Apply the verified policy at thread start, resume, and turn start; check effective state and protect reuse.
    - **Acceptance criteria**:
      - [ ] Six combinations plus absent configuration pass the role matrix; policy mismatches fail before turn submission with the classified unsupported-policy reason.
      - [ ] Reviewers and private-read sessions remain offline and read-only; profile, workspace, temp, and history protections still pass.
      - [ ] Resume or reuse after a policy change cannot use stale permissions.
    - **Dependencies**: Task: Obtain human approval of the ADR-010 addendum; Task: Verify pinned native sandbox capabilities; Task: Materialize trusted per-session policy
  - [ ] **Task: Enforce policy in Claude**
    - **Description**: Compose runner-owned network settings with the verified runtime mapping, deny overrides, and protect reuse.
    - **Acceptance criteria**:
      - [ ] Six combinations plus absent configuration pass the role matrix; unsupported policies fail before tools run with the classified unsupported-policy reason, and caller sandbox conflicts fail closed.
      - [ ] Reviewers and private-read sessions stay offline and read-only; history denies and the unsandboxed-command prohibition remain intact.
      - [ ] Resume or reuse after a policy change cannot use stale permissions.
    - **Dependencies**: Task: Obtain human approval of the ADR-010 addendum; Task: Verify pinned native sandbox capabilities; Task: Materialize trusted per-session policy
  - [ ] **Task: Surface safe unsupported-policy failures**
    - **Description**: Carry the bounded provider-and-setting reason through the existing sanitized run failure path to Run detail Summary.
    - **Acceptance criteria**:
      - [ ] Failure-path tests for both adapters verify no tool submission and persistence of the exact specified message with the provider, mode, and binding boolean.
      - [ ] Run API and Summary tests show the same safe text after reload, without raw provider content or a suggestion to retry with broader access.
    - **Dependencies**: Task: Enforce policy in Codex; Task: Enforce policy in Claude
- [ ] **Story: Demonstrate and document the trust boundary**
  - [ ] **Task: Capture end-to-end macOS evidence**
    - **Description**: Exercise the saved setting through real dispatch on both adapters and record an integration result or reproducible manual check.
    - **Acceptance criteria**:
      - [ ] Evidence covers fresh npm and crates.io downloads, loopback listen and connect, denied non-registry destinations, and unchanged reviewer access on the same run.
      - [ ] Evidence covers the other mode boundaries, identifies the pinned runtime versions, and leaves no server running or secrets in the record.
    - **Dependencies**: Task: Add sandbox controls to project setup; Task: Surface safe unsupported-policy failures
  - [ ] **Task: Document sandbox operation and recovery**
    - **Description**: Document settings, failure and recovery behavior, runtime limits, and the approved trust boundary; refresh the affected code map.
    - **Acceptance criteria**:
      - [ ] Operator docs explain the mode and binding choices, active-session behavior, full-access and install-script risks, explicit PATCH repair of corrupt settings, and manual desktop steps.
      - [ ] Release evidence and human ADR acceptance are recorded before merge or release.
    - **Dependencies**: Task: Obtain human approval of the ADR-010 addendum; Task: Capture end-to-end macOS evidence
