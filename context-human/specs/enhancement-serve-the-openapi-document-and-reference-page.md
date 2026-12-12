---
created: 2026-12-12
last_updated: 2026-12-12
status: complete
issue: 256
specced_by: autocatalyst
---
# Enhancement: Serve the OpenAPI document and reference page

## Parent feature

[Control-plane service envelope](feature-control-plane-service-envelope.md) establishes the Fastify service, its contract-first HTTP routes, and OpenAPI generation from `packages/api-contract`. This enhancement makes that generated contract available from the running service. It works with or without the [optional same-origin web client](feature-control-plane-serves-built-client-event-stream.md).

## What

The running control plane serves its OpenAPI document at `GET /v1/openapi.json` and a browsable reference at `GET /docs`. The reference covers every documented operation, shows its request and response shapes and available descriptions, and works when the browser can reach the control plane but has no outbound network access.

## Why

Operators and agents currently have to read source or guess which operations a running installation supports. The generator already describes the API, but the server does not serve it. Publishing that document from the same build reduces guesswork, and checking it against actual route registrations catches both undocumented routes and documentation for routes the server does not register.

## User stories

- An operator can paste `/docs` into a browser on a network-restricted host and browse the API without signing in or entering a token.
- A client author or agent can read `/v1/openapi.json` from the running control plane and inspect the methods, paths, and schemas for that installation.
- A contributor can see which method and path are missing from either the running server or its document when the two diverge in CI.

## Design changes

`/docs` is a standalone, read-only HTML page, not a route in the optional web client. It starts with the API title, contract version, a link to `/v1/openapi.json`, and a note that browsing is unauthenticated but protected operations still require an `Authorization: Bearer …` header in an API client. There is no sign-in prompt, token field, or “try it” control.

```mermaid
flowchart TD
    A[Open /docs on the running control plane] --> B[See the operation index]
    B -->|Choose a method and path| C[Browse request parameters, body, and responses]
    C -->|Follow a schema reference| D[Inspect the referenced schema on the same page]
    B -->|Open raw OpenAPI| E[Read /v1/openapi.json on the same origin]
```

The index lists each HTTP method and path separately, including multiple methods on one path. Links jump to operation sections; native expandable sections keep long schema details out of the way until needed. Each operation shows the summary and description that exist in the document. If the contract has no operation description, the page says so instead of inventing one. It distinguishes an operation with no request body or a response with no content from one with a documented schema, and identifies JSON, HTML, event streams, and other media types as registered. Use native HTML headings, links, and disclosure controls so browsing works with a keyboard and without JavaScript. No web-client component changes are needed for this standalone page.

## Technical changes

### Affected files

- `packages/api-contract/src/openapi.ts` and `packages/api-contract/src/index.ts` — define and export the shared documentation paths and add both operations to `generateOpenApiDocument`; add contract assertions in `openapi.spec.ts`.
- `packages/core/src/routes.ts` and `packages/core/src/index.ts` — expose a dedicated public documentation registrar, separate from the existing bearer-protected plugins. Add a focused renderer in `packages/core/src/api-documentation.ts` and unit tests alongside it.
- `apps/control-plane/src/server.ts` — prepare both response bodies during startup and register the documentation routes on the production Fastify instance. Add a route-observation callback and a new test-only `disableAutomaticHeadRoutesForTest` option to `ControlPlaneServerOptions`; apply the option in both Fastify constructor branches.
- `apps/control-plane/src/api-documentation.integration.spec.ts` — exercise the production server composition; add locked, test-only OpenAPI validation and HTML parsing dependencies to the app if needed.
- `context-agent/wiki/code-map.md` and `context-agent/decisions/` — during implementation, record the new wiring, route-coverage boundary, and approved access decision. Propose the documentation-only exception in `context-human/concepts/api.md` through the normal human-owned docs review.

### Changes

#### Overview and scope

Follow [ADR-005](../adrs/adr-005-api-style-transport.md), [ADR-006](../adrs/adr-006-api-versioning.md), and [ADR-007](../adrs/adr-007-shared-types.md): keep the generated contract in `api-contract`, version the machine endpoint under `/v1`, and keep existing application routes unchanged. The access exception below is for static documentation only, not a change to [ADR-009](../adrs/adr-009-auth-rbac-envelope.md) for data and actions. No schema migration, SDK methods, new authentication mechanism, interactive API console, CDN, web-client build dependency, or new docs aliases. Broader operation-description changes, including replies, remain in #255.

