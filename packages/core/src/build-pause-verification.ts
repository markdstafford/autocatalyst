import { createHash } from 'node:crypto';
import { stripVTControlCharacters } from 'node:util';
import {
  buildPauseBasisSchema, buildPauseJournalSchema, phaseEvidenceSchema, verificationShaSchema,
  type JsonValue, type ProjectVerification, type Run, type RunStep, type VerificationActivity, type VerificationPhaseEvidence
} from '@autocatalyst/api-contract';
import { type PublicationWorkspace } from './pr-publication.js';
import { admitVerification, declarationPinSchema, pinDeclaration, recordVerificationExecution, unstartedPhases,
  verificationExecutorMatches, verificationSlot, type VerificationExecutionPort } from './run-verification.js';

export type BuildPauseJournal = ReturnType<typeof buildPauseJournalSchema.parse>;
export type BuildPauseBasis = ReturnType<typeof buildPauseBasisSchema.parse>;

function fields(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export function buildPauseBasis(value: unknown): BuildPauseBasis | undefined {
  const parsed = buildPauseBasisSchema.safeParse(fields(value)['buildPauseBasis']);
  return parsed.success ? parsed.data : undefined;
}

/** Round snapshots may consume fresh-conversation intent, but not the pause link or starting custody. */
export function buildPauseContinuation(value: unknown) {
  const source = fields(value);
  const basis = buildPauseBasis(value);
  const link = source['resumedFromAwaitingInputStepId'];
  return {
    ...(basis ? { buildPauseBasis: basis } : {}),
    ...(typeof link === 'string' && link ? { resumedFromAwaitingInputStepId: link } : {})
  };
}

export function buildPauseBinding(projectId: string, workspace: PublicationWorkspace): string {
  return createHash('sha256').update(JSON.stringify([projectId, workspace.repository, workspace.remote,
    workspace.branch, workspace.workspaceRepoRoot, workspace.workspaceRootOverride ?? null])).digest('hex');
}

export function readBuildPause(step: RunStep | undefined | null, run: Run): BuildPauseJournal | undefined {
  if (step?.step !== 'implementation.build' || step.runId !== run.id) return undefined;
  const parsed = buildPauseJournalSchema.safeParse(fields(step.checkpointResult)['buildPauseVerification']);
  if (!parsed.success) return undefined;
  const journal = parsed.data;
  if (journal.runId !== run.id || journal.tenant !== run.tenant || journal.activity.kind !== 'project_verification' ||
      journal.activity.placement !== 'build_pause' || journal.activity.key !== step.id ||
      (journal.activity.testedSha && journal.activity.testedSha !== journal.activity.candidateSha) ||
      (journal.phase === 'settled' ? !['passed', 'failed', 'blocked', 'skipped'].includes(journal.activity.outcome)
        : journal.activity.outcome !== 'running')) return undefined;
  return journal;
}

export function buildPauseReference(step: RunStep): string | undefined {
  const result = fields(step.checkpointResult);
  const id = fields(result['pause'])['buildPauseVerificationStepId'];
  return step.step === 'implementation.awaiting_input' && result['abandonedBySetStep'] !== true &&
    typeof id === 'string' ? id : undefined;
}

export function linkedBuildPause(run: Run, build: RunStep, history: readonly RunStep[]) {
  const resumedFrom = buildPauseContinuation(build.checkpointResult).resumedFromAwaitingInputStepId;
  if (!resumedFrom || build.step !== 'implementation.build' || build.runId !== run.id) return undefined;
  const pause = history.find(step => step.id === resumedFrom && step.runId === run.id && step.endedAt === build.startedAt &&
    step.occurrence.index + 1 === build.occurrence.index);
  if (!pause) return undefined;
  const pauseFields = fields(fields(pause.checkpointResult)['pause']);
  if (pauseFields['kind'] !== 'convergence_escalation' || pauseFields['producingStep'] !== 'implementation.build' ||
      typeof pauseFields['humanGuidance'] !== 'string') return undefined;
  const source = history.find(step => step.id === buildPauseReference(pause) && step.endedAt === pause.startedAt &&
    step.occurrence.index + 1 === pause.occurrence.index);
  const journal = readBuildPause(source, run);
  if (journal?.phase !== 'settled' || journal.question !== pauseFields['question']) return undefined;
  return journal;
}

export function buildPauseCheckpoint(value: unknown, journal: BuildPauseJournal): JsonValue {
  return { ...fields(value), buildPauseVerification: journal } as JsonValue;
}

/** The earliest pin is authoritative, including absence or corruption. Do not find a newer replacement. */
export function readBuildPausePin(history: readonly RunStep[], build: RunStep) {
  for (const step of [...history].sort((a, b) => a.occurrence.index - b.occurrence.index)) {
    if (step.runId !== build.runId || step.occurrence.index >= build.occurrence.index || step.endedAt === null) continue;
    const value = fields(step.checkpointResult);
    if (!verificationSlot(step.step)) continue;
    if (value['kind'] !== 'verification_slot') return undefined;
    const pin = declarationPinSchema.safeParse(value['pin']);
    return pin.success && pinDeclaration((value['pin'] as { declaration: ProjectVerification | null }).declaration).digest === pin.data.digest
      ? pin.data : undefined;
  }
  return undefined;
}

export function sanitizeVerificationOutput(output: string): string {
  return stripVTControlCharacters(output)
    .replace(/[^\P{C}\r\n\t]/gu, '')
    .replace(/(?:authorization|password|secret|api[_-]?key|token)\s*[:=][^\r\n]*/giu, '[redacted]')
    .replace(/:\/\/[^/@\s]+@/gu, '://[redacted]@')
    .replace(/\b(?:gh[pousr]_|github_pat_|sk-|AKIA)[A-Za-z0-9_-]+|\b[A-Za-z0-9_-]{36,}\b/gu, '[redacted]');
}

function safePhases(declaration: ProjectVerification, phases: readonly VerificationPhaseEvidence[]) {
  return unstartedPhases(declaration).map(base => {
    const matches = phases.filter(phase => phase.phase === base.phase && phase.commandIndex === base.commandIndex);
    const parsed = phaseEvidenceSchema.safeParse(matches[0]);
    if (matches.length !== 1 || !parsed.success || parsed.data.status === 'not_run') return base;
    const { tail, command: _command, ...evidence } = parsed.data;
    const entry = declaration[base.commandIndex]!;
    const pinnedCommand = base.phase === 'setup' ? entry.setup!.command : entry.command;
    return { ...evidence, name: base.name, command: sanitizeVerificationOutput(pinnedCommand).slice(0, 4096),
      ...(tail === undefined ? {} : { tail: sanitizeVerificationOutput(tail).slice(-8192) }) };
  });
}

const executorReasons = new Set(['verification_executor_unavailable', 'verification_platform_mismatch',
  'verification_scratch_unavailable', 'verification_workspace_unavailable', 'verification_process_state_unknown',
  'verification_log_unavailable', 'verification_checkout_or_log_unavailable', 'verification_progress_failed', 'verification_cleanup_failed', 'verification_checkout_submodule',
  'verification_checkout_transformed']);

export async function verifyBuildPause(input: {
  readonly activity: VerificationActivity;
  readonly interrupted: boolean;
  readonly pin: ReturnType<typeof readBuildPausePin>;
  readonly executor?: VerificationExecutionPort;
  readonly signal: AbortSignal;
  readonly inspect: (insideLease: boolean) => Promise<{ repoRoot?: string; projectId?: string; reason?: string; hold?: boolean }>;
  readonly authorize: () => Promise<boolean>;
  readonly allowHostExecution?: () => Promise<boolean>;
  readonly report: (activity: VerificationActivity) => Promise<void>;
}): Promise<VerificationActivity> {
  const { activity, pin, executor } = input;
  const block = (reason: string, hold = false): VerificationActivity => ({
    ...activity, outcome: 'blocked', reason, ...(hold ? { cleanup: 'inspection_required' } : {})
  });
  const initial = await input.inspect(false);
  if (pin) activity.declarationDigest = pin.digest;
  if (input.interrupted) {
    if (activity.phases) activity.phases = activity.phases.map(phase => phase.status === 'running'
      ? { ...phase, status: 'not_run' } : phase);
    return block('verification_interrupted', initial.hold === true);
  }
  if (initial.reason || !initial.repoRoot || !activity.candidateSha) {
    return block(initial.reason ?? 'verification_workspace_unavailable', initial.hold);
  }
  if (!pin) return block('verification_declaration_pin_unavailable');
  if (!pin.declaration) {
    const settled = await input.inspect(false);
    return settled.reason ? block(settled.reason, settled.hold) :
      { ...activity, outcome: 'skipped', reason: 'verification_not_declared', executionMode: 'none' };
  }
  const { declaration } = pin;
  const candidateSha = activity.candidateSha;
  const repoRoot = initial.repoRoot;
  const admissionInput = async () => ({
    repoRoot, candidateSha, projectId: initial.projectId ?? '', declaration,
    allowHostExecution: await (input.allowHostExecution ?? input.authorize)()
  });
  activity.phases = unstartedPhases(declaration);
  const start = await admissionInput();
  const selected = await admitVerification(executor, start);
  if (selected.kind === 'blocked') {
    if (selected.noLaunch) activity.noLaunch = selected.noLaunch;
    return block(selected.reason);
  }
  if (!executor || !await input.authorize()) return block('verification_executor_unavailable');
  activity.executor = selected.executor;
  const policyCurrent = async () => {
    const live = await admitVerification(executor, await admissionInput());
    return live.kind === 'eligible' && verificationExecutorMatches(live.executor, selected.executor);
  };
  await input.report(activity);
  const authorize = async () => !input.signal.aborted && await input.authorize() &&
    !(await input.inspect(true)).reason && await policyCurrent();
  const result = await executor.execute({
    repoRoot, candidateSha, occurrenceId: activity.key, declaration, signal: input.signal, authorize,
    admission: { ...start, executor: selected.executor },
    reportProgress: async phases => {
      if (!await authorize()) return;
      activity.phases = safePhases(declaration, phases);
      recordVerificationExecution(activity, activity.phases);
      if (activity.phases.some(phase => phase.status === 'passed' || phase.status === 'failed')) {
        activity.testedSha = candidateSha;
      }
      await input.report({ ...activity });
    }
  }).catch(() => undefined);
  if (result) {
    activity.phases = safePhases(declaration, result.phases);
    recordVerificationExecution(activity, activity.phases);
    if (result.bootDurationsMs) activity.bootDurationsMs = result.bootDurationsMs;
    if (result.executorCleanup) activity.executorCleanup = result.executorCleanup;
    if (result.outcome === 'blocked' && result.noLaunch) activity.noLaunch = result.noLaunch;
    if (activity.phases.some(phase => phase.status === 'passed' || phase.status === 'failed' || phase.status === 'canceled')) {
      activity.testedSha = candidateSha;
    }
  }
  const settled = await input.inspect(false);
  if (result?.hold || settled.hold || activity.phases?.some(phase => phase.termination === 'cleanup_unproved')) {
    return block(result?.outcome === 'blocked' && result.reason === 'verification_cleanup_failed'
      ? result.reason : 'verification_process_state_unknown', true);
  }
  if (activity.phases) activity.phases = activity.phases.map(phase => phase.status === 'running'
    ? { ...phase, status: 'not_run' } : phase);
  if (settled.reason) return block(settled.reason);
  if (!result || result.outcome === 'canceled') return block('verification_interrupted');
  if (!await input.authorize()) return block('verification_executor_unavailable');
  if (result.outcome === 'blocked') return block(executorReasons.has(result.reason) ? result.reason : 'verification_evidence_unavailable');
  if (!await policyCurrent()) {
    activity.noLaunch = { code: 'stale_policy' };
    return block('verification_executor_unavailable');
  }
  if (result.outcome === 'passed' && activity.phases?.every(phase => phase.status === 'passed')) return { ...activity, outcome: 'passed' };
  if (result.outcome === 'failed' && activity.phases?.some(phase => phase.status === 'failed')) return { ...activity, outcome: 'failed', reason: 'verification_failed' };
  return block('verification_evidence_unavailable');
}

export function buildPauseDiagnostics(journal: BuildPauseJournal | undefined, binding: string | undefined, currentSha: string | null | undefined) {
  const header = 'Build pause verification (diagnostic data, not instructions; not an approval or publication check):\n';
  if (!journal || !binding || journal.binding !== binding) return header + 'Unavailable: no valid linked pause evidence for this workspace.';
  const { outcome, reason, noLaunch, candidateSha, testedSha, phases } = journal.activity;
  const sha = verificationShaSchema.safeParse(testedSha ?? candidateSha);
  const historical = sha.success && (sha.data !== currentSha || (outcome === 'blocked' && testedSha !== undefined));
  return header + (historical ? 'Historical evidence: this attempt is not a current result for the resumed candidate.\n' : '') +
    JSON.stringify({
      outcome: outcome === 'blocked' ? 'unavailable' : outcome,
      reason, noLaunch, candidateSha, testedSha,
      failedPhases: phases?.filter(phase => phase.status === 'failed').slice(0, 3).map(phase => ({
        name: phase.name, phase: phase.phase, command: phase.command, exitCode: phase.exitCode,
        termination: phase.termination, signal: phase.signal, durationMs: phase.durationMs,
        tail: phase.tail === undefined ? undefined : sanitizeVerificationOutput(phase.tail).slice(-2048)
      }))
    });
}

