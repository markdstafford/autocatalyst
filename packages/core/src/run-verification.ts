import { createHash } from 'node:crypto';
import { z } from 'zod';
import {
  conflictPathSchema, convergenceCheckpointSchema, phaseEvidenceSchema, projectVerificationSchema, verificationActivitySchema,
  verificationPlacementSchema, verificationShaSchema,
  type ProjectVerification, type RunStep, type VerificationActivity, type VerificationPhaseEvidence, type VerificationExecutorIdentity, type VerificationNoLaunch
} from '@autocatalyst/api-contract';

export const verificationSlots = {
  'implementation.integrate_before_build': { placement: 'before_build', integrate: true },
  'implementation.integrate': { placement: 'after_build', integrate: true },
  'implementation.verify': { placement: 'after_build', integrate: false },
  'pr.integrate': { placement: 'pr_finalization', integrate: true },
  'pr.verify': { placement: 'pr_finalization', integrate: false }
} as const;

export function verificationSlot(step: string) {
  return Object.hasOwn(verificationSlots, step) ? verificationSlots[step as keyof typeof verificationSlots] : undefined;
}

export interface VerificationAdmissionInput {
  readonly repoRoot: string;
  readonly projectId: string;
  readonly candidateSha?: string | undefined;
  readonly declaration: ProjectVerification;
  readonly allowHostExecution: boolean;
}
export type VerificationAdmission =
  | { readonly kind: 'eligible'; readonly executor: VerificationExecutorIdentity }
  | { readonly kind: 'blocked'; readonly reason: string; readonly noLaunch?: VerificationNoLaunch };
export interface VerificationExecutionInput {
  readonly repoRoot: string;
  readonly candidateSha: string;
  readonly occurrenceId: string;
  readonly declaration: ProjectVerification;
  readonly signal: AbortSignal;
  readonly authorize: () => Promise<boolean>;
  readonly admission?: (VerificationAdmissionInput & { readonly executor: VerificationExecutorIdentity }) | undefined;
  readonly reportProgress?: (phases: readonly VerificationPhaseEvidence[]) => Promise<void>;
}
export interface VerificationExecutionPort {
  readonly platform: string;
  /** Production deployment policy. Embedded native ports use the compatibility admission below. */
  admit?(input: VerificationAdmissionInput): Promise<VerificationAdmission>;
  execute(input: VerificationExecutionInput): Promise<VerificationExecutionResult>;
  readLog(repoRoot: string, logKey: string): Promise<Buffer | null>;
  workspaceHeld?(repoRoot: string, occurrenceId?: string): Promise<boolean>;
}
export type VerificationExecutionResult = {
  readonly phases: VerificationPhaseEvidence[];
  readonly hold?: boolean;
  readonly bootDurationsMs?: number[];
  readonly executorCleanup?: VerificationActivity['executorCleanup'];
} & (
  | { readonly outcome: 'passed' | 'failed' | 'canceled' }
  | { readonly outcome: 'blocked'; readonly reason: string; readonly noLaunch?: VerificationNoLaunch }
);

export async function admitVerification(port: VerificationExecutionPort | undefined, input: VerificationAdmissionInput): Promise<VerificationAdmission> {
  if (port?.admit) return port.admit(input);
  if (port?.platform !== 'darwin' && port?.platform !== 'linux') {
    return { kind: 'blocked', reason: 'verification_executor_unavailable', noLaunch: { code: 'no_backend' } };
  }
  return admitNativeVerification(port.platform, input);
}

export function admitNativeVerification(platform: 'darwin' | 'linux', input: VerificationAdmissionInput): VerificationAdmission {
  const index = input.declaration.findIndex(entry => entry.platform !== undefined && entry.platform !== platform);
  if (index !== -1) return { kind: 'blocked', reason: 'verification_platform_mismatch',
    noLaunch: { code: 'native_platform_incompatible', commandIndex: index, name: input.declaration[index]!.name } };
  if (!input.allowHostExecution) return { kind: 'blocked', reason: 'verification_executor_unavailable', noLaunch: { code: 'no_backend' } };
  return { kind: 'eligible', executor: { kind: 'native', platform, architecture: process.arch } };
}

export function verificationExecutorMatches(admitted: VerificationExecutorIdentity, original: VerificationExecutorIdentity | undefined, mode?: VerificationActivity['executionMode']) {
  if (!original) return admitted.kind === 'native' && mode === 'native_unsandboxed';
  if (admitted.kind === 'native') return original.kind === 'native' &&
    admitted.platform === original.platform && admitted.architecture === original.architecture;
  return original.kind === 'local_ubuntu_vm' && original.qualificationDigest === admitted.qualificationDigest &&
    original.qualificationId === admitted.qualificationId && original.qualificationOnly === admitted.qualificationOnly &&
    original.imageDigest === admitted.imageDigest && original.policyDigest === admitted.policyDigest &&
    original.stagedInputDigests.join(',') === admitted.stagedInputDigests.join(',');
}

