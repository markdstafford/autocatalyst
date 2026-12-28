import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ReviewerResult } from '@autocatalyst/api-contract';
import { provisionWorkspace } from '@autocatalyst/execution';
import { createLayeredConvergenceEngine, defaultReviewerWorkspacePolicy,
  type ControlPlaneService, type ModelRoutingResolution, type RunUnitOfWork } from '@autocatalyst/core';
import {
  createDrizzleDomainRepositories,
  createSqliteDatabase,
  DrizzleRepairRepository,
  migrateSqliteDatabase,
  type DrizzleDomainRepositories
} from '@autocatalyst/persistence';

import { createControlPlaneServer } from './server.js';

const execFileAsync = promisify(execFile);

async function git(args: readonly string[], cwd?: string): Promise<string> {
  const result = await execFileAsync('git', args as string[], { cwd, windowsHide: true });
  return result.stdout.trim();
}

function deriveTopicSlug(title: string): string {
  const slug = title.trim().toLowerCase().replace(/[^a-z0-9]+/gu, '-').replace(/^-+|-+$/gu, '').slice(0, 80);
  return slug.length > 0 ? slug : 'topic';
}

function deriveShortRunId(runId: string): string {
  const withoutPrefix = runId.startsWith('run_') ? runId.slice(4) : runId;
  const compact = withoutPrefix.replace(/[^a-zA-Z0-9]/gu, '');
  return compact.length > 0 ? compact.slice(0, 8) : runId.slice(0, 8);
}

// The server's default principal resolves to tenant 'tenant_dev', so seed data must use it
// for the HTTP recovery calls to resolve the run within the caller's tenant.
const owner = { id: 'user_1', kind: 'human', tenantId: 'tenant_dev', displayName: 'Ada' } as const;
const tenant = 'tenant_dev';
const authorization = { authorization: 'Bearer token' };

interface SeededFailedRun {
  readonly runId: string;
  readonly repoRoot: string;
  readonly runRoot: string;
  readonly scratchRoot: string;
  readonly branchName: string;
  readonly provisionedBaseRef: string;
}

