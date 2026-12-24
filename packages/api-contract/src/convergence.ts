import { z } from 'zod';

import { feedbackAnchorSchema } from './domain-value-objects.js';
import { verificationActivitySchema, verificationShaSchema } from './verification-activity.js';

export const reviewerFindingSeveritySchema = z.enum(['blocker', 'warning', 'info']);

export const reviewNoteSchema = z.object({
  title: z.string().min(1),
  body: z.string().min(1),
  severity: z.literal('info')
}).strict();
export type ReviewNote = z.infer<typeof reviewNoteSchema>;

export const reviewerFindingSchema = z.object({
  externalId: z.string().min(1).optional(),
  title: z.string().min(1),
  body: z.string().min(1),
  severity: reviewerFindingSeveritySchema,
  anchor: feedbackAnchorSchema.optional()
}).strict();

export const reviewerFindingContextSchema = reviewerFindingSchema.extend({
  feedbackId: z.string().min(1)
}).strict();

const satisfiedReviewerResultSchema = z.object({
  status: z.literal('satisfied'),
  findings: z.array(reviewerFindingSchema.extend({ severity: reviewNoteSchema.shape.severity })).optional()
}).strict();

const findingsReviewerResultSchema = z.object({
  status: z.literal('findings'),
  findings: z.array(reviewerFindingSchema).min(1)
}).strict();

const verifiedRevisionFindingSchema = z.object({
  feedbackId: z.string().min(1),
  verification: z.enum(['fixed', 'not_applicable']),
  reason: z.string().trim().min(1)
}).strict();

export const reviewerResultSchema = z.discriminatedUnion('status', [
  satisfiedReviewerResultSchema.extend({ verifiedRevisionFindings: z.array(verifiedRevisionFindingSchema).optional() }),
  findingsReviewerResultSchema.extend({ verifiedRevisionFindings: z.array(verifiedRevisionFindingSchema).optional() })
]);

const specFindingBaseSchema = reviewerFindingSchema.omit({ anchor: true });
function scopedSpecFinding<Severity extends typeof reviewerFindingSeveritySchema | typeof reviewNoteSchema.shape.severity>(severity: Severity) {
  const base = specFindingBaseSchema.extend({ severity });
  return z.discriminatedUnion('scope', [
    base.extend({ scope: z.literal('document') }),
    base.extend({ scope: z.literal('passage'), passageQuote: z.string().optional() })
  ]);
}
export const specReviewerFindingSchema = scopedSpecFinding(reviewerFindingSeveritySchema);
export const specReviewerResultSchema = z.discriminatedUnion('status', [
  satisfiedReviewerResultSchema.extend({ findings: z.array(scopedSpecFinding(reviewNoteSchema.shape.severity)).optional() }),
  findingsReviewerResultSchema.extend({ findings: z.array(specReviewerFindingSchema).min(1) })
]);
export type SpecReviewerFinding = z.infer<typeof specReviewerFindingSchema>;
export type SpecReviewerResult = z.infer<typeof specReviewerResultSchema>;

const fixedFindingDispositionSchema = z.object({
  feedbackId: z.string().min(1),
  disposition: z.literal('fixed'),
  summary: z.string().min(1)
}).strict();

const declinedFindingDispositionSchema = z.object({
  feedbackId: z.string().min(1),
  disposition: z.literal('declined'),
  reason: z.string().min(1)
}).strict();

export const findingDispositionSchema = z.discriminatedUnion('disposition', [
  fixedFindingDispositionSchema,
  declinedFindingDispositionSchema
]);

// The implementer's per-round result. An empty object means "no dispositions
// this round"; otherwise it carries the dispositions for the findings it
// addressed. Strict so a reviewer verdict can never validate as an implementer
// result (and vice versa) — the two contracts are never crossed.
export const implementerDispositionsResultSchema = z.object({
  dispositions: z.array(findingDispositionSchema).optional()
}).strict();

