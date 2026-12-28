import { z } from 'zod';
import { ciRerunStateSchema, ciRerunTimeoutSchema, ciSettleTimeoutSchema, requiredCheckEvidenceSchema, verificationShaSchema, type CreateFeedbackInput, type Feedback, type JsonValue, type NonModelPrincipal, type PullRequest, type Run, type RunStep } from '@autocatalyst/api-contract';
import { repairLastCheckSchema, repairHandoffSchema, repairOccurrenceSchema, repairPositionSchema, type VerificationRepairHandoff } from './run-verification.js';
import { repairPrBindingSchema, repairReturnSchema, type RepairRecoveryRecord } from './repair-recovery-record.js';
export { repairReturnSchema } from './repair-recovery-record.js';
import type { OrchestratedRunResult } from './orchestrator.js';
import { CI_LANE_EXCERPT_BYTES, ciJobDiagnosticSchema } from './ci-job-diagnostics.js';

import { ciRerunCorrespondenceSchema, ciRerunExecutionSchema } from './ci-repair-rerun.js';

export const repairCiRerunEvidenceSchema = z.object({
  originals: z.array(ciRerunCorrespondenceSchema.extend({ diagnostic: ciJobDiagnosticSchema.optional() })).max(20),
  outcome: ciRerunStateSchema,
  omittedOriginals: z.number().int().nonnegative(),
  execution: ciRerunExecutionSchema.optional(), successor: z.number().int().positive().optional(),
  timeout: ciRerunTimeoutSchema.optional(),
  selection: z.string().min(1)
}).strict();

export const repairCauseSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('local'), handoff: repairHandoffSchema }).strict(),
  z.object({
    kind: z.literal('ci_failure'), checks: z.array(requiredCheckEvidenceSchema).min(1).max(20),
    diagnostics: z.array(ciJobDiagnosticSchema).max(20).optional(),
    rerun: repairCiRerunEvidenceSchema.optional()
  }).strict(),
  z.object({ kind: z.literal('pr_conflict'), targetSha: verificationShaSchema }).strict(),
  z.object({ kind: z.literal('human_feedback'), items: z.array(z.object({
    id: z.string().min(1), title: z.string().trim().min(1), body: z.string().trim().min(1),
    followUp: z.string().trim().min(1).optional()
  }).strict()).min(1) }).strict()
]);

export const repairEvidenceSchema = z.object({
  cause: repairCauseSchema, pr: repairPrBindingSchema.optional(), ciSelection: z.string().optional()
}).strict().superRefine(({ cause, pr }, ctx) => {
  if (cause.kind !== 'ci_failure' || (!cause.diagnostics && !cause.rerun)) return;
  const seen = new Set<string>();
  let bytes = 0;
  for (const diagnostic of cause.diagnostics ?? []) {
    const check = cause.checks.find(check => check.id === diagnostic.checkId);
    if (!check || seen.has(diagnostic.checkId) || (diagnostic.status === 'available' && check.kind !== 'check_run')) {
      ctx.addIssue({ code: 'custom', path: ['cause', 'diagnostics'], message: 'Invalid diagnostic check membership.' });
    }
    seen.add(diagnostic.checkId);
    if (diagnostic.status === 'available') bytes += Buffer.byteLength(diagnostic.text, 'utf8');
  }
  if (cause.rerun) {
    const originals = cause.rerun.originals;
    const ids = new Set<string>();
    let extra = 0;
    for (const item of originals) {
      if (ids.has(item.original.id) || (item.diagnostic && item.diagnostic.checkId !== item.original.id)) {
        ctx.addIssue({ code: 'custom', path: ['cause', 'rerun'], message: 'Invalid first-attempt evidence membership.' });
      }
      ids.add(item.original.id);
      if (!cause.checks.some(check => check.id === item.original.id || check.id === item.successorId)) extra++;
      if (item.diagnostic?.status === 'available') bytes += Buffer.byteLength(item.diagnostic.text, 'utf8');
    }
    if (extra + cause.checks.length > 20) ctx.addIssue({ code: 'custom', path: ['cause', 'rerun'], message: 'Too many CI evidence slots.' });
  }
  if (!pr || bytes > CI_LANE_EXCERPT_BYTES) {
    ctx.addIssue({ code: 'custom', path: ['cause', 'diagnostics'], message: 'Diagnostics require a PR binding and bounded text.' });
  }
});

