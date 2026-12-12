import { describe, expect, it, vi } from 'vitest';
import { runSchema } from '@autocatalyst/api-contract';
import { authorDocsCompaction } from './docs-compaction.js';
import type { DocsGitPort } from './docs-review.js';

describe('docs compaction issue evidence', () => {
  it('sends metadata without intake comments', async () => {
    const timestamp = '2026-12-12T00:00:00.000Z';
    const issue = { number: 71, title: 'Relevant issue', body: 'Issue body', labels: [], state: 'open',
      url: 'https://github.com/acme/demo/issues/71' };
    const run = runSchema.parse({
      id: 'run_1', topicId: 'topic_1', owner: { id: 'human_1', kind: 'human', tenantId: 'tenant_1' },
      tenant: 'tenant_1', workKind: 'enhancement', currentStep: 'docs.update', terminal: false,
      createdAt: timestamp, updatedAt: timestamp,
      trackedIssue: { ...issue, commentSnapshot: {
        readAt: timestamp, botsOmitted: 0, commentsOmitted: 0, scanLimited: false,
        comments: [{ id: '1', author: null, body: 'DOCS_COMMENT_SENTINEL', bodyTruncated: false, createdAt: timestamp }]
      } }
    });
    const head = 'a'.repeat(40);
    const git: DocsGitPort = {
      resolve: vi.fn(), requireBase: vi.fn().mockResolvedValue(head), requireAncestor: vi.fn(), evidence: vi.fn(),
      prepare: vi.fn().mockResolvedValue({ manifest: { version: 1, entries: [] }, diff: '' }),
      prepareHuman: vi.fn(), apply: vi.fn()
    };
    const request = vi.fn(async (_attempt: number, _prompt: string) => ({
      directive: 'advance' as const, result: { agentEdits: [], humanEdits: [], dispositions: [] }
    }));
    const outcome = await authorDocsCompaction({
      run, git, request, signal: new AbortController().signal, workspace: { root: '/fixture', branch: 'feature/test' },
      basis: { approvalStepId: 'step_1', branch: 'feature/test', implementationSha: head, comparisonSha: head, baseline: head },
      items: [], evidence: { diff: 'fixture diff' }
    });
    expect(outcome).toHaveProperty('prepared');
    const prompt = request.mock.calls[0]?.[1] ?? '';
    expect(prompt).not.toMatch(/DOCS_COMMENT_SENTINEL|commentSnapshot/u);
    expect(JSON.parse(prompt.split('\n\n').at(-1)!).issue).toEqual(issue);
  });
});
