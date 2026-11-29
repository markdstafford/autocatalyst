import { expect, it } from 'vitest';
import type { DocsUpdateResult, Feedback, NonModelPrincipal } from '@autocatalyst/api-contract';
import { docsDispositions, InvalidDocsResult } from './docs-review.js';

it('requires one disposition per open docs item and tracks declines by actual thread author', () => {
  const timestamp = '2026-11-29T00:00:00.000Z';
  const human: NonModelPrincipal = { kind: 'human', id: 'reviewer', tenantId: 't' };
  const system: NonModelPrincipal = { kind: 'system', id: 'compaction', tenantId: 't' };
  const item = (id: string, target: Feedback['target'], author: NonModelPrincipal): Feedback => ({
    id, target, tenant: author.tenantId, runId: 'r', owner: human, status: 'open', title: 'Docs review', body: 'Adjust wording',
    createdAt: timestamp, updatedAt: timestamp, thread: [{ author, id, body: 'Adjust wording', createdAt: timestamp }]
  });
  const items = [item('h', 'docs', human), item('s', 'docs', system), item('implementation', 'implementation', human),
    item('foreign', 'docs', { ...human, tenantId: 'other' })];
  const declined = { feedbackId: 'h', status: 'declined', reason: 'Outside this change.' } as const;
  const fixed = { feedbackId: 's', status: 'fixed', summary: 'Corrected.' } as const;
  const result = (dispositions: DocsUpdateResult['dispositions']) => ({ agentEdits: [], humanEdits: [], dispositions });
  expect(docsDispositions(result([declined, fixed]), items, system)).toEqual({
    declinedHumanIds: ['h'],
    changes: [
      { id: 'h', expected: 'open', next: 'wont_fix', actor: system, body: declined.reason },
      { id: 's', expected: 'open', next: 'addressed', actor: system, body: fixed.summary }
    ]
  });
  for (const dispositions of [[declined], [declined, fixed, fixed], [declined, { ...fixed, feedbackId: 'implementation' }],
    [declined, { ...fixed, feedbackId: 'foreign' }]]) {
    expect(() => docsDispositions(result(dispositions), items, system)).toThrow(InvalidDocsResult);
  }
});