describe('run recovery (production server wiring)', () => {
  let tempRoot: string;
  let upstreamPath: string;
  let sourcePath: string;
  let reposRoot: string;
  let workspacesRoot: string;
  let databasePath: string;

  beforeEach(async () => {
    await expect(git(['--version'])).resolves.toMatch(/^git version /);
    tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'autocatalyst-recovery-'));
    upstreamPath = path.join(tempRoot, 'upstream.git');
    sourcePath = path.join(tempRoot, 'source');
    reposRoot = path.join(tempRoot, 'repos');
    workspacesRoot = path.join(tempRoot, 'workspaces');
    databasePath = path.join(tempRoot, 'control-plane.sqlite');

    await git(['init', '--bare', upstreamPath]);
    await git(['clone', upstreamPath, sourcePath]);
    await git(['checkout', '-b', 'main'], sourcePath);
    await git(['config', 'user.name', 'Autocatalyst Test'], sourcePath);
    await git(['config', 'user.email', 'test@example.invalid'], sourcePath);
    await fs.writeFile(path.join(sourcePath, 'README.md'), '# Example\n', 'utf8');
    await git(['add', 'README.md'], sourcePath);
    await git(['commit', '-m', 'initial commit'], sourcePath);
    await git(['push', '-u', 'origin', 'main'], sourcePath);
    await git(['symbolic-ref', 'HEAD', 'refs/heads/main'], upstreamPath);

    await fs.mkdir(reposRoot, { recursive: true });
    await fs.mkdir(workspacesRoot, { recursive: true });
  });

  afterEach(async () => {
    await fs.rm(tempRoot, { recursive: true, force: true });
  });

  async function seedRecoveryRun(options: {
    readonly repos: DrizzleDomainRepositories;
    readonly title: string;
    readonly failedStep: 'implementation.build' | 'implementation.testing_guide' | 'spec.author' | 'pr.open';
    readonly seedPriorGuide?: boolean;
    readonly phase: 'implementation' | 'spec' | 'pr';
    readonly commitWork: boolean;
    readonly leaveActive?: boolean;
    readonly reason?: 'timeout';
  }): Promise<SeededFailedRun> {
    const { repos } = options;
    const project = await repos.projects.create({
      owner, tenant, displayName: 'Widgets', repoUrl: `file://${upstreamPath}`,
      hostRepository: { provider: options.phase === 'pr' ? 'github' : 'git', owner: 'acme', name: 'widgets', url: `file://${upstreamPath}` },
      workspaceRootOverride: null, issueTrackerSetting: null, credentialRefs: [],
      codeHostSetting: options.phase === 'pr' ? { provider: 'github', credentialRef: { id: 'test-credential', purpose: 'code_host' } } : null
    });
    const conversation = await repos.conversations.create({ projectId: project.id, owner, tenant, identity: 'conv-1', activeTopicId: null });
    const topic = await repos.topics.create({ conversationId: conversation.id, owner, tenant, title: options.title, kind: 'main' });

    const start = await repos.runs.recordRunLifecycleStart({
      run: { topicId: topic.id, owner, tenant, workKind: 'feature', currentStep: options.failedStep, terminal: false },
      runStep: { phase: options.phase, step: options.failedStep, role: 'implementer', startedAt: new Date().toISOString(), endedAt: null, durationMs: null }
    });
    const runId = start.run.id;

    const provisioned = await provisionWorkspace({
      runId, runKind: 'feature', topicSlug: deriveTopicSlug(topic.title), shortRunId: deriveShortRunId(runId),
      defaultBranch: 'main', project, roots: { reposRoot, workspacesRoot }
    });
    if (provisioned.shape !== 'two_roots') throw new Error('expected two_roots workspace');

    await repos.runWorkspaceMetadata.upsert({
      runId, workspaceHandle: provisioned.branchName, workspaceRepoRoot: provisioned.repoRoot,
      provisionedBaseRef: provisioned.provisionedBaseRef, createdAt: new Date().toISOString()
    });

    if (options.commitWork) {
      await fs.writeFile(path.join(provisioned.repoRoot, 'work.txt'), 'durable work\n', 'utf8');
      await git(['add', 'work.txt'], provisioned.repoRoot);
      await git(['-c', 'user.name=Autocatalyst Test', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'add work'], provisioned.repoRoot);
    }

    let failedStepId = start.runStep.id;
    if (options.seedPriorGuide) {
      await repos.testingGuides.create({ id: 'guide_prior', runId, tenant, revision: 1, runStepId: failedStepId,
        instructions: 'Inspect the prior build.', items: [{ id: 'check_prior', text: 'Inspect the build.' }], createdAt: start.run.createdAt });
      const nextStep = async (expectedStep: string, step: string) => {
        const { runStep } = await repos.runs.recordRunStepTransition({
          expectedStep, runId, currentStep: step, terminal: false, sourceRunStepId: failedStepId,
          runStep: { phase: 'implementation', step, role: 'none', startedAt: new Date().toISOString(), endedAt: null, durationMs: null }
        });
        failedStepId = runStep.id;
      };
      await nextStep('implementation.testing_guide', 'implementation.human_review');
      await nextStep('implementation.human_review', 'implementation.build');
      await nextStep('implementation.build', 'implementation.testing_guide');
    }

    if (!options.leaveActive) {
      await repos.runs.recordRunStepTransition({
        expectedStep: options.failedStep,
        runId, currentStep: 'failed', terminal: true, failureReason: options.reason ?? 'provider_auth_failed',
        sourceRunStepId: failedStepId,
        runStep: { phase: null, step: 'failed', role: 'none', startedAt: new Date().toISOString(), endedAt: null, durationMs: null }
      });
    }

    return {
      runId, repoRoot: provisioned.repoRoot, runRoot: provisioned.runRoot,
      scratchRoot: provisioned.scratchRoot, branchName: provisioned.branchName,
      provisionedBaseRef: provisioned.provisionedBaseRef
    };
  }

  function scriptedBuild(repos: DrizzleDomainRepositories, review: () => ReviewerResult) {
    const route = (role: string): ModelRoutingResolution => ({
      routeId: role, profileId: role, routingTableId: 'table',
      profile: {
        mode: 'agent', providerKind: 'anthropic', adapterId: 'claude-code', configurationRecordId: role,
        model: { model: role }, inferenceSettings: {}, endpoint: {}, connectionMechanism: 'process_environment'
      },
      credentialReference: { required: true, secretHandle: 'unused', authTarget: 'process_environment' }
    });
    return createLayeredConvergenceEngine({
      feedback: repos.feedback, runSteps: repos.runSteps,
      getPolicy: () => ({ depth: 'build_only', maxRounds: 3 }),
      routing: {
        resolveAgentRoute: vi.fn(), resolveDirectRoute: vi.fn(),
        resolveDistinctAgentRoutes: vi.fn().mockResolvedValue({
          resolutionsByRole: { implementer: route('implementer'), reviewer: route('reviewer') }
        })
      },
      git: {
        commitFiles: async () => ({ commitSha: null, changedFileCount: 0, changedFilePaths: [] }),
        captureCheckpointRef: vi.fn(), readFileAtRef: vi.fn(), listFilesAtRef: vi.fn(), getChangedFiles: vi.fn(),
        reviewerPolicy: defaultReviewerWorkspacePolicy
      },
      dispatcher: {
        async runRole(input) {
          const workResult = { directive: 'advance' } as const;
          if (input.role === 'implementer') {
            return {
              workResult,
              dispositions: input.reviewContext?.requiredDispositions?.map(({ feedbackId }) => ({
                feedbackId, disposition: 'fixed', summary: 'Updated the implementation.'
              })) ?? []
            };
          }
          return { workResult, reviewerResult: review() };
        }
      }
    });
  }

  const testingGuideWork: RunUnitOfWork = { run: async ({ run }) => run.currentStep === 'implementation.testing_guide'
    ? { directive: 'advance', result: { instructions: 'Inspect the build.', items: [{ text: 'Check input handling.' }] } }
    : { directive: 'advance' } };

  it('settles escalation and failed-attempt findings after build recovery, then allows approval', async () => {
    const database = createSqliteDatabase({ path: databasePath });
    await migrateSqliteDatabase(database);
    const repos = createDrizzleDomainRepositories(database);
    const { runId } = await seedRecoveryRun({
      repos, title: 'Escalation recovery', failedStep: 'implementation.build',
      phase: 'implementation', commitWork: true, leaveActive: true
    });
    const failedWrite = vi.spyOn(repos.feedback, 'updateStatusAndAppendThread')
      .mockRejectedValueOnce(new Error('Injected settlement write failure'));
    let reviews = 0;
    const convergenceEngine = scriptedBuild(repos, () => {
      reviews++;
      if (reviews >= 4) return { status: 'satisfied' };
      const finding = reviews <= 2
        ? { severity: 'blocker' as const, title: 'Missing input guard', body: 'Check input before running.' }
        : { severity: 'info' as const, title: 'Guard added', body: 'The implementation handles the input.' };
      return { status: 'findings', findings: [finding] };
    });
    let service: ControlPlaneService | undefined;
    const app = await createControlPlaneServer({
      databasePath, bearerToken: 'token', masterSecret: 'correct-master-secret',
      workspaceRoots: { reposRoot, workspacesRoot }, convergenceEngine,
      unitOfWork: testingGuideWork,
      onControlPlaneReady: controlPlane => { service = controlPlane; }
    });
    const request = (path: string, payload: object) => app.inject({
      method: 'POST', url: `/v1/runs/${runId}/${path}`, headers: authorization, payload
    });
    try {
      await service!.tick({ principal: owner, tenant, runId });
      const paused = await repos.runs.findById(runId);
      expect(paused?.currentStep).toBe('implementation.awaiting_input');
      expect(reviews).toBe(2);
      const escalated = await repos.feedback.listByRun(runId);
      expect(escalated.map(item => item.status)).toEqual(['open', 'open']);

      const pause = (await repos.runSteps.listByRun(runId))
        .find(step => step.step === 'implementation.awaiting_input' && step.endedAt === null);
      expect(pause).toBeDefined();
      expect((await request('replies', {
        kind: 'guidance', pauseStepId: pause!.id, body: 'Add the input guard.'
      })).statusCode).toBe(200);
      await vi.waitFor(async () => expect(await repos.runs.findById(runId)).toMatchObject({
        currentStep: 'failed', failureReason: 'reviewer_feedback_settlement_failed'
      }), { timeout: 7000 });
      expect(failedWrite).toHaveBeenCalledTimes(1);
      expect((await repos.feedback.listByRun(runId)).map(item => item.status)).toEqual(['open', 'open', 'open']);

      const recovered = await request('recover', { mode: 'resume' });
      expect(recovered.statusCode).toBe(200);
      expect(recovered.json()).toMatchObject({ mode: 'resume', run: { currentStep: 'implementation.build' } });
      await vi.waitFor(async () => expect((await repos.runs.findById(runId))?.currentStep).toBe('implementation.human_review'), { timeout: 7000 });
      const rows = await repos.feedback.listByRun(runId);
      expect(rows).toHaveLength(3);
      for (const row of rows) {
        expect(row.status).toBe('resolved');
        expect(row.thread.map(note => note.author.kind)).toEqual(['model', 'system']);
      }
      expect((await request('replies', { kind: 'approve' })).statusCode).toBe(200);
    } finally {
      await app.close();
      database.close();
    }
  }, 15_000);

  it('does not carry or settle reviewer findings from a terminal CI repair when resuming build', async () => {
    const database = createSqliteDatabase({ path: databasePath });
    await migrateSqliteDatabase(database);
    const repos = createDrizzleDomainRepositories(database);
    const repairs = new DrizzleRepairRepository(database);
    const { runId, branchName, repoRoot } = await seedRecoveryRun({
      repos, title: 'Terminal CI repair', failedStep: 'pr.open', phase: 'pr', commitWork: true, leaveActive: true
    });
    const headSha = await git(['rev-parse', 'HEAD'], repoRoot);
    const pr = await repos.pullRequests.create({
      runId, owner, tenant, provider: 'github', number: 42, state: 'open',
      url: 'https://github.com/acme/widgets/pull/42', branch: branchName
    });
    const now = () => new Date().toISOString();
    const gate = await repos.runs.recordRunStepTransition({
      runId, expectedStep: 'pr.open', currentStep: 'pr.human_review', terminal: false,
      runStep: { phase: 'pr', step: 'pr.human_review', role: 'none', startedAt: now(), endedAt: null, durationMs: null },
      publicationProvenance: { pullRequestId: pr.id, headSha }
    });
    const admitted = await repairs.admit({
      run: gate.run, pr, gateId: gate.runStep.id, headSha, baseRef: 'main', repository: 'acme/widgets',
      failures: [{ kind: 'check_run', id: 'test', name: 'Tests', conclusion: 'failure' }],
      limit: 2, now: now(), deadlineMs: Date.now() + 5000
    });
    if (!admitted?.transition) throw new Error('Expected an admitted repair.');
    const repairStepId = admitted.transition.runStep.id;
    const running = await repairs.move({ from: admitted.decision, state: 'running', ownerEpoch: 'test-worker', now: now() });
    if (!running) throw new Error('Expected a running repair.');
    const item = await repos.feedback.create({
      runId, owner, tenant, target: 'implementation', status: 'open',
      title: 'Repair finding', body: 'Tests still fail.',
      thread: [{ id: 'review', author: { kind: 'model', id: 'reviewer', tenantId: tenant }, body: 'Tests still fail.', createdAt: now() }]
    });
    await repos.runSteps.updateCheckpoint({
      runStepId: repairStepId, runId, tenant,
      checkpointResult: {
        kind: 'convergence_review', step: 'implementation.build', maxRounds: 3, routing: { distinct: true },
        outcome: 'max_rounds', openFeedbackIds: [item.id], lastPositions: {},
        rounds: [{
          round: 1, changedFileCount: 0, dispositions: [], outcome: 'continue', altitude: 'build',
          findings: [{
            feedbackId: item.id, title: item.title, body: item.body, severity: 'blocker',
            signature: 'repair-finding', source: 'reviewer', blocking: true
          }]
        }]
      }
    });
    const closed = await repairs.move({
      from: running.decision, state: 'superseded', nextStep: 'failed',
      stopCode: 'repair_pr_closed', prTerminal: 'closed', now: now()
    });
    expect(closed?.decision.outcomeStepId).toBe(repairStepId);
    expect(closed?.transition?.run).toMatchObject({ terminal: true, currentStep: 'failed' });

    const convergenceEngine = scriptedBuild(repos, () => ({ status: 'satisfied' }));
    const runBuild = vi.spyOn(convergenceEngine, 'run');
    const app = await createControlPlaneServer({
      databasePath, bearerToken: 'token', masterSecret: 'correct-master-secret',
      workspaceRoots: { reposRoot, workspacesRoot }, convergenceEngine, unitOfWork: testingGuideWork
    });
    try {
      const recovered = await app.inject({
        method: 'POST', url: `/v1/runs/${runId}/recover`, headers: authorization, payload: { mode: 'resume' }
      });
      expect(recovered.statusCode).toBe(200);
      expect(recovered.json()).toMatchObject({ mode: 'resume', run: { currentStep: 'implementation.build' } });
      await vi.waitFor(async () => expect((await repos.runs.findById(runId))?.currentStep).toBe('implementation.human_review'), { timeout: 7000 });
      expect(runBuild).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        resumedReviewerFeedbackIds: [], priorCheckpoint: expect.objectContaining({ openFeedbackIds: [item.id] })
      }));
      expect(await repos.feedback.findById(item.id)).toEqual(item);
    } finally {
      await app.close();
      database.close();
    }
  }, 15_000);

  it('recovers an implementation failure with committed work (omitted mode → resume) and reaches the next step', async () => {
    const seedDatabase = createSqliteDatabase({ path: databasePath });
    await migrateSqliteDatabase(seedDatabase);
    const repos = createDrizzleDomainRepositories(seedDatabase);
    const seeded = await seedRecoveryRun({ repos, title: 'Impl Resume', failedStep: 'implementation.build', phase: 'implementation', commitWork: true });
    seedDatabase.close();

    // A stub unit of work lets the reopened run advance past implementation.build so we can
    // observe that recovery re-dispatches through the existing queue.
    const unitOfWork: RunUnitOfWork = { run: async ({ run }) => run.currentStep === 'implementation.testing_guide'
            ? { directive: 'advance', result: { instructions: 'Inspect the build.', items: [{ text: 'Check it manually.' }] } }
            : { directive: 'advance' } };
    const app = await createControlPlaneServer({
      databasePath, bearerToken: 'token', masterSecret: 'correct-master-secret',
      workspaceRoots: { reposRoot, workspacesRoot }, unitOfWork, autoDispatch: { enabled: true }
    });

    try {
      const response = await app.inject({ method: 'POST', url: `/v1/runs/${seeded.runId}/recover`, headers: authorization, payload: {} });
      expect(response.statusCode).toBe(200);
      const body = response.json() as { mode: string; run: { currentStep: string } };
      expect(body.mode).toBe('resume');

      // The committed file survives on the resumed run branch.
      await expect(fs.readFile(path.join(seeded.repoRoot, 'work.txt'), 'utf8')).resolves.toBe('durable work\n');

      // Earlier failed rows remain in the step history.
      const steps = await app.inject({ method: 'GET', url: `/v1/runs/${seeded.runId}/steps`, headers: authorization });
      const stepList = (steps.json() as { steps: { step: string }[] }).steps;
      expect(stepList.some((s) => s.step === 'failed')).toBe(true);
      expect(stepList.filter((s) => s.step === 'implementation.build').length).toBeGreaterThanOrEqual(2);

      // The reopened run advances past implementation.build via the dispatch queue.
      let reached = false;
      for (let i = 0; i < 50; i += 1) {
        const run = await app.inject({ method: 'GET', url: `/v1/runs/${seeded.runId}`, headers: authorization });
        const current = (run.json() as { currentStep: string }).currentStep;
        if (current !== 'implementation.build' && current !== 'failed') { reached = true; break; }
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      expect(reached).toBe(true);
    } finally {
      await app.close();
    }
  });

  it.each(['spec.author', 'implementation.build'] as const)(
    'explicit Resume redispatches a timed-out %s on its retained branch with unfinished edits', async failedStep => {
      const database = createSqliteDatabase({ path: databasePath });
      await migrateSqliteDatabase(database);
      const seeded = await seedRecoveryRun({ repos: createDrizzleDomainRepositories(database), title: 'Timed-out implementer',
        failedStep, phase: failedStep === 'spec.author' ? 'spec' : 'implementation', commitWork: false, reason: 'timeout' });
      database.close();
      await fs.writeFile(path.join(seeded.repoRoot, 'README.md'), 'staged\n');
      await git(['add', 'README.md'], seeded.repoRoot);
      await fs.writeFile(path.join(seeded.repoRoot, 'README.md'), 'unstaged\n');
      await fs.writeFile(path.join(seeded.repoRoot, 'new.txt'), 'untracked\n');
      await fs.writeFile(path.join(seeded.scratchRoot, 'notes.txt'), 'scratch notes\n');
      const observed = vi.fn();
      const observe = async (step: string) => {
        observed({
          step,
          branch: await git(['symbolic-ref', '--short', 'HEAD'], seeded.repoRoot),
          staged: await git(['show', ':README.md'], seeded.repoRoot),
          unstaged: await fs.readFile(path.join(seeded.repoRoot, 'README.md'), 'utf8'),
          untracked: await fs.readFile(path.join(seeded.repoRoot, 'new.txt'), 'utf8'),
          scratch: await fs.readFile(path.join(seeded.scratchRoot, 'notes.txt'), 'utf8')
        });
        return { directive: 'fail', reason: 'timeout' } as const;
      };
      const app = await createControlPlaneServer({
        databasePath, bearerToken: 'token', masterSecret: 'correct-master-secret',
        workspaceRoots: { reposRoot, workspacesRoot }, autoDispatch: { enabled: true },
        unitOfWork: { run: ({ run }) => observe(run.currentStep) },
        ...(failedStep === 'spec.author' ? { convergenceEngine: {
          run: vi.fn(), runSpec: ({ run }) => observe(run.currentStep)
        } } : {})
      });
      try {
        const result = await app.inject({ method: 'POST', url: `/v1/runs/${seeded.runId}/recover`, headers: authorization,
          payload: { mode: 'resume' } });
        expect(result.statusCode).toBe(200);
        expect(result.json()).toMatchObject({ mode: 'resume', run: { currentStep: failedStep } });
        await expect.poll(() => observed.mock.calls, { timeout: 7_000 }).toEqual([[
          { step: failedStep, branch: seeded.branchName, staged: 'staged', unstaged: 'unstaged\n',
            untracked: 'untracked\n', scratch: 'scratch notes\n' }
        ]]);
      } finally { await app.close(); }
    }, 15_000
  );

  it.each([
    { commitWork: true, mode: undefined, expected: 'resume' },
    { commitWork: false, mode: undefined, expected: 'start_over' },
    { commitWork: false, mode: 'resume', expected: 'resume' },
    { commitWork: true, mode: 'start_over', expected: 'start_over' }
  ] as const)('recovers a guide with committed=$commitWork mode=$mode via $expected', async ({ commitWork, mode, expected }) => {
    const database = createSqliteDatabase({ path: databasePath });
    await migrateSqliteDatabase(database);
    const repos = createDrizzleDomainRepositories(database);
    const { runId } = await seedRecoveryRun({
      repos, commitWork, seedPriorGuide: true, title: 'Guide recovery', failedStep: 'implementation.testing_guide', phase: 'implementation'
    });
    const seen: Array<{ step: string; pass?: number }> = [];
    const unitOfWork: RunUnitOfWork = {
      async run(input) {
        seen.push({ step: input.run.currentStep, ...(input.testingGuidePass ? { pass: input.testingGuidePass } : {}) });
        return input.run.currentStep === 'implementation.testing_guide'
          ? { directive: 'advance', result: { instructions: 'Inspect the new build.', items: [{ text: 'Inspect the build.' }] } }
          : { directive: 'advance' };
      }
    };
    const app = await createControlPlaneServer({ databasePath, bearerToken: 'token', masterSecret: 'correct-master-secret',
      workspaceRoots: { reposRoot, workspacesRoot }, unitOfWork });
    try {
      const url = `/v1/runs/${runId}`;
      const old = await repos.testingGuides.findLatestByRun({ runId, tenant });
      const response = await app.inject({ method: 'POST', url: url + '/recover', headers: authorization,
        payload: mode ? { mode } : {} });
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({ mode: expected, run: {
        currentStep: expected === 'resume' ? 'implementation.testing_guide' : 'implementation.plan'
      } });
      await expect.poll(async () => (await repos.runs.findById(runId))?.currentStep, { timeout: 7000 }).toBe('implementation.human_review');
      const guide = await repos.testingGuides.findLatestByRun({ runId, tenant });
      expect(guide).toMatchObject({ revision: 2, items: [{ id: 'check_prior', text: 'Inspect the build.' }] });
      const history = [...await repos.runSteps.listByRun(runId)].sort((a, b) => a.occurrence.index - b.occurrence.index);
      const retry = history.slice(history.findIndex(step => step.step === 'failed') + 1);
      expect(retry.map(step => step.step)).toEqual([
        ...(expected === 'start_over' ? ['implementation.plan', 'implementation.integrate_before_build', 'implementation.build']
          : ['implementation.testing_guide']),
        'implementation.integrate', 'implementation.verify', 'implementation.testing_guide', 'implementation.human_review'
      ]);
      expect(history.filter(step => step.step === 'implementation.testing_guide')).toHaveLength(expected === 'start_over' ? 3 : 4);
      expect(retry.at(-2)?.id).toBe(guide?.runStepId);
      expect(guide?.runStepId).not.toBe(old?.runStepId);
      expect(seen).toEqual([
        ...(expected === 'start_over' ? [{ step: 'implementation.build' }] : []),
        { step: 'implementation.testing_guide', pass: 2 }
      ]);
    } finally {
      await app.close();
      database.close();
    }
  }, 15_000);

  it('starts a spec failure over (omitted mode) on a fresh branch, removing earlier commits', async () => {
    const seedDatabase = createSqliteDatabase({ path: databasePath });
    await migrateSqliteDatabase(seedDatabase);
    const repos = createDrizzleDomainRepositories(seedDatabase);
    const seeded = await seedRecoveryRun({ repos, title: 'Spec StartOver', failedStep: 'spec.author', phase: 'spec', commitWork: true });
    seedDatabase.close();

    const app = await createControlPlaneServer({
      databasePath, bearerToken: 'token', masterSecret: 'correct-master-secret',
      workspaceRoots: { reposRoot, workspacesRoot }, autoDispatch: { enabled: false }
    });

    try {
      const response = await app.inject({ method: 'POST', url: `/v1/runs/${seeded.runId}/recover`, headers: authorization, payload: {} });
      expect(response.statusCode).toBe(200);
      expect((response.json() as { mode: string }).mode).toBe('start_over');
      expect((response.json() as { run: { currentStep: string } }).run.currentStep).toBe('spec.author');

      // The workspace was rebuilt from the default branch; the prior committed file is gone.
      await expect(fs.stat(path.join(seeded.repoRoot, 'work.txt'))).rejects.toThrow();
    } finally {
      await app.close();
    }
  });

  it('keeps existing files when a spec failure is recovered with mode: resume', async () => {
    const seedDatabase = createSqliteDatabase({ path: databasePath });
    await migrateSqliteDatabase(seedDatabase);
    const repos = createDrizzleDomainRepositories(seedDatabase);
    const seeded = await seedRecoveryRun({ repos, title: 'Spec Resume', failedStep: 'spec.author', phase: 'spec', commitWork: true });
    seedDatabase.close();

    const app = await createControlPlaneServer({
      databasePath, bearerToken: 'token', masterSecret: 'correct-master-secret',
      workspaceRoots: { reposRoot, workspacesRoot }, autoDispatch: { enabled: false }
    });

    try {
      const response = await app.inject({ method: 'POST', url: `/v1/runs/${seeded.runId}/recover`, headers: authorization, payload: { mode: 'resume' } });
      expect(response.statusCode).toBe(200);
      expect((response.json() as { mode: string }).mode).toBe('resume');

      // Explicit resume keeps the existing workspace and its committed file.
      await expect(fs.readFile(path.join(seeded.repoRoot, 'work.txt'), 'utf8')).resolves.toBe('durable work\n');
    } finally {
      await app.close();
    }
  });

  it('removes earlier commits when an implementation failure is recovered with mode: start_over', async () => {
    const seedDatabase = createSqliteDatabase({ path: databasePath });
    await migrateSqliteDatabase(seedDatabase);
    const repos = createDrizzleDomainRepositories(seedDatabase);
    const seeded = await seedRecoveryRun({ repos, title: 'Impl StartOver', failedStep: 'implementation.build', phase: 'implementation', commitWork: true });
    seedDatabase.close();

    const app = await createControlPlaneServer({
      databasePath, bearerToken: 'token', masterSecret: 'correct-master-secret',
      workspaceRoots: { reposRoot, workspacesRoot }, autoDispatch: { enabled: false }
    });

    try {
      const response = await app.inject({ method: 'POST', url: `/v1/runs/${seeded.runId}/recover`, headers: authorization, payload: { mode: 'start_over' } });
      expect(response.statusCode).toBe(200);
      expect((response.json() as { mode: string }).mode).toBe('start_over');

      // Start-over rebuilds from the default branch; the committed file is gone.
      await expect(fs.stat(path.join(seeded.repoRoot, 'work.txt'))).rejects.toThrow();
    } finally {
      await app.close();
    }
  });

  it('returns 409 when recovering a canceled run', async () => {
    const seedDatabase = createSqliteDatabase({ path: databasePath });
    await migrateSqliteDatabase(seedDatabase);
    const repos = createDrizzleDomainRepositories(seedDatabase);

    const project = await repos.projects.create({
      owner, tenant, displayName: 'Widgets', repoUrl: `file://${upstreamPath}`,
      hostRepository: { provider: 'git', owner: 'acme', name: 'widgets', url: `file://${upstreamPath}` },
      workspaceRootOverride: null, issueTrackerSetting: null, codeHostSetting: null, credentialRefs: []
    });
    const conversation = await repos.conversations.create({ projectId: project.id, owner, tenant, identity: 'conv-1', activeTopicId: null });
    const topic = await repos.topics.create({ conversationId: conversation.id, owner, tenant, title: 'Canceled', kind: 'main' });
    const start = await repos.runs.recordRunLifecycleStart({
      run: { topicId: topic.id, owner, tenant, workKind: 'feature', currentStep: 'spec.author', terminal: false },
      runStep: { phase: 'spec', step: 'spec.author', role: 'implementer', startedAt: new Date().toISOString(), endedAt: null, durationMs: null }
    });
    await repos.runs.recordRunStepTransition({
      expectedStep: 'spec.author',
      runId: start.run.id, currentStep: 'canceled', terminal: true,
      sourceRunStepId: start.runStep.id,
      runStep: { phase: null, step: 'canceled', role: 'none', startedAt: new Date().toISOString(), endedAt: null, durationMs: null }
    });
    const runId = start.run.id;
    seedDatabase.close();

    const app = await createControlPlaneServer({
      databasePath, bearerToken: 'token', masterSecret: 'correct-master-secret',
      workspaceRoots: { reposRoot, workspacesRoot }, autoDispatch: { enabled: false }
    });

    try {
      const response = await app.inject({ method: 'POST', url: `/v1/runs/${runId}/recover`, headers: authorization, payload: {} });
      expect(response.statusCode).toBe(409);
      expect((response.json() as { error: { code: string } }).error.code).toBe('conflict');
    } finally {
      await app.close();
    }
  });
});
