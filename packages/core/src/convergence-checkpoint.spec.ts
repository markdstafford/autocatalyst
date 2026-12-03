import { describe, expect, it, vi } from 'vitest';
import type { Run, RunStep } from '@autocatalyst/api-contract';
import type { RunStepRepository, UpdateRunStepCheckpointInput } from './domain-repositories.js';
import {
  collectBuildReviewerHistory,
  collectResumedReviewerFeedbackIds,
  getConvergenceEscalationPause,
  recordConvergenceEscalationGuidance,
  implementationRevisionMarker
} from './convergence-checkpoint.js';

const timestamp = '2026-01-01T00:00:00.000Z';

function makeRun(overrides: Partial<Run> = {}): Run {
  return {
    id: 'run_1',
    topicId: 'topic_1',
    owner: { id: 'user_1', kind: 'human', tenantId: 'tenant_1', displayName: 'Ada' },
    tenant: 'tenant_1',
    workKind: 'feature',
    currentStep: 'implementation.awaiting_input',
    terminal: false,
    createdAt: timestamp,
    updatedAt: timestamp,
    ...overrides
  };
}

function makeRunStep(overrides: Partial<RunStep> = {}): RunStep {
  return {
    id: 'step_1',
    runId: 'run_1',
    phase: 'implementation',
    step: 'implementation.awaiting_input',
    role: 'none',
    startedAt: timestamp,
    endedAt: null,
    durationMs: null,
    occurrence: { index: 0, attempt: 1 },
    checkpointResult: {
      pause: {
        kind: 'convergence_escalation',
        producingStep: 'implementation.build'
      }
    },
    ...overrides
  };
}

function makeRunStepDeps(steps: readonly RunStep[] = []): { runSteps: RunStepRepository; captured: UpdateRunStepCheckpointInput[] } {
  const captured: UpdateRunStepCheckpointInput[] = [];
  const stepStore = [...steps];
  const runSteps: RunStepRepository = {
    create: vi.fn(),
    findById: vi.fn().mockResolvedValue(null),
    listByRun: vi.fn().mockResolvedValue(stepStore),
    updateCheckpoint: vi.fn(async (input: UpdateRunStepCheckpointInput) => {
      captured.push(input);
      const existing = stepStore.find(s => s.id === input.runStepId);
      return {
        ...(existing ?? makeRunStep()),
        checkpointResult: input.checkpointResult
      };
    })
  };
  return { runSteps, captured };
}

