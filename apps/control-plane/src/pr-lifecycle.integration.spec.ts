import { describe, expect, it, vi } from 'vitest';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createRunWorkspaceGitPort } from './run-workspace-git-port.js';

import {
  DefaultControlPlaneService,
  DefaultOrchestrator,
  InMemoryRunEventBus,
  RunDispatchQueue,
  applyRunDirective,
  createCodeHostRegistry,
  createPrActivityReader,
  defaultReviewerWorkspacePolicy,
  hardcodedDevelopmentPrincipal,
  permissivePolicyDecisionPoint,
  registerControlPlaneRoutes,
  type CodeHostCredential,
  type ControlPlaneService,
  type ConvergenceEngine,
  type PullRequestOpenWiringDependencies,
  type RunUnitOfWork,
  type RunWorkspaceGitPort,
  type SpecFreezeDependencies,
  type WorkspaceFileSystemPort
} from '@autocatalyst/core';
import type { ConvergenceCheckpoint, NonModelPrincipal, Principal, PullRequest, RunStep } from '@autocatalyst/api-contract';
import {
  pullRequestReconciliationPath,
  reconcilePullRequestsSuccessStatusCode,
  runPullRequestRefreshResponseSchema
} from '@autocatalyst/api-contract';
import {
  DrizzleConversationIngressRepository,
  DrizzleConfigurationRecordRepository,
  DrizzleProbeResourceRepository,
  DrizzleRepairLaneRepository,
  DrizzleRepairRepository,
  SqliteSecretStore,
  asInternalSqliteDatabase,
  createDrizzleDomainRepositories,
  createSqliteDatabase,
  migrateSqliteDatabase
} from '@autocatalyst/persistence';
import {
  createGitHubCodeHostAdapter,
  type ExecuteGhFunction
} from '@autocatalyst/github-code-host-adapter';
import { GhExecError, type GhExecInput, type GhExecResult } from '@autocatalyst/github-issue-tracker-adapter';
import Fastify, { type FastifyInstance, type LightMyRequestResponse } from 'fastify';

import { createPullRequestReconciliationTicker } from './pr-reconciliation-ticker.js';
import { createControlPlaneServer } from './server.js';

// ---------------------------------------------------------------------------
// Test fixtures shared across the suites
// ---------------------------------------------------------------------------

const owner = {
  id: 'principal_dev_human',
  kind: 'human' as const,
  tenantId: 'tenant_dev',
  displayName: 'Development Principal'
};

const TEST_TOKEN = 'ghp_TEST_TOKEN_123';
const RECONCILE_TEST_BEARER_TOKEN = 'reconcile-test-bearer-token';
const REPO_OWNER = 'testorg';
const REPO_NAME = 'testrepo';
const REPO_SLUG = `${REPO_OWNER}/${REPO_NAME}`;
const PR_NUMBER = 73;
const PR_URL = `https://github.com/${REPO_OWNER}/${REPO_NAME}/pull/${PR_NUMBER}`;

// ---------------------------------------------------------------------------
// Fake gh adapter — in-memory provider state, no real subprocess
// ---------------------------------------------------------------------------

interface FakeGhState {
  prState: 'OPEN' | 'MERGED' | 'CLOSED';
  mergedAt: string | null;
  branch: string;
  createdPr: boolean;
}

interface FakeGhHandle {
  readonly executeGh: ExecuteGhFunction;
  readonly state: FakeGhState;
  readonly calls: { args: readonly string[]; token: string }[];
  setMerged(): void;
  setClosed(): void;
}

function makeFakeGh(initial: { branch: string }): FakeGhHandle {
  const state: FakeGhState = {
    prState: 'OPEN',
    mergedAt: null,
    branch: initial.branch,
    createdPr: false
  };
  const calls: { args: readonly string[]; token: string }[] = [];

  const buildPrJson = (): string =>
    JSON.stringify({
      number: PR_NUMBER,
      url: PR_URL,
      state: state.prState,
      headRefName: state.branch,
      mergedAt: state.mergedAt
    });

  const executeGh: ExecuteGhFunction = async (input: GhExecInput): Promise<GhExecResult> => {
    calls.push({ args: input.args, token: input.token });
    const args = input.args;
    const verb = args[0];
    const action = args[1];
    if (verb !== 'pr') {
      return { stdout: '{}', truncated: false };
    }
    if (action === 'create') {
      state.createdPr = true;
      state.prState = 'OPEN';
      state.mergedAt = null;
      return { stdout: PR_URL, truncated: false };
    }
    if (action === 'view') {
      return { stdout: buildPrJson(), truncated: false };
    }
    if (action === 'list') {
      // findByBranch — return empty unless a PR has been created
      if (!state.createdPr) {
        return { stdout: '[]', truncated: false };
      }
      return { stdout: `[${buildPrJson()}]`, truncated: false };
    }
    if (action === 'merge') {
      state.prState = 'MERGED';
      state.mergedAt = '2026-06-17T00:00:00.000Z';
      return { stdout: '', truncated: false };
    }
    if (action === 'edit') {
      return { stdout: '', truncated: false };
    }
    return { stdout: '{}', truncated: false };
  };

  return {
    executeGh,
    state,
    calls,
    setMerged(): void {
      state.prState = 'MERGED';
      state.mergedAt = '2026-06-17T00:00:00.000Z';
    },
    setClosed(): void {
      state.prState = 'CLOSED';
      state.mergedAt = null;
    }
  };
}

// ---------------------------------------------------------------------------
// Mock spec-freeze dependencies — no real git, no real filesystem
// ---------------------------------------------------------------------------

function makeSpecFreezeDeps(opts: {
  artifactPath: string;
}): SpecFreezeDependencies {
  const artifact = {
    id: 'art_freeze_1',
    runId: 'placeholder',
    owner,
    tenant: 'tenant_dev',
    kind: 'feature_spec' as const,
    canonicalRecord: 'file' as const,
    location: opts.artifactPath,
    cachedStatus: 'approved' as const,
    publicationRefs: [],
    createdAt: '2026-06-17T00:00:00.000Z',
    updatedAt: '2026-06-17T00:00:00.000Z'
  };
  const specFileContents = [
    '---',
    'created: 2026-06-10',
    'last_updated: 2026-06-11',
    'status: approved',
    'specced_by: autocatalyst',
    '---',
    '# Feature Spec',
    '',
    'Spec body.',
    ''
  ].join('\n');

  return {
    artifacts: {
      create: vi.fn(),
      findById: vi.fn(),
      listByRun: vi.fn(),
      findByRunAndKind: vi.fn().mockResolvedValue(artifact),
      updateCachedStatus: vi.fn().mockResolvedValue({ ...artifact, cachedStatus: 'published' as const })
    } as unknown as SpecFreezeDependencies['artifacts'],
    filesystem: {
      writeFile: vi.fn().mockResolvedValue(undefined),
      readFile: vi.fn().mockResolvedValue(specFileContents)
    },
    git: {
      reviewerPolicy: defaultReviewerWorkspacePolicy,
      commitFiles: vi.fn().mockResolvedValue({
        commitSha: 'abc1234567890123456789012345678901234567',
        changedFileCount: 1,
        changedFilePaths: [opts.artifactPath]
      }),
      listFilesAtRef: vi.fn().mockResolvedValue([]),
      readFileAtRef: vi.fn().mockResolvedValue(null),
      captureCheckpointRef: vi.fn().mockResolvedValue({
        ref: 'refs/autocatalyst/checkpoints/test',
        commitSha: 'abc1234567890123456789012345678901234567'
      })
    },
    clock: () => '2026-06-17T00:00:00.000Z'
  };
}

// ---------------------------------------------------------------------------
// Polling helper
// ---------------------------------------------------------------------------

