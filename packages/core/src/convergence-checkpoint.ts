import { verificationCheckpoint, verificationReference, verificationSatisfied } from './run-verification.js';
import { convergenceCheckpointSchema, type ConvergenceCheckpoint, type JsonValue, type Run, type RunStep } from '@autocatalyst/api-contract';
import type { RunStepRepository } from './domain-repositories.js';

export type ConvergenceEscalationPauseCheckpoint = {
  readonly pause: {
    readonly kind: 'convergence_escalation';
    readonly producingStep: 'implementation.build';
    /** Older pause markers can lack a question. */
    readonly question?: string;
    readonly humanGuidance?: string;
    readonly buildPauseVerificationStepId?: string;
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

export const implementationRevisionMarker = { kind: 'implementation_review_revision' } as const;

/** Walk only linked build occurrences. Crossing a human revision changes IDs from
 * ordinary resume settlement authority to candidates requiring new review evidence. */
export function collectBuildReviewerHistory(
  build: RunStep,
  history: readonly RunStep[],
  finalHumanGuideGateRevisions?: ReadonlyMap<string, number>
) {
  const resumed = new Set<string>();
  const revisionFindings = new Map<string, ConvergenceCheckpoint['rounds'][number]['findings'][number]>();
  let settlementCheckpoint: ConvergenceCheckpoint | undefined;
  if (build.step !== 'implementation.build') return { resumed, revisionFindings, settlementCheckpoint };
  const byIndex = new Map(history.filter(step => step.runId === build.runId).map(step => [step.occurrence.index, step]));
  const readBuild = (step: RunStep) => {
    const cp = convergenceCheckpointSchema.safeParse(step.checkpointResult);
    return cp.success && cp.data.step === 'implementation.build' ? cp.data : undefined;
  };
  const ownCheckpoint = readBuild(build);
  if (ownCheckpoint?.revisionSettlement) settlementCheckpoint = ownCheckpoint;
  let child = build;
  let crossedRevision = false;
  while (true) {
    let entry = child;
    const preBuild = byIndex.get(child.occurrence.index - 1);
    const integration = verificationCheckpoint(preBuild);
    if (preBuild?.step === 'implementation.integrate_before_build' && integration &&
        (integration.activity.outcome === 'integrated' || integration.activity.reason === 'verification_no_workspace_backend') &&
        !integration.recovery && preBuild.endedAt === child.startedAt) entry = preBuild;
    const link = byIndex.get(entry.occurrence.index - 1);
    let source = byIndex.get(entry.occurrence.index - 2);
    if (!link || !source || source.endedAt !== link.startedAt) break;
    if (link.step === 'implementation.human_review') {
      if (link.endedAt !== entry.startedAt || source.step !== 'implementation.testing_guide') break;
      const guide = source.checkpointResult as { kind?: unknown; revision?: unknown } | null;
      if (guide?.kind !== 'testing_guide') break;
      const marker = link.checkpointResult as { kind?: unknown } | null;
      // Older replies finalized a guide pass atomically with the gate decision,
      // before the revision marker existed. An operator jump can have the same
      // step names and timestamps, but does not finalize a pass for that gate.
      const unmarked = marker === null || (verificationReference(link) && Object.keys(marker ?? {}).length === 1);
      const legacyRevision = unmarked && typeof guide.revision === 'number' &&
        finalHumanGuideGateRevisions?.get(link.id) === guide.revision;
      if (marker?.kind !== implementationRevisionMarker.kind && !legacyRevision) break;
      let producer = byIndex.get(source.occurrence.index - 1);
      // Recovering a failed testing guide keeps the build it was generated for.
      while (producer?.step === 'failed') {
        const failedGuide = byIndex.get(producer.occurrence.index - 1);
        if (failedGuide?.step !== 'implementation.testing_guide' || failedGuide.endedAt !== producer.startedAt) break;
        source = failedGuide;
        producer = byIndex.get(source.occurrence.index - 1);
      }
      if (producer?.step === 'implementation.verify' && producer.endedAt === source.startedAt &&
          verificationSatisfied(verificationCheckpoint(producer)?.activity)) {
        const integrated = byIndex.get(producer.occurrence.index - 1);
        const target = verificationCheckpoint(integrated)?.activity;
        if (integrated?.step !== 'implementation.integrate' || integrated.endedAt !== producer.startedAt ||
            (target?.outcome !== 'integrated' && target?.reason !== 'verification_no_workspace_backend')) break;
        source = integrated;
        producer = byIndex.get(source.occurrence.index - 1);
        // A legacy/recovered guide may have been superseded to put integration
        // and verification in front of it. Follow only the host marker.
        if (producer?.step === 'implementation.testing_guide' && producer.endedAt === source.startedAt &&
            (producer.checkpointResult as { kind?: string } | null)?.kind === 'testing_guide_verification_required') {
          source = producer;
          producer = byIndex.get(source.occurrence.index - 1);
        }
      }
      if (producer?.step !== 'implementation.build' || producer.endedAt !== source.startedAt ||
          readBuild(producer)?.outcome !== 'converged') break;
      source = producer;
      crossedRevision = true;
    } else if (source.step !== 'implementation.build') {
      break;
    } else if (link.step === 'implementation.awaiting_input') {
      const answer = asCheckpoint(link.checkpointResult);
      const pauseMarker = link.checkpointResult as { abandonedBySetStep?: unknown } | null;
      const checkpoint = readBuild(source);
      if (link.endedAt !== child.startedAt || typeof answer?.pause.humanGuidance !== 'string' ||
          pauseMarker?.abandonedBySetStep === true ||
          (checkpoint?.outcome !== 'max_rounds' && checkpoint?.outcome !== 'oscillation' &&
            !(checkpoint?.outcome === 'needs_input' && answer.pause.buildPauseVerificationStepId === source.id))) break;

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
    const checkpoint = readBuild(source);
    if (child.id === build.id && link.step === 'failed' && !settlementCheckpoint && checkpoint?.revisionSettlement) {
      settlementCheckpoint = checkpoint;
    }
    for (const round of checkpoint?.rounds ?? []) {
      for (const finding of round.findings) {
        if (finding.source !== 'reviewer') continue;
        if (crossedRevision) revisionFindings.set(finding.feedbackId, finding);
        else resumed.add(finding.feedbackId);
      }
    }
    child = source;
  }
  return { resumed, revisionFindings, settlementCheckpoint };
}

/** Read reviewer IDs from earlier occurrences of this build's guidance and recovery chain. */
export function collectResumedReviewerFeedbackIds(build: RunStep, history: readonly RunStep[]): readonly string[] {
  return [...collectBuildReviewerHistory(build, history).resumed];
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
