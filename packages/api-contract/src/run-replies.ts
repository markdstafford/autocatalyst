import { z } from 'zod';
import { acceptedCandidateFindingSchema } from './exact-candidate.js';
import { verificationShaSchema } from './verification-activity.js';

import { docsReviewReferenceSchema } from './docs-review.js';
import { feedbackAnchorSchema } from './domain-value-objects.js';
import { feedbackTargetSchema } from './feedback.js';
import { runSchema } from './run.js';

export const runRepliesPath = '/v1/runs/:id/replies' as const;
export const createRunReplySuccessStatusCode = 200 as const;

export const runReplyRequestSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('approve'),
    prReviewStepId: z.string().min(1).optional(),
    docsReview: docsReviewReferenceSchema.optional(),
    implementationReviewStepId: z.string().min(1).optional(),
    candidateSha: verificationShaSchema.optional(),
    body: z.string().min(1).optional()
  }).strict(),
  z.object({
    kind: z.literal('feedback'),
    prReviewStepId: z.string().min(1).optional(),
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
  z.object({
    kind: z.literal('verify_current_branch'),
    pauseStepId: z.string().min(1)
  }).strict(),
  z.object({
    kind: z.literal('accept_candidate'),
    pauseStepId: z.string().min(1),
    candidateSha: verificationShaSchema,
    acceptedFindings: z.array(acceptedCandidateFindingSchema)
  }).strict(),
  // Request changes over already-raised open feedback. Carries no other fields: it operates on
  // comments already raised rather than creating a new item, so the reply response classifies the
  // directive as `revise` with no `createdFeedbackId`.
  z.object({
    kind: z.literal('request_changes'),
    prReviewStepId: z.string().min(1).optional(),
    docsReview: docsReviewReferenceSchema.optional()
  }).strict()
]).superRefine((reply, ctx) => {
  if (reply.kind === 'accept_candidate' &&
      new Set(reply.acceptedFindings.map(finding => finding.feedbackId)).size !== reply.acceptedFindings.length) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['acceptedFindings'], message: 'Finding IDs must be unique.' });
  }
  if ('prReviewStepId' in reply && reply.prReviewStepId && reply.kind === 'feedback' &&
      (!reply.title.trim() || !reply.body.trim())) ctx.addIssue({
    code: z.ZodIssueCode.custom, path: ['body'], message: 'PR feedback requires a nonblank title and body.'
  });
});

export const runReplyClassificationSchema = z.object({
  directive: z.enum(['advance', 'revise']),
  target: feedbackTargetSchema.optional(),
  createdFeedbackId: z.string().min(1).optional(),
  pauseKind: z.enum(['convergence_escalation', 'spec_question', 'repair_recovery']).optional()
}).strict();

export const runReplyResponseSchema = z.object({
  run: runSchema,
  classification: runReplyClassificationSchema,
  nextBuildConversation: z.literal('fresh').optional().describe(
    'The guidance transition committed a fresh conversation if its next normal build implementer round runs.'
  )
}).strict();

export type RunReplyRequest = z.infer<typeof runReplyRequestSchema>;
export type RunReplyClassification = z.infer<typeof runReplyClassificationSchema>;
export type RunReplyResponse = z.infer<typeof runReplyResponseSchema>;