async function waitFor<T>(
  read: () => Promise<T>,
  predicate: (value: T) => boolean,
  timeoutMs = 5000,
  label = 'condition'
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let last: T | undefined;
  while (Date.now() < deadline) {
    last = await read();
    if (predicate(last)) return last;
    await new Promise<void>((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`Timed out waiting for ${label}. Last: ${JSON.stringify(last)}`);
}

// ---------------------------------------------------------------------------
// Setup helper — provisions a full orchestrator + control plane with all PR deps
// ---------------------------------------------------------------------------

interface LifecycleHarness {
  readonly database: ReturnType<typeof createSqliteDatabase>;
  readonly domainRepos: ReturnType<typeof createDrizzleDomainRepositories>;
  readonly orchestrator: DefaultOrchestrator;
  readonly fakeGh: FakeGhHandle;
  readonly project: { id: string };
  readonly run: { id: string };
  readonly branch: string;
}

async function setupLifecycle(opts: {
  unitOfWork: RunUnitOfWork;
  runWorkspaceGit?: Pick<RunWorkspaceGitPort, 'getChangedFiles'>;
}): Promise<LifecycleHarness> {
  const now = '2026-06-17T00:00:00.000Z';
  const database = createSqliteDatabase({ path: ':memory:' });
  await migrateSqliteDatabase(database);
  const domainRepos = createDrizzleDomainRepositories(database);

  // 1. Project with code-host setting bound to a credentialRef
  const project = await domainRepos.projects.create({
    owner,
    tenant: 'tenant_dev',
    displayName: 'PR Lifecycle Integration Project',
    repoUrl: `https://github.com/${REPO_SLUG}`,
    hostRepository: { provider: 'github', owner: REPO_OWNER, name: REPO_NAME, url: `https://github.com/${REPO_SLUG}` },
    workspaceRootOverride: null,
    issueTrackerSetting: null,
    codeHostSetting: { provider: 'github', credentialRef: { id: 'cred_1', purpose: 'code_host' } },
    credentialRefs: []
  });

  // 2. Seed the run directly at implementation.human_review using the ingress.
  // We will manually insert prior step records (notably implementation.build)
  // with the cumulative summary checkpoint so the pr.open handler can find it.
  const seed = await new DrizzleConversationIngressRepository(database)
    .createConversationTopicMessageAndRun({
      conversation: {
        projectId: project.id,
        owner,
        tenant: 'tenant_dev',
        identity: 'pr-lifecycle-test',
        activeTopicId: null
      },
      topic: {
        owner,
        tenant: 'tenant_dev',
        title: 'PR Lifecycle Topic',
        kind: 'main'
      },
      message: {
        owner,
        tenant: 'tenant_dev',
        author: owner,
        direction: 'inbound',
        body: 'drive a PR lifecycle'
      },
      run: {
        owner,
        tenant: 'tenant_dev',
        workKind: 'feature',
        currentStep: 'implementation.human_review',
        terminal: false
      },
      runStep: {
        phase: 'implementation',
        step: 'implementation.human_review',
        role: 'none',
        startedAt: now,
        endedAt: null,
        durationMs: null
      }
    });

  const runId = seed.run.id;
  const branch = `feature/${runId.slice(0, 8)}`;

  // 3. Insert a prior implementation.build run step carrying the cumulative summary
  const buildStep = await domainRepos.runSteps.create({
    runId,
    phase: 'implementation',
    step: 'implementation.build',
    role: 'none',
    startedAt: now,
    endedAt: now,
    durationMs: 1000,
    occurrence: { index: 0, attempt: 1 }
  });
  const cumulativeSummary = {
    kind: 'cumulative_implementation_summary' as const,
    cumulativeSummary: 'Added new auth module with JWT support.',
    changedFiles: ['src/auth.ts', 'src/auth.spec.ts'],
    validationSummary: ['All tests pass'],
    followUps: [],
    nonGoals: [],
    sourceRoundCount: 2,
    completedAt: now
  };
  await domainRepos.runSteps.updateCheckpoint({
    runStepId: buildStep.id,
    runId,
    tenant: 'tenant_dev',
    checkpointResult: cumulativeSummary as unknown as Parameters<typeof domainRepos.runSteps.updateCheckpoint>[0]['checkpointResult']
  });

  // 4. Insert workspace metadata so the pr.open handler can find the repo root and branch
  await domainRepos.runWorkspaceMetadata.upsert({
    runId,
    workspaceHandle: branch,
    workspaceRepoRoot: '/tmp/fake-workspace',
    createdAt: now
  });

  // 5. Wire the github code-host adapter with a fake gh executor (no real subprocess)
  const fakeGh = makeFakeGh({ branch });
  const adapter = createGitHubCodeHostAdapter({
    executeGh: fakeGh.executeGh,
    git: { pushBranch: vi.fn().mockResolvedValue(undefined) }
  });
  const codeHosts = createCodeHostRegistry([
    { provider: 'github', create: () => adapter }
  ]);
  const resolveCredential = async (_ref: unknown): Promise<CodeHostCredential> => ({ token: TEST_TOKEN });

  const pullRequestOpenDependencies: PullRequestOpenWiringDependencies = {
    conversations: domainRepos.conversations,
    topics: domainRepos.topics,
    projects: domainRepos.projects,
    pullRequests: domainRepos.pullRequests,
    codeHosts,
    resolveCredential,
    ...(opts.runWorkspaceGit !== undefined ? { runWorkspaceGit: opts.runWorkspaceGit } : {})
  };

  const specFreezeDependencies = makeSpecFreezeDeps({
    artifactPath: 'context-human/specs/feature-pr-lifecycle.md'
  });

  const eventBus = new InMemoryRunEventBus();
  const dispatchQueue = new RunDispatchQueue({ maxConcurrent: 2 });
  const orchestrator = new DefaultOrchestrator({
    runs: domainRepos.runs,
    conversationIngress: new DrizzleConversationIngressRepository(database),
    events: eventBus,
    dispatchQueue,
    unitOfWork: opts.unitOfWork,
    autoDispatch: { enabled: true },
    runSteps: domainRepos.runSteps,
    runWorkspaceMetadata: domainRepos.runWorkspaceMetadata,
    specFreezeDependencies,
    pullRequestOpenDependencies,
    feedbackLifecycleDependencies: {
      feedback: domainRepos.feedback,
      ids: () => `fb_${Math.random().toString(36).slice(2)}`,
      clock: () => now
    },
    resolveWorkspaceContext: async () => ({
      workspaceRepoRoot: '/tmp/fake-workspace',
      workspaceHandle: branch
    }),
    clock: () => now
  });

  return {
    database,
    domainRepos,
    orchestrator,
    fakeGh,
    project: { id: project.id },
    run: { id: runId },
    branch
  };
}

// ---------------------------------------------------------------------------
// pr.finalize result fixtures
// ---------------------------------------------------------------------------

const prFinalizeAdvanceResult = {
  directive: 'advance' as const,
  reconciledSummary: 'Adds JWT-based authentication.',
  titleSubject: 'add JWT authentication',
  validationSummary: ['All tests pass'],
  findings: [] as Array<{ severity: 'blocker' | 'warning' | 'info'; summary: string; target?: string }>
};

const prFinalizeReviseResult = {
  directive: 'revise' as const,
  validationSummary: [] as string[],
  findings: [
    {
      severity: 'blocker' as const,
      summary: 'The auth module does not handle expired tokens.',
      target: 'implementation'
    }
  ]
};

// ---------------------------------------------------------------------------
// Test 1 — happy path
// ---------------------------------------------------------------------------

describe('PR lifecycle integration: happy path', () => {
  it(
    'advances through pr.finalize → spec freeze → pr.open → pr.human_review → detectMerges → done',
    async () => {
      const unitOfWork: RunUnitOfWork = {
        run: async ({ run }) => {
          if (run.currentStep === 'pr.finalize') {
            return { directive: 'advance', result: prFinalizeAdvanceResult };
          }
          return { directive: 'advance' };
        }
      };

      const harness = await setupLifecycle({ unitOfWork });
      try {
        const { orchestrator, domainRepos, fakeGh, run: runRef, branch } = harness;

        // Manually advance implementation.human_review (human gate) with origin='human'
        await orchestrator.applyDirective({
          runId: runRef.id,
          directive: 'advance',
          tenant: 'tenant_dev',
          origin: 'human',
          principal: hardcodedDevelopmentPrincipal
        });

        // Auto-dispatch will then drive: pr.finalize (AI step) → spec freeze → pr.open
        // (system step) → pr.human_review (human, halt). Wait until we reach pr.human_review.
        const haltedRun = await waitFor(
          async () => {
            const r = await domainRepos.runs.findById(runRef.id);
            if (r === null) throw new Error('run missing');
            return r;
          },
          (r) => r.currentStep === 'pr.human_review',
          7000,
          'pr.human_review'
        );
        expect(haltedRun.currentStep).toBe('pr.human_review');
        expect(haltedRun.terminal).toBe(false);

        // The fake gh adapter must have created a PR in the OPEN state.
        const createdPrCall = fakeGh.calls.find((c) => c.args[0] === 'pr' && c.args[1] === 'create');
        expect(createdPrCall).toBeDefined();
        // The title argument should be the conventional title built from the pr.finalize subject.
        const titleIdx = createdPrCall!.args.indexOf('--title');
        expect(titleIdx).toBeGreaterThan(-1);
        const title = createdPrCall!.args[titleIdx + 1];
        expect(title).toBe('feat: add JWT authentication');
        // Body should contain the reconciled summary.
        const bodyIdx = createdPrCall!.args.indexOf('--body');
        const body = createdPrCall!.args[bodyIdx + 1] ?? '';
        expect(body).toContain('Adds JWT-based authentication.');
        // Body should include changed file list.
        expect(body).toContain('src/auth.ts');
        // Repo slug
        expect(createdPrCall!.args.indexOf('--repo')).toBeGreaterThan(-1);
        expect(createdPrCall!.args[createdPrCall!.args.indexOf('--repo') + 1]).toBe(REPO_SLUG);
        // Branch and base
        expect(createdPrCall!.args[createdPrCall!.args.indexOf('--head') + 1]).toBe(branch);
        expect(createdPrCall!.args[createdPrCall!.args.indexOf('--base') + 1]).toBe('main');
        // Token is never leaked into args.
        for (const arg of createdPrCall!.args) {
          expect(arg).not.toContain(TEST_TOKEN);
        }

        // A pull-request record must exist in the open state at this point.
        const openPr = await domainRepos.pullRequests.findByRun(runRef.id);
        expect(openPr).not.toBeNull();
        expect(openPr!.state).toBe('open');
        expect(openPr!.number).toBe(PR_NUMBER);
        expect(openPr!.url).toBe(PR_URL);
        expect(openPr!.provider).toBe('github');

        // Now flip the provider state to MERGED and run detectMerges.
        fakeGh.setMerged();
        const reconciliation = await orchestrator.detectMerges('tenant_dev');
        expect(reconciliation.merged).toBe(1);
        expect(reconciliation.failed).toBe(0);

        // Wait for the run to reach `done` and become terminal.
        const finalRun = await waitFor(
          async () => {
            const r = await domainRepos.runs.findById(runRef.id);
            if (r === null) throw new Error('run missing');
            return r;
          },
          (r) => r.terminal === true,
          5000,
          'terminal run'
        );
        expect(finalRun.currentStep).toBe('done');
        expect(finalRun.terminal).toBe(true);

        // PR record state must be merged.
        const mergedPr = await domainRepos.pullRequests.findByRun(runRef.id);
        expect(mergedPr).not.toBeNull();
        expect(mergedPr!.state).toBe('merged');
      } finally {
        harness.database.close();
      }
    },
    20000
  );
});

// ---------------------------------------------------------------------------
// Test 1b — pr.finalize {} recovery
// ---------------------------------------------------------------------------

describe('PR lifecycle integration: pr.finalize {} recovery', () => {
  it(
    'recovers from empty {} pr.finalize result and advances toward pr.open',
    async () => {
      const unitOfWork: RunUnitOfWork = {
        run: async ({ run }) => {
          if (run.currentStep === 'pr.finalize') {
            // {} means "no blockers" — should normalize to { directive: 'advance', findings: [] }
            return { directive: 'advance', result: {} };
          }
          return { directive: 'advance' };
        }
      };

      const harness = await setupLifecycle({ unitOfWork });
      try {
        const { orchestrator, domainRepos, run: runRef } = harness;

        await orchestrator.applyDirective({
          runId: runRef.id,
          directive: 'advance',
          tenant: 'tenant_dev',
          origin: 'human',
          principal: hardcodedDevelopmentPrincipal
        });

        // Should advance past pr.finalize without pr_finalize_invalid_result
        const haltedRun = await waitFor(
          async () => {
            const r = await domainRepos.runs.findById(runRef.id);
            if (r === null) throw new Error('run missing');
            return r;
          },
          (r) => r.currentStep === 'pr.human_review' || r.terminal === true,
          7000,
          'pr.human_review or terminal'
        );

        // Must not have failed with pr_finalize_invalid_result
        expect(haltedRun.terminal).toBe(false);
        expect(haltedRun.currentStep).toBe('pr.human_review');
        expect((haltedRun as { failureReason?: string }).failureReason).toBeUndefined();

        // The pr.finalize checkpoint should contain the validated clean advance result
        const runSteps = await domainRepos.runSteps.listByRun(runRef.id);
        const prFinalizeStep = runSteps.find((s) => s.step === 'pr.finalize');
        expect(prFinalizeStep).toBeDefined();
        if (prFinalizeStep?.checkpointResult !== null && prFinalizeStep?.checkpointResult !== undefined) {
          const checkpoint = prFinalizeStep.checkpointResult as { directive?: string; findings?: unknown[] };
          expect(checkpoint.directive).toBe('advance');
          expect(checkpoint.findings).toEqual([]);
        }
      } finally {
        harness.database.close();
      }
    },
    10000
  );
});

// ---------------------------------------------------------------------------
// Test 1c — sparse {} finalize with real git-port paths
// ---------------------------------------------------------------------------

const SPARSE_FINALIZE_PATHS = [
  'packages/core/src/pr-content.ts',
  'packages/core/src/pr-open-handler.ts'
] as const;

describe('PR lifecycle integration: sparse {} finalize opens PR with real content', () => {
  it(
    'opens a PR with a conventional title and real file paths from getChangedFiles when pr.finalize returns {}',
    async () => {
      const fakeRunWorkspaceGit: Pick<RunWorkspaceGitPort, 'getChangedFiles'> = {
        getChangedFiles: vi.fn().mockResolvedValue([
          { path: SPARSE_FINALIZE_PATHS[0], status: 'modified' },
          { path: SPARSE_FINALIZE_PATHS[1], status: 'modified' }
        ])
      };

      const unitOfWork: RunUnitOfWork = {
        run: async ({ run }) => {
          if (run.currentStep === 'pr.finalize') {
            // Sparse {} — no title, no summary, no findings.
            return { directive: 'advance', result: {} };
          }
          return { directive: 'advance' };
        }
      };

      const harness = await setupLifecycle({ unitOfWork, runWorkspaceGit: fakeRunWorkspaceGit });
      try {
        const { orchestrator, domainRepos, fakeGh, run: runRef } = harness;

        await orchestrator.applyDirective({
          runId: runRef.id,
          directive: 'advance',
          tenant: 'tenant_dev',
          origin: 'human',
          principal: hardcodedDevelopmentPrincipal
        });

        const haltedRun = await waitFor(
          async () => {
            const r = await domainRepos.runs.findById(runRef.id);
            if (r === null) throw new Error('run missing');
            return r;
          },
          (r) => r.currentStep === 'pr.human_review' || r.terminal === true,
          7000,
          'pr.human_review or terminal'
        );

        expect(haltedRun.terminal).toBe(false);
        expect(haltedRun.currentStep).toBe('pr.human_review');

        const createCall = fakeGh.calls.find((c) => c.args[0] === 'pr' && c.args[1] === 'create');
        expect(createCall, 'gh pr create must have been called').toBeDefined();

        const titleIdx = createCall!.args.indexOf('--title');
        const title = createCall!.args[titleIdx + 1] ?? '';

        // Title must be a conventional commit title derived from changed paths — not a placeholder.
        expect(title).toMatch(/^feat: /u);
        expect(title).not.toMatch(/round \d+/iu);
        expect(title).not.toContain('implementation passed review');
        expect(title).not.toContain('file(s) changed');

        const bodyIdx = createCall!.args.indexOf('--body');
        const body = createCall!.args[bodyIdx + 1] ?? '';

        // Body must include the real git-port paths.
        expect(body).toContain(`- \`${SPARSE_FINALIZE_PATHS[0]}\``);
        expect(body).toContain(`- \`${SPARSE_FINALIZE_PATHS[1]}\``);

        // Body must not contain legacy placeholder text.
        expect(body).not.toMatch(/round \d+/iu);
        expect(body).not.toContain('implementation passed review');
        expect(body).not.toContain('file(s) changed');
      } finally {
        harness.database.close();
      }
    },
    15000
  );
});

// ---------------------------------------------------------------------------
// Test 2 — blocker path
// ---------------------------------------------------------------------------

describe('PR lifecycle integration: blocker path', () => {
  it(
    'routes back to implementation.human_review and records feedback without opening a PR',
    async () => {
      const unitOfWork: RunUnitOfWork = {
        run: async ({ run }) => {
          if (run.currentStep === 'pr.finalize') {
            return { directive: 'advance', result: prFinalizeReviseResult };
          }
          return { directive: 'advance' };
        }
      };

      const harness = await setupLifecycle({ unitOfWork });
      try {
        const { orchestrator, domainRepos, fakeGh, run: runRef } = harness;

        // Advance implementation.human_review with origin='human' → pr.finalize
        await orchestrator.applyDirective({
          runId: runRef.id,
          directive: 'advance',
          tenant: 'tenant_dev',
          origin: 'human',
          principal: hardcodedDevelopmentPrincipal
        });

        // Auto-dispatch fires pr.finalize. The 'revise' parsed directive routes the
        // run back to implementation.human_review and stamps Feedback for the blocker.
        const revisedRun = await waitFor(
          async () => {
            const r = await domainRepos.runs.findById(runRef.id);
            if (r === null) throw new Error('run missing');
            return r;
          },
          (r) => r.currentStep === 'implementation.human_review',
          7000,
          'implementation.human_review (revise loop)'
        );
        expect(revisedRun.currentStep).toBe('implementation.human_review');
        expect(revisedRun.terminal).toBe(false);

        // Feedback record must have been created with target = 'implementation'.
        const feedbackForRun = await domainRepos.feedback.listByRun(runRef.id);
        expect(feedbackForRun.length).toBeGreaterThanOrEqual(1);
        expect(feedbackForRun.some((f) => f.target === 'implementation')).toBe(true);

        // No PR record must exist — the code-host adapter must not have been called for create.
        const prRecord = await domainRepos.pullRequests.findByRun(runRef.id);
        expect(prRecord).toBeNull();
        const createCall = fakeGh.calls.find((c) => c.args[0] === 'pr' && c.args[1] === 'create');
        expect(createCall).toBeUndefined();
      } finally {
        harness.database.close();
      }
    },
    20000
  );
});

// ---------------------------------------------------------------------------
// Test 3 — summary from convergence rounds (proves the real folding path)
// ---------------------------------------------------------------------------

describe('PR lifecycle integration: PR body from convergence-round folding', () => {
  it(
    'builds PR body from implementer disposition summaries through real orchestrator folding, not injected summary',
    async () => {
      const now = '2026-06-17T00:00:00.000Z';
      const database = createSqliteDatabase({ path: ':memory:' });
      await migrateSqliteDatabase(database);
      const domainRepos = createDrizzleDomainRepositories(database);

      const project = await domainRepos.projects.create({
        owner,
        tenant: 'tenant_dev',
        displayName: 'Folding Test Project',
        repoUrl: `https://github.com/${REPO_SLUG}`,
        hostRepository: { provider: 'github', owner: REPO_OWNER, name: REPO_NAME, url: `https://github.com/${REPO_SLUG}` },
        workspaceRootOverride: null,
        issueTrackerSetting: null,
        codeHostSetting: { provider: 'github', credentialRef: { id: 'cred_1', purpose: 'code_host' } },
        credentialRefs: []
      });

      // Run starts at implementation.build — no pre-formed cumulative summary injected.
      // The orchestrator must build the summary from the convergence rounds.
      const seed = await new DrizzleConversationIngressRepository(database)
        .createConversationTopicMessageAndRun({
          conversation: {
            projectId: project.id,
            owner,
            tenant: 'tenant_dev',
            identity: 'folding-test',
            activeTopicId: null
          },
          topic: {
            owner,
            tenant: 'tenant_dev',
            title: 'Folding Test Topic',
            kind: 'main'
          },
          message: {
            owner,
            tenant: 'tenant_dev',
            author: owner,
            direction: 'inbound',
            body: 'prove summary folding'
          },
          run: {
            owner,
            tenant: 'tenant_dev',
            workKind: 'feature',
            currentStep: 'implementation.build',
            terminal: false
          },
          runStep: {
            phase: 'implementation',
            step: 'implementation.build',
            role: 'none',
            startedAt: now,
            endedAt: null,
            durationMs: null
          }
        });

      const runId = seed.run.id;
      const branch = `feature/${runId.slice(0, 8)}`;

      await domainRepos.runWorkspaceMetadata.upsert({
        runId,
        workspaceHandle: branch,
        workspaceRepoRoot: '/tmp/fake-workspace',
        createdAt: now
      });

      // The disposition summary is what the implementer wrote — this must appear in the PR body.
      const IMPL_SUMMARY_ROUND1 = 'Added JWT authentication middleware with token refresh';
      const IMPL_SUMMARY_ROUND2 = 'Fixed token expiry edge case in refresh flow';
      const CHANGED_FILES_ROUND1 = [
        'packages/core/src/auth.ts',
        'packages/core/src/auth.spec.ts',
        'packages/core/src/jwt.ts',
        'packages/core/src/jwt.spec.ts'
      ];
      const CHANGED_FILES_ROUND2 = [
        'packages/core/src/auth.ts',
        'packages/core/src/token-expiry.ts'
      ];

      // Mock convergence engine returns two rounds with implementer disposition summaries
      // and real changed file paths. The orchestrator folds them into a cumulative summary.
      const convergenceCheckpoint: ConvergenceCheckpoint = {
        kind: 'convergence_review',
        step: 'implementation.build',
        maxRounds: 3,
        routing: { distinct: false },
        rounds: [
          {
            round: 1,
            changedFileCount: CHANGED_FILES_ROUND1.length,
            changedFilePaths: CHANGED_FILES_ROUND1,
            findings: [],
            dispositions: [
              { disposition: 'fixed', feedbackId: 'fb_round1', summary: IMPL_SUMMARY_ROUND1 }
            ],
            outcome: 'continue',
            altitude: 'build'
          },
          {
            round: 2,
            changedFileCount: CHANGED_FILES_ROUND2.length,
            changedFilePaths: CHANGED_FILES_ROUND2,
            findings: [],
            dispositions: [
              { disposition: 'fixed', feedbackId: 'fb_round2', summary: IMPL_SUMMARY_ROUND2 }
            ],
            outcome: 'converged',
            altitude: 'build'
          }
        ],
        outcome: 'converged',
        openFeedbackIds: [],
        lastPositions: {}
      };

      const mockConvergenceEngine: ConvergenceEngine = {
        run: async () => ({
          workResult: { directive: 'advance' },
          checkpointResult: convergenceCheckpoint
        })
      };

      // pr.finalize returns a clean result without a reconciled summary —
      // the body must be sourced entirely from the folded cumulative summary.
      const unitOfWork: RunUnitOfWork = {
        run: async ({ run: r }) => {
          if (r.currentStep === 'implementation.testing_guide') {
            return { directive: 'advance', result: { instructions: 'Inspect the build.', items: [{ text: 'Check it manually.' }] } };
          }
          if (r.currentStep === 'pr.finalize') {
            return {
              directive: 'advance',
              result: {
                directive: 'advance' as const,
                titleSubject: 'add JWT auth middleware',
                validationSummary: [] as string[],
                findings: [] as Array<{ severity: 'blocker' | 'warning' | 'info'; summary: string; target?: string }>
              }
            };
          }
          return { directive: 'advance' };
        }
      };

      const fakeGh = makeFakeGh({ branch });
      const adapter = createGitHubCodeHostAdapter({
        executeGh: fakeGh.executeGh,
        git: { pushBranch: vi.fn().mockResolvedValue(undefined) }
      });
      const codeHosts = createCodeHostRegistry([
        { provider: 'github', create: () => adapter }
      ]);
      const resolveCredential = async (_ref: unknown): Promise<CodeHostCredential> => ({ token: TEST_TOKEN });
      const pullRequestOpenDependencies: PullRequestOpenWiringDependencies = {
        conversations: domainRepos.conversations,
        topics: domainRepos.topics,
        projects: domainRepos.projects,
        pullRequests: domainRepos.pullRequests,
        codeHosts,
        resolveCredential
      };

      const specFreezeDependencies = makeSpecFreezeDeps({
        artifactPath: 'context-human/specs/feature-folding.md'
      });

      const eventBus = new InMemoryRunEventBus();
      const dispatchQueue = new RunDispatchQueue({ maxConcurrent: 2 });
      const orchestrator = new DefaultOrchestrator({
        runs: domainRepos.runs,
        conversationIngress: new DrizzleConversationIngressRepository(database),
        events: eventBus,
        dispatchQueue,
        unitOfWork,
        autoDispatch: { enabled: true },
        runSteps: domainRepos.runSteps,
        testingGuides: domainRepos.testingGuides,
        runWorkspaceMetadata: domainRepos.runWorkspaceMetadata,
        specFreezeDependencies,
        pullRequestOpenDependencies,
        convergenceEngine: mockConvergenceEngine,
        feedbackLifecycleDependencies: {
          feedback: domainRepos.feedback,
          ids: () => `fb_${Math.random().toString(36).slice(2)}`,
          clock: () => now
        },
        resolveWorkspaceContext: async () => ({
          workspaceRepoRoot: '/tmp/fake-workspace',
          workspaceHandle: branch
        }),
        clock: () => now
      });

      try {
        // Dispatch implementation.build — the convergence engine returns rounds with dispositions,
        // and the orchestrator folds them into a cumulative summary before advancing.
        await orchestrator.dispatch({ runId, tenant: 'tenant_dev' });

        // Wait until auto-dispatch moves the run past implementation.build → testing guide → implementation.human_review
        await waitFor(
          async () => {
            const r = await domainRepos.runs.findById(runId);
            if (r === null) throw new Error('run missing');
            return r;
          },
          (r) => r.currentStep === 'implementation.human_review',
          7000,
          'implementation.human_review after build'
        );

        // Human advances implementation.human_review → pr.finalize → pr.open
        await orchestrator.applyDirective({
          runId,
          directive: 'advance',
          tenant: 'tenant_dev',
          origin: 'human',
          principal: hardcodedDevelopmentPrincipal
        });

        // Wait for pr.open to complete and reach pr.human_review
        await waitFor(
          async () => {
            const r = await domainRepos.runs.findById(runId);
            if (r === null) throw new Error('run missing');
            return r;
          },
          (r) => r.currentStep === 'pr.human_review',
          7000,
          'pr.human_review after folded summary'
        );

        // Assert the PR body contains both round disposition summaries — not reviewer finding titles.
        const createCall = fakeGh.calls.find((c) => c.args[0] === 'pr' && c.args[1] === 'create');
        expect(createCall, 'gh pr create must have been called').toBeDefined();
        const bodyIdx = createCall!.args.indexOf('--body');
        const body = createCall!.args[bodyIdx + 1] ?? '';

        // Both rounds' implementer descriptions must appear in the PR body.
        expect(body).toContain(IMPL_SUMMARY_ROUND1);
        expect(body).toContain(IMPL_SUMMARY_ROUND2);
        // Changed files must appear as real repository-relative paths, not count placeholders.
        expect(body).toContain('packages/core/src/auth.ts');
        expect(body).toContain('packages/core/src/jwt.ts');
        expect(body).toContain('packages/core/src/token-expiry.ts');
        // Placeholder strings must not appear.
        expect(body).not.toMatch(/round \d+: \d+ file\(s\) changed/u);
        expect(body).not.toContain('implementation passed review');
      } finally {
        database.close();
      }
    },
    25000
  );
});

// ---------------------------------------------------------------------------
// Test 4 — real git port with real temp repo (proves production wiring)
// ---------------------------------------------------------------------------

const execFileAsync = promisify(execFile);

async function initGitRepo(dir: string): Promise<void> {
  await execFileAsync('git', ['init'], { cwd: dir });
  await execFileAsync('git', ['config', 'user.email', 'test@test.com'], { cwd: dir });
  await execFileAsync('git', ['config', 'user.name', 'Test'], { cwd: dir });
}

describe('PR lifecycle integration: real git port proves production wiring', () => {
  it(
    'opens a PR whose body contains file paths from a real git diff (no mocks for getChangedFiles)',
    async () => {
      // Step 1: create a real temporary git repo
      const realRepoDir = await mkdtemp(join(tmpdir(), 'ac-pr-lifecycle-real-git-'));
      try {
        await initGitRepo(realRepoDir);

        // Step 2: make a base commit so we have a parent to diff against
        await writeFile(join(realRepoDir, 'README.md'), '# base\n');
        await execFileAsync('git', ['add', '--all'], { cwd: realRepoDir });
        await execFileAsync('git', ['commit', '-m', 'base commit'], { cwd: realRepoDir });
        const { stdout: baseShaRaw } = await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: realRepoDir });
        const baseSha = baseShaRaw.trim();

        // Step 3: add real files that should appear in the PR body
        const REAL_FILES = [
          'packages/auth/src/login.ts',
          'packages/auth/src/logout.ts'
        ];
        await execFileAsync('git', ['config', 'core.protectNTFS', 'false'], { cwd: realRepoDir }).catch(() => undefined);
        // Create nested directories and files
        const { mkdir } = await import('node:fs/promises');
        await mkdir(join(realRepoDir, 'packages', 'auth', 'src'), { recursive: true });
        await writeFile(join(realRepoDir, 'packages', 'auth', 'src', 'login.ts'), 'export function login() {}\n');
        await writeFile(join(realRepoDir, 'packages', 'auth', 'src', 'logout.ts'), 'export function logout() {}\n');
        await execFileAsync('git', ['add', '--all'], { cwd: realRepoDir });
        await execFileAsync('git', ['commit', '-m', 'add auth module'], { cwd: realRepoDir });

        // Step 4: use the real port
        const realPort = createRunWorkspaceGitPort({ workspacesRoot: tmpdir() });

        // Step 5 & 6: set up the harness with real port, real workspaceRepoRoot, and provisionedBaseRef
        const unitOfWork: RunUnitOfWork = {
          run: async ({ run: r }) => {
            if (r.currentStep === 'pr.finalize') {
              // Sparse {} — no title, no summary, no findings.
              return { directive: 'advance', result: {} };
            }
            return { directive: 'advance' };
          }
        };

        const harness = await setupLifecycle({ unitOfWork, runWorkspaceGit: realPort });

        // Override the workspace metadata to point at the real repo and real base SHA
        const { domainRepos, run: runRef, branch } = harness;
        const now = '2026-06-17T00:00:00.000Z';
        await domainRepos.runWorkspaceMetadata.upsert({
          runId: runRef.id,
          workspaceHandle: branch,
          workspaceRepoRoot: realRepoDir,
          provisionedBaseRef: baseSha,
          createdAt: now
        });

        try {
          const { orchestrator, fakeGh } = harness;

          // Step 7: run the PR lifecycle with sparse {} pr.finalize
          await orchestrator.applyDirective({
            runId: runRef.id,
            directive: 'advance',
            tenant: 'tenant_dev',
            origin: 'human',
            principal: hardcodedDevelopmentPrincipal
          });

          await waitFor(
            async () => {
              const r = await domainRepos.runs.findById(runRef.id);
              if (r === null) throw new Error('run missing');
              return r;
            },
            (r) => r.currentStep === 'pr.human_review' || r.terminal === true,
            10000,
            'pr.human_review or terminal'
          );

          // Step 8 & 9: assert that real git diff paths appear in PR body
          const createCall = fakeGh.calls.find((c) => c.args[0] === 'pr' && c.args[1] === 'create');
          expect(createCall, 'gh pr create must have been called').toBeDefined();

          const titleIdx = createCall!.args.indexOf('--title');
          const title = createCall!.args[titleIdx + 1] ?? '';

          // Title must be a conventional commit title — not a placeholder.
          expect(title).toMatch(/^feat: /u);
          expect(title).not.toMatch(/round \d+/iu);
          expect(title).not.toContain('implementation passed review');
          expect(title).not.toContain('file(s) changed');

          const bodyIdx = createCall!.args.indexOf('--body');
          const body = createCall!.args[bodyIdx + 1] ?? '';

          // Body must contain the EXACT paths from the real git diff.
          expect(body).toContain(`- \`${REAL_FILES[0]}\``);
          expect(body).toContain(`- \`${REAL_FILES[1]}\``);

          // Body must not contain placeholder text.
          expect(body).not.toMatch(/round \d+/iu);
          expect(body).not.toContain('implementation passed review');
          expect(body).not.toContain('file(s) changed');
        } finally {
          harness.database.close();
        }
      } finally {
        // Step 10: clean up the temp dir
        await rm(realRepoDir, { recursive: true, force: true });
      }
    },
    20000
  );
});