export const repairFailureSchema = z.object({
  reason: z.string().min(1), lastReason: z.string().min(1).optional(), evidence: repairHandoffSchema.optional(),
  lastCheck: repairLastCheckSchema.optional(), verificationStepId: z.string().min(1).optional(),
  reviewRequired: z.boolean().optional(),
  guidance: z.string().trim().min(1).optional(),
  reviewFindings: z.array(z.string()).max(50).optional(),
  ciFailure: z.array(requiredCheckEvidenceSchema).min(1).max(20).optional(),
  ciStepId: z.string().min(1).optional()
}).strict();

export const repairHostCommitSchema = z.object({
  round: z.number().int().positive(), sha: verificationShaSchema, parentSha: verificationShaSchema
}).strict();
export type RepairHostCommit = z.infer<typeof repairHostCommitSchema>;

export function repairHostCommits(checkpoint: unknown): RepairHostCommit[] {
  const parsed = z.array(repairHostCommitSchema).safeParse((checkpoint as { hostCommits?: unknown } | null)?.hostCommits);
  return parsed.success ? parsed.data : [];
}

export const repairSessionFailureEvidenceSchema = z.object({
  role: z.enum(['implementer', 'reviewer']), round: z.number().int().positive(),
  retry: z.number().int().min(0).max(2), launchId: z.string().uuid(),
  sessionId: z.string().min(1).optional(), timestamp: z.string().datetime(),
  candidateSha: verificationShaSchema,
  kind: z.enum(['result_missing', 'result_invalid', 'transient_provider', 'session_lost']),
  reason: z.string().min(1), resultReason: z.string().min(1).optional(),
  providerStatus: z.number().int().min(100).max(599).optional()
}).strict();

export type RepairEvidence = z.infer<typeof repairEvidenceSchema>;
export type RepairPosition = z.infer<typeof repairPositionSchema>;
export type RepairReturn = z.infer<typeof repairReturnSchema>;
export type RepairFailure = z.infer<typeof repairFailureSchema>;
export type RepairAttemptState = 'queued' | 'claimed' | 'awaiting_human' | 'publishing' | 'failed' | 'succeeded' | 'stopped' | 'superseded';

export interface RepairAttempt {
  readonly laneId: string;
  readonly runId: string;
  readonly originStepId: string;
  readonly evidence: RepairEvidence;
  readonly returnStep: RepairReturn;
  readonly cap: number;
  readonly ordinal: number;
  readonly createdAt: string;
  readonly stepId: string;
  readonly state: RepairAttemptState;
  readonly ownerEpoch: string | null;
  readonly held: boolean;
  readonly operatorResume: boolean;
  readonly candidateSha: string | null;
  readonly lastFailure: RepairFailure | null;
}

export interface RepairAdmission {
  readonly run: Run;
  readonly origin: RunStep;
  readonly evidence: RepairEvidence;
  readonly returnStep: RepairReturn;
  readonly cap: number;
  readonly now: string;
  readonly checkpoint?: JsonValue;
  readonly observedPr?: PullRequest;
  readonly checkNames?: readonly string[];
  readonly ciLimit?: number;
  readonly draftReadGeneration?: number;
  readonly publishedReadGeneration?: number;
  readonly ciSettleTimeout?: z.infer<typeof ciSettleTimeoutSchema>;
  readonly deadlineMs?: number;
  readonly recoveryDecision?: RunStep;
  readonly guidance?: string;
  readonly createFeedback?: { id: string; input: CreateFeedbackInput };
  readonly reopenFeedback?: { id: string; actor: NonModelPrincipal; body: string };
}

export type CiRepairAvailability = 'eligible' | 'repair_disabled' | 'repair_budget_exhausted' | 'repair_deduplicated' | 'unavailable';

