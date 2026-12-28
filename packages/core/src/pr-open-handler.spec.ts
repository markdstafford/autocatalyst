import { describe, expect, it, vi } from 'vitest';
import type { Conversation, NonModelPrincipal, Project, PullRequest, Run, RunStep, Topic } from '@autocatalyst/api-contract';

import { handlePullRequestOpen, PullRequestOpenHandlerError, type PullRequestOpenCheckpoint, type PullRequestOpenHandlerDependencies } from './pr-open-handler.js';
import { CodeHostError, type CodeHostPort, type CodeHostPullRequestFacts } from './code-host.js';
import type { CodeHostRegistry } from './code-host-registry.js';
import type { ApplyOrchestratedDirectiveInput, OrchestratedRunResult } from './orchestrator.js';
import type {
  ConversationRepository,
  ProjectRepository,
  PullRequestRepository,
  RunRepository,
  RunStepRepository,
  RunWorkspaceMetadataRepository,
  TopicRepository
} from './domain-repositories.js';
import type { RunEventPublisher } from './run-events.js';
import type { PublicationGitPort } from './pr-publication.js';
import type { ChangedFileEntry, RunWorkspaceGitPort } from './run-workspace-git.js';

const owner: NonModelPrincipal = { id: 'user_1', kind: 'human', tenantId: 'tenant_1', displayName: 'Ada' };
const timestamp = '2026-06-08T00:00:00.000Z';

function makeRun(overrides: Partial<Run> = {}): Run {
  return {
    id: 'run_1',
    topicId: 'topic_1',
    owner,
    tenant: 'tenant_1',
    workKind: 'feature',
    currentStep: 'pr.open',
    terminal: false,
    createdAt: timestamp,
    updatedAt: timestamp,
    ...overrides
  };
}

function makeTopic(): Topic {
  return {
    id: 'topic_1',
    conversationId: 'conv_1',
    owner,
    tenant: 'tenant_1',
    title: 'Topic',
    kind: 'main',
    createdAt: timestamp,
    updatedAt: timestamp
  };
}

function makeConversation(): Conversation {
  return {
    id: 'conv_1',
    projectId: 'proj_1',
    owner,
    tenant: 'tenant_1',
    identity: 'identity_1',
    activeTopicId: 'topic_1',
    createdAt: timestamp,
    updatedAt: timestamp
  };
}

function makeProject(overrides: Partial<Project> = {}): Project {
  return {
    id: 'proj_1',
    owner,
    tenant: 'tenant_1',
    displayName: 'Demo',
    repoUrl: 'https://github.com/example/demo',
    hostRepository: { provider: 'github', owner: 'example', name: 'demo', url: 'https://github.com/example/demo' },
    workspaceRootOverride: null,
    allowUnsandboxedHostVerification: false,
    nativeVerificationConcurrency: 1,
    issueTrackerSetting: null,
    codeHostSetting: {
      provider: 'github',
      credentialRef: { id: 'cred_1', purpose: 'code_host' }
    },
    credentialRefs: [],
    createdAt: timestamp,
    updatedAt: timestamp,
    ...overrides
  };
}

function makeRunStep(overrides: Partial<RunStep> = {}): RunStep {
  return {
    id: 'step_x',
    runId: 'run_1',
    phase: null,
    step: 'pr.finalize',
    role: 'none',
    startedAt: timestamp,
    endedAt: null,
    durationMs: null,
    occurrence: { index: 0, attempt: 1 },
    checkpointResult: null,
    ...overrides
  };
}

function makePullRequest(overrides: Partial<PullRequest> = {}): PullRequest {
  return {
    id: 'pr_1',
    runId: 'run_1',
    owner,
    tenant: 'tenant_1',
    provider: 'github',
    number: 42,
    url: 'https://github.com/example/demo/pull/42',
    state: 'open',
    branch: 'feature/run_1',
    createdAt: timestamp,
    updatedAt: timestamp,
    ...overrides
  };
}

const cumulativeSummaryCheckpoint = {
  kind: 'cumulative_implementation_summary' as const,
  cumulativeSummary: 'Added a feature.',
  changedFiles: ['src/feature.ts'],
  validationSummary: ['pnpm test passes'],
  followUps: [],
  nonGoals: [],
  sourceRoundCount: 1,
  completedAt: timestamp
};

const finalizeCheckpoint = {
  kind: 'pull_request_finalize' as const,
  directive: 'advance' as const,
  reconciledSummary: 'Reconciled summary text.',
  titleSubject: 'add the feature',
  validationSummary: [],
  findings: [],
  completedAt: timestamp
};

interface DepHandles {
  readonly deps: PullRequestOpenHandlerDependencies;
  readonly applyDirective: ReturnType<typeof vi.fn>;
  readonly create: ReturnType<typeof vi.fn>;
  readonly read: ReturnType<typeof vi.fn>;
  readonly findByBranch: ReturnType<typeof vi.fn>;
  readonly pullRequestCreate: ReturnType<typeof vi.fn>;
  readonly pullRequestUpdateState: ReturnType<typeof vi.fn>;
  readonly eventsAppend: ReturnType<typeof vi.fn>;
  readonly getChangedFiles: ReturnType<typeof vi.fn>;
}