// ---------------------------------------------------------------------------
// Helper — build a Fastify app wrapping the control plane service
// ---------------------------------------------------------------------------

async function buildReconcileApp(
  harness: LifecycleHarness,
  opts?: { ticker?: { enabled: true; intervalMs: number; tenant: string } }
): Promise<FastifyInstance> {
  const now = '2026-06-17T00:00:00.000Z';
  const policy = permissivePolicyDecisionPoint;
  const eventBus = new InMemoryRunEventBus();

  const controlPlane = new DefaultControlPlaneService({
    orchestrator: harness.orchestrator,
    runs: harness.domainRepos.runs,
    runSteps: harness.domainRepos.runSteps,
    events: eventBus,
    policy,
    artifacts: harness.domainRepos.artifacts,
    feedback: harness.domainRepos.feedback,
    runWorkspaceMetadata: harness.domainRepos.runWorkspaceMetadata,
    // stub — filesystem is unused by the reconciliation code path
    workspaceFilesystem: { readFile: async () => '', writeFile: async () => undefined } as unknown as WorkspaceFileSystemPort,
    feedbackLifecycle: {
      feedback: harness.domainRepos.feedback,
      ids: () => `fb_${Math.random().toString(36).slice(2)}`,
      clock: () => now
    },
    projects: harness.domainRepos.projects,
    issueReferenceIntakeResolver: { lookup: vi.fn(), resolve: vi.fn() },
    pullRequests: harness.domainRepos.pullRequests,
    sessions: harness.domainRepos.sessions
  });

  const app = Fastify({ logger: false });
  await registerControlPlaneRoutes(app, {
    health: { isDatabaseReachable: async () => true },
    auth: { bearerToken: RECONCILE_TEST_BEARER_TOKEN },
    policy,
    probeResources: new DrizzleProbeResourceRepository(harness.database),
    configurationRecords: new DrizzleConfigurationRecordRepository(harness.database),
    secrets: new SqliteSecretStore(harness.database),
    controlPlane
  });

  if (opts?.ticker?.enabled === true) {
    const systemPrincipal: NonModelPrincipal = {
      kind: 'system',
      id: 'principal_system_reconciliation',
      tenantId: opts.ticker.tenant
    };
    const ticker = createPullRequestReconciliationTicker({
      controlPlane,
      principal: systemPrincipal,
      tenant: opts.ticker.tenant,
      intervalMs: opts.ticker.intervalMs
    });
    ticker.start();
    app.addHook('onClose', async () => { ticker.stop(); });
  }

  return app;
}

