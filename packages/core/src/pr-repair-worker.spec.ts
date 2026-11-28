import type { PullRequest, Run, RunStep } from '@autocatalyst/api-contract';
import { describe, expect, it, vi } from 'vitest';

import type { RepairDecision } from './pr-ci-repair.js';
import type { PullRequestReadOutcome } from './pr-lifecycle.js';
import { executeRepair, recoverRepairAttempt, type RepairWorkerDependencies } from './pr-repair-worker.js';

const now = '2026-11-25T00:00:00.000Z';
const owner = { kind: 'human', id: 'user', tenantId: 'tenant' } as const;
const branch = 'feature/run';
const repository = 'org/repo';
const priorHead = 'a'.repeat(40);
const publishHead = 'b'.repeat(40);
const run: Run = {
  id: 'run', topicId: 'topic', tenant: owner.tenantId, owner, currentStep: 'pr.finalize',
  workKind: 'feature', terminal: false, updatedAt: now, createdAt: now
};
const pr: PullRequest = {
  id: 'pr', runId: run.id, tenant: run.tenant, owner, provider: 'github', branch, number: 12,
  url: 'https://github.com/org/repo/pull/12', state: 'open', createdAt: now, updatedAt: now
};
const publishing: RepairDecision = {
  pullRequestId: pr.id, runId: run.id, tenant: run.tenant, gateStepId: 'gate', repairStepId: 'build',
  state: 'publishing', currentStepId: 'final', outcomeStepId: null, ownerEpoch: 'retired', headSha: priorHead,
  publishHeadSha: publishHead, pushReceipt: null, candidateSha: null, baseRef: 'main',
  ordinal: 1, limitAtDecision: 2, admittedCount: 0, refreshCount: 0, stopCode: null, workspaceHold: false,
  createdAt: now, updatedAt: now, failures: []
};
const receipt = { kind: 'publication_push_receipt' as const, runId: run.id, repository, branch, headSha: publishHead };
const verifiedAttempt = { ...publishing, pushReceipt: receipt };

function dependencies(state: PullRequest['state'], headSha: string | undefined) {
  const observation: PullRequestReadOutcome = {
    kind: 'observed', repository, failures: null, requiredPending: false,
    facts: {
      provider: pr.provider, number: pr.number, url: pr.url, branch, state,
      baseBranch: 'main', headRepository: repository, ...(headSha !== undefined ? { headSha } : {})
    }
  };
  return {
    repository: { admit: vi.fn(), listByRun: vi.fn(), listRecoverable: vi.fn(), move: vi.fn(), clearDrainedHold: vi.fn() },
    epoch: 'successor', clock: () => now, pullRequest: vi.fn(async () => pr), observe: vi.fn(async () => observation),
    workspace: vi.fn(), diff: { getChangedFiles: vi.fn() }, transition: vi.fn<RepairWorkerDependencies['transition']>(), build: vi.fn<RepairWorkerDependencies['build']>(), review: vi.fn(),
    git: { integrate: vi.fn(), readTarget: vi.fn(), readSource: vi.fn(), readCandidate: vi.fn(),
      verifyFreeze: vi.fn(), sameTree: vi.fn(), pushCandidate: vi.fn() }
  } satisfies RepairWorkerDependencies;
}

