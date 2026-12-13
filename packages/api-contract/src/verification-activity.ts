import { z } from 'zod';
import { verificationPlatformSchema } from './project-verification.js';

export const verificationPlacements = ['before_build', 'after_build', 'pr_finalization', 'build_pause'] as const;
export const verificationPlacementSchema = z.enum(verificationPlacements);
export const verificationShaSchema = z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u);
export const verificationPhaseSchema = z.enum(['setup', 'check']);
export const conflictPathSchema = z.string().min(1).refine(path =>
  !/[\0\\]/u.test(path) && path.split('/').every(part => part !== '' && part !== '.' && part !== '..'));
export const phaseEvidenceSchema = z.object({
  commandIndex: z.number().int().min(0).max(19),
  name: z.string().min(1).max(80),
  phase: verificationPhaseSchema,
  status: z.enum(['not_run', 'running', 'passed', 'failed', 'canceled']),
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
  executionMode: z.enum(['native_unsandboxed', 'none', 'reused']).optional(),
  paths: z.array(conflictPathSchema).optional(),
  pathsTruncated: z.boolean().optional(),
  cleanup: z.enum(['restored', 'inspection_required']).optional(),
  phases: z.array(phaseEvidenceSchema).max(40).optional(),
  reusedFromStepId: z.string().optional()
}).strict();

export const verificationLogPath = '/v1/runs/:id/steps/:stepId/verification-logs/:commandIndex' as const;
export const verificationLogParamsSchema = z.object({
  id: z.string().min(1),
  stepId: z.string().min(1),
  commandIndex: z.string().regex(/^(?:[0-9]|1[0-9])$/u)
}).strict();
export const verificationLogQuerySchema = z.object({ phase: verificationPhaseSchema.default('check') }).strict();

export type VerificationActivity = z.infer<typeof verificationActivitySchema>;
export type VerificationPhaseEvidence = z.infer<typeof phaseEvidenceSchema>;
export type VerificationPlacement = z.infer<typeof verificationPlacementSchema>;