// ---------------------------------------------------------------------------
// Test 4 — endpoint-driven reconciliation
// ---------------------------------------------------------------------------

describe('PR lifecycle integration: endpoint-driven reconciliation', () => {
  it('advances run from pr.human_review to done via POST /v1/pull-requests/reconcile', async () => {
    const unitOfWork: RunUnitOfWork = {
      run: async ({ run }) => {
        if (run.currentStep === 'pr.finalize') {
          return { directive: 'advance', result: prFinalizeAdvanceResult };
        }
        return { directive: 'advance' };
      }
    };

    const harness = await setupLifecycle({ unitOfWork });
    let app: FastifyInstance | undefined;
    try {
      const { orchestrator, domainRepos, fakeGh, run: runRef } = harness;

      await orchestrator.applyDirective({
        runId: runRef.id,
        directive: 'advance',
        tenant: 'tenant_dev',
        origin: 'human',
        principal: hardcodedDevelopmentPrincipal
      });

      await waitFor(
        async () => {
          const r = await domainRepos.runs.findById(runRef.id);
          if (r === null) throw new Error('run missing');
          return r;
        },
        (r) => r.currentStep === 'pr.human_review',
        7000,
        'pr.human_review'
      );

      const openPr = await domainRepos.pullRequests.findByRun(runRef.id);
      expect(openPr).not.toBeNull();
      expect(openPr!.state).toBe('open');

      fakeGh.setMerged();

      app = await buildReconcileApp(harness);
      const authorization = { authorization: `Bearer ${RECONCILE_TEST_BEARER_TOKEN}` };
      const response = await app.inject({
        method: 'POST',
        url: pullRequestReconciliationPath,
        headers: authorization
      });

      expect(response.statusCode).toBe(reconcilePullRequestsSuccessStatusCode);
      expect(response.json()).toEqual({ checked: 0, merged: 1, closed: 0, failed: 0, timedOut: false });
      expect(response.body).not.toContain(TEST_TOKEN);

      await waitFor(
        async () => {
          const r = await domainRepos.runs.findById(runRef.id);
          if (r === null) throw new Error('run missing');
          return r;
        },
        (r) => r.terminal === true && r.currentStep === 'done',
        5000,
        'done'
      );

      const mergedPr = await domainRepos.pullRequests.findByRun(runRef.id);
      expect(mergedPr).not.toBeNull();
      expect(mergedPr!.state).toBe('merged');
    } finally {
      if (app !== undefined) await app.close();
      harness.database.close();
    }
  }, 20000);
});

