import { z } from 'zod';
import { githubPullRequestUrlPattern } from './pull-request.js';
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

export const ciRerunBypassSchema = z.enum([
  'unsupported_host', 'ineligible_check', 'multiple_workflows', 'execution_unverified', 'workflow_unfinished',
  'already_rerun', 'access_denied', 'rate_limited', 'resource_unavailable', 'request_refused'
]);
export const ciRerunTimeoutReasonSchema = z.enum(['not_started', 'not_finished', 'verification_unavailable']);
export const ciRerunSupersededSchema = z.enum(['binding_changed', 'conflict', 'run_ended', 'repair_unavailable']);
export const ciRerunTimeoutSchema = z.object({
  deadlineAt: z.string().datetime(), reason: z.enum(['not_started', 'not_finished'])
}).strict();
export const ciRerunStateSchema = z.enum([
  'waiting_for_workflow', 'waiting_for_start', 'running', 'passed', 'failed_again', 'bypassed',
  'timed_out', 'not_cleared', 'superseded'
]);
export const ciExcerptUnavailableSchema = z.enum([
  'unsupported_source', 'no_verified_match', 'access_denied', 'download_unavailable', 'empty_log',
  'input_too_large', 'collection_timeout', 'collection_budget_exhausted', 'excerpt_budget_exhausted'
]);
const utf8Bytes = (s: string) => new TextEncoder().encode(s).length;
const firstFailureOutput = z.discriminatedUnion('status', [
  z.object({ status: z.literal('available'), text: z.string().min(1).max(2048)
    .refine(text => utf8Bytes(text) <= 2048 && !/[^\P{C}\n\t]/u.test(text)), truncated: z.boolean() }).strict(),
  z.object({ status: z.literal('unavailable'), reason: ciExcerptUnavailableSchema }).strict()
]);
const ciRerunFirstFailure = z.discriminatedUnion('kind', [
  requiredCheckEvidenceSchema.options[0].extend({ output: firstFailureOutput }),
  requiredCheckEvidenceSchema.options[1].extend({ output: firstFailureOutput })
]);
export const repairCiRerunActivitySchema = z.object({
  ...metadata, kind: z.literal('repair_ci_rerun'), headSha: sha, state: ciRerunStateSchema,
  deadlineAt: z.string().datetime().optional(), source: z.enum(['service_confirmed','host_observed']).optional(),
  reason: z.union([ciRerunBypassSchema, ciRerunTimeoutReasonSchema, ciRerunSupersededSchema]).optional(),
  firstFailures: z.array(ciRerunFirstFailure).max(20)
}).strict().refine(entry => {
  if (entry.firstFailures.reduce((bytes, failure) => bytes + (failure.output.status === 'available' ? utf8Bytes(failure.output.text) : 0), 0) > 8192) return false;
  if (entry.state === 'bypassed') return ciRerunBypassSchema.safeParse(entry.reason).success;
  if (entry.state === 'superseded') return ciRerunSupersededSchema.safeParse(entry.reason).success;
  if (entry.state === 'timed_out') return !!entry.deadlineAt && ciRerunTimeoutReasonSchema.safeParse(entry.reason).success;
  return entry.reason === undefined &&
    (!['waiting_for_workflow', 'waiting_for_start', 'running'].includes(entry.state) || !!entry.deadlineAt);
});

const prActivityIdentity = {
  number: z.number().int().positive(),
  url: z.string().regex(githubPullRequestUrlPattern)
};
export const pullRequestMergedActivitySchema = z.object({
  ...metadata, ...prActivityIdentity, timestamp: z.string().datetime({ offset: true }),
  kind: z.literal('pull_request_merged'), sourceStep: label,
  source: z.enum(['reconcile', 'refresh', 'link']),
  previousPullRequest: z.object(prActivityIdentity).strict().optional()
}).strict();
export const pullRequestClosedActivitySchema = z.object({
  ...metadata, ...prActivityIdentity, kind: z.literal('pull_request_closed')
}).strict();

export const runSystemActivitySchema = z.union([
  docsActivitySchema,
  pullRequestMergedActivitySchema,
  pullRequestClosedActivitySchema,
  repairCiRerunActivitySchema,
  z.object({ ...metadata, kind: z.literal('repair_observation_health'),
    status: z.enum(['unavailable','external_head']) }).strict(),
  z.object({ ...metadata, kind: z.literal('repair_ci_settling'), headSha: sha, deadlineAt: z.string().datetime() }).strict(),
  z.object({ ...metadata, kind: z.literal('repair_trigger'), cause: repairCauseCodeSchema,
    code: z.enum(['repair_queued','repair_disabled','repair_budget_exhausted']),
    laneId: z.string().uuid().optional(), headSha: sha.optional(), targetSha: sha.optional(),
    checks: z.array(requiredCheckEvidenceSchema).max(20).optional(),
    limit: z.number().int().nonnegative().optional(), used: z.number().int().nonnegative().optional(),
    ciSettleTimeout: ciSettleTimeoutSchema.optional(), ciRerunTimeout: ciRerunTimeoutSchema.optional()
  }).strict().refine(entry => (!entry.ciSettleTimeout && !entry.ciRerunTimeout) ||
    (!(entry.ciSettleTimeout && entry.ciRerunTimeout) && entry.cause === 'ci_failure' && entry.code === 'repair_queued' && !!entry.headSha)),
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
