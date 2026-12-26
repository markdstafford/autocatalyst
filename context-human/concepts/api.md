---
created: 2026-06-04
last_updated: 2026-11-07
status: active
roadmap: core
---

# API

The surface through which the outside world drives Autocatalyst and through which Autocatalyst reaches
back. It is a **service interface**, the core's typed contract, exposed two ways: over the network for
remote clients, and in-process for co-located adapters. This concept owns the **resource surface**, the
**naming and casing conventions**, the **read and streaming** shapes, and the operator and intake
entry points. It does not own the entities the surface moves (see `domain-model`), the style of the
envelope (typed REST, SSE, schema-as-source, decided in `architecture` and ADR-005/006/007), or who
may mutate state behind it (see `orchestrator`).

## The service interface and its front-ends

The contract clients drive is a service interface, and it has two front-ends (see `orchestrator`):

- The **network API**: a versioned HTTP surface for remote clients (the desktop app, a mobile app,
  external consumers), served by Fastify (ADR-005).
- **In-process adapters**: a co-located adapter (for example a chat adapter) calls the service
  interface directly, with no network round-trip to its own process.

Both front-ends move the same shapes and reach the same single authority. The sections below describe
the network surface; an in-process caller invokes the same operations without the HTTP framing.

## Contract-first, schema as the source

Request and response shapes are declared once as **Zod schemas** in the `api-contract` package, and the
TypeScript types, runtime validation, and an OpenAPI document are all derived from them (ADR-007). No
shape is written twice. This is what keeps the wire contract and the in-process callers in step, and it
makes the surface legible to the agents that extend it.

## The resource surface

Resources mirror the domain entities (see `domain-model`), under the version prefix `/v1`:
`projects`, `conversations`, `topics`, `runs`, `messages`, and a run's children (`artifacts`,
`feedback`, `publications`, `pr`, `steps`).

Reads follow containment, but the entities referenced everywhere stay directly addressable:

- Nested listing under a parent: `GET /conversations/{id}/topics`, `GET /topics/{id}/runs`.
- Flat addressing of the entities that are referenced widely (`GET /runs/{id}`,
  `GET /conversations/{id}`), so a known resource is reached without a deep path, and a run's children
  hang off it (`/runs/{id}/feedback`). Deep nesting is for listing under a parent, not for addressing a
  known resource.

## Intake

Submitting work is creating resources:

- `POST /conversations` opens a conversation, its main topic, and the first run.
- `POST /conversations/{id}/messages` adds a message, which routes to the active topic.

This is the same intake the in-process adapters feed; the orchestrator's gate decides whether each call
starts or advances work.

Two further operations support a client that starts runs from tracked issues:

- An **issue lookup** reads one issue on a project by number and returns its number, title, labels, and
  tracker state (`trackers`, `domain-model`), so a client can show the issue before it starts a run.
- A submission that opens a conversation can carry a **work kind**. When it does, that kind selects the
  run's workflow and takes precedence over the kind settled from the issue (`intake`).

## Operator actions and feedback

Operator actions are action sub-resources, authenticated and routed through the single authority
(`orchestrator`, ADR-009): `POST /runs/{id}/cancel`, `POST /runs/{id}/set-step`. `Feedback` has
first-class endpoints because it gates run completion: `POST /runs/{id}/feedback` raises an item, and
`PATCH /runs/{id}/feedback/{feedbackId}` carries the item through the lifecycle transitions a client may
drive — a strict body with `status: resolved` to resolve an `addressed` item, or `status: open` with a
body to reopen a `wont_fix` item. Both transitions are the originating principal's alone: another
principal is `403`, and a model principal cannot call the route at all. The policy point runs before the
item is read or mutated, so the route never discloses a cross-run item's existence. Resolving from any
status but `addressed`, or reopening when the run is not waiting at that item's gate, is `409`.

A separate reply kind, `request_changes` on `POST /runs/{id}/replies`, sends a run at the spec gate back
for revision over the open feedback already raised; it creates no item and its reply classifies the
directive as `revise` with no `createdFeedbackId` (`feedback`, `hitl`).

A client can also archive a run, which is the archive action of `commands`: the run leaves active
listings and no data is destroyed. Recovering a stopped run is its own contract (`hitl`).

Feedback on a spec can carry an anchor; the anchor is optional, and when present on spec feedback the
server validates it against the current spec and rejects one that does not reproduce its quoted text with
`422 invalid_feedback_anchor`. When feedback is read back, anchored spec comments are reconciled against
the current spec — moved quotes come back with repaired offsets, a vanished quote comes back with a
response-only `stale: true` that a client never sends back (`feedback`). A run's testing guide and the
results of a test pass, per item and general, are read and written through the run (`acceptance-testing`).

At a repair recovery pause (see `hitl`), the operator sends one of two replies:

- `verify_current_branch`
- `guidance`, with a `body` that isn't blank

Both replies include `pauseStepId`, the ID of the current pause. An accepted reply returns `200` with `classification.pauseKind: repair_recovery`. If the pause is out of date or the choice isn't available, the reply returns `409` with the reason.

If a run fails because of a timeout or an interruption, Resume verifies the same commit again without an AI edit. Resume still makes the usual integration and workspace checks.

## Reads and streaming

Reads are ordinary REST:

- `GET /runs/{id}` returns a run's state; `GET /runs?status=&topicId=&conversationId=&projectId=`
  filters across runs.
- Each item in a run listing carries what a list row needs, so a client draws the list without a read
  per run: the issue number and title, the work kind, the status, what the run is waiting on, the
  project, and the age. The listing filters by status and by project.
