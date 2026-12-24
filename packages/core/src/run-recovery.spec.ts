import { describe, expect, it } from 'vitest';
import type { RunStep } from '@autocatalyst/api-contract';

import {
  findStoppedStep,
  phaseFirstStep,
  resolveRecoveryPlan,
  RecoveryPlanError
} from './run-recovery.js';
import { repairHandoff } from './run-verification.js';

const ts = '2026-10-28T00:00:00.000Z';

function step(stepId: string, overrides?: Partial<RunStep>): RunStep {
  return {
    id: `step_${stepId}_${overrides?.occurrence?.index ?? 0}`,
    runId: 'run_1',
    phase: null,
    step: stepId,
    role: 'none',
    startedAt: ts,
    endedAt: ts,
    durationMs: 0,
    occurrence: { index: 0, attempt: 1 },
    checkpointResult: null,
    ...overrides
  };
}

describe('phaseFirstStep', () => {
  it('maps each phase to its entry step', () => {
    expect(phaseFirstStep('spec')).toBe('spec.author');
    expect(phaseFirstStep('implementation')).toBe('implementation.plan');
    expect(phaseFirstStep('docs')).toBe('docs.update');
    expect(phaseFirstStep('pr')).toBe('pr.integrate');
    expect(phaseFirstStep(null)).toBeNull();
  });
});

describe('findStoppedStep', () => {
  it('returns the latest non-terminal step before the failed row', () => {
    const steps = [
      step('intake', { occurrence: { index: 0, attempt: 1 } }),
      step('implementation.build', { occurrence: { index: 1, attempt: 1 } }),
      step('failed', { occurrence: { index: 2, attempt: 1 }, endedAt: null })
    ];
    expect(findStoppedStep(steps)?.step).toBe('implementation.build');
  });

  it('ignores the terminal failed row and repeated prior failures', () => {
    const steps = [
      step('spec.author', { occurrence: { index: 0, attempt: 1 } }),
      step('implementation.build', { occurrence: { index: 1, attempt: 1 } }),
      step('implementation.build', { occurrence: { index: 2, attempt: 2 } }),
      step('failed', { occurrence: { index: 3, attempt: 1 } })
    ];
    const stopped = findStoppedStep(steps);
    expect(stopped?.step).toBe('implementation.build');
    expect(stopped?.occurrence.attempt).toBe(2);
  });

  it('returns null when only terminal rows exist', () => {
    expect(findStoppedStep([step('failed')])).toBeNull();
    expect(findStoppedStep([])).toBeNull();
  });
});

describe('resolveRecoveryPlan', () => {
  it('omitted mode starts spec failures over at spec.author on the default branch', () => {
    const plan = resolveRecoveryPlan({ stoppedStep: step('spec.author'), hasCommittedCheckpoints: true });
    expect(plan).toEqual({ mode: 'start_over', reDispatchStep: 'spec.author', baseKind: 'current_default_branch', existingWorkspaceBehavior: 'replace' });
  });

  it('omitted mode resumes implementation failures with committed checkpoints at the failed step', () => {
    const plan = resolveRecoveryPlan({ stoppedStep: step('implementation.build'), hasCommittedCheckpoints: true });
    expect(plan).toEqual({ mode: 'resume', reDispatchStep: 'implementation.build', baseKind: 'run_branch', existingWorkspaceBehavior: 'keep' });
  });

  it('omitted mode resumes docs and pr failures with committed checkpoints', () => {
    expect(resolveRecoveryPlan({ stoppedStep: step('docs.update'), hasCommittedCheckpoints: true }).mode).toBe('resume');
    expect(resolveRecoveryPlan({ stoppedStep: step('pr.finalize'), hasCommittedCheckpoints: true }).mode).toBe('resume');
  });

  it('omitted mode starts pre-commit implementation failures over at the first phase step', () => {
    const plan = resolveRecoveryPlan({ stoppedStep: step('implementation.build'), hasCommittedCheckpoints: false });
    expect(plan).toEqual({ mode: 'start_over', reDispatchStep: 'implementation.plan', baseKind: 'current_default_branch', existingWorkspaceBehavior: 'replace' });
  });

  it('explicit resume uses the failed step and run branch for any phase', () => {
    const plan = resolveRecoveryPlan({ stoppedStep: step('spec.author'), explicitMode: 'resume', hasCommittedCheckpoints: false });
    expect(plan).toEqual({ mode: 'resume', reDispatchStep: 'spec.author', baseKind: 'run_branch', existingWorkspaceBehavior: 'keep' });
  });

  it('explicit start_over uses spec.author for spec and the first phase step otherwise', () => {
    expect(resolveRecoveryPlan({ stoppedStep: step('spec.author'), explicitMode: 'start_over', hasCommittedCheckpoints: true }).reDispatchStep).toBe('spec.author');
    expect(resolveRecoveryPlan({ stoppedStep: step('implementation.build'), explicitMode: 'start_over', hasCommittedCheckpoints: true }).reDispatchStep).toBe('implementation.plan');
    expect(resolveRecoveryPlan({ stoppedStep: step('docs.update'), explicitMode: 'start_over', hasCommittedCheckpoints: true }).reDispatchStep).toBe('docs.update');
  });

  it('throws for a stopped step with no recoverable phase', () => {
    expect(() => resolveRecoveryPlan({ stoppedStep: step('question.answer'), hasCommittedCheckpoints: false })).toThrow(RecoveryPlanError);
  });
});