// ---------------------------------------------------------------------------
// Test 5 — ticker-driven reconciliation via createControlPlaneServer
// ---------------------------------------------------------------------------

describe('PR lifecycle integration: ticker-driven reconciliation', () => {
  it('advances run from pr.human_review to done via background ticker (createControlPlaneServer)', async () => {
    const now = '2026-06-17T00:00:00.000Z';
    const fakeGh = makeFakeGh({ branch: 'feature/ticker-integration' });
    fakeGh.state.createdPr = true;
    fakeGh.setMerged();

    const tempDir = await mkdtemp(join(tmpdir(), 'ac-ticker-integration-'));
    const dbPath = join(tempDir, 'ticker-test.sqlite');
    let runId = '';

    {
      const seedDb = createSqliteDatabase({ path: dbPath });
      await migrateSqliteDatabase(seedDb);
      const seedRepos = createDrizzleDomainRepositories(seedDb);

      const project = await seedRepos.projects.create({
        owner,
        tenant: 'tenant_dev',
        displayName: 'Ticker Integration Project',
        repoUrl: `https://github.com/${REPO_SLUG}`,
        hostRepository: { provider: 'github', owner: REPO_OWNER, name: REPO_NAME, url: `https://github.com/${REPO_SLUG}` },
        workspaceRootOverride: null,
        issueTrackerSetting: null,
        codeHostSetting: { provider: 'github', credentialRef: { id: 'cred_ticker_test', purpose: 'code_host' } },
        credentialRefs: []
      });

      const seed = await new DrizzleConversationIngressRepository(seedDb)
        .createConversationTopicMessageAndRun({
          conversation: {
            projectId: project.id,
            owner,
            tenant: 'tenant_dev',
            identity: 'ticker-integration-test',
            activeTopicId: null
          },
          topic: { owner, tenant: 'tenant_dev', title: 'Ticker Integration Topic', kind: 'main' },
          message: { owner, tenant: 'tenant_dev', author: owner, direction: 'inbound', body: 'ticker integration' },
          run: { owner, tenant: 'tenant_dev', workKind: 'feature', currentStep: 'pr.human_review', terminal: false },
          runStep: {
            phase: 'pr',
            step: 'pr.human_review',
            role: 'none',
            startedAt: now,
            endedAt: null,
            durationMs: null
          }
        });
      runId = seed.run.id;
      const branch = `feature/${runId.slice(0, 8)}`;

      const buildStep = await seedRepos.runSteps.create({
        runId,
        phase: 'implementation',
        step: 'implementation.build',
        role: 'none',
        startedAt: now,
        endedAt: now,
        durationMs: 1000,
        occurrence: { index: 0, attempt: 1 }
      });
      await seedRepos.runSteps.updateCheckpoint({
        runStepId: buildStep.id,
        runId,
        tenant: 'tenant_dev',
        checkpointResult: {
          kind: 'cumulative_implementation_summary',
          cumulativeSummary: 'Added ticker test feature.',
          changedFiles: ['src/ticker.ts'],
          validationSummary: ['All tests pass'],
          followUps: [],
          nonGoals: [],
          sourceRoundCount: 1,
          completedAt: now
        } as unknown as Parameters<typeof seedRepos.runSteps.updateCheckpoint>[0]['checkpointResult']
      });

      await seedRepos.runWorkspaceMetadata.upsert({
        runId,
        workspaceHandle: branch,
        workspaceRepoRoot: '/tmp/fake-workspace',
        createdAt: now
      });

      await seedRepos.pullRequests.create({
        runId,
        owner,
        tenant: 'tenant_dev',
        provider: 'github',
        number: PR_NUMBER,
        url: PR_URL,
        state: 'open',
        branch
      });

      seedDb.close();
    }

    const TICKER_BEARER_TOKEN = 'ticker-integration-bearer-token';
    const app = await createControlPlaneServer({
      databasePath: dbPath,
      bearerToken: TICKER_BEARER_TOKEN,
      masterSecret: 'ticker-integration-master-secret',
      codeHost: { executeGh: fakeGh.executeGh },
      resolveCredential: async () => ({ token: TEST_TOKEN }),
      pullRequestReconciliationTicker: { enabled: true, intervalMs: 50, tenant: 'tenant_dev' }
    });

    try {
      const finalRun = await waitFor(
        async () => {
          const response = await app.inject({
            method: 'GET',
            url: `/v1/runs/${runId}`,
            headers: { authorization: `Bearer ${TICKER_BEARER_TOKEN}` }
          });
          return response.json() as { currentStep: string; terminal: boolean };
        },
        (r) => r.terminal === true && r.currentStep === 'done',
        7000,
        'done via createControlPlaneServer ticker'
      );
      expect(finalRun.currentStep).toBe('done');
      expect(finalRun.terminal).toBe(true);
    } finally {
      await app.close();
      await rm(tempDir, { recursive: true, force: true });
    }
  }, 20000);
});

// ---------------------------------------------------------------------------
// Test 6 — closed-without-merge containment
// ---------------------------------------------------------------------------

describe('PR lifecycle integration: closed-without-merge containment', () => {
  it('records closed state and fails run when PR is closed without merge', async () => {
    const unitOfWork: RunUnitOfWork = {
      run: async ({ run }) => {
        if (run.currentStep === 'pr.finalize') {
          return { directive: 'advance', result: prFinalizeAdvanceResult };
        }
        return { directive: 'advance' };
      }
    };

    const harness = await setupLifecycle({ unitOfWork });
    let app: FastifyInstance | undefined;
    try {
      const { orchestrator, domainRepos, fakeGh, run: runRef } = harness;

      await orchestrator.applyDirective({
        runId: runRef.id,
        directive: 'advance',
        tenant: 'tenant_dev',
        origin: 'human',
        principal: hardcodedDevelopmentPrincipal
      });

      await waitFor(
        async () => {
          const r = await domainRepos.runs.findById(runRef.id);
          if (r === null) throw new Error('run missing');
          return r;
        },
        (r) => r.currentStep === 'pr.human_review',
        7000,
        'pr.human_review'
      );

      const openPr = await domainRepos.pullRequests.findByRun(runRef.id);
      expect(openPr).not.toBeNull();
      expect(openPr!.state).toBe('open');

      fakeGh.setClosed();

      app = await buildReconcileApp(harness);
      const authorization = { authorization: `Bearer ${RECONCILE_TEST_BEARER_TOKEN}` };
      const response = await app.inject({
        method: 'POST',
        url: pullRequestReconciliationPath,
        headers: authorization
      });

      expect(response.statusCode).toBe(reconcilePullRequestsSuccessStatusCode);
      expect(response.json()).toMatchObject({ checked: 0, merged: 0, closed: 1 });
      expect(response.body).not.toContain(TEST_TOKEN);

      await waitFor(
        async () => {
          const r = await domainRepos.runs.findById(runRef.id);
          if (r === null) throw new Error('run missing');
          return r;
        },
        (r) => r.terminal === true,
        5000,
        'terminal run after closed PR'
      );

      const finalRun = await domainRepos.runs.findById(runRef.id);
      expect(finalRun).not.toBeNull();
      expect(finalRun!.currentStep).not.toBe('done');
      expect(finalRun!.failureReason).toBe('pull_request_closed_without_merge');

      const closedPr = await domainRepos.pullRequests.findByRun(runRef.id);
      expect(closedPr).not.toBeNull();
      expect(closedPr!.state).toBe('closed');
    } finally {
      if (app !== undefined) await app.close();
      harness.database.close();
    }
  }, 20000);
});