#### Composition and HTTP contract

`startControlPlaneServer` already delegates to `createControlPlaneServer`. In that factory, call `generateOpenApiDocument()` once from the code shipped with the process. Serialize the document and render the HTML from that same object before opening the database or listening. Pass only those prepared bodies to the core documentation registrar. Keep both in memory for the server lifetime. No request generates the document again, fetches it from another endpoint, or looks up configuration or tenant data. A generation or rendering failure aborts startup with a safe error that does not dump the document. “Running build” means the contract bundled with the process; keep the generator's existing `info.version` semantics, not a new build-ID scheme.

Register the two exact routes unconditionally at the root, outside both `registerBearerAuthHook` plugin scopes in `registerControlPlaneRoutes`, and before optional `registerStaticClientRoutes`. The exact GET handlers take precedence over the web client's wildcard and do not depend on its SPA fallback. Leave existing startup token validation, protected route hooks, and authorization policy intact.

| Operation | Successful response | OpenAPI registration |
| --- | --- | --- |
| `GET /v1/openapi.json` | `200`, `application/json; charset=utf-8`; the generated OpenAPI 3.0.3 object itself, not a wrapper or JSON-encoded string | `application/json` with an object schema describing the document envelope (`openapi`, `info`, `paths`); use a spec validator for full conformance rather than duplicating the OpenAPI schema |
| `GET /docs` | `200`, `text/html; charset=utf-8`; a complete standalone reference | `text/html` with a string schema |

Both operations declare `security: []`. Neither takes parameters or a request body; query values have no effect, and `Accept` does not select a different representation. Both responses use `Cache-Control: no-store` and `X-Content-Type-Options: nosniff`. There are no docs-specific authentication errors or redirects. Other methods and paths remain subject to the existing routing behavior; do not add `/documentation` or unversioned `/openapi.json` as aliases.

#### Access, safe rendering, and logging

**Decision for Mark at the spec gate:** make both documentation URLs accessible without a bearer token to anyone who can reach the control plane. They expose the API inventory, but not runtime values, tenant data, credentials, or action access. This lets an operator open the reference from the address bar without entering a credential, and gives browser and machine readers the same access. The production start path binds to `127.0.0.1` today. If an operator exposes the service through a proxy or tunnel, that audience can also see the API inventory unless the operator restricts both URLs at that boundary. Loopback is not an authorization check, and the routes add no CORS allowance.

Neither handler receives the configured token or uses an incoming `Authorization` header, cookie, query value, `Host`, or referrer to render the response. The only non-fragment link is the root-relative JSON URL. The page has no client assets, scripts, forms, external links rendered from the contract, or background calls. Render descriptions and schema text as escaped text, not executable HTML or Markdown. Give operations and local schema definitions safe, deterministic anchors; render local `$ref` links to those definitions without recursively inlining them or fetching external references. Set a restrictive HTML content security policy (`default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`) and `Referrer-Policy: no-referrer`.

Do not log the document, headers, cookies, query strings, or raw request URLs for these routes. Use Fastify's route-local request serialization to limit request logs to safe fields such as the method and the fixed route template, including when request logging is enabled. Do not add docs-specific metrics, success logging, or alerts. No code copies a token into an HTML body, URL, asset, or log. This does not make it safe for a caller to put a token in a browser URL or for an external proxy to log one.

#### Route coverage from production registration

Compare methods and paths from two independent sources: Fastify registration events from the production factory, and the OpenAPI document obtained by requesting `/v1/openapi.json` on that same composed app. Do not derive either side from a shared list of expected routes or from request guesses.