- A run exposes the ordered phases of its workflow and the expected path of steps through it, so a
  client draws progress from the run and never from a fixed list. This holds for a workflow that adds,
  drops, or reorders phases (`run`, `workflow`).
- `GET /runs/{id}/steps` returns the run's step occurrences.
  An open review occurrence may include one `repair_ci_settling` entry with `key`, UTC `timestamp`,
  `headSha`, and UTC `deadlineAt`. A queued `repair_trigger` for `ci_failure` may include
  `ciSettleTimeout: { deadlineAt, checksStillPending: true }` when the admission observation still
  reported pending checks at or after the deadline. Omit this field from other triggers. No route,
  authorization, or SSE event type changes.
  Native verification reports when a run is `waiting`. Its result lists every attempt at each command, numbered from 1, so a command that failed and then passed shows both. A command that was running when the service stopped is `interrupted`. Each attempt has its own log.

  A repair recovery step can include `repairRecovery`, which contains:

  - the phase: `decision` or `ci_check_pending`
  - the reason for the pause
  - the recorded commit
  - references to the evidence
  - the available actions, and why any others are blocked

  If guidance would use an earlier failure instead of the latest result, `repairRecovery` lists that failure separately.
- `GET /v1/runs/{id}/sessions` returns ordered sessions, normalized usage where present, and
  API list-price amounts, selected revision IDs, typed gaps, and logical step and run totals
  ([ADR-034](../adrs/adr-034-cache-aware-session-pricing.md)). Amounts are integer nano-dollars. With no sessions, the run subtotal
  is null and the step list is empty. No other resource read gains pricing totals.
- Configuration-record POST and GET support `model_rate_table` revisions, including retractions.
  Publication against a stale or incorrect head conflicts, as do mutations of rate revisions.

A run's live progress is a **stream**:

- `GET /runs/{id}/events` is a Server-Sent Events stream of the run's typed events: progress, step
  transitions, feedback raised and resolved, completion (ADR-005). The event *schema* is the event
  protocol owned by `execution-runtime`; the API transports it.
- This live turn-grain stream supports `Last-Event-ID` reconnect, bounded to an active run plus the
  telemetry retention window; it is not a permanent archive. The **durable history** of a run (its
  steps, sessions, cost, outcome, and feedback) is read from the session-grain endpoints
  (`GET /runs/{id}`, `/runs/{id}/steps`) for the life of the conversation, so a client replaying a run
  beyond that window reads the session-grain record, not the turn-grain stream (`observability`,
  ADR-030).

## Naming and casing conventions

Three layers, each with its own convention (the detail is also recorded as a coding standard in
`context-agent/standards/`):

- **URL paths**: lowercase, plural-noun collections (`/runs`, `/conversations`), kebab-case for
  multi-word action sub-resources (`/runs/{id}/set-step`).
- **JSON field names**: camelCase (`aggregateCost`, `mainTopic`), so the TypeScript types derived from
  the schemas match the wire shape with no transform.
- **Enum and literal values**: snake_case, with `.` for hierarchical steps: `wont_fix`, `file_issue`,
  `start_topic`, `spec.author`, `implementation.human_review`.

## Versioning

The surface is served under `/v1` and evolves **additively** within a version: new endpoints and new
optional fields only; nothing existing is removed, renamed, or made stricter (ADR-006). A breaking
change goes in a new version path alongside the current one.

## Health, auth, and scoping

- A minimal **health** endpoint (`GET /health`, reporting that the process is alive and the database is
  reachable) is operational and **unversioned**, kept out of `/v1`. Rich operational visibility (running
  agents, queue depth, token totals) is an observability concern, not part of this surface.
- A client can check a stored tracker credential on demand. The check reports whether the credential
  works, in failure categories that never reveal the secret, and no response returns the secret
  (`settings`, `trackers`).
- Every request carries a **`Principal`** (identity and tenant) and is authenticated by a bearer token
  (ADR-009). The policy point that reads the principal sits in the API layer.
- Events scope by principal and tenant, and by the conversation's repository binding (`domain-model`),
  so multi-repository work is scoped per conversation rather than funneled through one shared inbound
  token.

## Relationships

- `domain-model`: owns the entities the resources expose and the `Principal` the requests carry.
- `orchestrator`: the single authority the surface drives; intake and operator actions route to it.
- `execution-runtime`: owns the event protocol the run-events stream transports.
- `trackers`: owns the issue read behind the issue lookup and the connection test behind the credential
  check.
- `architecture`: owns the envelope (typed REST, SSE, Fastify, schema-as-source) this surface is built
  within.

## Constraints and decisions

- The surface is a service interface with a remote network front-end and in-process adapter callers
  (ADR-005, ADR-007).
- Resources mirror the domain entities; containment nests for listing, with flat addressing for
  widely-referenced entities.
- Server-to-client streaming is SSE with `Last-Event-ID` resume, bounded to an active run plus the
  telemetry window; durable run history is the session-grain reads; client-to-server is REST (ADR-005,
  ADR-030).
- `/v1`, additive-only within a version (ADR-006).
- Casing: kebab-case paths, camelCase JSON fields, snake_case (dotted for steps) values.
- A minimal unversioned health endpoint; rich visibility is observability.
- Every request carries a `Principal`; the policy point is in the API layer (ADR-009).

## Open edges

- **Optimistic concurrency** (`If-Match`/ETags) is not used now: server-sent events cover live data and
  the single authority serializes scheduling writes; it can be added on a specific mutable resource (for
  example configuration) if concurrent editors arrive.
- A **conversation-level** aggregate event stream (all of a conversation's runs) is an additive surface
  over the per-run stream.
- **WebSocket** is reserved for a genuinely bidirectional feature; the surface uses SSE plus REST until
  one exists (ADR-005).