describe('PR refresh with a parked repair', () => {
  it.each(['repair lane', 'legacy CI attempt'] as const)('completes a merge after a recorded close: %s', async kind => {
    const database = createSqliteDatabase({ path: ':memory:' });
    try {
      await migrateSqliteDatabase(database);
      const repos = createDrizzleDomainRepositories(database);
      const ingress = new DrizzleConversationIngressRepository(database);
      const lanes = new DrizzleRepairLaneRepository(database);
      const legacy = new DrizzleRepairRepository(database);
      const tenant = owner.tenantId;
      const branch = 'feature/parked-repair';
      const headSha = 'a'.repeat(40);
      const startedAt = '2026-06-15T00:00:00.000Z';
      const closedAt = '2026-06-16T01:00:00.000Z';
      const mergedAt = '2026-06-17T02:00:00.000Z';
      const observedAt = '2026-06-17T03:00:00.000Z';
      let time = startedAt;
      const clock = () => time;
      const project = await repos.projects.create({
        owner, tenant, displayName: 'Parked repair', repoUrl: `https://github.com/${REPO_SLUG}`,
        hostRepository: { provider: 'github', owner: REPO_OWNER, name: REPO_NAME },
        workspaceRootOverride: null, issueTrackerSetting: null, credentialRefs: [],
        codeHostSetting: { provider: 'github', credentialRef: { id: 'host-secret', purpose: 'code_host' } }
      });
      const { run } = await ingress.createConversationTopicMessageAndRun({
        conversation: { projectId: project.id, owner, tenant, identity: 'parked repair', activeTopicId: null },
        topic: { owner, tenant, title: 'Parked repair', kind: 'main' },
        message: { owner, tenant, author: owner, direction: 'inbound', body: 'Parked repair' },
        run: { owner, tenant, workKind: 'chore', currentStep: 'pr.open', terminal: false },
        runStep: { phase: 'pr', step: 'pr.open', role: 'none', startedAt, endedAt: null, durationMs: null }
      });
      const scope = { runId: run.id, tenant };
      await repos.runWorkspaceMetadata.upsert({ runId: run.id, workspaceHandle: branch, workspaceRepoRoot: '/unused', createdAt: startedAt });
      const pr = await repos.pullRequests.create({ ...scope, owner, provider: 'github', number: PR_NUMBER, url: PR_URL, branch, state: 'open' });
      const gate = await applyRunDirective({ runs: repos.runs, runId: run.id, directive: 'advance', clock,
        publicationProvenance: { pullRequestId: pr.id, headSha } });

      let state: PullRequest['state'] = 'merged';
      const unused = async (): Promise<never> => { throw new Error('Unexpected repair work or host write'); };
      const orchestrator = new DefaultOrchestrator({
        runs: repos.runs, runSteps: repos.runSteps, conversationIngress: ingress, clock,
        events: new InMemoryRunEventBus(), dispatchQueue: new RunDispatchQueue({ maxConcurrent: 1 }),
        autoDispatch: { enabled: false },
        pullRequestOpenDependencies: {
          projects: repos.projects, topics: repos.topics, conversations: repos.conversations, pullRequests: repos.pullRequests,
          resolveCredential: async () => ({ token: TEST_TOKEN }),
          codeHosts: createCodeHostRegistry([{ provider: 'github', create: () => ({
            create: unused, findByBranch: unused,
            read: async () => ({ provider: 'github', number: PR_NUMBER, url: PR_URL, state, branch,
              ...(state === 'merged' ? { mergedAt } : {}) })
          }) }]),
          repairLane: { store: lanes, engine: { run: unused }, cap: 2, ciLimit: 2 },
          repair: { repository: legacy, limit: 2, legacyAdmission: false }
        }
      });
      const refresh = () => orchestrator.refreshRunPullRequest(scope);
      const readActivity = createPrActivityReader({ repairs: legacy, laneActivity: lanes.activity.bind(lanes),
        pullRequests: repos.pullRequests, coverage: async () => 'ticker_disabled' });
      let parked: RunStep;
      if (kind === 'repair lane') {
        const admitted = await lanes.admit({ run: gate.run, origin: gate.runStep, observedPr: pr, now: time, cap: 2,
          returnStep: 'pr.finalize', evidence: { pr: { id: pr.id, repository: REPO_SLUG, base: 'main', branch, headSha },
            cause: { kind: 'pr_conflict', targetSha: 'b'.repeat(40) } } });
        expect(admitted?.code).toBe('repair_queued');
        const claimed = await lanes.claim((await lanes.active(run.id))!, 'worker', time);
        expect(claimed?.state).toBe('claimed');
        expect(await refresh()).toEqual({ kind: 'conflict', reason: 'run_busy' });
        parked = (await lanes.move({ attempt: claimed!, state: 'awaiting_human', position: 'human_review',
          nextStep: 'implementation.human_review', now: time }))!.runStep;
      } else {
        const admitted = await legacy.admit({ run: gate.run, pr, gateId: gate.runStep.id, headSha, baseRef: 'main', repository: REPO_SLUG,
          failures: [{ kind: 'check_run', id: '1', name: 'Tests', conclusion: 'failure' }], limit: 2, now: time, deadlineMs: Infinity });
        expect(admitted?.decision.state).toBe('queued');
        const running = await legacy.move({ from: admitted!.decision, state: 'running', now: time, ownerEpoch: 'worker' });
        expect(running?.decision.state).toBe('running');
        expect(await refresh()).toEqual({ kind: 'conflict', reason: 'run_busy' });
        parked = (await legacy.move({ from: running!.decision, state: 'awaiting_human', now: time,
          nextStep: 'implementation.awaiting_input', candidateSha: headSha }))!.transition!.runStep;
      }

      state = 'closed';
      time = closedAt;
      expect(await refresh()).toMatchObject({ kind: 'refreshed', run: { currentStep: parked.step },
        pullRequest: { id: pr.id, state: 'closed', updatedAt: closedAt } });
      if (kind === 'repair lane') expect(await lanes.active(run.id)).toMatchObject({ state: 'awaiting_human', stepId: parked.id });
      else expect(await legacy.listByRun(run.id, tenant)).toMatchObject([{ state: 'awaiting_human', currentStepId: parked.id }]);

      state = 'merged';
      time = observedAt;
      const merged = await refresh();
      expect(merged).toMatchObject({ kind: 'refreshed', run: { currentStep: 'done', terminal: true },
        pullRequest: { id: pr.id, state: 'merged', updatedAt: observedAt } });
      expect(await refresh()).toEqual(merged);
      expect(await lanes.active(run.id)).toBeNull();
      if (kind === 'legacy CI attempt') expect(await legacy.listByRun(run.id, tenant))
        .toMatchObject([{ state: 'superseded', currentStepId: null }]);
      const history = await repos.runSteps.listByRun(run.id);
      expect(history.find(step => step.id === parked.id)?.endedAt).toBe(observedAt);
      expect(history.filter(step => step.step === 'done')).toMatchObject([{ checkpointResult: {
        kind: 'pull_request_merged', sourceStepId: parked.id, mergedAt, observedAt,
        closedPullRequest: { number: PR_NUMBER, url: PR_URL, timestamp: closedAt }
      } }]);
      const activity = (await readActivity((await repos.runs.findById(run.id))!, history)).flatMap(step => step.systemActivity ?? []);
      expect(activity.filter(entry => entry.kind === 'pull_request_closed'))
        .toMatchObject([{ number: PR_NUMBER, url: PR_URL, timestamp: closedAt }]);
      expect(activity.filter(entry => entry.kind === 'pull_request_merged'))
        .toMatchObject([{ number: PR_NUMBER, url: PR_URL, timestamp: mergedAt, sourceStep: parked.step, source: 'refresh' }]);
    } finally {
      database.close();
    }
  });
});