export interface RepairLaneStore {
  /** A preflight hint only. Admission rechecks all guards in its transaction. */
  ciAvailability(input: {
    readonly run: Run; readonly origin: RunStep; readonly pr: NonNullable<RepairEvidence['pr']>; readonly limit: number;
  }): Promise<CiRepairAvailability>;
  saveComment(input: {
    readonly run: Run; readonly gate: RunStep; readonly pr: NonNullable<RepairEvidence['pr']>;
    readonly comment: CreateFeedbackInput;
  }): Promise<Feedback | null>;
  admit(input: RepairAdmission): Promise<{
    readonly code: 'repair_queued' | 'repair_disabled' | 'repair_budget_exhausted' | 'repair_deduplicated';
    readonly transition?: OrchestratedRunResult;
  } | null>;
  moveRecovery?(input: {
    readonly run: Run; readonly source: RunStep; readonly now: string; readonly nextStep: string;
    readonly checkpoint?: JsonValue; readonly initial?: JsonValue;
    readonly pr?: RepairRecoveryRecord['pr'];
    readonly terminalPr?: 'merged' | 'closed'; readonly reason?: string;
    readonly expectedMergePr?: PullRequest;
  }): Promise<OrchestratedRunResult | null>;
  active(runId: string): Promise<RepairAttempt | null>;
  held(runId: string): Promise<boolean>;
  stopped(runId: string): Promise<RepairAttempt | null>;
  clearDrainedHold(attempt: RepairAttempt, now: string): Promise<void>;
  resume(input: { readonly attempt: RepairAttempt; readonly candidateSha: string; readonly now: string; readonly recheck?: boolean }): Promise<OrchestratedRunResult | null>;
  recoverable(): Promise<readonly RepairAttempt[]>;
  recoverDraftPublication?(attempt: RepairAttempt, now: string): Promise<boolean>;
  preparePublication(attempt: RepairAttempt, intent: {
    readonly expectedHeadSha: string;
    readonly attestation: NonNullable<ReturnType<typeof import('./pr-publication.js').publicationAttestation>>;
  }, now: string): Promise<boolean>;
  publishing(attempt: RepairAttempt, receipt: import('./pr-publication.js').PublicationPushReceipt, now: string, checkpoint?: JsonValue): Promise<boolean>;
  parkVerification?(attempt: RepairAttempt, checkpoint: JsonValue, now: string, expectedCheckpoint?: JsonValue): Promise<boolean>;
  claim(attempt: RepairAttempt, epoch: string, now: string): Promise<RepairAttempt | null>;
  recordEdit(attempt: RepairAttempt, checkpoint: JsonValue): Promise<boolean>;
  move(input: {
    readonly attempt: RepairAttempt;
    readonly state: RepairAttemptState;
    readonly now: string;
    readonly nextStep: string;
    readonly position?: RepairPosition;
    readonly checkpoint?: JsonValue;
    readonly initial?: JsonValue;
    readonly failure?: RepairFailure;
    readonly retry?: true;
    readonly guided?: true;
    readonly expectedRecovery?: RunStep;
    /** Exact recorded PR row for a verified merge, including a recorded close. */
    readonly expectedMergePr?: PullRequest;
    readonly hold?: true;
    readonly retainWriter?: true;
    readonly candidateSha?: string;
    readonly publication?: { readonly pullRequestId: string; readonly headSha: string; readonly expectedHeadSha?: string };
    readonly draftPromotion?: Extract<import('./domain-repositories.js').DraftPullRequestTransition, { kind: 'sync' | 'promote' }>;
    readonly terminalPr?: 'merged' | 'closed';
  }): Promise<OrchestratedRunResult | null>;
}

export function repairReturn(handoff: VerificationRepairHandoff): RepairReturn {
  switch (handoff.placement) {
    case 'before_build': return 'implementation.build';
    case 'after_build': return 'implementation.testing_guide';
    case 'pr_finalization': return 'pr.finalize';
  }
}

export function repairIntegrationStep(attempt: Pick<RepairAttempt, 'returnStep'>) {
  return attempt.returnStep === 'pr.finalize' ? 'pr.integrate' : 'implementation.integrate';
}

export function repairOccurrence(step: RunStep | null | undefined) {
  const parsed = repairOccurrenceSchema.safeParse((step?.checkpointResult as { repair?: unknown } | null)?.repair);
  return parsed.success ? parsed.data : undefined;
}