function makeDeps(opts: {
  run?: Run;
  existingPullRequest?: PullRequest | null;
  runSteps?: readonly RunStep[];
  facts?: CodeHostPullRequestFacts;
  projectOverrides?: Partial<Project>;
  resolveCredential?: PullRequestOpenHandlerDependencies['resolveCredential'];
  createBehavior?: () => Promise<CodeHostPullRequestFacts>;
  readBehavior?: () => Promise<CodeHostPullRequestFacts>;
  findByBranchBehavior?: () => Promise<CodeHostPullRequestFacts | null>;
  pullRequestCreateBehavior?: () => Promise<PullRequest>;
  codeHostsGetBehavior?: () => CodeHostPort;
  changedFiles?: readonly ChangedFileEntry[];
  changedFilesBehavior?: () => Promise<readonly ChangedFileEntry[]>;
  workspaceMetadata?: {
    runId: string;
    workspaceHandle: string;
    workspaceRepoRoot: string;
    provisionedBaseRef?: string | null;
    createdAt: string;
  };
} = {}): DepHandles {
  const run = opts.run ?? makeRun();
  const runs: RunRepository = {
    create: vi.fn(),
    findById: vi.fn().mockResolvedValue(run),
    findActiveByTopic: vi.fn(),
    listByTopic: vi.fn(),
    listByTenant: vi.fn(),
    recordRunLifecycleStart: vi.fn(),
    recordRunStepTransition: vi.fn()
  };
  const conversations: ConversationRepository = {
    create: vi.fn(),
    findById: vi.fn().mockResolvedValue(makeConversation()),
    setActiveTopic: vi.fn()
  };
  const topics: TopicRepository = {
    create: vi.fn(),
    findById: vi.fn().mockResolvedValue(makeTopic()),
    listByConversation: vi.fn()
  };
  const projects: ProjectRepository = {
    create: vi.fn(),
    findById: vi.fn().mockResolvedValue(makeProject(opts.projectOverrides ?? {})),
    list: vi.fn(async () => []),
    update: vi.fn(async () => null)
  };
  const pullRequestCreate = vi.fn().mockImplementation(
    opts.pullRequestCreateBehavior ?? (async (input: { number: number; url: string; provider: string; state: PullRequest['state']; branch: string }) =>
      makePullRequest({
        number: input.number,
        url: input.url,
        provider: input.provider,
        state: input.state,
        branch: input.branch
      }))
  );
  const pullRequestUpdateState = vi.fn().mockResolvedValue(makePullRequest({ state: 'merged' }));
  const pullRequests: PullRequestRepository = {
    create: pullRequestCreate,
    findById: vi.fn(),
    findByRun: vi.fn().mockResolvedValue(opts.existingPullRequest ?? null),
    updateState: pullRequestUpdateState,
    listOpen: vi.fn()
  };
  const defaultSteps: readonly RunStep[] = [
    makeRunStep({ id: 'step_build', step: 'implementation.build', checkpointResult: cumulativeSummaryCheckpoint as unknown as RunStep['checkpointResult'] }),
    makeRunStep({ id: 'step_fin', step: 'pr.finalize', checkpointResult: finalizeCheckpoint as unknown as RunStep['checkpointResult'] })
  ];
  const runSteps: RunStepRepository = {
    create: vi.fn(),
    findById: vi.fn(),
    listByRun: vi.fn().mockResolvedValue(opts.runSteps ?? defaultSteps),
    updateCheckpoint: vi.fn()
  };
  const runWorkspaceMetadata: RunWorkspaceMetadataRepository = {
    upsert: vi.fn(),
    findByRunId: vi.fn().mockResolvedValue(opts.workspaceMetadata ?? {
      runId: 'run_1',
      workspaceHandle: 'feature/run_1',
      workspaceRepoRoot: '/tmp/ws',
      createdAt: timestamp
    })
  };
  const getChangedFiles = opts.changedFilesBehavior
    ? vi.fn().mockImplementation(opts.changedFilesBehavior)
    : vi.fn().mockResolvedValue(opts.changedFiles ?? []);
  const facts: CodeHostPullRequestFacts = opts.facts ?? {
    provider: 'github',
    number: 42,
    url: 'https://github.com/example/demo/pull/42',
    state: 'open',
    branch: 'feature/run_1'
  };
  const create = vi.fn().mockImplementation(opts.createBehavior ?? (async () => facts));
  const read = vi.fn().mockImplementation(opts.readBehavior ?? (async () => facts));
  const findByBranch = vi.fn().mockImplementation(opts.findByBranchBehavior ?? (async () => null));
  const codeHostPort: CodeHostPort = {
    create,
    read,
    findByBranch,
    update: vi.fn(),
    merge: vi.fn()
  };
  const codeHosts: CodeHostRegistry = {
    get: opts.codeHostsGetBehavior ? vi.fn().mockImplementation(opts.codeHostsGetBehavior) : vi.fn().mockReturnValue(codeHostPort)
  };
  const eventsAppend = vi.fn().mockResolvedValue(undefined);
  const events: RunEventPublisher = {
    append: eventsAppend,
    replayAfter: vi.fn(),
    subscribe: vi.fn()
  } as unknown as RunEventPublisher;
  const applyDirective = vi.fn(async (input: ApplyOrchestratedDirectiveInput): Promise<OrchestratedRunResult> => ({
    run: makeRun({ currentStep: 'pr.human_review' }),
    runStep: makeRunStep({ id: 'step_next', step: 'pr.human_review', checkpointResult: input.checkpointResult ?? null })
  }));
  const resolveCredential = opts.resolveCredential ?? (async () => ({ token: 'TOKEN_FOR_TEST' }));

  const runWorkspaceGit: Pick<RunWorkspaceGitPort, 'getChangedFiles'> = { getChangedFiles };

  return {
    deps: {
      runs,
      conversations,
      topics,
      projects,
      pullRequests,
      runSteps,
      runWorkspaceMetadata,
      codeHosts,
      resolveCredential,
      events,
      applyDirective,
      clock: () => timestamp,
      runWorkspaceGit
    },
    applyDirective,
    create,
    read,
    findByBranch,
    pullRequestCreate,
    pullRequestUpdateState,
    eventsAppend,
    getChangedFiles
  };
}