export type ReviewerFindingSeverity = z.infer<typeof reviewerFindingSeveritySchema>;
export type ReviewerFinding = z.infer<typeof reviewerFindingSchema>;
export type ReviewerFindingContext = z.infer<typeof reviewerFindingContextSchema>;
export type ReviewerResult = z.infer<typeof reviewerResultSchema>;
export type FindingDisposition = z.infer<typeof findingDispositionSchema>;
export type ImplementerDispositionsResult = z.infer<typeof implementerDispositionsResultSchema>;

export const convergenceRoundOutcomeSchema = z.enum(['continue', 'converged', 'max_rounds', 'oscillation']);
export const convergenceOutcomeSchema = z.enum(['converged', 'max_rounds', 'oscillation', 'needs_input']);
export const convergenceRoutingWarningCodeSchema = z.enum(['role_distinct_unsatisfied']);

export const implementationAltitudeSchema = z.enum(['layout', 'public_api', 'private_api', 'build']);
export const implementationConvergenceDepthSchema = z.enum(['build_only', 'layout', 'public_api', 'full']);
export const convergenceFindingSourceSchema = z.enum(['reviewer', 'altitude_contract', 'build_drift']);
export const convergenceFindingCategorySchema = z.enum([
  'layout',
  'public_api',
  'private_api',
  'build',
  'contract_violation',
  'build_drift'
]);

const nonBuildAltitudeSchema = z.enum(['layout', 'public_api', 'private_api']);

export const altitudeCheckpointRefSchema = z.object({
  altitude: nonBuildAltitudeSchema,
  ref: z.string().min(1),
  commitSha: z.string().min(1),
  acceptedAt: z.string().datetime()
}).strict();

export const convergenceRoundFindingSchema = reviewerFindingContextSchema.extend({
  blocking: z.boolean(),
  signature: z.string().min(1),
  source: convergenceFindingSourceSchema.optional(),
  altitude: implementationAltitudeSchema.optional(),
  category: convergenceFindingCategorySchema.optional(),
  blockingReason: z.string().min(1).optional(),
  deterministicKey: z.string().min(1).optional(),
  sourcePath: z.string().min(1).optional(),
  symbolName: z.string().min(1).optional(),
  acceptedCheckpoint: z.object({
    altitude: implementationAltitudeSchema,
    ref: z.string().min(1),
    commitSha: z.string().min(1)
  }).strict().optional()
}).strict();

const convergenceRoundRecordBaseSchema = z.object({
  round: z.number().int().min(1),
  implementerSessionId: z.string().min(1).optional(),
  reviewerSessionId: z.string().min(1).optional(),
  implementerCommitSha: z.string().min(1).nullable().optional(),
  changedFileCount: z.number().int().min(0),
  changedFilePaths: z.array(z.string().min(1)).default([]).readonly(),
  findings: z.array(convergenceRoundFindingSchema),
  notes: z.array(reviewNoteSchema).min(1).optional(),
  dispositions: z.array(findingDispositionSchema),
  outcome: convergenceRoundOutcomeSchema,
  altitude: implementationAltitudeSchema
}).strict();

// Migration tolerance: existing round records lack `altitude` — default it to 'build'.
export const convergenceRoundRecordSchema = z.preprocess(
  (value) => {
    if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
      const obj = value as Record<string, unknown>;
      if (obj['altitude'] === undefined) {
        return { ...obj, altitude: 'build' };
      }
    }
    return value;
  },
  convergenceRoundRecordBaseSchema
);

export const buildPauseBasisSchema = z.object({
  sha: verificationShaSchema,
  binding: z.string().regex(/^[0-9a-f]{64}$/u)
}).strict();

export const buildPauseJournalSchema = z.object({
  phase: z.enum(['pending', 'waiting', 'executing', 'settled']),
  nativeOwner: z.object({ pid: z.number().int().positive(), start: z.string().min(1), boot: z.string().min(1) }).strict().optional(),
  projectId: z.string().min(1).optional(),
  rerunReservations: z.array(z.number().int().min(0).max(19)).max(20).optional(),
  tenant: z.string().min(1),
  runId: z.string().min(1),
  question: z.string(),
  binding: buildPauseBasisSchema.shape.binding.optional(),
  repairOwner: z.string().min(1).optional(),
  activity: verificationActivitySchema
}).strict();