describe('convergence checkpoint helpers', () => {
  describe('collectResumedReviewerFeedbackIds', () => {
    const makeChain = () => {
      const finding = (id: string) => ({
        feedbackId: id, title: id, body: 'Finding.', severity: 'blocker', blocking: true, signature: id
      });
      const build = makeRunStep({
        id: 'source', step: 'implementation.build', endedAt: timestamp,
        checkpointResult: {
          kind: 'convergence_review', step: 'implementation.build', outcome: 'max_rounds',
          routing: { distinct: true }, lastPositions: {}, maxRounds: 2, openFeedbackIds: ['latest'],
          rounds: [
            {
              round: 1, outcome: 'continue', changedFileCount: 0, dispositions: [],
              findings: [
                { ...finding('earlier'), source: 'reviewer' },
                { ...finding('system'), source: 'build_drift' },
                finding('human')
              ]
            },
            {
              round: 2, outcome: 'max_rounds', changedFileCount: 0, dispositions: [],
              findings: [
                { ...finding('latest'), source: 'reviewer' },
                { ...finding('earlier'), source: 'reviewer' }
              ]
            }
          ]
        }
      });
      const pause = makeRunStep({
        id: 'pause', endedAt: timestamp, occurrence: { index: 1, attempt: 1 },
        checkpointResult: { pause: { kind: 'convergence_escalation', producingStep: 'implementation.build', humanGuidance: 'Try again.' } }
      });
      const resumed = makeRunStep({
        id: 'resumed', step: 'implementation.build', occurrence: { index: 2, attempt: 2 },
        checkpointResult: { resumedFromAwaitingInputStepId: pause.id }
      });
      return { build, pause, resumed };
    };

    it('uses all rounds, even after the initial resume marker has been replaced by a snapshot', () => {
      const { build, pause, resumed } = makeChain();
      const unordered = [pause, resumed, build];
      expect(collectResumedReviewerFeedbackIds(resumed, unordered)).toEqual(['earlier', 'latest']);
      expect(collectResumedReviewerFeedbackIds({ ...resumed, checkpointResult: build.checkpointResult }, unordered))
        .toEqual(['earlier', 'latest']);
    });

    it('follows recovery back to an answered pause even when the failed build never wrote a round snapshot', () => {
      const { build, pause, resumed } = makeChain();
      const failed = makeRunStep({
        id: 'failed', phase: null, step: 'failed', occurrence: { index: 3, attempt: 1 }, checkpointResult: null
      });
      const recovered = makeRunStep({
        id: 'recovered', step: 'implementation.build', occurrence: { index: 4, attempt: 3 }, checkpointResult: null
      });
      const history = [build, pause, { ...resumed, endedAt: failed.startedAt }, failed, recovered];
      expect(collectResumedReviewerFeedbackIds(recovered, history)).toEqual(['earlier', 'latest']);
      expect(collectResumedReviewerFeedbackIds({ ...recovered, occurrence: { index: 5, attempt: 3 } }, [
        ...history.slice(0, -1),
        { ...recovered, step: 'implementation.plan', endedAt: timestamp }
      ])).toEqual([]);
    });

    it('stops at abandoned, unrelated, or invalid occurrences', () => {
      const { build, pause, resumed } = makeChain();
      const marker = pause.checkpointResult as { pause: { humanGuidance: string } };
      expect(collectResumedReviewerFeedbackIds(resumed, [build, {
        ...pause, checkpointResult: { ...marker, abandonedBySetStep: true }
      }])).toEqual([]);
      expect(collectResumedReviewerFeedbackIds(resumed, [build, { ...pause, runId: 'other' }])).toEqual([]);
      expect(collectResumedReviewerFeedbackIds(resumed, [build, { ...pause, endedAt: null }])).toEqual([]);
      expect(collectResumedReviewerFeedbackIds(resumed, [{ ...build, checkpointResult: null }, pause])).toEqual([]);
      expect(collectResumedReviewerFeedbackIds({
        ...resumed, checkpointResult: { resumedFromAwaitingInputStepId: 'earlier-pause' }
      }, [build, pause])).toEqual([]);
      expect(collectResumedReviewerFeedbackIds({
        ...resumed, occurrence: { index: 3, attempt: 2 }, checkpointResult: build.checkpointResult
      }, [build, pause])).toEqual([]);
    });

    it('carries revision candidates across marked gates and guidance, without granting resume authority', () => {
      const { build, pause, resumed } = makeChain();
      const converged = {
        ...(build.checkpointResult as object), outcome: 'converged',
        rounds: [], openFeedbackIds: []
      };
      const guide = makeRunStep({
        id: 'guide', step: 'implementation.testing_guide', occurrence: { index: 3, attempt: 1 },
        endedAt: timestamp, checkpointResult: { kind: 'testing_guide', revision: 1 }
      });
      const gate = makeRunStep({
        id: 'gate', step: 'implementation.human_review', occurrence: { index: 4, attempt: 1 },
        endedAt: timestamp, checkpointResult: implementationRevisionMarker
      });
      const revision = makeRunStep({
        id: 'revision', step: 'implementation.build', occurrence: { index: 5, attempt: 3 },
        endedAt: timestamp, checkpointResult: converged
      });
      const laterGuide = { ...guide, id: 'guide2', occurrence: { index: 6, attempt: 2 },
        checkpointResult: { kind: 'testing_guide', revision: 2 } };
      const laterGate = { ...gate, id: 'gate2', occurrence: { index: 7, attempt: 2 } };
      const laterRevision = { ...revision, id: 'revision2', occurrence: { index: 8, attempt: 4 }, endedAt: null };
      const history = [build, pause, { ...resumed, endedAt: timestamp, checkpointResult: converged }, guide, gate, revision, laterGuide, laterGate];
      expect([...collectBuildReviewerHistory(laterRevision, history).revisionFindings.keys()])
        .toEqual(['earlier', 'latest']);
      expect(collectResumedReviewerFeedbackIds(laterRevision, history)).toEqual([]);
      const legacyHistory = history.map(step => step.id === gate.id ? { ...step, checkpointResult: null } : step);
      const receipt = new Map([[gate.id, 1]]);
      const legacy = collectBuildReviewerHistory(laterRevision, legacyHistory, receipt);
      expect([...legacy.revisionFindings.keys()]).toEqual(['earlier', 'latest']);
      expect(legacy.resumed.size).toBe(0);
      // A set-step can look identical in step history but leaves no final pass.
      expect(collectBuildReviewerHistory(laterRevision, legacyHistory).revisionFindings.size).toBe(0);
      expect(collectBuildReviewerHistory(laterRevision, legacyHistory, new Map([[laterGate.id, 1]])).revisionFindings.size).toBe(0);
      expect(collectBuildReviewerHistory(laterRevision, legacyHistory, new Map([[gate.id, 2]])).revisionFindings.size).toBe(0);
      expect(collectBuildReviewerHistory(laterRevision, legacyHistory.map(step => step.id === gate.id
        ? { ...step, endedAt: '2026-01-01T00:01:00.000Z' } : step), receipt).revisionFindings.size).toBe(0);
      // A filtered-out CI repair outcome must break the history chain.
      expect(collectBuildReviewerHistory(laterRevision, history.filter(step => step.id !== revision.id)).revisionFindings.size).toBe(0);
    });
  });

  describe('getConvergenceEscalationPause', () => {
    it('loads a current convergence escalation pause', async () => {
      const step = makeRunStep();
      const run = makeRun();
      const { runSteps } = makeRunStepDeps([step]);

      const result = await getConvergenceEscalationPause(
        { run, expectedStepId: 'implementation.awaiting_input' },
        { runSteps }
      );

      expect(result.runStep).toBe(step);
      expect(result.checkpoint.pause.kind).toBe('convergence_escalation');
      expect(result.checkpoint.pause.producingStep).toBe('implementation.build');
    });

    it('finds the most recent open step when multiple exist', async () => {
      const endedStep = makeRunStep({ id: 'step_ended', endedAt: timestamp });
      const openStep = makeRunStep({ id: 'step_open', endedAt: null });
      const run = makeRun();
      const { runSteps } = makeRunStepDeps([endedStep, openStep]);

      const result = await getConvergenceEscalationPause(
        { run, expectedStepId: 'implementation.awaiting_input' },
        { runSteps }
      );

      expect(result.runStep.id).toBe('step_open');
    });

    it('falls back to any awaiting_input step when none is open', async () => {
      const step = makeRunStep({ id: 'step_ended', endedAt: timestamp });
      const run = makeRun();
      const { runSteps } = makeRunStepDeps([step]);

      const result = await getConvergenceEscalationPause(
        { run, expectedStepId: 'implementation.awaiting_input' },
        { runSteps }
      );

      expect(result.runStep.id).toBe('step_ended');
    });

    it('throws changed_step when run is no longer at implementation.awaiting_input', async () => {
      const run = makeRun({ currentStep: 'implementation.build' });
      const { runSteps } = makeRunStepDeps([makeRunStep()]);

      await expect(
        getConvergenceEscalationPause(
          { run, expectedStepId: 'implementation.awaiting_input' },
          { runSteps }
        )
      ).rejects.toMatchObject({ name: 'ConvergenceCheckpointError', code: 'changed_step' });
    });

    it('throws changed_step when no awaiting_input step is found', async () => {
      const run = makeRun();
      const { runSteps } = makeRunStepDeps([]); // no steps

      await expect(
        getConvergenceEscalationPause(
          { run, expectedStepId: 'implementation.awaiting_input' },
          { runSteps }
        )
      ).rejects.toMatchObject({ name: 'ConvergenceCheckpointError', code: 'changed_step' });
    });

    it('rejects non-convergence-escalation pauses as unsupported', async () => {
      const step = makeRunStep({
        checkpointResult: { pause: { kind: 'model_question', producingStep: 'implementation.build' } }
      });
      const run = makeRun();
      const { runSteps } = makeRunStepDeps([step]);

      await expect(
        getConvergenceEscalationPause(
          { run, expectedStepId: 'implementation.awaiting_input' },
          { runSteps }
        )
      ).rejects.toMatchObject({ name: 'ConvergenceCheckpointError', code: 'invalid_pause' });
    });

    it('rejects null checkpointResult as unsupported', async () => {
      const step = makeRunStep({ checkpointResult: null });
      const run = makeRun();
      const { runSteps } = makeRunStepDeps([step]);

      await expect(
        getConvergenceEscalationPause(
          { run, expectedStepId: 'implementation.awaiting_input' },
          { runSteps }
        )
      ).rejects.toMatchObject({ name: 'ConvergenceCheckpointError', code: 'invalid_pause' });
    });
  });

  describe('recordConvergenceEscalationGuidance', () => {
    it('records human guidance on the awaiting_input step checkpoint', async () => {
      const step = makeRunStep();
      const run = makeRun();
      const { runSteps, captured } = makeRunStepDeps([step]);

      await recordConvergenceEscalationGuidance(
        { run, runStep: step, guidance: 'Prefer public API; do not broaden auth.' },
        { runSteps }
      );

      expect(captured).toHaveLength(1);
      const call = captured[0]!;
      expect(call.runStepId).toBe('step_1');
      expect(call.runId).toBe('run_1');
      expect(call.tenant).toBe('tenant_1');
      const cp = call.checkpointResult as { pause: { kind: string; producingStep: string; humanGuidance: string } };
      expect(cp.pause.kind).toBe('convergence_escalation');
      expect(cp.pause.producingStep).toBe('implementation.build');
      expect(cp.pause.humanGuidance).toBe('Prefer public API; do not broaden auth.');
    });

    it('preserves existing pause fields when adding guidance', async () => {
      const step = makeRunStep({
        checkpointResult: {
          pause: {
            kind: 'convergence_escalation',
            producingStep: 'implementation.build'
          }
        }
      });
      const run = makeRun();
      const { runSteps, captured } = makeRunStepDeps([step]);

      await recordConvergenceEscalationGuidance(
        { run, runStep: step, guidance: 'Do it differently.' },
        { runSteps }
      );

      const cp = captured[0]!.checkpointResult as { pause: { kind: string; producingStep: string; humanGuidance: string } };
      expect(cp.pause.kind).toBe('convergence_escalation');
      expect(cp.pause.producingStep).toBe('implementation.build');
      expect(cp.pause.humanGuidance).toBe('Do it differently.');
    });

    it('throws changed_step when run is not at implementation.awaiting_input', async () => {
      const step = makeRunStep();
      const run = makeRun({ currentStep: 'implementation.build' });
      const { runSteps } = makeRunStepDeps([step]);

      await expect(
        recordConvergenceEscalationGuidance(
          { run, runStep: step, guidance: 'guidance' },
          { runSteps }
        )
      ).rejects.toMatchObject({ name: 'ConvergenceCheckpointError', code: 'changed_step' });
    });

    it('throws changed_step when runStep.step is not implementation.awaiting_input', async () => {
      const step = makeRunStep({ step: 'implementation.build' });
      const run = makeRun();
      const { runSteps } = makeRunStepDeps([step]);

      await expect(
        recordConvergenceEscalationGuidance(
          { run, runStep: step, guidance: 'guidance' },
          { runSteps }
        )
      ).rejects.toMatchObject({ name: 'ConvergenceCheckpointError', code: 'changed_step' });
    });

    it('throws invalid_pause when checkpoint is not a convergence escalation', async () => {
      const step = makeRunStep({ checkpointResult: null });
      const run = makeRun();
      const { runSteps } = makeRunStepDeps([step]);

      await expect(
        recordConvergenceEscalationGuidance(
          { run, runStep: step, guidance: 'guidance' },
          { runSteps }
        )
      ).rejects.toMatchObject({ name: 'ConvergenceCheckpointError', code: 'invalid_pause' });
    });
  });
});