describe('verification handoff recovery', () => {
  it.each([['implementation.verify', 'after_build', 'implementation.integrate', 'implementation.plan'],
    ['pr.verify', 'pr_finalization', 'pr.integrate', 'pr.integrate']] as const)(
    'resumes %s through build unless the operator requests start_over', (slot, placement, returnSlot, startOver) => {
      const stopped = step(slot);
      const sha = 'a'.repeat(40);
      const binding = { repository: 'fixtures/repo', base: 'main', branch: 'feature/run',
        sourceSha: sha, targetSha: sha, candidateSha: sha };
      const failedPhase = { name: 'check', commandIndex: 0, phase: 'check', status: 'failed',
        logKey: 'a1234567-aaaa-4aaa-aaaa-a123456789ab' };
      const input = { hasCommittedCheckpoints: false, stoppedStep: { ...stopped, checkpointResult: {
        kind: 'verification_slot', activity: { kind: 'project_verification', key: stopped.id, timestamp: ts, placement, outcome: 'failed', testedSha: sha, phases: [failedPhase], ...binding },
        repairHandoff: { runId: stopped.runId, occurrenceId: stopped.id, placement, trigger: 'verification_failed',
          failedPhase,
          returnSlot, ...binding }
      } } };
      expect(resolveRecoveryPlan(input)).toMatchObject({ mode: 'resume', reDispatchStep: 'implementation.integrate_before_build', baseKind: 'run_branch' });
      expect(resolveRecoveryPlan({ ...input, explicitMode: 'resume' })).toEqual(resolveRecoveryPlan(input));
      expect(resolveRecoveryPlan({ ...input, explicitMode: 'start_over' })).toMatchObject({ mode: 'start_over', reDispatchStep: startOver,
        baseKind: 'current_default_branch' });
      // An older writer may have emitted a handoff for a phase whose worker
      // lingered. Even a handoff missing that termination cannot hide the recorded stop.
      expect(repairHandoff(input.stoppedStep)).toBeDefined();
      const checkpoint = input.stoppedStep.checkpointResult;
      const uncertain = { ...failedPhase, termination: 'cleanup_unproved' };
      for (const primary of [failedPhase, uncertain]) {
        expect(repairHandoff({ ...stopped, checkpointResult: { ...checkpoint,
          activity: { ...checkpoint.activity, phases: [uncertain] },
          repairHandoff: { ...checkpoint.repairHandoff, failedPhase: primary }
        } })).toBeUndefined();
      }
    }
  );

  it('keeps a technical block at the same branch-preserving placement', () => {
    expect(resolveRecoveryPlan({ stoppedStep: step('implementation.integrate_before_build'), hasCommittedCheckpoints: false }))
      .toMatchObject({ mode: 'resume', reDispatchStep: 'implementation.integrate_before_build', baseKind: 'run_branch' });
  });
});

describe('publication-specific Resume', () => {
  it.each([
    ['pr.finalize', 'pr_integration_conflict'],
    ['pr.open', 'pr_publication_refresh_exhausted'],
    ['pr.finalize', 'pr_target_verification_failed'],
    ['pr.open', 'pr_target_verification_failed']
  ])('keeps the branch and starts fresh finalization for %s / %s in both Resume forms', (stopped, code) => {
    const input = {
      stoppedStep: step(stopped, { checkpointResult: { kind: 'publication_stop', code } }),
      failureReason: code, hasCommittedCheckpoints: false
    };
    const expected = { mode: 'resume', reDispatchStep: 'pr.integrate', baseKind: 'run_branch', existingWorkspaceBehavior: 'keep' };
    expect(resolveRecoveryPlan(input)).toEqual(expected);
    expect(resolveRecoveryPlan({ ...input, explicitMode: 'resume' })).toEqual(expected);
    expect(resolveRecoveryPlan({ ...input, explicitMode: 'start_over' })).toMatchObject({ baseKind: 'current_default_branch' });
  });

  it('returns to guarded PR open to reconcile an already recorded push', () => {
    const code = 'pr_target_verification_failed';
    const input = { stoppedStep: step('pr.open', { checkpointResult: { kind: 'publication_stop', code } }),
      failureReason: code, hasCommittedCheckpoints: true, reconcilePublicationPush: true };
    expect(resolveRecoveryPlan(input)).toMatchObject({
      mode: 'resume', reDispatchStep: 'pr.open', existingWorkspaceBehavior: 'keep'
    });
    expect(resolveRecoveryPlan({ ...input, explicitMode: 'start_over' }).reDispatchStep).toBe('pr.integrate');
  });

  it('retains unrelated create recovery and rejects unmatched host markers', () => {
    const input = {
      stoppedStep: step('pr.open', { checkpointResult: { kind: 'publication_stop', code: 'pr_integration_conflict' } }),
      failureReason: 'pr_integration_conflict', hasCommittedCheckpoints: true
    };
    expect(resolveRecoveryPlan(input).reDispatchStep).toBe('pr.open');
    expect(resolveRecoveryPlan({ ...input, explicitMode: 'resume' }).reDispatchStep).toBe('pr.open');
    expect(resolveRecoveryPlan({ ...input, failureReason: 'runner_failed_before_terminal_result' }).reDispatchStep).toBe('pr.open');
  });
});