export function recordVerificationExecution(activity: VerificationActivity, phases: readonly VerificationPhaseEvidence[]) {
  if (phases.some(phase => phase.status !== 'not_run') && activity.executor) {
    activity.executionMode = activity.executor.kind === 'native' ? 'native_unsandboxed' : 'local_ubuntu_vm';
  }
}

export function unstartedPhases(declaration: ProjectVerification): VerificationPhaseEvidence[] {
  return declaration.flatMap((entry, commandIndex) => {
    const base = { commandIndex, name: entry.name, status: 'not_run' } as const;
    return entry.setup ? [{ ...base, phase: 'setup' }, { ...base, phase: 'check' }] : [{ ...base, phase: 'check' }];
  });
}

export const declarationPinSchema = z.object({
  declaration: projectVerificationSchema.nullable(),
  digest: z.string().regex(/^[a-f0-9]{64}$/u)
}).strict();
export function pinDeclaration(declaration: ProjectVerification | null) {
  return { declaration, digest: createHash('sha256').update(JSON.stringify(declaration)).digest('hex') };
}

export const verificationRecoverySchema = z.object({
  originStepId: z.string().min(1),
  expectedSource: verificationShaSchema,
  adoptedResolutionSha: verificationShaSchema.optional()
}).strict();
const handoffBase = {
  runId: z.string().min(1), occurrenceId: z.string().min(1), placement: verificationPlacementSchema.exclude(['build_pause']),
  repository: z.string().min(1), base: z.string().min(1), branch: z.string().min(1),
  sourceSha: verificationShaSchema, targetSha: verificationShaSchema,
  returnSlot: z.enum(['implementation.integrate_before_build', 'implementation.integrate', 'pr.integrate'])
};
export const repairHandoffSchema = z.discriminatedUnion('trigger', [
  z.object({ ...handoffBase, trigger: z.literal('merge_conflict'), paths: z.array(conflictPathSchema),
    cleanup: z.enum(['restored', 'inspection_required']) }).strict(),
  z.object({ ...handoffBase, trigger: z.literal('verification_failed'), candidateSha: verificationShaSchema,
    failedPhase: phaseEvidenceSchema }).strict()
]);
export type VerificationRepairHandoff = z.infer<typeof repairHandoffSchema>;

export const repairPositionSchema = z.enum(['before', 'edit', 'after', 'verify', 'finalize', 'publish', 'human_review']);
export const repairOccurrenceSchema = z.object({
  laneId: z.string().min(1), attempt: z.number().int().positive(), position: repairPositionSchema
}).strict();

/** One exact-candidate check scheduled by a closed repair edit, not a new attempt. */
export const repairLastCheckSchema = z.object({
  laneId: z.string().min(1), attempt: z.number().int().positive(), editStepId: z.string().min(1),
  expectedSha: verificationShaSchema,
  stop: z.enum(['session', 'code']),
  reason: z.string().min(1), lastSessionReason: z.string().min(1).optional(),
  reviewRequired: z.boolean()
}).strict();
export type RepairLastCheck = z.infer<typeof repairLastCheckSchema>;

export function repairLastCheck(checkpoint: unknown): RepairLastCheck | undefined {
  const parsed = repairLastCheckSchema.safeParse((checkpoint as { lastCheck?: unknown } | null)?.lastCheck);
  return parsed.success ? parsed.data : undefined;
}

export const verificationCheckpointSchema = z.object({
  kind: z.literal('verification_slot'),
  exactCandidate: z.unknown().optional(),
  repair: repairOccurrenceSchema.optional(),
  lastCheck: repairLastCheckSchema.optional(),
  activity: verificationActivitySchema,
  pin: declarationPinSchema.optional(),
  repairHandoff: repairHandoffSchema.optional(),
  recovery: verificationRecoverySchema.optional(),
  publicationInput: z.unknown().optional(),
  draftSource: verificationShaSchema.optional(),
  draftEpochReset: z.literal(true).optional(),
  workspaceHold: z.boolean().optional()
}).strict();
export type VerificationCheckpoint = z.infer<typeof verificationCheckpointSchema>;

export function verificationCheckpoint(step: RunStep | undefined | null): VerificationCheckpoint | undefined {
  const parsed = verificationCheckpointSchema.safeParse(step?.checkpointResult);
  if (!parsed.success || parsed.data.activity.key !== step?.id ||
      parsed.data.activity.placement !== verificationSlot(step.step)?.placement) return undefined;
  return parsed.data;
}

