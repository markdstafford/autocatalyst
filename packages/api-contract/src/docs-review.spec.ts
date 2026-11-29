import { describe, expect, it } from 'vitest';
import { docsUpdateResultSchema } from './docs-review.js';
import { createRunFeedbackRequestSchema } from './feedback.js';
import { runReplyRequestSchema } from './run-replies.js';

const empty = { agentEdits: [], humanEdits: [], dispositions: [] };
describe('docs contracts', () => {
  it('distinguishes an explicit empty result from missing or invalid envelopes', () => {
    expect(docsUpdateResultSchema.parse(empty)).toEqual(empty);
    for (const value of [undefined, {}, { ...empty, dispositions: undefined }, { ...empty, proposalId: 'prohibited' },
      { ...empty, humanEdits: [{ path: 'context-human/spec.md', operation: 'delete', text: 'not allowed' }] },
      { ...empty, dispositions: [{ feedbackId: 'f', status: 'declined', reason: ' ' }] }]) {
      expect(docsUpdateResultSchema.safeParse(value).success).toBe(false);
    }
  });

  it('requires a complete reference on docs comments, while preserving other replies', () => {
    expect(runReplyRequestSchema.safeParse({ kind: 'approve' }).success).toBe(true);
    expect(runReplyRequestSchema.safeParse({ kind: 'approve', docsReview: { proposalId: 'p' } }).success).toBe(false);
    const docsReview = { proposalId: 'proposal', gateStepId: 'gate' };
    const comment = { target: 'docs', title: 'Title', body: 'Body' };
    expect(createRunFeedbackRequestSchema.safeParse(comment).success).toBe(false);
    expect(createRunFeedbackRequestSchema.safeParse({ ...comment, docsReview }).success).toBe(true);
    expect(createRunFeedbackRequestSchema.safeParse({ ...comment, docsReview, anchor: {} }).success).toBe(false);
  });
});