1. In `createControlPlaneServer`, install a root Fastify `onRoute` observer immediately after constructing Fastify, before registering any routes or child plugins. Use an optional internal test callback to receive snapshots of the event's method or method array and full `url`. Wait for `app.ready()` before taking the inventory. The observer sees the explicit docs routes, `/health`, both bearer-guarded plugin scopes, and optional static-client registration. Loop-registered run actions and results, pull-request refresh, SSE, and verification-log downloads enter through the same observation path.
2. Add `disableAutomaticHeadRoutesForTest?: boolean` next to that callback in `ControlPlaneServerOptions`. This is a new test-only option, not an existing factory setting. When it is `true`, pass Fastify's `exposeHeadRoutes: false` in **both** constructor branches: the branch using `loggerInstance` and the branch using `logger` and `disableRequestLogging`. Otherwise omit the Fastify option so production keeps its existing implicit HEAD behavior. Do not expose the new switch through CLI flags or environment variables. Use the override to collect explicit registrations with the same routes and auth as production. Also collect an inventory with default settings and check that no explicit registration disappears and that any added registrations are HEAD siblings of registered GETs. Do not discard HEAD or OPTIONS categorically: an explicitly registered HEAD or OPTIONS appears in the coverage inventory and must be documented.
3. Expand method arrays, use uppercase method keys, and translate named Fastify parameters into OpenAPI braces without losing names or path segments: for example, `GET /v1/runs/:id/steps/:stepId/verification-logs/:commandIndex` becomes `GET /v1/runs/{id}/steps/{stepId}/verification-logs/{commandIndex}`. Use the full registered path, not a plugin-local path, and do not erase trailing slashes or silently drop unsupported patterns. On the document side, enumerate only HTTP operation fields in each `paths` item, not fields such as `parameters` or extensions.
4. Exclude exactly the optional static client's registered `GET /` and `GET /*` from the explicit inventory when the client directory is configured. Those serve web files and SPA navigation, not control-plane operations. The SPA/default not-found handler is not an operation and does not enter the comparison. There is no prefix-based exclusion: include all explicit application operations, including `GET /health`, `GET /docs`, and `GET /v1/openapi.json`. A stale document entry for an excluded route still fails in the document-to-server direction.
5. Assert set equality in both directions with sorted `registered but undocumented` and `documented but unregistered` method-and-path diagnostics. Fix any baseline registration or contract metadata mismatch needed for parity rather than adding exclusions. Do not pin a path count or treat method/path parity as proof that every existing handler's payload conforms to its documented schema.

#### Deterministic CI tests

- **Wiring and parity:** In the existing control-plane test target, use temporary SQLite state, fixture secrets, disabled external dispatch, and `createControlPlaneServer` with `ready()` and injection. Run both without a client directory and with a fixture client directory. Verify coverage in both directions from the observed routes and served JSON. For each Fastify constructor branch, verify the default inventory includes the generated `HEAD /health`, the override removes it, and `GET /health` remains. Register a test-only `POST` beside an already documented `GET` on the real Fastify instance before `ready()` and verify the checker reports it as undocumented. Add a phantom operation to a copy of the served document and verify the reverse diagnostic. Neither mutation ships as a server route or contract entry.
- **Document and response types:** Validate the actual HTTP JSON using a pinned, local OpenAPI 3.0 validator with external reference resolution disabled. Assert deep equality with `generateOpenApiDocument()`, including both documentation operations and their security and response media types. Assert the two HTTP status codes, content types, caching, and `nosniff` headers on the default factory path. Prove JSON parses to an object and `/docs` returns the reference rather than the fixture SPA shell. Use one loopback smoke check on `startControlPlaneServer` with an ephemeral port to verify normal startup delegation. Close the app and remove fixture state even on failure.
- **Access and secrecy:** With request logging enabled and captured, fetch both documentation URLs with no credentials, an invalid bearer, and the valid fixture bearer. Assert the same `200` bodies and no token in response bodies, headers, links, or captured logs. Send a separate sentinel query value and cookie to the docs routes and assert they are neither consumed nor reflected or logged. Check a protected read such as `GET /v1/principal` still returns `401` without a valid bearer header (including query- and cookie-only attempts) and `200` with the correct header. Check that docs responses do not add CORS headers.
- **Offline page:** Parse the served HTML with a DOM parser in the control-plane test target, with script execution and resource loading disabled. In the initial response, compare the index and operation sections to the complete method/path set from the served JSON and verify that a representative parameterized write and SSE read show their contract details and media types. Check fragment targets and schema links. Assert that the HTML has no resource-loading markup, scripts, stylesheets, forms, remote links, or refresh directives, and that the only non-fragment link is `/v1/openapi.json`. This proves the reference content is present without any follow-up request or browser installer in CI. A renderer unit test with markup-like descriptions and schema text verifies that they remain inert.