describe('PR refresh through createControlPlaneServer', () => {
  const at = '2026-06-16T00:00:00.000Z';
  const mergedAt = '2026-06-17T00:00:00.000Z';
  const trackedIssue = { number: 19, title: 'Tracked', state: 'open' as const, body: '', labels: [],
    url: `https://github.com/${REPO_SLUG}/issues/19` };
  const urlFor = (number: number) => `https://github.com/${REPO_SLUG}/pull/${number}`;

  async function withRefreshServer(test: (fixtures: {
    app: FastifyInstance;
    service: ControlPlaneService;
    fakeGh: FakeGhHandle;
    projectId: string;
    refresh(runId: string): Promise<LightMyRequestResponse>;
    seedRun(label: string, step?: string, state?: PullRequest['state'] | null, archived?: boolean): Promise<string>;
    link(runId: string, url?: string): Promise<LightMyRequestResponse>;
    setFacts(number: number, facts: Record<string, unknown>): void;
    beforeNextHostRead(work: () => Promise<void>): void;
    repos: ReturnType<typeof createDrizzleDomainRepositories>;
    setPrincipal(principal: Principal): void;
    rejectHostRead(code: GhExecError['code']): void;
    failPrWrite(): void;
  }) => Promise<void>, guarded = false) {
    const dir = await mkdtemp(join(tmpdir(), 'ac-pr-refresh-'));
    const databasePath = join(dir, 'refresh.sqlite');
    const database = createSqliteDatabase({ path: databasePath });
    let app: FastifyInstance | undefined;
    try {
      await migrateSqliteDatabase(database);
      const masterSecret = 'refresh-integration-master-secret';
      const secretStore = new SqliteSecretStore(database);
      await secretStore.unlock(masterSecret);
      const { handle } = await secretStore.createSecret({ value: TEST_TOKEN });
      const repos = createDrizzleDomainRepositories(database);
      const project = await repos.projects.create({
        owner, tenant: owner.tenantId, displayName: 'Refresh integration project',
        repoUrl: `https://github.com/${REPO_SLUG}`,
        hostRepository: { provider: 'github', owner: REPO_OWNER, name: REPO_NAME },
        workspaceRootOverride: null, issueTrackerSetting: null, credentialRefs: [],
        codeHostSetting: { provider: 'github', credentialRef: { id: handle, purpose: 'code_host' } }
      });
      const branch = 'feature/refresh-integration';
      const fakeGh = makeFakeGh({ branch });
      const ingress = new DrizzleConversationIngressRepository(database);

      let nextPr = PR_NUMBER;
      const prFacts = new Map<number, Record<string, unknown>>();
      async function seedRun(label: string, step = 'pr.human_review', state: PullRequest['state'] | null = 'open', archived = false) {
        const { run } = await ingress.createConversationTopicMessageAndRun({
          conversation: { projectId: project.id, owner, tenant: owner.tenantId, identity: label, activeTopicId: null },
          topic: { owner, tenant: owner.tenantId, title: label, kind: 'main' },
          message: { owner, tenant: owner.tenantId, author: owner, direction: 'inbound', body: label },
          run: { owner, tenant: owner.tenantId, workKind: 'feature', currentStep: step,
            terminal: ['failed', 'canceled', 'done'].includes(step), trackedIssue },
          runStep: { phase: step.startsWith('implementation.') ? 'implementation' : step.startsWith('pr.') ? 'pr' : null, step, role: 'none', startedAt: at, endedAt: null, durationMs: null }
        });
        if (step === 'failed') asInternalSqliteDatabase(database).client.prepare('UPDATE runs SET failure_reason=? WHERE id=?')
          .run('runner_failed', run.id);
        if (archived) await repos.runs.setArchived(run.id, owner.tenantId, at);
        await repos.runWorkspaceMetadata.upsert({ runId: run.id, workspaceHandle: branch,
          workspaceRepoRoot: dir, provisionedBaseRef: 'main', createdAt: at });
        if (state !== null) {
          const number = nextPr++;
          await repos.pullRequests.create({ runId: run.id, owner, tenant: owner.tenantId, provider: 'github',
            number, url: urlFor(number), state: 'open', branch });
          if (state !== 'open') {
            await repos.pullRequests.updateState({ runId: run.id, tenant: owner.tenantId, state, updatedAt: at, expectedState: 'open' });
          }
        }
        return run.id;
      }

      let principal: Principal = owner;
      let readError: GhExecError['code'] | undefined;
      let beforeRead: (() => Promise<void>) | undefined;
      let service: ControlPlaneService | undefined;
      const bearerToken = 'targeted-refresh-token';
      const server = await createControlPlaneServer({
        databasePath, masterSecret, bearerToken,
        resolvePrincipal: () => principal,
        autoDispatch: { enabled: false },
        ...(guarded ? { workspaceRoots: { reposRoot: dir, workspacesRoot: dir } } : {}),
        pullRequestReconciliationTicker: { enabled: false, tenant: owner.tenantId, intervalMs: 50 },
        onControlPlaneReady: (ready) => { service = ready; },
        codeHost: {
          executeGh: async (input) => {
            if (readError !== undefined) throw new GhExecError(readError, 'SECRET_SENTINEL provider credential ' + TEST_TOKEN);
            const result = await fakeGh.executeGh(input);
            if (input.args[0] !== 'pr' || input.args[1] !== 'view') return result;
            const number = Number(input.args[2]);
            const facts = prFacts.get(number);
            if (facts?.['unreadable']) throw new GhExecError('gh_resource_not_found', 'SECRET_SENTINEL');
            const work = beforeRead;
            beforeRead = undefined;
            await work?.();
            return { ...result, stdout: JSON.stringify({ ...JSON.parse(result.stdout), number, url: urlFor(number),
              baseRefName: 'main', headRepository: { name: REPO_NAME }, headRepositoryOwner: { login: REPO_OWNER }, ...facts }) };
          }
        }
      });
      app = server;
      if (service === undefined) throw new Error('Control plane not ready');
      await test({
        app: server, service, fakeGh, projectId: project.id, repos,
        setFacts: (number, facts) => { prFacts.set(number, facts); },
        beforeNextHostRead: (work) => { beforeRead = work; },
        link: (runId, url = PR_URL) => server.inject({
          method: 'POST', url: `/v1/runs/${runId}/pull-request/link`,
          headers: { authorization: `Bearer ${bearerToken}`, 'content-type': 'application/json' }, payload: { url }
        }),
        refresh: (runId) => server.inject({
          method: 'POST', url: `/v1/runs/${runId}/pull-request/refresh`,
          headers: { authorization: `Bearer ${bearerToken}`, 'content-type': 'application/json' }, payload: '{}'
        }),
        seedRun,
        setPrincipal: (value) => { principal = value; },
        rejectHostRead: (code) => { readError = code; },
        failPrWrite: () => {
          asInternalSqliteDatabase(database).client.exec(
            "CREATE TRIGGER fail_done_write BEFORE INSERT ON run_steps WHEN NEW.step = 'done' " +
            "BEGIN SELECT RAISE(ABORT, 'SECRET_SENTINEL local write fault'); END;"
          );
        }
      });
    } finally {
      await app?.close();
      database.close();
      await rm(dir, { recursive: true, force: true });
    }
  }

  async function transitions(service: ControlPlaneService, runId: string) {
    const replay = await service.replayRunEvents({ principal: owner, tenant: owner.tenantId, runId, replay: 'retained' });
    if (replay.status !== 'ok') throw new Error('Expected retained replay');
    return replay.events.filter((event) => event.type === 'run_state_transition');
  }

  it('checks open, detects merge, and replays without contacting GitHub', async () => {
    await withRefreshServer(async ({ service, fakeGh, projectId, refresh, seedRun }) => {
      // Exercise the production pr.open resume path with an already-recorded open PR.
      const runId = await seedRun('merge', 'pr.open');
      const scope = { principal: owner, tenant: owner.tenantId, runId };
      await service.tick(scope);
      const getReads = () => fakeGh.calls.filter((call) => call.args[1] === 'view');
      // tick dispatches pr.open and also starts a detached batch check, even with the ticker off.
      await vi.waitFor(() => expect(getReads()).toHaveLength(2));
      const setupReads = getReads().length;
      const beforeRun = await service.getRun(scope);
      const beforePr = await service.getRunPullRequest(scope);
      const beforeEvents = await transitions(service, runId);
      expect(beforeRun.run).toMatchObject({ currentStep: 'pr.human_review', projectId, waitingOn: 'human', status: 'in_progress' });

      const open = await refresh(runId);
      expect(open.statusCode).toBe(200);
      expect(runPullRequestRefreshResponseSchema.parse(open.json())).toEqual({ ...beforeRun, ...beforePr });
      expect(await transitions(service, runId)).toEqual(beforeEvents);
      expect(getReads()).toHaveLength(setupReads + 1);
      expect(fakeGh.calls.at(-1)).toMatchObject({ args: expect.arrayContaining(['pr', 'view', String(PR_NUMBER), REPO_SLUG]), token: TEST_TOKEN });

      fakeGh.setMerged();
      const merged = await refresh(runId);
      expect(merged.statusCode).toBe(200);
      expect(runPullRequestRefreshResponseSchema.parse(merged.json())).toMatchObject({
        pullRequest: { state: 'merged' },
        run: { currentStep: 'done', terminal: true, status: 'done', waitingOn: 'none', projectId }
      });
      const reads = getReads();
      expect(reads).toHaveLength(setupReads + 2);
      expect(await transitions(service, runId)).toHaveLength(beforeEvents.length + 1);
      expect((await refresh(runId)).json()).toEqual(merged.json());
      expect(getReads()).toEqual(reads);
      expect(await transitions(service, runId)).toHaveLength(beforeEvents.length + 1);
    });
  }, 15000);

  it('masks foreign runs and records an unmerged close once, only failing at PR review', async () => {
    await withRefreshServer(async ({ service, fakeGh, refresh, seedRun, setPrincipal, rejectHostRead, repos }) => {
      const offGate = await seedRun('off-gate', 'implementation.human_review');
      const closeRun = await seedRun('close');
      const authRun = await seedRun('auth');
      expect((await refresh('missing')).statusCode).toBe(404);
      setPrincipal({ ...owner, tenantId: 'other_tenant' });
      expect((await refresh(closeRun)).statusCode).toBe(404);
      await expect(service.refreshRunPullRequest({
        principal: { kind: 'model', id: 'model_refresh', tenantId: owner.tenantId }, runId: closeRun
      })).rejects.toMatchObject({ code: 'forbidden' });
      expect(fakeGh.calls).toHaveLength(0);
      setPrincipal(owner);
      fakeGh.setClosed();
      for (const [runId, step] of [[offGate, 'implementation.human_review'], [closeRun, 'failed']] as const) {
        const result = await refresh(runId);
        expect(result.statusCode).toBe(200);
        expect(result.json()).toMatchObject({ pullRequest: { state: 'closed' }, run: { currentStep: step } });
        if (step === 'failed') expect(result.json().run.failureReason).toBe('pull_request_closed_without_merge');
        const recorded = await repos.pullRequests.findByRun(runId);
        expect((await refresh(runId)).json()).toEqual(result.json());
        expect(await repos.pullRequests.findByRun(runId)).toEqual(recorded);
        const { steps } = await service.listRunSteps({ principal: owner, tenant: owner.tenantId, runId });
        expect(steps.flatMap(step => step.systemActivity ?? []).filter(entry => entry.kind === 'pull_request_closed'))
          .toMatchObject([{ number: recorded?.number, timestamp: recorded?.updatedAt }]);
        expect(await transitions(service, runId)).toHaveLength(step === 'failed' ? 1 : 0);
      }
      rejectHostRead('gh_auth_failed');
      const response = await refresh(authRun);
      expect(response.statusCode).toBe(502);
      expect(response.json()).toMatchObject({ error: { code: 'pull_request_check_failed', details: { reason: 'authentication_failed' } } });
    });
  });

  it('does not report a SQLite write fault as a failed host check or as a successful merge', async () => {
    await withRefreshServer(async ({ service, fakeGh, refresh, seedRun, failPrWrite }) => {
      const runId = await seedRun('write-fault');
      const scope = { principal: owner, tenant: owner.tenantId, runId };
      const before = { ...await service.getRun(scope), ...await service.getRunPullRequest(scope) };
      const stepsBefore = await service.listRunSteps(scope);
      failPrWrite();
      fakeGh.setMerged();

      const result = await refresh(runId);
      expect(result.statusCode).toBe(500);
      expect(result.json()).toEqual({
        error: { code: 'internal_error', message: 'An internal server error occurred.' }
      });
      expect(fakeGh.calls.filter((call) => call.args[1] === 'view')).toHaveLength(1);
      expect({ ...await service.getRun(scope), ...await service.getRunPullRequest(scope) }).toEqual(before);
      expect(await service.listRunSteps(scope)).toEqual(stepsBefore);
      expect(await transitions(service, runId)).toHaveLength(0);
    });
  }, 15000);

  it('rechecks legacy merged rows and completes from the prior step without approving feedback', async () => {
    await withRefreshServer(async ({ service, fakeGh, refresh, seedRun, repos }) => {
      const runId = await seedRun('repair', 'implementation.human_review', 'merged');
      const scope = { principal: owner, tenant: owner.tenantId, runId };
      const feedback = await repos.feedback.create({
        runId, owner, tenant: owner.tenantId, target: 'implementation', status: 'open', title: 'Still open', body: 'Do not dispose',
        thread: [{ id: 'comment', author: owner, body: 'Do not dispose', createdAt: at }]
      });
      expect((await refresh(runId)).statusCode).toBe(502);
      fakeGh.setMerged();
      const result = await refresh(runId);
      expect(result.statusCode).toBe(200);
      expect(result.json()).toMatchObject({ run: { currentStep: 'done', status: 'done' }, pullRequest: { state: 'merged' } });
      expect((await refresh(runId)).json()).toEqual(result.json());
      expect(fakeGh.calls).toHaveLength(2);
      expect(await transitions(service, runId)).toHaveLength(1);
      expect(await repos.feedback.findById(feedback.id)).toEqual(feedback);
      const { steps } = await service.listRunSteps(scope);
      expect(steps).toHaveLength(2);
      expect(steps.find(step => step.step === 'implementation.human_review')).toMatchObject({
        endedAt: result.json().pullRequest.updatedAt, durationMs: expect.any(Number), checkpointResult: null
      });
      const done = steps.find(step => step.step === 'done');
      expect(done?.checkpointResult).toMatchObject({ kind: 'pull_request_merged', provider: 'github',
        number: PR_NUMBER, url: PR_URL, mergedAt, observedAt: result.json().pullRequest.updatedAt,
        source: 'refresh', sourceStep: 'implementation.human_review' });
      expect(result.json().pullRequest.updatedAt).not.toBe(mergedAt);
      expect(steps.flatMap(step => step.systemActivity ?? []).filter(entry => entry.kind === 'pull_request_merged')).toMatchObject([
        { kind: 'pull_request_merged', sourceStep: 'implementation.human_review', timestamp: mergedAt, url: PR_URL }
      ]);
    });
  });

  it('completes a rewound run without approving again or changing its open feedback', async () => {
    await withRefreshServer(async ({ service, fakeGh, seedRun, refresh, repos }) => {
      const runId = await seedRun('rewound', 'implementation.human_review');
      const scope = { principal: owner, tenant: owner.tenantId, runId };
      await repos.runs.recordRunStepTransition({ runId, expectedStep: 'implementation.human_review',
        currentStep: 'pr.human_review', terminal: false,
        runStep: { phase: 'pr', step: 'pr.human_review', role: 'none', startedAt: at, endedAt: null, durationMs: null } });
      const rewound = await service.setRunStep({ ...scope, request: { step: 'implementation.human_review' } });
      expect(rewound.run.currentStep).toBe('implementation.human_review');
      const feedback = await repos.feedback.create({
        runId, owner, tenant: owner.tenantId, target: 'implementation', status: 'open', title: 'Follow up', body: 'Open issue',
        thread: [{ id: 'comment', author: owner, body: 'Open issue', createdAt: at }]
      });
      fakeGh.setMerged();
      const merged = await refresh(runId);
      expect(merged.statusCode).toBe(200);
      expect(merged.json().run.currentStep).toBe('done');
      expect(await repos.feedback.findById(feedback.id)).toEqual(feedback);
      const steps = await repos.runSteps.listByRun(runId);
      const gate = steps.filter(step => step.step === 'implementation.human_review').at(-1)!;
      expect(gate.occurrence.attempt).toBe(2);
      expect(gate.endedAt).not.toBeNull();
      expect(steps.find(step => step.step === 'done')?.checkpointResult).toMatchObject({
        sourceStep: gate.step, sourceStepId: gate.id, mergedAt
      });
    });
  });

  it.each(['implementation.build', 'implementation.awaiting_input'])('completes an identity-matched idle draft at %s', async step => {
    await withRefreshServer(async ({ fakeGh, refresh, seedRun, setFacts, repos }) => {
      const runId = await seedRun('draft', step, null);
      const meta = (await repos.runWorkspaceMetadata.findByRunId(runId))!;
      const headSha = 'a'.repeat(40);
      const draft = { repository: REPO_SLUG, base: 'main', headSha };
      const pr = await repos.pullRequests.create({ runId, tenant: owner.tenantId, owner, provider: 'github',
        state: 'open', number: PR_NUMBER, url: PR_URL, branch: meta.workspaceHandle, draft });
      if (step === 'implementation.awaiting_input') {
        const gate = (await repos.runs.findLatestOpenRunStep({ runId, step }))!;
        await repos.runSteps.updateCheckpoint({ runId, tenant: owner.tenantId, runStepId: gate.id, expectedOpen: true,
          checkpointResult: { repairRecovery: {
            version: 1, runId, originStepId: gate.id, phase: 'decision', reason: 'verification_failed',
            candidateSha: headSha, targetSha: 'b'.repeat(40), declarationDigest: 'declaration', workspaceBinding: 'workspace',
            repository: REPO_SLUG, base: 'main', branch: meta.workspaceHandle, returnStep: 'implementation.testing_guide',
            placement: 'after_build', pr: { ...draft, id: pr.id, branch: meta.workspaceHandle, draft: true }
          } } });
      }
      fakeGh.setMerged();
      setFacts(PR_NUMBER, { headRefName: 'different-branch' });
      const mismatch = await refresh(runId);
      expect(mismatch.statusCode).toBe(409);
      expect((await repos.pullRequests.findByRun(runId))?.state).toBe('open');
      const nextRunId = step === 'implementation.build' ? await seedRun('draft-identity-match', step, null) : runId;
      if (nextRunId !== runId) {
        expect(await repos.runs.findById(runId)).toMatchObject({ currentStep: 'failed', failureReason: 'draft_binding_changed' });
        await repos.pullRequests.create({ runId: nextRunId, tenant: owner.tenantId, owner, provider: 'github',
          state: 'open', number: PR_NUMBER + 1, url: urlFor(PR_NUMBER + 1), branch: meta.workspaceHandle, draft });
      } else {
        expect((await repos.runs.findById(runId))?.currentStep).toBe(step);
        setFacts(PR_NUMBER, {});
      }
      const result = await refresh(nextRunId);
      expect(result.statusCode).toBe(200);
      expect(result.json()).toMatchObject({ run: { currentStep: 'done' }, pullRequest: { state: 'merged' } });
      expect(fakeGh.calls.map(call => call.args[1])).toEqual(['view', 'view']);
    }, true);
  });

  it('skips a completed pair on a second batch and completes a failed or canceled tracked run', async () => {
    await withRefreshServer(async ({ service, seedRun, fakeGh, repos }) => {
      const failed = await seedRun('failed', 'failed');
      const canceled = await seedRun('canceled', 'canceled');
      fakeGh.setMerged();
      const batch = () => service.reconcilePullRequests({ principal: owner, tenant: owner.tenantId });
      expect(await batch()).toMatchObject({ merged: 2, failed: 0 });
      expect(fakeGh.calls).toHaveLength(2);
      expect(await repos.runs.findById(failed)).toMatchObject({ currentStep: 'done', terminal: true, failureReason: 'runner_failed' });
      expect(await repos.runs.findById(canceled)).toMatchObject({ currentStep: 'done', terminal: true });
      expect(await batch()).toMatchObject({ checked: 0, merged: 0, failed: 0 });
      expect(fakeGh.calls).toHaveLength(2);
      expect(await transitions(service, failed)).toHaveLength(1);
      expect(await transitions(service, canceled)).toHaveLength(1);
    });
  });

  it.each(['failed', 'canceled'])('links a merged PR to an archived %s run without writing to the host', async step => {
    await withRefreshServer(async ({ service, fakeGh, link, seedRun, setFacts, repos }) => {
      const runId = await seedRun('no-pr', step, null, true);
      fakeGh.setMerged();
      setFacts(PR_NUMBER, { headRefName: 'renamed-after-squash', closingIssuesReferences: [{ url: trackedIssue.url }] });
      const workspace = await repos.runWorkspaceMetadata.findByRunId(runId);
      const retained = join(workspace!.workspaceRepoRoot, 'uncommitted.txt');
      await writeFile(retained, 'keep my work');
      const response = await link(runId);
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({ run: { currentStep: 'done', status: 'done', archivedAt: at,
        ...(step === 'failed' ? { failureReason: 'runner_failed' } : {}) }, pullRequest: { state: 'merged', number: PR_NUMBER } });
      expect(await repos.runWorkspaceMetadata.findByRunId(runId)).toEqual(workspace);
      expect(await readFile(retained, 'utf8')).toBe('keep my work');
      expect(fakeGh.calls.map(call => call.args[1])).toEqual(['view']);
      expect(fakeGh.calls[0]?.args).toEqual(expect.arrayContaining([REPO_SLUG, String(PR_NUMBER)]));
      expect(fakeGh.calls[0]?.args.at(-1)).toContain('closingIssuesReferences');
      expect((await link(runId)).json()).toEqual(response.json());
      expect(fakeGh.calls).toHaveLength(1);
      expect(await transitions(service, runId)).toHaveLength(1);
    });
  });

  it('links a same-repository branch and preserves a replaced PR and its close in Activity', async () => {
    await withRefreshServer(async ({ service, fakeGh, link, seedRun, setFacts }) => {
      const runId = await seedRun('replaced', 'failed', 'closed');
      const target = PR_NUMBER + 1;
      fakeGh.setMerged();
      setFacts(PR_NUMBER, { state: 'CLOSED', mergedAt: null });
      const response = await link(runId, urlFor(target));
      expect(response.statusCode).toBe(200);
      expect(fakeGh.calls.map(call => call.args[2])).toEqual([String(target), String(PR_NUMBER)]);
      const { steps } = await service.listRunSteps({ principal: owner, tenant: owner.tenantId, runId });
      const activity = steps.flatMap(step => step.systemActivity ?? []);
      expect(activity.filter(entry => entry.kind === 'pull_request_merged')).toMatchObject([{
        source: 'link', sourceStep: 'failed', timestamp: mergedAt, number: target, previousPullRequest: { url: PR_URL, number: PR_NUMBER }
      }]);
      expect(activity.filter(entry => entry.kind === 'pull_request_closed')).toMatchObject([{ url: PR_URL, timestamp: at }]);
    });
  });

  it('returns sanitized link refusal reasons and does not trust a fork branch or the input as a host destination', async () => {
    await withRefreshServer(async ({ fakeGh, link, seedRun, setFacts, setPrincipal, app }) => {
      const runId = await seedRun('refusals', 'failed');
      const live = await seedRun('active', 'pr.finalize', null);
      const target = PR_NUMBER + 5;
      const url = urlFor(target);
      const expectReason = async (promise: Promise<LightMyRequestResponse>, reason: string) => {
        const result = await promise;
        expect(result.statusCode).toBe(409);
        expect(result.json()).toMatchObject({ error: { code: 'conflict', details: { reason } } });
      };
      expect((await app.inject({ method: 'POST', url: `/v1/runs/${runId}/pull-request/link`, payload: { url } })).statusCode).toBe(401);
      expect((await link(runId, 'https://example.com/test/pull/1')).statusCode).toBe(400);
      setPrincipal({ ...owner, kind: 'system' });
      expect((await link(runId, url)).statusCode).toBe(403);
      setPrincipal({ ...owner, tenantId: 'another' });
      expect((await link(runId, url)).statusCode).toBe(404);
      setPrincipal(owner);
      await expectReason(link(live, url), 'run_ineligible');
      await expectReason(link(runId, `https://github.com/OTHER/REPO/pull/${target}`), 'wrong_repository');
      expect(fakeGh.calls).toHaveLength(0);
      await expectReason(link(runId, url), 'pr_not_merged');
      fakeGh.setMerged();
      setFacts(target, { baseRefName: 'Main' });
      await expectReason(link(runId, url), 'wrong_base_branch');
      setFacts(target, { headRepositoryOwner: { login: 'fork' }, closingIssuesReferences: [{ url: trackedIssue.url.replace('/19', '/99') }] });
      await expectReason(link(runId, url), 'work_not_proven');
      setFacts(target, { mergedAt: null });
      expect((await link(runId, url)).statusCode).toBe(502);
      setFacts(target, {});
      await expectReason(link(runId, url), 'previous_pr_merged');
      setFacts(PR_NUMBER, { unreadable: true });
      const unreadable = await link(runId, url);
      expect(unreadable.statusCode).toBe(502);
      expect(unreadable.body).not.toContain('SECRET_SENTINEL');
      expect(fakeGh.calls.every(call => call.args[1] === 'view')).toBe(true);
    });
  });

  it.each(['resume', 'binding'])('does not follow a manual link across a concurrent %s change', async change => {
    await withRefreshServer(async ({ fakeGh, link, beforeNextHostRead, seedRun, repos, service }) => {
      const runId = await seedRun('stale-link', 'failed', null);
      fakeGh.setMerged();
      beforeNextHostRead(async () => {
        if (change === 'resume') {
          await repos.runs.recoverFailedRun({ runId, reDispatchStep: 'implementation.build',
            runStep: { step: 'implementation.build', phase: 'implementation', role: 'none',
              startedAt: at, endedAt: null, durationMs: null } });
        } else {
          await repos.pullRequests.create({ runId, owner, tenant: owner.tenantId, state: 'open', provider: 'github',
            number: PR_NUMBER + 1, url: urlFor(PR_NUMBER + 1), branch: fakeGh.state.branch });
        }
      });
      const result = await link(runId);
      expect(result.statusCode).toBe(409);
      expect(result.json()).toMatchObject({ error: { details: { reason: 'binding_changed' } } });
      expect((await repos.runs.findById(runId))?.currentStep).toBe(change === 'resume' ? 'implementation.build' : 'failed');
      expect(await transitions(service, runId)).toHaveLength(0);
    });
  });

  it('arbitrates competing canonical URL claims without exposing the archived owner', async () => {
    await withRefreshServer(async ({ fakeGh, link, seedRun, repos }) => {
      const a = await seedRun('claim-a', 'failed', null, true);
      const b = await seedRun('claim-b', 'canceled', null, true);
      fakeGh.setMerged();
      const results = await Promise.all([link(a), link(b, PR_URL.replace(REPO_SLUG, REPO_SLUG.toUpperCase()))]);
      expect(results.map(result => result.statusCode).sort()).toEqual([200, 409]);
      const loser = results.find(result => result.statusCode === 409)!;
      expect(loser.json()).toMatchObject({ error: { details: { reason: 'pr_owned_by_another_run' } } });
      expect(loser.body).not.toContain(a);
      expect(loser.body).not.toContain(b);
      expect((await repos.pullRequests.findByRun(a) !== null) !== (await repos.pullRequests.findByRun(b) !== null)).toBe(true);
    });
  });
});
