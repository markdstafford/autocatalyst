import { z } from 'zod';
import { repairRecoveryReasonSchema, requiredCheckEvidenceSchema, verificationShaSchema, type RunStep } from '@autocatalyst/api-contract';
import { checkpointFields } from './early-draft.js';

const id = z.string().min(1);
const sha = verificationShaSchema;
export const repairPrBindingSchema = z.object({
  id, headSha: sha, branch: id, base: id, repository: id, draft: z.literal(true).optional()
}).strict();

export const repairReturnSchema = z.enum(['implementation.build', 'implementation.testing_guide', 'pr.finalize']);
export const recoveryBasisSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('host'), stepId: id, candidateSha: sha }).strict(),
  z.object({ kind: z.literal('ci'), stepId: id, candidateSha: sha, selection: id, targetSha: sha.optional() }).strict()
]);
export type RecoveryBasis = z.infer<typeof recoveryBasisSchema>;

export const repairRecoveryRecordSchema = z.object({
  version: z.literal(1),
  runId: id, originStepId: id,
  phase: z.enum(['decision', 'ci_check_pending']),
  reason: repairRecoveryReasonSchema,
  candidateSha: sha, targetSha: sha, declarationDigest: id, workspaceBinding: id,
  repository: id, branch: id, base: id,
  returnStep: repairReturnSchema,
  placement: z.enum(['after_build', 'pr_finalization']),
  pr: repairPrBindingSchema.optional(),
  lane: z.object({ id, ordinal: z.number().int().positive(), cap: z.number().int().positive() }).strict().optional(),
  editStepId: id.optional(),
  basis: recoveryBasisSchema.optional(),
  ci: z.object({ kind: z.literal('ci'), stepId: id, candidateSha: sha, selection: id, targetSha: sha.optional() }).strict().optional(),
  ciFailure: z.array(requiredCheckEvidenceSchema).min(1).max(20).optional(),
  checks: z.array(z.object({ name: z.string().max(250), output: z.string().max(8192).optional() }).strict()).max(20).optional(),
  findings: z.array(z.string().max(4096)).max(50).optional(),
  verificationStepId: id.optional(),
  reviewRequired: z.literal(true).optional(),
  consumed: z.object({ stepId: id, sourceSha: sha, targetSha: sha, kind: z.enum(['verify_current_branch', 'guidance']) }).strict().optional(),
  pending: z.object({ generation: z.number().int().positive(), deadlineAt: z.string().datetime().optional(),
    rerunSpent: z.boolean(), key: id }).strict().optional(),
  rerunSpent: z.boolean().optional(),
  notice: z.enum(['target_changed', 'ci_provenance_unavailable', 'failure_cleared']).optional()
}).strict();
export type RepairRecoveryRecord = z.infer<typeof repairRecoveryRecordSchema>;

export function readRepairRecovery(step: RunStep | null | undefined) {
  if (step?.step !== 'implementation.awaiting_input') return undefined;
  const parsed = repairRecoveryRecordSchema.safeParse(checkpointFields(step.checkpointResult)['repairRecovery']);
  if (!parsed.success || parsed.data.runId !== step.runId ||
      (parsed.data.phase === 'ci_check_pending' && (!parsed.data.pending || !parsed.data.pr ||
        !parsed.data.consumed || !parsed.data.ci ||
        parsed.data.pending.key !== parsed.data.pr.id + ':' + parsed.data.pr.headSha))) return undefined;
  return parsed.data;
}

export function readRepairRecheck(step: RunStep | undefined | null) {
  const parsed = repairRecoveryRecordSchema.safeParse(checkpointFields(step?.checkpointResult)['repairRecheck']);
  return parsed.success && parsed.data.runId === step?.runId && parsed.data.phase === 'decision' &&
    parsed.data.consumed?.kind === 'verify_current_branch' ? parsed.data : undefined;
}