#### Alternatives and risks

Bearer-protecting both URLs would hide the API inventory but would prevent ordinary browser navigation from working without a login or credential prompt. Protecting only the JSON would not hide the inventory because the HTML presents the same contract. Prefer two unauthenticated metadata reads and keep the existing data and action boundary. If the inventory is too sensitive for reachable clients, change the access decision at review rather than introducing token-in-URL transport. A hosted or self-hosted interactive viewer would add scripts, assets, and credential handling that the read-only outcome does not need. Native HTML offers less elaborate schema navigation; keep it useful with local links and disclosure controls, and make omissions in the contract visible rather than rewriting descriptions in this issue.

## Task list

- [ ] **Story: Serve the running contract and reference**
  - [ ] **Task: Declare both documentation operations**
    - **Description**: Add shared path constants and register the two public GET operations in the existing generator.
    - **Acceptance criteria**:
      - [ ] Both paths have `200` responses with the specified media types and `security: []`.
      - [ ] Contract tests verify the two entries without changing unrelated operation descriptions.
    - **Dependencies**: None
  - [ ] **Task: Render the standalone reference**
    - **Description**: Render one complete HTML page from the generated document with an operation index, schema anchors, and a raw JSON link.
    - **Acceptance criteria**:
      - [ ] All document operations appear separately by method and path; available descriptions, request shapes, response shapes, and response media types are visible without scripts.
      - [ ] Tests show markup-like contract text is escaped and local schema links work without remote resolution.
    - **Dependencies**: Task: Declare both documentation operations
  - [ ] **Task: Wire public documentation into the control plane**
    - **Description**: Prepare both bodies once at startup and serve them through exact public Fastify routes separate from bearer-protected routes and the optional web client.
    - **Acceptance criteria**:
      - [ ] Both GETs serve the specified bodies, status, and headers with and without a client directory.
      - [ ] Routes add no credential transport or CORS support, and request logging omits headers and raw URLs.
      - [ ] Preparation failure stops startup without logging the payload or listening with partial docs.
    - **Dependencies**: Task: Declare both documentation operations; Task: Render the standalone reference
- [ ] **Story: Make route drift and offline access testable**
  - [ ] **Task: Add bidirectional route coverage to CI**
    - **Description**: Add the route-observation callback and test-only HEAD switch to the production factory, then compare observed method-and-path pairs with the served document in both static-client configurations.
    - **Acceptance criteria**:
      - [ ] Coverage includes health, protected operations, and both docs routes, and applies only the specified static-client and implicit HEAD exclusions.
      - [ ] Both Fastify constructor branches suppress synthesized HEAD only when the test override is enabled; default HEAD behavior and the underlying GET are preserved.
      - [ ] An added method on a documented path and a phantom document entry each fail with the correct method-and-path diagnostic.
    - **Dependencies**: Task: Wire public documentation into the control plane
  - [ ] **Task: Verify the HTTP and offline browser contracts**
    - **Description**: Exercise the production factory and normal startup path with local fixtures; validate the served OpenAPI, access behavior, and standalone HTML in CI.
    - **Acceptance criteria**:
      - [ ] Served JSON validates offline and matches the generator; HTTP media types, status codes, and headers match the spec.
      - [ ] Docs succeed without credentials; the protected read still requires a bearer header; sentinel credentials and query values do not leak.
      - [ ] The HTML contains the complete browsable reference on first response, with no dependency on scripts, client assets, or outbound requests.
    - **Dependencies**: Task: Wire public documentation into the control plane
  - [ ] **Task: Record the documentation route boundary**
    - **Description**: Update the agent code map and record the approved access and coverage decisions; propose the public metadata exception for human-owned API docs review.
    - **Acceptance criteria**:
      - [ ] The code map points to the generator, registrar, renderer, production wiring, and integration tests.
      - [ ] The proposed API concept update names both unauthenticated metadata URLs and preserves the bearer requirement for protected operations.
    - **Dependencies**: Task: Add bidirectional route coverage to CI; Task: Verify the HTTP and offline browser contracts
