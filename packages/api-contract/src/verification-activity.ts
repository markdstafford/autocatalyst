import { z } from 'zod';
import { verificationPlatformSchema } from './project-verification.js';

export const verificationPlacements = ['before_build', 'after_build', 'pr_finalization', 'build_pause'] as const;
export const verificationPlacementSchema = z.enum(verificationPlacements);
export const verificationShaSchema = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u);
export const verificationPhaseSchema = z.enum(['setup', 'check']);
export const conflictPathSchema = z.string().min(1).refine(path =>
  !/[\0\\]/u.test(path) && path.split('/').every(part => part !== '' && part !== '.' && part !== '..'));
export const verificationAttemptSchema = z.number().int().positive().safe();
export const phaseEvidenceSchema = z.object({
  commandIndex: z.number().int().min(0).max(19),
  name: z.string().min(1).max(80),
  attempt: verificationAttemptSchema.optional(),
  phase: verificationPhaseSchema,
  status: z.enum(['not_run', 'running', 'passed', 'failed', 'canceled', 'interrupted']),
  command: z.string().max(4096).optional(),
  platform: verificationPlatformSchema.optional(),
  exitCode: z.number().int().nullable().optional(),
  signal: z.string().nullable().optional(),
  termination: z.enum(['timeout', 'output_limit', 'tracked_mutation', 'canceled', 'cleanup_unproved']).optional(),
  durationMs: z.number().int().nonnegative().optional(),
  tail: z.string().max(8192).optional(),
  partial: z.boolean().optional(),
  logKey: z.string().uuid().optional()
}).strict();
const sha256 = z.string().regex(/^[a-f0-9]{64}$/u);
export const verificationExecutorSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('native'), platform: verificationPlatformSchema, architecture: z.string().max(32) }).strict(),
  z.object({
    kind: z.literal('local_ubuntu_vm'), platform: z.literal('linux'), architecture: z.literal('arm64'),
    hostPlatform: z.literal('darwin'), qualificationId: z.string().min(1).max(80),
    qualificationDigest: sha256, imageDigest: sha256, policyDigest: sha256, qualificationOnly: z.literal(true).optional(),
    stagedInputDigests: z.array(sha256).max(20)
  }).strict()
]);
export const verificationNoLaunchSchema = z.union([
  z.object({
    code: z.enum(['guest_platform_not_explicit', 'guest_platform_incompatible', 'native_platform_incompatible']),
    commandIndex: z.number().int().min(0).max(19), name: z.string().min(1).max(80)
  }).strict(),
  z.object({
    code: z.enum(['sandbox_disabled', 'sandbox_config_invalid', 'guest_unavailable', 'stale_policy',
      'guest_unhealthy', 'staging_unavailable', 'host_execution_disabled', 'no_backend', 'guest_input_invalid', 'guest_protocol_invalid'])
  }).strict()
]);
export type VerificationExecutorIdentity = z.infer<typeof verificationExecutorSchema>;
export type VerificationNoLaunch = z.infer<typeof verificationNoLaunchSchema>;

export const verificationActivitySchema = z.object({
  kind: z.enum(['target_integration', 'project_verification']),
  key: z.string().min(1),
  timestamp: z.string().datetime(),
  placement: verificationPlacementSchema,
  outcome: z.enum(['running', 'integrated', 'conflict', 'passed', 'failed', 'blocked', 'canceled', 'skipped', 'reused']),
  reason: z.string().optional(),
  repairPosition: z.enum(['before', 'after', 'verify']).optional(),
  repository: z.string().optional(),
  branch: z.string().optional(),
  base: z.string().optional(),
  sourceSha: verificationShaSchema.optional(),
  targetSha: verificationShaSchema.optional(),
  candidateSha: verificationShaSchema.optional(),
  testedSha: verificationShaSchema.optional(),
  declarationDigest: z.string().regex(/^[a-f0-9]{64}$/u).optional(),
  executionMode: z.enum(['native_unsandboxed', 'local_ubuntu_vm', 'none', 'reused']).optional(),
  executor: verificationExecutorSchema.optional(),
  noLaunch: verificationNoLaunchSchema.optional(),
  executorCleanup: z.enum(['vm_stopped', 'inspection_required']).optional(),
  bootDurationsMs: z.array(z.number().int().nonnegative()).max(20).optional(),
  paths: z.array(conflictPathSchema).optional(),
  pathsTruncated: z.boolean().optional(),
  cleanup: z.enum(['restored', 'inspection_required']).optional(),
  waiting: z.object({ since: z.string().datetime(), state: z.enum(['busy', 'inspection_required']),
    runIds: z.array(z.string().min(1)).max(20) }).strict().optional(),
  phases: z.array(phaseEvidenceSchema).max(80).refine(rows => new Set(rows.map(row =>
    [row.commandIndex, row.phase, row.attempt ?? 1].join(':'))).size === rows.length, 'Duplicate verification phase attempt.').optional(),
  reusedFromStepId: z.string().optional()
}).strict();

export const verificationLogPath = '/v1/runs/:id/steps/:stepId/verification-logs/:commandIndex' as const;
export const verificationLogParamsSchema = z.object({
  id: z.string().min(1),
  stepId: z.string().min(1),
  commandIndex: z.string().regex(/^(?:[0-9]|1[0-9])$/u)
}).strict();
export const verificationLogQuerySchema = z.object({ phase: verificationPhaseSchema.default('check'),
  attempt: z.string().regex(/^[0-9]+$/u).refine(value => verificationAttemptSchema.safeParse(Number(value)).success)
    .default('1').describe('Positive safe decimal integer identifying the phase attempt.') }).strict();

export type VerificationActivity = z.infer<typeof verificationActivitySchema>;
export type VerificationPhaseEvidence = z.infer<typeof phaseEvidenceSchema>;
export type VerificationPlacement = z.infer<typeof verificationPlacementSchema>;