describe('repair ownership recovery', () => {
  it('neither replays a push nor advances provenance from an intent with a matching provider head', async () => {
    const deps = dependencies('open', publishHead);
    await recoverRepairAttempt(run, publishing, deps);
    expect(deps.transition).toHaveBeenCalledExactlyOnceWith({
      from: publishing, state: 'stopped', nextStep: 'pr.human_review', stopCode: 'repair_push_unverified', now, hold: true
    });
    expect(deps.git.pushCandidate).not.toHaveBeenCalled();
    expect(deps.build).not.toHaveBeenCalled();
  });

  it('finishes an already verified push without writing to the remote again', async () => {
    const deps = dependencies('open', publishHead);
    await recoverRepairAttempt(run, verifiedAttempt, deps);
    expect(deps.transition).toHaveBeenCalledExactlyOnceWith({
      from: verifiedAttempt, observedPr: pr, state: 'pushed', nextStep: 'pr.human_review', now
    });
    expect(deps.git.pushCandidate).not.toHaveBeenCalled();
  });

  it.each(['old head', 'missing head', 'unavailable', 'wrong PR', 'incomplete changed binding'])(
    'leaves the verified attempt active on inconclusive provider evidence (%s)', async evidence => {
      const deps = dependencies('open', evidence === 'old head' ? priorHead : undefined);
      const observation = await deps.observe();
      if (observation.kind !== 'observed') throw new Error('Expected a PR observation.');
      if (evidence === 'unavailable') deps.observe.mockRejectedValue(new Error('provider offline'));
      if (evidence === 'wrong PR') deps.observe.mockResolvedValue({
        ...observation, facts: { ...observation.facts, number: 13, headSha: publishHead }
      });
      if (evidence === 'incomplete changed binding') deps.observe.mockResolvedValue({
        ...observation, facts: { ...observation.facts, branch: 'other', headSha: publishHead, baseBranch: '' }
      });
      await recoverRepairAttempt(run, verifiedAttempt, deps);
      expect(deps.transition).not.toHaveBeenCalled();
      expect(deps.workspace).not.toHaveBeenCalled();
      expect(deps.git.pushCandidate).not.toHaveBeenCalled();
    }
  );

  it.each([
    { headSha: 'c'.repeat(40) }, { baseBranch: 'other' }, { branch: 'other' }, { headRepository: 'other/repo' }
  ])('stops on positively changed open evidence (%j)', async change => {
    const deps = dependencies('open', priorHead);
    const observation = await deps.observe();
    if (observation.kind !== 'observed') throw new Error('Expected a PR observation.');
    deps.observe.mockResolvedValue({ ...observation, facts: { ...observation.facts, ...change } });
    await recoverRepairAttempt(run, verifiedAttempt, deps);
    expect(deps.transition).toHaveBeenCalledExactlyOnceWith({
      from: verifiedAttempt, observedPr: pr, state: 'stopped', nextStep: 'pr.human_review',
      stopCode: 'repair_remote_changed', now, hold: true
    });
  });

  it.each([
    { state: 'merged', nextStep: 'done', attempt: publishing },
    { state: 'closed', nextStep: 'failed', attempt: verifiedAttempt }
  ] as const)('gives independently verified terminal state precedence ($state)', async ({ state, nextStep, attempt }) => {
    const deps = dependencies(state, undefined);
    await recoverRepairAttempt(run, attempt, deps);
    expect(deps.transition).toHaveBeenCalledExactlyOnceWith({
      from: attempt, state: 'superseded', nextStep, prTerminal: state, stopCode: `repair_pr_${state}`, now, hold: true
    });
    expect(deps.git.pushCandidate).not.toHaveBeenCalled();
  });

  it.each([{ runId: 'other' }, { repository: 'other/repo' }, { branch: 'other' }, { headSha: priorHead }])(
    'cannot confirm the provider head on a mismatched receipt (%j)', async mismatch => {
      const deps = dependencies('open', publishHead);
      const attempt = { ...publishing, pushReceipt: { ...receipt, ...mismatch } };
      await recoverRepairAttempt(run, attempt, deps);
      expect(deps.transition).toHaveBeenCalledExactlyOnceWith({
        from: attempt, state: 'stopped', nextStep: 'pr.human_review', stopCode: 'repair_push_unverified', now, hold: true
      });
    }
  );
});