// Host-owned; removed from the public checkpoint projection.
export const completedBuildReviewSchema = z.object({
  version: z.literal(1), runId: z.string(), tenant: z.string(), buildStepId: z.string(),
  round: z.number().int().positive(), candidateSha: verificationShaSchema,
  basis: buildPauseBasisSchema, source: z.enum(['host_commit', 'starting_commit']),
  commitRound: z.number().int().positive().optional(),
  attemptId: z.string().uuid(), role: z.literal('reviewer'), sessionId: z.string().optional(),
  verdict: z.enum(['satisfied', 'findings']), findingIds: z.array(z.string())
}).strict();

export const convergenceCheckpointSchema = z.object({
  kind: z.literal('convergence_review'),
  step: z.string().min(1),
  maxRounds: z.number().int().min(1),
  routing: z.object({
    distinct: z.boolean(),
    distinctBy: z.enum(['model', 'profile']).optional(),
    warningCode: convergenceRoutingWarningCodeSchema.optional()
  }).strict(),
  rounds: z.array(convergenceRoundRecordSchema),
  outcome: convergenceOutcomeSchema,
  openFeedbackIds: z.array(z.string().min(1)),
  lastPositions: z.object({
    implementer: z.string().min(1).optional(),
    reviewer: z.string().min(1).optional()
  }).strict(),
  depth: implementationConvergenceDepthSchema.optional(),
  currentAltitude: implementationAltitudeSchema.optional(),
  acceptedCheckpoints: z.array(altitudeCheckpointRefSchema).optional(),
  revisionSettlement: z.object({
    candidateSha: z.string().min(1),
    findings: z.array(verifiedRevisionFindingSchema).min(1)
  }).strict().optional(),
  // Host custody for a verification rework build, including rounds with no new commit.
  reworkSourceSha: verificationShaSchema.optional(),
  // Pending ref update: recover only the known parent or the exact prepared commit.
  preparedReworkSha: verificationShaSchema.optional(),
  // Host-only guidance intent carried through a pre-round verification rework write.
  firstBuildConversation: z.literal('fresh').optional(),
  resumedFromAwaitingInputStepId: z.string().min(1).optional(),
  buildPauseBasis: buildPauseBasisSchema.optional(),
  // A host commit can complete before a reviewer requests input mid-round.
  buildPauseCommitSha: verificationShaSchema.optional(),
  buildPauseVerification: buildPauseJournalSchema.optional(),
  completedBuildReview: completedBuildReviewSchema.optional(),
  cumulativeSummary: z.unknown().optional()
}).strict();

export type ConvergenceRoundOutcome = z.infer<typeof convergenceRoundOutcomeSchema>;
export type ConvergenceOutcome = z.infer<typeof convergenceOutcomeSchema>;
export type ConvergenceRoutingWarningCode = z.infer<typeof convergenceRoutingWarningCodeSchema>;
export type ConvergenceRoundFinding = z.infer<typeof convergenceRoundFindingSchema>;
export type ConvergenceRoundRecord = z.infer<typeof convergenceRoundRecordSchema>;
export type ConvergenceCheckpoint = z.infer<typeof convergenceCheckpointSchema>;
export type ImplementationAltitude = z.infer<typeof implementationAltitudeSchema>;
export type ImplementationConvergenceDepth = z.infer<typeof implementationConvergenceDepthSchema>;
export type ConvergenceFindingSource = z.infer<typeof convergenceFindingSourceSchema>;
export type ConvergenceFindingCategory = z.infer<typeof convergenceFindingCategorySchema>;
export type AltitudeCheckpointRef = z.infer<typeof altitudeCheckpointRefSchema>;