describe('handlePullRequestOpen', () => {
  it('builds content, calls codeHost.create, persists the PR, and advances to pr.human_review', async () => {
    const { deps, applyDirective, create, pullRequestCreate } = makeDeps();

    const result = await handlePullRequestOpen('run_1', 'tenant_1', deps);

    expect(create).toHaveBeenCalledTimes(1);
    const createInput = create.mock.calls[0]?.[0];
    expect(createInput.target).toEqual({ provider: 'github', owner: 'example', name: 'demo' });
    expect(createInput.branch).toBe('feature/run_1');
    expect(createInput.baseBranch).toBe('main');
    expect(createInput.workspaceRepoRoot).toBe('/tmp/ws');
    expect(createInput.credential.token).toBe('TOKEN_FOR_TEST');
    expect(createInput.content.title).toMatch(/feat:/);

    expect(pullRequestCreate).toHaveBeenCalledTimes(1);
    expect(pullRequestCreate.mock.calls[0]?.[0]).toMatchObject({
      runId: 'run_1',
      tenant: 'tenant_1',
      provider: 'github',
      number: 42,
      url: 'https://github.com/example/demo/pull/42',
      state: 'open',
      branch: 'feature/run_1'
    });

    expect(applyDirective).toHaveBeenCalledTimes(1);
    const directiveInput = applyDirective.mock.calls[0]?.[0] as ApplyOrchestratedDirectiveInput;
    expect(directiveInput.directive).toBe('advance');
    expect(directiveInput.origin).toBe('system');
    const checkpoint = directiveInput.checkpointResult as unknown as PullRequestOpenCheckpoint;
    expect(checkpoint.kind).toBe('pull_request_open');
    expect(checkpoint.number).toBe(42);
    expect(checkpoint.provider).toBe('github');
    expect(checkpoint.url).toBe('https://github.com/example/demo/pull/42');
    expect(checkpoint.branch).toBe('feature/run_1');
    expect(checkpoint.idempotent).toBe(false);

    expect(result.run.currentStep).toBe('pr.human_review');
  });

  it('does not contact the host or fall through to creating a replacement for a recorded close', async () => {
    const { deps, read, create, findByBranch } = makeDeps({ existingPullRequest: makePullRequest({ state: 'closed' }) });
    await expect(handlePullRequestOpen('run_1', makeRun().tenant, deps)).rejects.toMatchObject({ code: 'pull_request_recovery_pr_not_open' });
    expect(read).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
    expect(findByBranch).not.toHaveBeenCalled();
  });

  it('is idempotent when an open PR already exists — refreshes via codeHost.read, skips create, and emits event', async () => {
    const { deps, applyDirective, create, pullRequestCreate, read, eventsAppend } = makeDeps({
      existingPullRequest: makePullRequest({ number: 99, url: 'https://github.com/example/demo/pull/99' }),
      readBehavior: async () => ({
        provider: 'github',
        number: 99,
        url: 'https://github.com/example/demo/pull/99',
        state: 'open',
        branch: 'feature/run_1'
      })
    });

    await handlePullRequestOpen('run_1', 'tenant_1', deps);

    expect(read).toHaveBeenCalledTimes(1);
    expect(read.mock.calls[0]?.[0]).toMatchObject({ number: 99 });
    expect(create).not.toHaveBeenCalled();
    expect(pullRequestCreate).not.toHaveBeenCalled();
    expect(applyDirective).toHaveBeenCalledTimes(1);
    const checkpoint = (applyDirective.mock.calls[0]?.[0] as ApplyOrchestratedDirectiveInput)
      .checkpointResult as unknown as PullRequestOpenCheckpoint;
    expect(checkpoint.idempotent).toBe(true);
    expect(checkpoint.number).toBe(99);
    expect(eventsAppend).toHaveBeenCalledTimes(1);
    const appended = eventsAppend.mock.calls[0]?.[0];
    expect(appended.event.type).toBe('runner_notification');
    expect(appended.event.notification.message).toContain('#99');
  });

  it('fails with pull_request_recovery_pr_not_open when the existing local PR has been merged on the provider', async () => {
    const { deps, pullRequestUpdateState } = makeDeps({
      existingPullRequest: makePullRequest({ number: 99 }),
      readBehavior: async () => ({
        provider: 'github',
        number: 99,
        url: 'https://github.com/example/demo/pull/99',
        state: 'merged',
        branch: 'feature/run_1'
      })
    });
    await expect(handlePullRequestOpen('run_1', 'tenant_1', deps)).rejects.toMatchObject({
      code: 'pull_request_recovery_pr_not_open'
    });
    expect(pullRequestUpdateState).toHaveBeenCalledTimes(1);
    expect(pullRequestUpdateState.mock.calls[0]?.[0]).toMatchObject({ state: 'merged' });
  });

  it('throws missing_code_host_setting when project has no codeHostSetting', async () => {
    const { deps, create } = makeDeps({ projectOverrides: { codeHostSetting: null } });

    await expect(handlePullRequestOpen('run_1', 'tenant_1', deps)).rejects.toMatchObject({
      name: 'PullRequestOpenHandlerError',
      code: 'missing_code_host_setting'
    });
    expect(create).not.toHaveBeenCalled();
  });

  it('throws missing_credential when credential resolution fails (and does not leak any cause message)', async () => {
    const SENSITIVE_CAUSE = 'upstream failure with sensitive context';
    const { deps, create } = makeDeps({
      resolveCredential: async () => { throw new Error(SENSITIVE_CAUSE); }
    });

    let caught: unknown;
    try {
      await handlePullRequestOpen('run_1', 'tenant_1', deps);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(PullRequestOpenHandlerError);
    const err = caught as PullRequestOpenHandlerError;
    expect(err.code).toBe('missing_credential');
    expect(err.message).not.toContain(SENSITIVE_CAUSE);
    expect(JSON.stringify(err.details ?? {})).not.toContain(SENSITIVE_CAUSE);
    expect(create).not.toHaveBeenCalled();
  });

  it('maps code-host create failures to code_host_error and does not persist a PR record', async () => {
    const FAKE_TOKEN = 'ghp_FAKE_SECRET_TOKEN_XYZ';
    const { deps, pullRequestCreate, applyDirective } = makeDeps({
      resolveCredential: async () => ({ token: FAKE_TOKEN }),
      createBehavior: async () => {
        throw new CodeHostError('provider_unavailable', 'GitHub returned 503.', { provider: 'github' });
      }
    });

    let caught: unknown;
    try {
      await handlePullRequestOpen('run_1', 'tenant_1', deps);
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(PullRequestOpenHandlerError);
    expect((caught as PullRequestOpenHandlerError).code).toBe('code_host_error');
    expect((caught as PullRequestOpenHandlerError).details).toMatchObject({ code: 'provider_unavailable' });
    expect(pullRequestCreate).not.toHaveBeenCalled();
    expect(applyDirective).not.toHaveBeenCalled();
    // Safety: error message and serialized details must not expose the credential token.
    const err = caught as PullRequestOpenHandlerError;
    expect(err.message).not.toContain(FAKE_TOKEN);
    expect(JSON.stringify(err.details)).not.toContain(FAKE_TOKEN);
  });

  it('throws missing_pr_finalize_checkpoint when no pr.finalize step is present', async () => {
    const { deps } = makeDeps({
      runSteps: [
        makeRunStep({ id: 'step_build', step: 'implementation.build', checkpointResult: cumulativeSummaryCheckpoint as unknown as RunStep['checkpointResult'] })
      ]
    });

    await expect(handlePullRequestOpen('run_1', 'tenant_1', deps)).rejects.toMatchObject({
      code: 'missing_pr_finalize_checkpoint'
    });
  });

  it('throws missing_implementation_summary when no cumulative summary exists', async () => {
    const { deps } = makeDeps({
      runSteps: [
        makeRunStep({ id: 'step_fin', step: 'pr.finalize', checkpointResult: finalizeCheckpoint as unknown as RunStep['checkpointResult'] })
      ]
    });

    await expect(handlePullRequestOpen('run_1', 'tenant_1', deps)).rejects.toMatchObject({
      code: 'missing_implementation_summary'
    });
  });

  it('throws invalid_step if the run is not at pr.open', async () => {
    const { deps } = makeDeps({ run: makeRun({ currentStep: 'pr.finalize' }) });
    await expect(handlePullRequestOpen('run_1', 'tenant_1', deps)).rejects.toMatchObject({
      code: 'invalid_step'
    });
  });

  it('emits a runner_notification event after a normal create with only safe PR fields', async () => {
    const { deps, eventsAppend } = makeDeps();
    await handlePullRequestOpen('run_1', 'tenant_1', deps);
    expect(eventsAppend).toHaveBeenCalledTimes(1);
    const call = eventsAppend.mock.calls[0]?.[0];
    expect(call.scope).toEqual({ runId: 'run_1', tenant: 'tenant_1' });
    expect(call.event.type).toBe('runner_notification');
    expect(call.event.step).toBe('pr.open');
    expect(call.event.importance).toBe('normal');
    expect(call.event.notification.severity).toBe('info');
    expect(call.event.notification.message).toContain('#42');
    expect(call.event.notification.message).toContain('https://github.com/example/demo/pull/42');
    // Safety: must not leak token/workspace paths/credentials.
    const serialized = JSON.stringify(call.event);
    expect(serialized).not.toContain('TOKEN_FOR_TEST');
    expect(serialized).not.toContain('/tmp/ws');
  });

  describe('findByBranch recovery (before create)', () => {
    it('reuses an open PR found on the provider and skips codeHost.create', async () => {
      const { deps, create, pullRequestCreate, applyDirective, findByBranch } = makeDeps({
        findByBranchBehavior: async () => ({
          provider: 'github',
          number: 77,
          url: 'https://github.com/example/demo/pull/77',
          state: 'open',
          branch: 'feature/run_1'
        })
      });
      await handlePullRequestOpen('run_1', 'tenant_1', deps);
      expect(findByBranch).toHaveBeenCalledTimes(1);
      expect(create).not.toHaveBeenCalled();
      expect(pullRequestCreate).toHaveBeenCalledTimes(1);
      expect(pullRequestCreate.mock.calls[0]?.[0]).toMatchObject({ number: 77 });
      expect(applyDirective).toHaveBeenCalledTimes(1);
      const checkpoint = (applyDirective.mock.calls[0]?.[0] as ApplyOrchestratedDirectiveInput)
        .checkpointResult as unknown as PullRequestOpenCheckpoint;
      expect(checkpoint.number).toBe(77);
      expect(checkpoint.idempotent).toBe(false);
    });

    it('fails with pull_request_recovery_pr_not_open when findByBranch returns a merged PR', async () => {
      const { deps, create, pullRequestCreate } = makeDeps({
        findByBranchBehavior: async () => ({
          provider: 'github',
          number: 77,
          url: 'https://github.com/example/demo/pull/77',
          state: 'merged',
          branch: 'feature/run_1'
        })
      });
      await expect(handlePullRequestOpen('run_1', 'tenant_1', deps)).rejects.toMatchObject({
        code: 'pull_request_recovery_pr_not_open'
      });
      expect(create).not.toHaveBeenCalled();
      expect(pullRequestCreate).not.toHaveBeenCalled();
    });

    it('fails with pull_request_recovery_pr_not_open when findByBranch returns a closed PR', async () => {
      const { deps, create, pullRequestCreate } = makeDeps({
        findByBranchBehavior: async () => ({
          provider: 'github',
          number: 77,
          url: 'https://github.com/example/demo/pull/77',
          state: 'closed',
          branch: 'feature/run_1'
        })
      });
      await expect(handlePullRequestOpen('run_1', 'tenant_1', deps)).rejects.toMatchObject({
        code: 'pull_request_recovery_pr_not_open'
      });
      expect(create).not.toHaveBeenCalled();
      expect(pullRequestCreate).not.toHaveBeenCalled();
    });

    it('fails with pull_request_recovery_ambiguous_branch_match when findByBranch throws ambiguous_branch_match', async () => {
      const { deps, create } = makeDeps({
        findByBranchBehavior: async () => {
          throw new CodeHostError('ambiguous_branch_match', 'Multiple matches.', { branch: 'feature/run_1' });
        }
      });
      await expect(handlePullRequestOpen('run_1', 'tenant_1', deps)).rejects.toMatchObject({
        code: 'pull_request_recovery_ambiguous_branch_match'
      });
      expect(create).not.toHaveBeenCalled();
    });
  });

  describe('post-create recovery', () => {
    it('persists the PR after persistence throws, when findByBranch then finds an open PR', async () => {
      let calls = 0;
      const { deps, applyDirective, pullRequestCreate, findByBranch } = makeDeps({
        pullRequestCreateBehavior: async () => {
          calls += 1;
          if (calls === 1) throw new Error('transient db error');
          return makePullRequest({ number: 42 });
        },
        findByBranchBehavior: (() => {
          let n = 0;
          return async () => {
            n += 1;
            // First call (before create) returns null; second (recovery) returns open facts.
            if (n === 1) return null;
            return {
              provider: 'github',
              number: 42,
              url: 'https://github.com/example/demo/pull/42',
              state: 'open',
              branch: 'feature/run_1'
            };
          };
        })()
      });
      await handlePullRequestOpen('run_1', 'tenant_1', deps);
      expect(findByBranch).toHaveBeenCalledTimes(2);
      expect(pullRequestCreate).toHaveBeenCalledTimes(2);
      expect(applyDirective).toHaveBeenCalledTimes(1);
    });

    it('fails with pull_request_recovery_missing_provider_match when persistence throws and findByBranch returns null', async () => {
      const { deps, applyDirective } = makeDeps({
        pullRequestCreateBehavior: async () => { throw new Error('transient db error'); },
        findByBranchBehavior: async () => null
      });
      await expect(handlePullRequestOpen('run_1', 'tenant_1', deps)).rejects.toMatchObject({
        code: 'pull_request_recovery_missing_provider_match'
      });
      expect(applyDirective).not.toHaveBeenCalled();
    });

    it('persists and advances when create throws a non-CodeHostError and findByBranch finds an open PR', async () => {
      const { deps, applyDirective, pullRequestCreate, findByBranch } = makeDeps({
        createBehavior: async () => { throw new Error('socket hangup'); },
        findByBranchBehavior: (() => {
          let n = 0;
          return async () => {
            n += 1;
            if (n === 1) return null;
            return {
              provider: 'github',
              number: 55,
              url: 'https://github.com/example/demo/pull/55',
              state: 'open',
              branch: 'feature/run_1'
            };
          };
        })()
      });
      await handlePullRequestOpen('run_1', 'tenant_1', deps);
      expect(findByBranch).toHaveBeenCalledTimes(2);
      expect(pullRequestCreate).toHaveBeenCalledTimes(1);
      expect(pullRequestCreate.mock.calls[0]?.[0]).toMatchObject({ number: 55 });
      expect(applyDirective).toHaveBeenCalledTimes(1);
    });

    it('fails with pull_request_recovery_unknown_create_outcome when create throws non-CodeHostError and findByBranch returns null', async () => {
      const { deps, applyDirective } = makeDeps({
        createBehavior: async () => { throw new Error('socket hangup'); },
        findByBranchBehavior: async () => null
      });
      await expect(handlePullRequestOpen('run_1', 'tenant_1', deps)).rejects.toMatchObject({
        code: 'pull_request_recovery_unknown_create_outcome'
      });
      expect(applyDirective).not.toHaveBeenCalled();
    });
  });

  it('replaces "Round N: implementation passed review" placeholder summary with a path-derived fallback', async () => {
    const placeholderCheckpoint = {
      ...cumulativeSummaryCheckpoint,
      cumulativeSummary: 'Round 1: implementation passed review',
      changedFiles: []
    };
    const { deps, create } = makeDeps({
      runSteps: [
        makeRunStep({ id: 'step_build', step: 'implementation.build', checkpointResult: placeholderCheckpoint as unknown as RunStep['checkpointResult'] }),
        makeRunStep({ id: 'step_fin', step: 'pr.finalize', checkpointResult: finalizeCheckpoint as unknown as RunStep['checkpointResult'] })
      ],
      changedFiles: [
        { path: 'packages/core/src/pr-open-handler.ts', status: 'modified' }
      ]
    });

    await handlePullRequestOpen('run_1', 'tenant_1', deps);

    const content = create.mock.calls[0]?.[0].content;
    expect(content.title).not.toMatch(/implementation passed review/iu);
    expect(content.title).not.toMatch(/round \d+/iu);
    expect(content.body).not.toContain('implementation passed review');
    expect(content.body).not.toMatch(/round \d+/iu);
    // Should use path-derived fallback instead
    expect(content.body).toContain('packages/core/src/pr-open-handler.ts');
  });

  it('does not replace a real summary with the placeholder guard — only filters exact placeholder text', async () => {
    const realSummaryCheckpoint = {
      ...cumulativeSummaryCheckpoint,
      cumulativeSummary: 'Added a feature.'
    };
    const noReconciledFinalize = {
      ...finalizeCheckpoint,
      reconciledSummary: null,
      titleSubject: null
    };
    const { deps, create } = makeDeps({
      runSteps: [
        makeRunStep({ id: 'step_build', step: 'implementation.build', checkpointResult: realSummaryCheckpoint as unknown as RunStep['checkpointResult'] }),
        makeRunStep({ id: 'step_fin', step: 'pr.finalize', checkpointResult: noReconciledFinalize as unknown as RunStep['checkpointResult'] })
      ]
    });

    await handlePullRequestOpen('run_1', 'tenant_1', deps);

    const content = create.mock.calls[0]?.[0].content;
    // The real summary must be preserved and not replaced by a placeholder fallback
    expect(content.body).toContain('Added a feature.');
  });

  it('throws code_host_error when the registry does not support the provider', async () => {
    const { deps, create } = makeDeps({
      codeHostsGetBehavior: () => {
        throw new CodeHostError('unsupported_provider', 'No adapter registered for github.');
      }
    });
    await expect(handlePullRequestOpen('run_1', 'tenant_1', deps)).rejects.toMatchObject({
      name: 'PullRequestOpenHandlerError',
      code: 'code_host_error'
    });
    expect(create).not.toHaveBeenCalled();
  });

  it('merges final branch diff paths into PR content before creation', async () => {
    const { deps, create, getChangedFiles } = makeDeps({
      changedFiles: [
        { path: 'packages/core/src/pr-open-handler.ts', status: 'modified' },
        { path: 'packages/core/src/pr-content.ts', status: 'added' }
      ]
    });

    await handlePullRequestOpen('run_1', 'tenant_1', deps);

    expect(getChangedFiles).toHaveBeenCalledWith({
      workspaceRepoRoot: expect.any(String),
      baseRef: expect.any(String)
    });
    const body = create.mock.calls[0]?.[0].content.body as string;
    expect(body).toContain('- `packages/core/src/pr-content.ts`');
    expect(body).toContain('- `packages/core/src/pr-open-handler.ts`');
    expect(body).not.toMatch(/round \d+/iu);
    expect(body).not.toContain('file(s) changed');
  });

  it('uses provisionedBaseRef before binding base branch for diff recovery', async () => {
    const { deps, getChangedFiles } = makeDeps({
      workspaceMetadata: {
        runId: 'run_1',
        workspaceHandle: 'feature/run_1',
        workspaceRepoRoot: '/tmp/ws',
        provisionedBaseRef: 'refs/remotes/origin/main',
        createdAt: timestamp
      }
    });

    await handlePullRequestOpen('run_1', 'tenant_1', deps);

    expect(getChangedFiles.mock.calls[0]?.[0].baseRef).toBe('refs/remotes/origin/main');
  });

  it('continues without diff paths when persisted real summary data is already usable', async () => {
    // Arrange: getChangedFiles throws, but summary has real data
    const { deps, create, getChangedFiles } = makeDeps({
      changedFilesBehavior: async () => { throw new Error('changed_files_ref_invalid'); }
    });

    await handlePullRequestOpen('run_1', 'tenant_1', deps);

    expect(getChangedFiles).toHaveBeenCalledTimes(1);
    const content = create.mock.calls[0]?.[0].content;
    // Title should come from the persisted cumulative summary (not throw)
    expect(content.title).toMatch(/^feat: /u);
    // Body should contain the persisted changed files from the summary
    expect(content.body).not.toMatch(/round \d+/iu);
    expect(content.body).not.toContain('implementation passed review');
    expect(content.body).not.toContain('file(s) changed');
  });
});

describe('guarded publication', () => {
  const headSha = 'a'.repeat(40);
  const targetSha = 'b'.repeat(40);
  const different = 'c'.repeat(40);
  function fixture(input: { targets: (string | null)[]; refreshCount?: number; legacy?: boolean; adopt?: boolean; source?: string }) {
    const runSteps = [
      makeRunStep({ id: 'step_build', step: 'implementation.build', checkpointResult: cumulativeSummaryCheckpoint }),
      ...Array.from({ length: input.refreshCount ?? 0 }, (_, i) => makeRunStep({
        id: `refresh_${i}`, step: 'pr.open', endedAt: timestamp, occurrence: { index: 1 + i, attempt: 1 + i },
        checkpointResult: { kind: 'publication_stop', code: 'pr_publication_refreshed' }
      })),
      makeRunStep({ id: 'step_fin', endedAt: timestamp, occurrence: { index: 4, attempt: 1 },
        checkpointResult: {
          ...finalizeCheckpoint, ...(input.legacy ? {} : { attestation: {
            repository: 'example/demo', branch: 'feature/run_1', base: 'main', targetSha, reviewedSha: headSha, publishSha: headSha
          } })
        }
      }),
      makeRunStep({ id: 'step_open', step: 'pr.open', occurrence: { index: 5, attempt: 3 },
        ...(input.adopt ? { checkpointResult: { kind: 'publication_pushed', receipt: {
          kind: 'publication_push_receipt', runId: 'run_1', repository: 'example/demo', branch: 'feature/run_1', headSha
        } } } : {})
      })
    ];
    const exact = { provider: 'github', url: 'https://github.com/example/demo/pull/42', number: 42,
      state: 'open' as const, branch: 'feature/run_1', headRepository: 'example/demo', baseBranch: 'main', headSha };
    const seam = makeDeps({ runSteps, facts: exact, ...(input.adopt ? { findByBranchBehavior: async () => exact } : {}) });
    const pushCandidate = vi.fn(async () => 'pushed' as const);
    return {
      ...seam, pushCandidate, deps: {
        ...seam.deps, publicationGit: {
          readTarget: vi.fn(async () => input.targets.shift() ?? null),
          readSource: vi.fn(async () => input.source ?? headSha),
          readCandidate: vi.fn(async () => headSha), pushCandidate,
          sameTree: vi.fn(), verifyFreeze: vi.fn(), integrate: vi.fn()
        }
      }
    };
  }

  it('does not push or create on the third invalidation', async () => {
    const f = fixture({ targets: [different], refreshCount: 2 });
    await handlePullRequestOpen('run_1', 'tenant_1', f.deps);
    expect(f.pushCandidate).not.toHaveBeenCalled();
    expect(f.create).not.toHaveBeenCalled();
    expect(f.applyDirective).toHaveBeenCalledWith(expect.objectContaining({
      directive: 'fail', reason: 'pr_publication_refresh_exhausted', expectedStepId: 'step_open',
      checkpointResult: expect.objectContaining({ refreshCount: 2 })
    }));
  });

  it('records a verified receipt but never creates on post-push drift', async () => {
    const f = fixture({ targets: [targetSha, targetSha, different] });
    await handlePullRequestOpen('run_1', 'tenant_1', f.deps);
    expect(f.pushCandidate).toHaveBeenCalledTimes(1);
    expect(f.create).not.toHaveBeenCalled();
    expect(f.applyDirective).toHaveBeenCalledWith(expect.objectContaining({
      directive: 'revise', refreshPublication: true,
      checkpointResult: expect.objectContaining({ refreshCount: 1, sourcePushed: true, receipt: expect.objectContaining({ headSha }) })
    }));
  });

  it('does not record a receipt or create a PR if cancellation wins during the push', async () => {
    const f = fixture({ targets: [targetSha, targetSha] });
    const stale = new Error('Publication occurrence changed.');
    const withResultCommit = vi.fn(async () => { throw stale; });

    await expect(handlePullRequestOpen('run_1', 'tenant_1', { ...f.deps, withResultCommit })).rejects.toBe(stale);
    expect(f.pushCandidate).toHaveBeenCalledOnce();
    expect(f.deps.runSteps.updateCheckpoint).not.toHaveBeenCalled();
    expect(f.create).not.toHaveBeenCalled();
    expect(f.applyDirective).not.toHaveBeenCalled();
  });

  it('does not create a PR if the source moved after the verified push', async () => {
    const f = fixture({ targets: [targetSha, targetSha, targetSha], source: different });
    await handlePullRequestOpen('run_1', 'tenant_1', f.deps);
    expect(f.pushCandidate).toHaveBeenCalledTimes(1);
    expect(f.create).not.toHaveBeenCalled();
    expect(f.applyDirective).toHaveBeenCalledWith(expect.objectContaining({
      directive: 'fail', reason: 'pr_publication_push_unverified',
      checkpointResult: expect.objectContaining({ sourcePushed: true })
    }));
  });

  it.each([[null], [targetSha, targetSha, null]])('stops without spending a refresh when a target guard is unverifiable', (...targets) => {
    const sourcePushed = targets.length > 1;
    const f = fixture({ targets });
    return handlePullRequestOpen('run_1', 'tenant_1', f.deps).then(() => {
      expect(f.create).not.toHaveBeenCalled();
      expect(f.applyDirective).toHaveBeenCalledWith(expect.objectContaining({
        directive: 'fail', reason: 'pr_target_verification_failed',
        checkpointResult: expect.objectContaining({ refreshCount: 0, sourcePushed })
      }));
    });
  });

  it('refreshes an unattested candidate and adopts an exact prior create without another push', async () => {
    const legacy = fixture({ targets: [targetSha], legacy: true });
    await handlePullRequestOpen('run_1', 'tenant_1', legacy.deps);
    expect(legacy.pushCandidate).not.toHaveBeenCalled();
    expect(legacy.applyDirective).toHaveBeenCalledWith(expect.objectContaining({ refreshPublication: true }));

    const adoption = fixture({ targets: [different], adopt: true });
    await handlePullRequestOpen('run_1', 'tenant_1', adoption.deps);
    expect(adoption.pushCandidate).not.toHaveBeenCalled();
    expect(adoption.create).not.toHaveBeenCalled();
    expect(adoption.applyDirective).toHaveBeenCalledWith(expect.objectContaining({
      publicationProvenance: { pullRequestId: 'pr_1', headSha }
    }));
  });
});

describe('guarded re-finalization without Docs', () => {
  const oldHead = 'a'.repeat(40);
  const targetSha = 'b'.repeat(40);
  const newHead = 'c'.repeat(40);
  const otherHead = 'd'.repeat(40);

  function fixture(input: { candidate?: string; target?: string; published?: string | null; local?: Partial<PullRequest> } = {}) {
    const pr = makePullRequest(input.local);
    const candidate = input.candidate ?? newHead;
    const target = input.target ?? targetSha;
    const receipt = (headSha: string) => ({
      kind: 'publication_push_receipt', runId: pr.runId, repository: 'example/demo', branch: 'feature/run_1', headSha
    });
    const current = makeRunStep({ id: 'step_open', step: 'pr.open', occurrence: { index: 6, attempt: 3 } });
    const steps = [
      makeRunStep({ id: 'old_open', step: 'pr.open', endedAt: timestamp, occurrence: { index: 1, attempt: 1 },
        checkpointResult: { kind: 'pull_request_open', receipt: receipt(oldHead) } }),
      makeRunStep({ id: 'old_gate', step: 'pr.human_review', endedAt: timestamp, occurrence: { index: 2, attempt: 1 } }),
      makeRunStep({ id: 'step_fin', endedAt: timestamp, occurrence: { index: 5, attempt: 3 },
        checkpointResult: { ...finalizeCheckpoint, attestation: {
          repository: 'example/demo', branch: 'feature/run_1', base: 'main', targetSha: target,
          reviewedSha: candidate, publishSha: candidate
        } } }),
      current
    ];
    const facts: CodeHostPullRequestFacts = {
      number: 42, url: 'https://github.com/example/demo/pull/42', provider: 'github', state: 'open',
      branch: 'feature/run_1', baseBranch: 'main', headRepository: 'example/demo', headSha: oldHead
    };
    const remote = { head: oldHead, facts };
    const seam = makeDeps({
      existingPullRequest: pr, runSteps: steps, readBehavior: async () => remote.facts
    });
    const pushCandidate = vi.fn<PublicationGitPort['pushCandidate']>(async (_workspace, sha, expected, authorize) => {
      if (expected !== remote.head || !await authorize?.()) return 'unverified';
      remote.head = sha;
      remote.facts = { ...remote.facts, headSha: sha };
      return 'pushed';
    });
    const publicationGit = {
      readTarget: vi.fn(async () => target),
      readCandidate: vi.fn(async () => candidate),
      readSource: vi.fn(async () => remote.head),
      pushCandidate, integrate: vi.fn(), verifyFreeze: vi.fn(), sameTree: vi.fn()
    };
    const deps = {
      ...seam.deps,
      runs: { ...seam.deps.runs, findLatestOpenRunStep: vi.fn(async () => current) },
      pullRequests: { ...seam.deps.pullRequests,
        readPublishedHead: vi.fn(async () => input.published === undefined ? oldHead : input.published) },
      publicationGit
    };
    return { ...seam, deps, publicationGit, pushCandidate, pr, remote, steps, receipt,
      publish: () => handlePullRequestOpen(pr.runId, pr.tenant, deps) };
  }

  it('pushes the new attested head to the same PR instead of advancing with its old receipt', async () => {
    const f = fixture();
    await f.publish();
    expect(f.remote.head).toBe(newHead);
    expect(f.pushCandidate).toHaveBeenCalledExactlyOnceWith(expect.anything(), newHead, oldHead, expect.any(Function));
    expect(f.create).not.toHaveBeenCalled();
    expect(f.pullRequestCreate).not.toHaveBeenCalled();
    expect(f.applyDirective).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      directive: 'advance', expectedStepId: 'step_open',
      publicationProvenance: { pullRequestId: f.pr.id, expectedHeadSha: oldHead, headSha: newHead }
    }));
  });

  it('advances an unchanged verified candidate without pushing or creating', async () => {
    const f = fixture({ candidate: oldHead });
    await f.publish();
    expect(f.pushCandidate).not.toHaveBeenCalled();
    expect(f.create).not.toHaveBeenCalled();
    expect(f.applyDirective).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      directive: 'advance', publicationProvenance: { pullRequestId: f.pr.id, expectedHeadSha: oldHead, headSha: oldHead }
    }));
  });

  it.each([
    ['closed provider PR', { state: 'closed' }],
    ['merged provider PR', { state: 'merged' }],
    ['wrong number', { number: 99 }],
    ['wrong URL', { url: 'https://github.com/example/other/pull/42' }],
    ['wrong head repository', { headRepository: 'other/demo' }],
    ['wrong source branch', { branch: 'feature/other' }],
    ['wrong base', { baseBranch: 'develop' }],
    ['unexpected provider head', { headSha: otherHead }]
  ] satisfies [string, Partial<CodeHostPullRequestFacts>][])('stops for %s', async (_label, overrides) => {
    const f = fixture();
    f.remote.facts = { ...f.remote.facts, ...overrides };
    await expectStopped(f);
  });

  it.each([
    ['closed recorded PR', () => fixture({ local: { state: 'closed' } })],
    ['missing published marker despite a historical receipt', () => fixture({ published: null })],
    ['unexpected remote source head', () => {
      const f = fixture();
      f.remote.head = otherHead;
      return f;
    }],
    ['exact candidate on the remote without verified push evidence', () => {
      const f = fixture();
      f.remote.head = newHead;
      f.remote.facts = { ...f.remote.facts, headSha: newHead };
      return f;
    }]
  ] as const)('stops for %s', async (_label, makeFixture) => {
    await expectStopped(makeFixture());
  });

  async function expectStopped(f: ReturnType<typeof fixture>) {
    await f.publish();
    expect(f.pushCandidate).not.toHaveBeenCalled();
    expect(f.create).not.toHaveBeenCalled();
    expect(f.applyDirective).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      directive: 'fail', reason: 'pr_publication_push_unverified'
    }));
  }

  it.each(['target', 'local candidate'] as const)('refreshes on %s drift without updating the PR', async (drift) => {
    const f = fixture();
    (drift === 'target' ? f.publicationGit.readTarget : f.publicationGit.readCandidate).mockResolvedValueOnce(otherHead);
    await f.publish();
    expect(f.pushCandidate).not.toHaveBeenCalled();
    expect(f.create).not.toHaveBeenCalled();
    expect(f.applyDirective).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      directive: 'revise', refreshPublication: true, expectedStepId: 'step_open',
      checkpointResult: expect.objectContaining({ refreshCount: 1 })
    }));
  });

  it('does not authorize a push if the open occurrence or the published marker has changed', async () => {
    const staleOccurrence = fixture();
    staleOccurrence.deps.runs.findLatestOpenRunStep.mockResolvedValueOnce(makeRunStep({ id: 'different_open' }));
    const staleMarker = fixture();
    staleMarker.deps.pullRequests.readPublishedHead.mockResolvedValueOnce(oldHead).mockResolvedValueOnce(otherHead);
    for (const f of [staleOccurrence, staleMarker]) {
      await f.publish();
      expect(f.remote.head).toBe(oldHead);
      expect(f.create).not.toHaveBeenCalled();
      expect(f.deps.runSteps.updateCheckpoint).not.toHaveBeenCalled();
      expect(f.applyDirective).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        directive: 'fail', reason: 'pr_publication_push_unverified'
      }));
    }
  });

  it('refreshes after a verified push and uses its receipt as the source lease on the next candidate', async () => {
    const newTarget = 'e'.repeat(40);
    const first = fixture();
    first.publicationGit.readTarget.mockResolvedValueOnce(targetSha).mockResolvedValueOnce(newTarget);
    await first.publish();
    expect(first.remote.head).toBe(newHead);
    expect(first.applyDirective).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      directive: 'revise', refreshPublication: true,
      checkpointResult: expect.objectContaining({ receipt: first.receipt(newHead), refreshCount: 1 })
    }));

    const next = fixture({ candidate: otherHead, target: newTarget });
    next.steps.splice(2, 0, {
      ...first.steps.at(-1)!, id: 'refresh_stop', endedAt: timestamp, occurrence: { index: 4, attempt: 2 },
      checkpointResult: first.applyDirective.mock.calls[0]![0].checkpointResult
    });
    next.remote.head = newHead;
    next.remote.facts = { ...next.remote.facts, headSha: newHead };
    await next.publish();
    expect(next.pushCandidate).toHaveBeenCalledExactlyOnceWith(expect.anything(), otherHead, newHead, expect.any(Function));
    expect(next.applyDirective).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      directive: 'advance', publicationProvenance: { pullRequestId: next.pr.id, expectedHeadSha: oldHead, headSha: otherHead }
    }));
  });

  it.each(['live', 'earlier'] as const)('recovers an interrupted initial create using a %s push receipt', async (receiptLocation) => {
    const f = fixture({ published: null });
    f.remote.head = newHead;
    f.remote.facts = { ...f.remote.facts, headSha: newHead };
    f.steps.splice(1, 1); // No review gate was ever opened.
    const open = receiptLocation === 'live' ? f.steps.at(-1)! : f.steps[0]!;
    open.checkpointResult = { kind: 'publication_pushed', receipt: f.receipt(newHead) };
    await f.publish();
    expect(f.pushCandidate).not.toHaveBeenCalled();
    expect(f.create).not.toHaveBeenCalled();
    expect(f.applyDirective).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      directive: 'advance', publicationProvenance: { pullRequestId: f.pr.id, headSha: newHead }
    }));
  });
});
