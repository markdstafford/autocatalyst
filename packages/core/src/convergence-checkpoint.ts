import { convergenceCheckpointSchema, type ConvergenceCheckpoint, type JsonValue, type Run, type RunStep } from '@autocatalyst/api-contract';
import type { RunStepRepository } from './domain-repositories.js';

export type ConvergenceEscalationPauseCheckpoint = {
  readonly pause: {
    readonly kind: 'convergence_escalation';
    readonly producingStep: 'implementation.build';
    /** Older pause markers can lack a question. */
    readonly question?: string;
    readonly humanGuidance?: string;
  };
};

export function buildConvergenceEscalationPause(
  checkpoint: ConvergenceCheckpoint
): ConvergenceEscalationPauseCheckpoint | null {
  if (checkpoint.outcome !== 'oscillation' && checkpoint.outcome !== 'max_rounds') return null;

  const openFeedback = checkpoint.openFeedbackIds.length > 0
    ? `Open feedback: ${checkpoint.openFeedbackIds.join(', ')}.`
    : 'No open feedback items.';
  return {
    pause: {
      kind: 'convergence_escalation',
      producingStep: 'implementation.build',
      question: `Convergence escalated: ${checkpoint.outcome}. ${openFeedback} What guidance should the implementer follow?`
    }
  };
}

export type ConvergenceCheckpointErrorCode = 'invalid_pause' | 'changed_step' | 'persistence_failed';

export class ConvergenceCheckpointError extends Error {
  readonly code: ConvergenceCheckpointErrorCode;
  constructor(code: ConvergenceCheckpointErrorCode, message: string) {
    super(message);
    this.name = 'ConvergenceCheckpointError';
    this.code = code;
  }
}

function asCheckpoint(value: JsonValue | null): ConvergenceEscalationPauseCheckpoint | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const obj = value as Record<string, unknown>;
  const pause = obj['pause'];
  if (pause === null || typeof pause !== 'object' || Array.isArray(pause)) return null;
  const pauseObj = pause as Record<string, unknown>;
  if (pauseObj['kind'] !== 'convergence_escalation') return null;
  if (pauseObj['producingStep'] !== 'implementation.build') return null;
  return value as unknown as ConvergenceEscalationPauseCheckpoint;
}

/** Read reviewer IDs from earlier occurrences of this build's guidance and recovery chain. */
export function collectResumedReviewerFeedbackIds(build: RunStep, history: readonly RunStep[]): readonly string[] {
  if (build.step !== 'implementation.build') return [];
  const byIndex = new Map(history.filter(step => step.runId === build.runId).map(step => [step.occurrence.index, step]));
  const ids = new Set<string>();
  let child = build;
  while (true) {
    const link = byIndex.get(child.occurrence.index - 1);
    const source = byIndex.get(child.occurrence.index - 2);
    if (!link || source?.step !== 'implementation.build' || source.endedAt !== link.startedAt) break;
    const checkpoint = convergenceCheckpointSchema.safeParse(source.checkpointResult);
    if (link.step === 'implementation.awaiting_input') {
      const answer = asCheckpoint(link.checkpointResult);
      const pauseMarker = link.checkpointResult as { abandonedBySetStep?: unknown } | null;
      if (link.endedAt !== child.startedAt || typeof answer?.pause.humanGuidance !== 'string' ||
          pauseMarker?.abandonedBySetStep === true || !checkpoint.success || checkpoint.data.step !== source.step ||
          (checkpoint.data.outcome !== 'max_rounds' && checkpoint.data.outcome !== 'oscillation')) break;

      // Round snapshots replace the initial resume marker. The answered pause and
      // exact adjacent transitions remain as durable evidence of the link.
      const marker = child.checkpointResult as { resumedFromAwaitingInputStepId?: unknown } | null;
      if (marker?.resumedFromAwaitingInputStepId !== undefined) {
        if (marker.resumedFromAwaitingInputStepId !== link.id) break;
      } else {
        const snapshot = convergenceCheckpointSchema.safeParse(child.checkpointResult);
        if (!snapshot.success || snapshot.data.step !== child.step) break;
      }
    } else if (link.step !== 'failed') {
      break;
    }
    // Only recovery leaves a terminal failure; direct re-dispatch to build is
    // resume, not start-over (which enters implementation.plan).
    if (checkpoint.success && checkpoint.data.step === source.step) {
      for (const round of checkpoint.data.rounds) {
        for (const finding of round.findings) {
          if (finding.source === 'reviewer') ids.add(finding.feedbackId);
        }
      }
    }
    child = source;
  }
  return [...ids];
}

export async function getConvergenceEscalationPause(
  input: { readonly run: Run; readonly expectedStepId: 'implementation.awaiting_input' },
  deps: { readonly runSteps: RunStepRepository }
): Promise<{ readonly runStep: RunStep; readonly checkpoint: ConvergenceEscalationPauseCheckpoint }> {
  if (input.run.currentStep !== input.expectedStepId) {
    throw new ConvergenceCheckpointError('changed_step', 'Run is no longer at implementation.awaiting_input.');
  }
  const steps = await deps.runSteps.listByRun(input.run.id);
  const runStep =
    [...steps].reverse().find(step => step.step === input.expectedStepId && step.endedAt === null) ??
    [...steps].reverse().find(step => step.step === input.expectedStepId);
  if (runStep === undefined) {
    throw new ConvergenceCheckpointError('changed_step', 'Current awaiting-input run step was not found.');
  }
  const checkpoint = asCheckpoint(runStep.checkpointResult);
  if (checkpoint === null) {
    throw new ConvergenceCheckpointError('invalid_pause', 'Awaiting-input pause is not a supported convergence escalation.');
  }
  return { runStep, checkpoint };
}

export async function recordConvergenceEscalationGuidance(
  input: { readonly run: Run; readonly runStep: RunStep; readonly guidance: string },
  deps: { readonly runSteps: RunStepRepository }
): Promise<RunStep> {
  if (input.run.currentStep !== 'implementation.awaiting_input' || input.runStep.step !== 'implementation.awaiting_input') {
    throw new ConvergenceCheckpointError('changed_step', 'Run step changed before guidance could be recorded.');
  }
  const existing = asCheckpoint(input.runStep.checkpointResult);
  if (existing === null) {
    throw new ConvergenceCheckpointError('invalid_pause', 'Awaiting-input pause is not a supported convergence escalation.');
  }
  return deps.runSteps.updateCheckpoint({
    runStepId: input.runStep.id,
    runId: input.run.id,
    tenant: input.run.tenant,
    checkpointResult: { pause: { ...existing.pause, humanGuidance: input.guidance } }
  });
}
