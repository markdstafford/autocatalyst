import { describe, expect, it } from 'vitest';

import {
  createRunReplySuccessStatusCode,
  runRepliesPath,
  runReplyClassificationSchema,
  runReplyRequestSchema,
  runReplyResponseSchema
} from './run-replies.js';

const run = {
  id: 'run_1',
  topicId: 'topic_1',
  owner: { kind: 'human', id: 'user_1', tenantId: 'tenant_1' },
  tenant: 'tenant_1',
  workKind: 'feature',
  currentStep: 'spec.human_review',
  waitingOn: 'human',
  terminal: false,
  createdAt: '2026-06-15T00:00:00.000Z',
  updatedAt: '2026-06-15T00:00:00.000Z'
};

describe('run replies contract', () => {
  it('publishes the route path and success status', () => {
    expect(runRepliesPath).toBe('/v1/runs/:id/replies');
    expect(createRunReplySuccessStatusCode).toBe(200);
  });

  it('accepts strict approve, feedback, and guidance requests', () => {
    expect(runReplyRequestSchema.parse({ kind: 'approve', body: 'Ship it.' })).toEqual({ kind: 'approve', body: 'Ship it.' });
    expect(runReplyRequestSchema.parse({ kind: 'approve' })).toEqual({ kind: 'approve' });
    expect(runReplyRequestSchema.parse({ kind: 'feedback', title: 'Clarify risk', body: 'Add provider failure details.' })).toEqual({
      kind: 'feedback',
      title: 'Clarify risk',
      body: 'Add provider failure details.'
    });
    expect(runReplyRequestSchema.parse({ kind: 'guidance', body: 'Prefer the public API option.' })).toEqual({
      kind: 'guidance',
      body: 'Prefer the public API option.'
    });
  });

  it('accepts a strict request_changes reply with no other fields', () => {
    expect(runReplyRequestSchema.parse({ kind: 'request_changes' })).toEqual({ kind: 'request_changes' });
  });

  it('rejects request_changes with any additional fields', () => {
    expect(() => runReplyRequestSchema.parse({ kind: 'request_changes', body: 'extra' })).toThrow();
    expect(() => runReplyRequestSchema.parse({ kind: 'request_changes', target: 'artifact' })).toThrow();
  });

  it('classifies request_changes as a revise directive with no createdFeedbackId', () => {
    expect(runReplyResponseSchema.parse({ run, classification: { directive: 'revise', target: 'artifact' } })).toEqual({
      run,
      classification: { directive: 'revise', target: 'artifact' }
    });
  });

  it('rejects malformed or extra request fields', () => {
    expect(() => runReplyRequestSchema.parse({ kind: 'answer', body: '42' })).toThrow();
    expect(() => runReplyRequestSchema.parse({ kind: 'feedback', body: 'Missing title' })).toThrow();
    expect(() => runReplyRequestSchema.parse({ kind: 'guidance', body: '' })).toThrow();
    expect(() => runReplyRequestSchema.parse({ kind: 'approve', target: 'implementation' })).toThrow();
  });

  it('parses classification and response payloads', () => {
    expect(runReplyClassificationSchema.parse({ directive: 'advance', target: 'artifact' })).toEqual({ directive: 'advance', target: 'artifact' });
    expect(runReplyClassificationSchema.parse({ directive: 'advance', pauseKind: 'convergence_escalation' })).toEqual({
      directive: 'advance',
      pauseKind: 'convergence_escalation'
    });
    expect(runReplyResponseSchema.parse({ run, classification: { directive: 'revise', target: 'implementation', createdFeedbackId: 'fb_1' } })).toEqual({
      run,
      classification: { directive: 'revise', target: 'implementation', createdFeedbackId: 'fb_1' }
    });
  });
});

describe('accept reviewed candidate request', () => {
  const request = { kind: 'accept_candidate', pauseStepId: 'pause', candidateSha: 'a'.repeat(40),
    acceptedFindings: [{ feedbackId: 'fb', reason: '  decision  ' }] };

  it('validates and trims individual settlement reasons', () => {
    expect(runReplyRequestSchema.parse(request)).toMatchObject({ acceptedFindings: [{ feedbackId: 'fb', reason: 'decision' }] });
    expect(runReplyRequestSchema.safeParse({ ...request, acceptedFindings: [] }).success).toBe(true);
  });

  it.each([
    { candidateSha: 'a'.repeat(39) },
    { pauseStepId: '' },
    { destination: 'pr.open' },
    { acceptedFindings: [{ feedbackId: 'fb', reason: ' ' }] },
    { acceptedFindings: [{ feedbackId: 'fb', reason: 'x'.repeat(4001) }] },
    { acceptedFindings: [{ feedbackId: 'fb', reason: 'yes' }, { feedbackId: 'fb', reason: 'again' }] }
  ])('refuses malformed confirmations %j', patch => {
    expect(runReplyRequestSchema.safeParse({ ...request, ...patch }).success).toBe(false);
  });
});
