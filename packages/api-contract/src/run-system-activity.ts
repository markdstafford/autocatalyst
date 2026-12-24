import { z } from 'zod';
import { verificationActivitySchema } from './verification-activity.js';

const sha = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u);
const label = z.string().min(1).max(250).regex(/^[^\p{C}]+$/u);
const path = label.refine(value => !value.includes('\\') && value.split('/').every(part => part !== '' && part !== '.' && part !== '..'));
const metadata = { key: z.string().min(1).max(550), timestamp: z.string().datetime() };
export const prCiCoverageSchema = z.enum(['enabled', 'ticker_disabled', 'tenant_not_covered']);

export const requiredCheckEvidenceSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('check_run'), id: label, name: label, conclusion: z.enum(['failure', 'timed_out', 'action_required', 'startup_failure']) }).strict(),
  z.object({ kind: z.literal('legacy_status'), id: label, name: label, conclusion: z.enum(['failure', 'error']) }).strict()
]);

const ci = {
  headSha: sha, checks: z.array(requiredCheckEvidenceSchema).max(20),
  limit: z.number().int().nonnegative(), ordinal: z.number().int().positive().optional(),
  admittedCount: z.number().int().nonnegative().optional(),
  prUrl: z.string().regex(/^https:\/\/github\.com\/[a-z0-9_.-]+\/[a-z0-9_.-]+\/pull\/[1-9]\d*$/iu).optional()
};
const integration = {
  base: label, repository: label.optional(), branch: label.optional(),
  sourceSha: sha.nullish(), targetSha: sha.nullish(), reviewedSha: sha.nullish(), publishSha: sha.nullish(), observedTargetSha: sha.nullish(),
  paths: z.array(path).max(100).optional(), cleanup: z.enum(['restored', 'inspection_required']).optional(),
  refreshCount: z.number().int().min(0).max(2), sourcePushed: z.boolean().optional(),
  safeReason: z.enum(['binding_unavailable', 'target_unavailable', 'workspace_not_ready', 'attestation_missing', 'target_changed', 'candidate_changed', 'push_unverified']).optional()
};

export const integrationActivityCode = z.enum([
  'pr_target_integrated', 'pr_integration_conflict', 'pr_target_verification_failed', 'pr_integration_workspace_unavailable',
  'pr_publication_refreshed', 'pr_publication_refresh_exhausted', 'pr_publication_candidate_changed', 'pr_publication_push_unverified'
]);
export const ciOutcomeActivityCode = z.enum([
  'repair_pushed', 'repair_failure_cleared', 'repair_remote_changed', 'repair_remote_unverified', 'repair_workspace_not_ready',
  'repair_implementation_failed', 'repair_human_docs_changed', 'repair_final_review_blocked', 'repair_final_review_failed',
  'repair_integration_conflict', 'repair_target_verification_failed', 'repair_publication_refresh_exhausted', 'repair_candidate_changed',
  'repair_execution_failed', 'repair_no_change', 'repair_push_unverified', 'repair_interrupted', 'repair_pr_merged', 'repair_pr_closed', 'repair_canceled'
]);
export const docsActivitySchema = z.object({
  ...metadata, kind: z.literal('docs'),
  code: z.enum(['docs_skipped_empty', 'docs_review_stale_base', 'docs_result_missing', 'docs_result_invalid', 'docs_update_failed',
    'docs_apply_failed', 'docs_apply_pending', 'docs_proposal_created', 'docs_revised', 'docs_approved']),
  proposalId: z.string().min(1).optional()
}).strict();
export type DocsActivity = z.infer<typeof docsActivitySchema>;

export const repairCauseCodeSchema = z.enum(['verification_failed','merge_conflict','ci_failure','pr_conflict','human_feedback']);
const repairScope = { laneId: z.string().uuid(), attempt: z.number().int().positive(), cap: z.number().int().positive() };
export const ciSettleTimeoutSchema = z.object({
  deadlineAt: z.string().datetime(), checksStillPending: z.literal(true)
}).strict();

export const runSystemActivitySchema = z.union([
  docsActivitySchema,
  z.object({ ...metadata, kind: z.literal('repair_observation_health'),
    status: z.enum(['unavailable','external_head']) }).strict(),
  z.object({ ...metadata, kind: z.literal('repair_ci_settling'), headSha: sha, deadlineAt: z.string().datetime() }).strict(),
  z.object({ ...metadata, kind: z.literal('repair_trigger'), cause: repairCauseCodeSchema,
    code: z.enum(['repair_queued','repair_disabled','repair_budget_exhausted']),
    laneId: z.string().uuid().optional(), headSha: sha.optional(), targetSha: sha.optional(),
    checks: z.array(requiredCheckEvidenceSchema).max(20).optional(),
    limit: z.number().int().nonnegative().optional(), used: z.number().int().nonnegative().optional(),
    ciSettleTimeout: ciSettleTimeoutSchema.optional()
  }).strict().refine(entry => !entry.ciSettleTimeout || (entry.cause === 'ci_failure' && entry.code === 'repair_queued' && !!entry.headSha)),
  z.object({ ...metadata, kind: z.literal('repair_attempt'), ...repairScope,
    state: z.enum(['queued','claimed','awaiting_human','publishing','failed','succeeded','stopped','superseded']),
    reason: label.optional(), lastReason: label.optional(), candidateSha: sha.optional(), workspaceHold: z.boolean(),
    verificationStepId: z.string().min(1).optional(),
    sessionFailures: z.array(z.object({
      role: z.enum(['implementer','reviewer']), round: z.number().int().positive(),
      retry: z.number().int().min(0).max(2), reason: label
    }).strict()).max(48).optional()
  }).strict(),
  z.object({ ...metadata, kind: z.literal('repair_round'), ...repairScope, round: z.number().int().positive(),
    outcome: z.enum(['continue','converged','max_rounds','oscillation']), commitSha: sha.optional()
  }).strict(),
  verificationActivitySchema,
  z.object({ ...metadata, kind: z.literal('integration'), code: integrationActivityCode, ...integration }).strict(),
  z.object({ ...metadata, kind: z.literal('ci_decision'), code: z.enum(['repair_queued', 'repair_disabled', 'repair_budget_exhausted', 'repair_unverified_provenance']), ...ci }).strict(),
  z.object({ ...metadata, kind: z.literal('ci_guidance'), code: z.literal('repair_needs_guidance'), ...ci }).strict(),
  z.object({
    ...metadata, kind: z.literal('ci_outcome'), code: ciOutcomeActivityCode, ...ci, publishHeadSha: sha.optional(),
    workspaceHold: z.boolean(), requiredPending: z.boolean().optional(), base: label, paths: z.array(path).max(100).optional(),
    sourceSha: sha.optional(), targetSha: sha.optional(), cleanup: z.enum(['restored', 'inspection_required']).optional(),
    findings: z.array(z.object({ severity: z.enum(['blocker', 'warning', 'info']), summary: label }).strict()).max(20).optional()
  }).strict()
]);

export type RunSystemActivity = z.infer<typeof runSystemActivitySchema>;
export type PrCiCoverage = z.infer<typeof prCiCoverageSchema>;
