import { z } from 'zod';
import { verificationShaSchema } from './verification-activity.js';

export const candidateRefusalCodeSchema = z.enum([
  'candidate_ineligible', 'stale_pause', 'stale_failure', 'repair_recovery_required',
  'publication_unproved', 'candidate_unproved', 'workspace_held', 'workspace_unavailable',
  'workspace_dirty', 'candidate_changed', 'feedback_changed', 'feedback_gate_blocked',
  'target_changed', 'remote_head_changed', 'pr_binding_changed'
]);

export const candidateRefusalDetailsSchema = z.union([
  z.object({ code: z.literal('feedback_gate_blocked'), blockingFeedbackIds: z.array(z.string()) }).strict(),
  z.object({ code: candidateRefusalCodeSchema.exclude(['feedback_gate_blocked']) }).strict()
]);

export const acceptedCandidateFindingSchema = z.object({
  feedbackId: z.string().min(1),
  reason: z.string().trim().min(1).max(4000)
}).strict();

const candidateReference = {
  branch: z.string().min(1),
  candidateSha: verificationShaSchema,
  buildReviewedSha: verificationShaSchema,
  buildReviewStepId: z.string().min(1),
  buildReviewRound: z.number().int().positive(),
  proofKind: z.enum(['direct', 'spec_freeze'])
};

export const candidateActionSchema = z.discriminatedUnion('kind', [
  z.object({
    ...candidateReference, kind: z.literal('accept_candidate'),
    eligibleFindingIds: z.array(z.string()),
    requiredFindingIds: z.array(z.string()),
    nonWaivableBlockingFindingIds: z.array(z.string())
  }).strict(),
  z.object({ ...candidateReference, kind: z.literal('resume_candidate'), stoppedStep: z.string() }).strict()
]);

export const candidateActivitySchema = z.object({
  ...candidateReference,
  action: z.enum(['accept_candidate', 'resume_candidate']),
  actorId: z.string(),
  decidedAt: z.string().datetime(),
  sourceStepId: z.string(),
  stoppedStepId: z.string(),
  originalFreezeStepId: z.string().optional(),
  acceptedFindingIds: z.array(z.string()),
  leftOpenFindingIds: z.array(z.string()),
  attached: z.literal(true).optional()
}).strict();

export type CandidateAction = z.infer<typeof candidateActionSchema>;
export type CandidateRefusalCode = z.infer<typeof candidateRefusalCodeSchema>;
export type CandidateRefusalDetails = z.infer<typeof candidateRefusalDetailsSchema>;