/** The selected VM is the durable execution intent, written before execute,
 * after candidate custody checks and the decision not to reuse a prior result. */
export function pendingVmVerification(step: RunStep | undefined | null): VerificationCheckpoint | undefined {
  if (!step || step.endedAt !== null || verificationSlot(step.step)?.integrate !== false) return undefined;
  const checkpoint = verificationCheckpoint(step);
  return checkpoint?.activity.kind === 'project_verification' && checkpoint.activity.outcome === 'running' &&
    checkpoint.activity.executor?.kind === 'local_ubuntu_vm'
    ? checkpoint : undefined;
}

export function repairHandoff(step: RunStep): VerificationRepairHandoff | undefined {
  const checkpoint = verificationCheckpoint(step);
  const handoff = checkpoint?.repairHandoff;
  if (!handoff || step.endedAt === null || handoff.runId !== step.runId || handoff.occurrenceId !== step.id ||
      handoff.placement !== checkpoint.activity.placement || handoff.repository !== checkpoint.activity.repository ||
      handoff.branch !== checkpoint.activity.branch || handoff.base !== checkpoint.activity.base ||
      handoff.sourceSha !== checkpoint.activity.sourceSha || handoff.targetSha !== checkpoint.activity.targetSha) return undefined;
  if (handoff.trigger === 'merge_conflict') return checkpoint.activity.outcome === 'conflict' ? handoff : undefined;
  return checkpoint.activity.outcome === 'failed' && handoff.candidateSha === checkpoint.activity.candidateSha &&
    handoff.failedPhase.status === 'failed' && (handoff.failedPhase.logKey !== undefined ||
      (checkpoint.activity.testedSha === handoff.candidateSha &&
        checkpoint.activity.phases?.some(phase => phase.status === 'failed' && phase.commandIndex === handoff.failedPhase.commandIndex &&
          phase.phase === handoff.failedPhase.phase && phase.name === handoff.failedPhase.name)))
    ? handoff : undefined;
}

/** Follow only the current rework lane; a fresh plan or subsequent integration consumes it. */
export function verificationRecovery(steps: readonly RunStep[], through: RunStep) {
  const eligible = new Set(['implementation.integrate_before_build', 'implementation.build', 'implementation.awaiting_input', 'pr.integrate', 'failed']);
  let buildSources: readonly string[] | undefined;
  for (const step of [...steps].sort((a, b) => b.occurrence.index - a.occurrence.index)) {
    if (step.occurrence.index > through.occurrence.index) continue;
    if (!eligible.has(step.step)) break;
    const stored = verificationCheckpoint(step);
    const read = verificationRecoverySchema.safeParse(stored?.recovery ?? step.checkpointResult);
    if (!buildSources && step.step === 'implementation.build') {
      const checkpoint = convergenceCheckpointSchema.safeParse(step.checkpointResult);
      const snapshotHead = checkpoint.success ? checkpoint.data.reworkSourceSha ??
        [...checkpoint.data.rounds].reverse().map(round => round.implementerCommitSha)
          .find(sha => verificationShaSchema.safeParse(sha).success) : undefined;
      // A prepared receipt precedes the atomic ref update. On a crash either
      // exact object can be at HEAD; do not adopt arbitrary descendants.
      if (snapshotHead) buildSources = checkpoint.success && checkpoint.data.preparedReworkSha
        ? [checkpoint.data.preparedReworkSha, snapshotHead] : [snapshotHead];
      else if (read.success) buildSources = [read.data.expectedSource];
    }
    if (read.success && steps.some(origin => origin.id === read.data.originStepId && repairHandoff(origin))) {
      const base = through.step === 'implementation.build' && stored?.activity.outcome === 'integrated'
        ? stored.activity.candidateSha ?? read.data.expectedSource : read.data.expectedSource;
      return { recovery: { ...read.data, expectedSource: base }, buildSources: buildSources ?? [base] };
    }
    if (step.step === 'implementation.integrate_before_build' || step.step === 'pr.integrate') break;
  }
  return undefined;
}

export function priorOccurrence(steps: readonly RunStep[], step: RunStep): RunStep | undefined {
  return steps.reduce<RunStep | undefined>((prior, row) => row.occurrence.index < step.occurrence.index &&
    (prior === undefined || row.occurrence.index > prior.occurrence.index) ? row : prior, undefined);
}

export function verificationSatisfied(activity: VerificationActivity | undefined): boolean {
  return activity?.kind === 'project_verification' && activity.placement !== 'build_pause' && ['passed', 'skipped', 'reused'].includes(activity.outcome);
}

export function verificationReference(step: RunStep | undefined | null): string | undefined {
  const ref = (step?.checkpointResult as { verificationStepId?: unknown } | null)?.verificationStepId;
  return typeof ref === 'string' ? ref : undefined;
}
