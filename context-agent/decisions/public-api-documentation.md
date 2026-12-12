---
date: 2026-12-12
status: accepted
superseded_by: null
---
# Public API documentation
**Decision:** Serve `GET /v1/openapi.json` and `GET /docs` without credentials; both are static metadata from one generated document prepared at startup.
**Rationale:**
- Operators can open the reference in an offline browser without supplying a token. Its API inventory contains no runtime values, tenant data, or action access.
- Bidirectional method/path comparison between the served document and Fastify's production registrations catches stale docs as well as missing docs.
**Constraints:**
- Resource and action routes keep their bearer hooks and authorization checks. Reachability is not authorization; a proxy or tunnel exposes the inventory unless it restricts both URLs.
- Documentation request serialization emits only the method and fixed route template. The HTML needs no assets, scripts, or remote reference resolution.
- Tests disable only synthesized HEAD in the explicit inventory; default HEAD behavior stays intact. Exclude only the optional client's `GET /` and `GET /*` from the server side. Keep health, both docs routes, and any explicit HEAD or OPTIONS. Parity does not prove wire payload conformance.
**Rejected:** A bearer-protected or interactive reference — it would add a credential flow to browsing read-only metadata.

**Proposed for the human-owned API concept at docs review:** In `context-human/concepts/api.md`, name
`GET /v1/openapi.json` and `GET /docs` as unauthenticated metadata reads. Clarify in “Health, auth, and
scoping” and “Constraints and decisions” that protected resource and action requests still require an
`Authorization: Bearer …` header and carry a `Principal`. Neither reference endpoint grants access to
protected operations.
