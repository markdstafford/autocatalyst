# Compare test edits made by repairs

Use the SDK's read-only report with an authenticated control-plane client and the run IDs you want to compare. The helper reads each distinct run's existing step history once. It needs neither the run workspace nor its scratch files.

```ts
import { createControlPlaneClient, getRepairTestEditReport } from '@autocatalyst/sdk';

const client = createControlPlaneClient({ baseUrl, bearerToken });
const report = await getRepairTestEditReport(client, [
  'run-with-pause', 'run-with-code-only-edit', 'run-with-interrupted-edit', 'run-with-mixed-tests'
]);
console.log(JSON.stringify(report, null, 2));
```

In this example, you might see:

| Run | Attempt observations |
| --- | --- |
| `run-with-pause` | **Possible bypass** — the added line is `await server.pause()`. Inspect the excerpts before deciding whether it weakened the test. |
| `run-with-code-only-edit` | **No recognized test files changed** — the host scanned the full committed range. |
| `run-with-interrupted-edit` | **Evidence unavailable** — a committed range may have been journaled before the interruption, but no complete capture was saved. |
| `run-with-mixed-tests` | **Complete — mixed signal support** — the report shows a JavaScript cue and excerpts from a Python test. Neither goes into the rate. |

Expand an attempt's `occurrences` to find the edit step ID, rounds, and exact parent and candidate SHAs. Within a range, each path has its change type, signal support, and changed lines. Compare `before` and `after` excerpts using their respective line numbers. Treat paths and lines as plain text, not markup. Check the occurrence and range reasons for redaction, limits, or uncertain merge attribution. A retained merge resolution shows only conflict-path excerpts; it does not assign cues to those excerpts. An empty, complete merge range means the conflict set had no recognized test paths. It does not describe target-side edits.

The **v1 signal rate among eligible complete attempts** in the example is 1/2, with one eligible attempt that changed no recognized test files. The numerator counts eligible complete attempts with at least one cue, not the number of cues. The denominator includes only finished attempts with complete evidence and no recognized test changes or exclusively v1-supported test paths. A zero denominator has no rate. Partial attempts and complete attempts with mixed or excerpts-only support have separate counts; their cues do not enter the rate. Ongoing and waiting attempts appear outside the finished totals. An unread run marks the report incomplete and contributes no counts.

**Did not enter edit** and **No committed repair edit** are separate from a complete scan that found no recognized test changes. Missing evidence is never evidence of either. Older shared-lane history may have no record, and legacy CI repairs are outside the report.

Version 1 recognizes `test/`, `tests/`, `__tests__/`, and `spec/` path segments, `.test.` and `.spec.` in basenames, and `test_*.py`, `*_test.py`, and `*_test.go`. Only JavaScript and TypeScript extensions (`.js`, `.jsx`, `.ts`, `.tsx`, `.mjs`, `.cjs`, `.mts`, `.cts`) get cue rules. These look for certain removed single-line `expect` assertions, an equality assertion replaced with a less restrictive numeric bound, and specific added skip, return, or zero-argument pause lines. Identical cues moved within a file are not new signals. Other recognized text files get **Excerpts only — no v1 signal rules**. **No v1 signal found in captured lines** does not mean the test was unchanged or safe. This is not test discovery and does not measure changes outside recognized paths.

The service stores the bounded record in the source repair edit checkpoint. Authorized `GET /v1/runs/:id/steps` responses expose it as `testEditEvidence` on that edit step, not inside the public generic checkpoint. The report does not change repair review, verification, or publication.
