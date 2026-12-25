# Real dispatch

## Add a testing guide route before upgrading

The feature, enhancement, bug, and chore workflows now run
`implementation.testing_guide` after each completed build and before implementation review.

If you use an active model routing table, add an agent route for this step **before upgrading**.
Use `PATCH /v1/configuration-records/:id` on the active `model_routing_table` record. Send
`{"kind":"model_routing_table","settings":{"entries":[...]}}` with your existing entries plus
one entry below. The patch replaces the entire entries array. Keep every existing route, choose a
unique entry ID, and substitute an existing agent profile ID.

For an explicit implementer route:

```json
{"id":"guide-author","profileId":"<agent-profile-id>","route":{"mode":"agent","step":"implementation.testing_guide","role":"implementer"}}
```

For a default route for this step:

```json
{"id":"guide-default","profileId":"<agent-profile-id>","route":{"mode":"agent","step":"implementation.testing_guide","defaultForStep":true}}
```

Use a profile that supports the guide's `Read`, `Glob`, and `Grep` policy, such as Claude Agent SDK
or OpenAI Agents SDK. Codex App Server requires its shell for repository inspection and rejects this
policy with `tool_policy_unsupported`.

If neither route matches, the run stops at the testing guide step with `route_not_found`.
The explicit default provider profile applies only when there is no active routing table.
If the run already stored a guide, you can still retrieve it with
`GET /v1/runs/:id/testing-guide` while you update the configuration and recover the run.

## Let Autocatalyst rerun failed CI jobs

When automatic CI repair is on, Autocatalyst can rerun failed GitHub Actions jobs once per
run-owned commit on a draft or published PR. An observed rerun on GitHub counts toward that limit.
The rerun can still clear a failure when the repair budget is already used. Autocatalyst does not
request a rerun when automatic repair is off or CI already has a repair decision for that head.
Check now and draft approval only read CI.

All selected failures must be verified jobs in one workflow run. The repair check filter selects
evidence, not the jobs GitHub runs: GitHub can rerun other failed jobs and dependents in that workflow.
An incomplete workflow can use the remainder of the original 30-minute settle window. The rerun has
a separate 30-minute window that includes runner queueing. Open the review occurrence's Activity to
see the first failures, available redacted output and the outcome. A repair still needs current
evidence and budget; a failed request does not start a repair on its own.

Reruns use the project's code-host credential. An OAuth token or classic personal access token
needs `repo` and repository write access. A fine-grained token or GitHub App user or installation
token needs **Actions: write** on the repository and underlying authorization. If Activity reports
access denied, reauthorize or replace the credential, or approve the app permission update and
refresh its token. Read-only installations continue to observe CI and can follow the ordinary
repair decision. Rate limits and unknown delivery never cause a second request for that commit.