describe('repair push receipt', () => {
  it.each(['pushed', 'already_present', 'unverified', 'provider unavailable', 'lost ownership'] as const)(
    'records host proof before reading the PR, only while the publishing claim still owns it (%s)', async outcome => {
      const start = {
        run: { ...run, currentStep: 'implementation.build' },
        runStep: { id: 'build', runId: run.id, step: 'implementation.build' } as RunStep
      };
      const attempt: RepairDecision = {
        ...publishing, state: 'queued', currentStepId: start.runStep.id, ownerEpoch: null, publishHeadSha: null
      };
      const deps = dependencies('open', priorHead);
      const initial = await deps.observe();
      if (initial.kind !== 'observed') throw new Error('Expected a PR observation.');
      const verifiedPush = outcome === 'pushed' || outcome === 'provider unavailable';
      let pushed = false;
      let active = attempt;
      const observedReceipts: RepairDecision['pushReceipt'][] = [];
      deps.observe.mockImplementation(async () => {
        if (!pushed) return { ...initial, failures: [{ id: 'check', name: 'test', kind: 'check_run', conclusion: 'failure' }] };
        observedReceipts.push(active.pushReceipt);
        if (outcome === 'provider unavailable') throw new Error('provider offline');
        return { ...initial, facts: { ...initial.facts, headSha: publishHead } };
      });
      deps.transition.mockImplementation(async move => {
        if (outcome === 'lost ownership' && move.pushReceipt !== undefined) return null;
        active = {
          ...active, state: move.state, ownerEpoch: move.ownerEpoch ?? active.ownerEpoch,
          publishHeadSha: move.publishHeadSha ?? active.publishHeadSha, pushReceipt: move.pushReceipt ?? active.pushReceipt,
          currentStepId: move.nextStep === 'pr.finalize' ? publishing.currentStepId : active.currentStepId
        };
        return { decision: active, ...(move.nextStep === 'pr.finalize' ? {
          transition: { run, runStep: { ...start.runStep, id: active.currentStepId!, step: 'pr.finalize' } }
        } : {}) };
      });
      deps.repository.listByRun.mockImplementation(async () => [active]);
      deps.workspace.mockResolvedValue({ workspaceRepoRoot: '/fixture', base: 'main', remote: 'origin', token: 'fixture', repository, branch });
      deps.git.readCandidate.mockResolvedValueOnce(priorHead).mockResolvedValue(publishHead);
      deps.diff.getChangedFiles.mockResolvedValue([]);
      deps.build.mockResolvedValue({
        workResult: { directive: 'advance' },
        checkpointResult: {
          kind: 'convergence_review', step: 'implementation.build', maxRounds: 1, routing: { distinct: true },
          rounds: [], outcome: 'converged', openFeedbackIds: [], lastPositions: {}
        }
      });
      deps.git.integrate.mockResolvedValue({ kind: 'integrated', sourceSha: priorHead, targetSha: priorHead, headSha: publishHead });
      deps.git.sameTree.mockResolvedValue(false);
      deps.git.readTarget.mockResolvedValue(priorHead);
      deps.review.mockResolvedValue({ directive: 'advance', result: { directive: 'advance', findings: [] } });
      deps.git.pushCandidate.mockImplementation(async () => {
        pushed = true;
        return outcome === 'unverified' || outcome === 'already_present' ? outcome : 'pushed';
      });

      await executeRepair(start, attempt, deps);
      expect(deps.git.pushCandidate).toHaveBeenCalledTimes(1);
      expect(active.pushReceipt).toEqual(verifiedPush ? receipt : null);
      expect(active.state).toBe(outcome === 'pushed' ? 'pushed' : outcome === 'already_present' || outcome === 'unverified' ? 'stopped' : 'publishing');
      if (outcome === 'lost ownership') expect(observedReceipts).toEqual([]);
      else if (verifiedPush) expect(observedReceipts).toEqual([receipt]);
      else expect(observedReceipts).toEqual([null, null]);
    }
  );
});

describe('repair conversation binding', () => {
  it.each(['exact', 'wrong-repository', 'wrong-branch', 'lost-ownership'] as const)(
    'passes continuity binding to build only for the verified current repair (%s)', async mode => {
      const start = {
        run: { ...run, currentStep: 'implementation.build' },
        runStep: { id: 'repair-build', runId: run.id, step: 'implementation.build' } as RunStep
      };
      const attempt: RepairDecision = { ...publishing, state: 'queued', headSha: priorHead, currentStepId: start.runStep.id };
      const deps = dependencies('open', priorHead);
      const initial = await deps.observe();
      if (initial.kind !== 'observed') throw new Error('Expected a PR observation.');
      deps.observe.mockResolvedValue({ ...initial, failures: [{ id: 'check', name: 'test', kind: 'check_run', conclusion: 'failure' }] });
      deps.workspace.mockResolvedValue({
        workspaceRepoRoot: '/fixture', base: 'main', remote: 'origin', token: 'fixture',
        repository: mode === 'wrong-repository' ? 'other/repo' : repository,
        branch: mode === 'wrong-branch' ? 'feature/changed' : branch
      });
      deps.git.readCandidate.mockResolvedValue(priorHead);
      deps.diff.getChangedFiles.mockResolvedValue([]);
      const claimed: RepairDecision = { ...attempt, state: 'running', ownerEpoch: deps.epoch };
      deps.transition.mockResolvedValueOnce({ decision: claimed }).mockResolvedValue(null);
      deps.repository.listByRun.mockResolvedValue(mode === 'lost-ownership' ? [] : [claimed]);
      deps.build.mockRejectedValue(new Error('fixture'));
      await executeRepair(start, attempt, deps);
      if (mode === 'exact') {
        expect(deps.build).toHaveBeenCalledExactlyOnceWith(start.run, start.runStep, expect.objectContaining({ state: 'running' }),
          expect.any(Function), { repository, branch, id: pr.id, number: pr.number });
        const owns = deps.build.mock.calls[0]![3];
        expect(await owns()).toBe(true);
        deps.repository.listByRun.mockResolvedValue([]);
        expect(await owns()).toBe(false);
      } else expect(deps.build).not.toHaveBeenCalled();
      expect(deps.git.pushCandidate).not.toHaveBeenCalled();
    }
  );
});
