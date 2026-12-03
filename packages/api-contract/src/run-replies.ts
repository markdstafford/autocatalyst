import { z } from 'zod';

import { docsReviewReferenceSchema } from './docs-review.js';
import { feedbackAnchorSchema } from './domain-value-objects.js';
import { feedbackTargetSchema } from './feedback.js';
import { runSchema } from './run.js';

export const runRepliesPath = '/v1/runs/:id/replies' as const;
export const createRunReplySuccessStatusCode = 200 as const;

export const runReplyRequestSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('approve'),
    docsReview: docsReviewReferenceSchema.optional(),
    implementationReviewStepId: z.string().min(1).optional(),
    body: z.string().min(1).optional()
  }).strict(),
  z.object({
    kind: z.literal('feedback'),
    docsReview: docsReviewReferenceSchema.optional(),
    title: z.string().min(1),
    body: z.string().min(1),
    anchor: feedbackAnchorSchema.optional()
  }).strict(),
  z.object({
    kind: z.literal('guidance'),
    body: z.string().min(1),
    pauseStepId: z.string().min(1).optional()
  }).strict(),
  // Request changes over already-raised open feedback. Carries no other fields: it operates on
  // comments already raised rather than creating a new item, so the reply response classifies the
  // directive as `revise` with no `createdFeedbackId`.
  z.object({
    kind: z.literal('request_changes'),
    docsReview: docsReviewReferenceSchema.optional()
  }).strict()
]);

export const runReplyClassificationSchema = z.object({
  directive: z.enum(['advance', 'revise']),
  target: feedbackTargetSchema.optional(),
  createdFeedbackId: z.string().min(1).optional(),
  pauseKind: z.enum(['convergence_escalation', 'spec_question']).optional()
}).strict();

export const runReplyResponseSchema = z.object({
  run: runSchema,
  classification: runReplyClassificationSchema
}).strict();

export type RunReplyRequest = z.infer<typeof runReplyRequestSchema>;
export type RunReplyClassification = z.infer<typeof runReplyClassificationSchema>;
export type RunReplyResponse = z.infer<typeof runReplyResponseSchema>;
