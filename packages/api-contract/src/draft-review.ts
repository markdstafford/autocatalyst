import { z } from 'zod';

import { verificationShaSchema } from './verification-activity.js';

export const draftCheckSchema = z.object({
  name: z.string().min(1).max(160),
  state: z.enum(['missing', 'pending', 'success', 'non_success']),
  outcomes: z.array(z.enum(['success', 'pending', 'expected', 'failure', 'error', 'action_required',
    'cancelled', 'neutral', 'skipped', 'stale', 'startup_failure', 'timed_out'])).max(12)
}).strict();
export const draftActivitySchema = z.object({
  code: z.string().regex(/^draft_[a-z_]+$/u),
  timestamp: z.string().datetime(),
  sourcePushed: z.boolean().optional(),
  headSha: verificationShaSchema.optional(),
  url: z.string().url().optional()
}).strict();
export type DraftActivity = z.infer<typeof draftActivitySchema>;

export type DraftCheck = z.infer<typeof draftCheckSchema>;

export const draftReviewSchema = z.object({
  candidateSha: verificationShaSchema,
  targetSha: verificationShaSchema,
  verificationStepId: z.string().min(1),
  pullRequestId: z.string().min(1),
  generation: z.string().min(1),
  requiredCheckNames: z.array(z.string().min(1)).min(1).max(20),
  ci: z.object({
    generation: z.number().int().positive(),
    checkedSha: verificationShaSchema,
    observedAt: z.string().datetime(),
    state: z.enum(['waiting', 'passed', 'failed', 'unavailable']),
    checks: z.array(draftCheckSchema).max(20),
    repair: z.enum(['not_requested', 'excluded', 'disabled', 'budget_exhausted', 'already_attempted', 'queued', 'ineligible']).optional()
  }).strict().optional()
}).strict();
export type DraftReview = z.infer<typeof draftReviewSchema>;
