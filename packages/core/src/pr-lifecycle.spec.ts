import { describe, expect, it, vi } from 'vitest';
import type { Conversation, NonModelPrincipal, Project, PullRequest, Run, RunStep, Topic } from '@autocatalyst/api-contract';

import {
  detectPullRequestMerges,
  type PullRequestLifecycleDependencies
} from './pr-lifecycle.js';
import { CodeHostCredentialMissingError, CodeHostError, type CodeHostPort, type CodeHostPullRequestFacts } from './code-host.js';
import type { CodeHostRegistry } from './code-host-registry.js';
import { DefaultOrchestrator, type ApplyOrchestratedDirectiveInput, type OrchestratedRunResult } from './orchestrator.js';
import { InMemoryRetainedRunEventStore } from './run-events.js';
import { RunDispatchQueue } from './run-dispatch-queue.js';
import { PullRequestStateConflictError } from './domain-repositories.js';
import type {
  ConversationRepository,
  ProjectRepository,
  PullRequestRepository,
  RunRepository,
  TopicRepository
} from './domain-repositories.js';

const owner: NonModelPrincipal = { id: 'user_1', kind: 'human', tenantId: 'tenant_1', displayName: 'Ada' };
const timestamp = '2026-06-17T00:00:00.000Z';
const tenant = 'tenant_1';
const hostMergedAt = '2026-06-15T00:00:00.000Z';

describe('CI diagnostics enrichment budget', () => {
  const head = 'a'.repeat(40);
  const checks = [{ id: 'check', name: 'Validate', kind: 'check_run', conclusion: 'failure' }] as const;
  const diagnostic = { checkId: 'check', status: 'available', text: 'test failed', truncated: false, jobId: '99',
    workflowRunId: '1', runAttempt: 1, source: 'job_tail' } as const;

  function fixture(input: { count?: number; observationMs?: number; enrichmentMs?: number; external?: boolean;
    conflict?: boolean; terminal?: boolean; invalid?: boolean } = {}) {
    let time = 1000;
    const prs = Array.from({ length: input.count ?? 1 }, (_, index) =>
      makePullRequest({ id: `pr_${index}`, runId: `run_${index}`, number: index + 1,
        url: `https://github.com/example/demo/pull/${index + 1}` }));
    const { deps } = makeDeps({ pullRequests: prs, now: () => time });
    const collectJobDiagnostics = vi.fn(async (deadlineMs: number) => {
      expect(deadlineMs).toBeGreaterThan(time);
      time = Math.min(deadlineMs, time + (input.enrichmentMs ?? 3900));
      return [input.invalid ? { ...diagnostic, text: '界'.repeat(800) } : diagnostic];
    });
    const observeCi = vi.fn<NonNullable<CodeHostPort['observeCi']>>(async ({ number }) => {
      time += input.observationMs ?? 0;
      const pr = prs[number - 1]!;
      return { facts: { number: pr.number, provider: pr.provider, url: pr.url, branch: pr.branch, state: input.terminal ? 'merged' : 'open', mergedAt: hostMergedAt, headSha: head,
          baseBranch: 'main', headRepository: 'example/demo', ...(input.conflict ? { conflictingTargetSha: 'c'.repeat(40) } : {}) },
        failures: checks, repairPending: false, collectJobDiagnostics };
    });
    const admit = vi.fn<NonNullable<PullRequestLifecycleDependencies['repairLane']>['admit']>(async () => {});
    const accept = vi.fn<NonNullable<PullRequestLifecycleDependencies['repairLane']>['accept']>(
      async (_run, _pr, _gate, observation) => observation.kind === 'observed' && !input.external &&
        !observation.repairPending ? { enrich: !input.conflict } : undefined
    );
    return {
      collectJobDiagnostics, admit, time: () => time,
      reconcile: (admitCiRepair = true) => detectPullRequestMerges({ tenant, timeoutMs: 30_000, maxCount: 50, admitCiRepair }, {
        ...deps,
        pullRequests: { ...deps.pullRequests, readPublishedHead: vi.fn().mockResolvedValue(input.external ? 'b'.repeat(40) : head) },
        runs: { ...deps.runs, findLatestOpenRunStep: vi.fn().mockResolvedValue({ id: 'gate' }) },
        codeHosts: { get: provider => ({ ...deps.codeHosts.get(provider), observeCi }) },
        repairLane: { admit, accept, nextReadGeneration: () => 1, terminal: vi.fn().mockResolvedValue(false), wakePublication: vi.fn() }
      })
    };
  }

  it('spends at most 12 seconds total, with at most six seconds per candidate, then admits metadata-only', async () => {
    const { reconcile, collectJobDiagnostics, admit, time } = fixture({ count: 5 });
    expect(await reconcile()).toMatchObject({ checked: 5, failed: 0, timedOut: false });
    expect(collectJobDiagnostics.mock.calls.flat()).toEqual([7000, 10900, 13000, 13000]);
    expect(time()).toBe(13000);
    expect(admit.mock.calls.map(call => call[5])).toEqual([
      [diagnostic], [diagnostic], [diagnostic], [diagnostic],
      [{ status: 'unavailable', checkId: 'check', reason: 'collection_budget_exhausted' }]
    ]);
  });

  it('reserves the final second for baseline admission and never starts enrichment in it', async () => {
    const { reconcile, collectJobDiagnostics, admit } = fixture({ observationMs: 29_200 });
    expect(await reconcile()).toMatchObject({ checked: 1, failed: 0, timedOut: false });
    expect(collectJobDiagnostics).not.toHaveBeenCalled();
    expect(admit.mock.calls[0]?.[5]).toEqual([{ status: 'unavailable', checkId: 'check', reason: 'collection_budget_exhausted' }]);
  });

  it.each([{ external: true }, { conflict: true }, { terminal: true }, {}])('does not enrich a non-CI or non-admitting path %#', async options => {
    const { reconcile, collectJobDiagnostics } = fixture(options);
    await reconcile(Object.keys(options).length !== 0);
    expect(collectJobDiagnostics).not.toHaveBeenCalled();
  });

  it('drops an invalid optional record and admits the check', async () => {
    const { reconcile, admit } = fixture({ invalid: true });
    expect(await reconcile()).toMatchObject({ checked: 1, failed: 0 });
    expect(admit.mock.calls[0]?.[3].failures).toEqual(checks);
    expect(admit.mock.calls[0]?.[5]).toEqual([{ status: 'unavailable', checkId: 'check', reason: 'download_unavailable' }]);
  });
});

function makeRun(overrides: Partial<Run> = {}): Run {
  return {
    id: 'run_1',
    topicId: 'topic_1',
    owner,
    tenant,
    workKind: 'feature',
    currentStep: 'pr.human_review',
    terminal: false,
    createdAt: timestamp,
    updatedAt: timestamp,
    ...overrides
  };
}

function makeTopic(overrides: Partial<Topic> = {}): Topic {
  return {
    id: 'topic_1',
    conversationId: 'conv_1',
    owner,
    tenant,
    title: 'Topic',
    kind: 'main',
    createdAt: timestamp,
    updatedAt: timestamp,
    ...overrides
  };
}

function makeConversation(overrides: Partial<Conversation> = {}): Conversation {
  return {
    id: 'conv_1',
    projectId: 'proj_1',
    owner,
    tenant,
    identity: 'identity_1',
    activeTopicId: 'topic_1',
    createdAt: timestamp,
    updatedAt: timestamp,
    ...overrides
  };
}

function makeProject(overrides: Partial<Project> = {}): Project {
  return {
    id: 'proj_1',
    owner,
    tenant,
    displayName: 'Demo',
    repoUrl: 'https://github.com/example/demo',
    hostRepository: { provider: 'github', owner: 'example', name: 'demo', url: 'https://github.com/example/demo' },
    workspaceRootOverride: null,
    nativeVerificationConcurrency: 1,
    allowUnsandboxedHostVerification: false,
    issueTrackerSetting: null,
    codeHostSetting: { provider: 'github', credentialRef: { id: 'cred_1', purpose: 'code_host' } },
    credentialRefs: [],
    createdAt: timestamp,
    updatedAt: timestamp,
    ...overrides
  };
}

function makePullRequest(overrides: Partial<PullRequest> = {}): PullRequest {
  return {
    id: 'pr_1',
    runId: 'run_1',
    owner,
    tenant,
    provider: 'github',
    number: 42,
    url: `https://github.com/example/demo/pull/${overrides.number ?? 42}`,
    state: 'open',
    branch: 'feature/run_1',
    createdAt: timestamp,
    updatedAt: timestamp,
    ...overrides
  };
}

interface DepHandles {
  readonly deps: PullRequestLifecycleDependencies;
  readonly read: ReturnType<typeof vi.fn>;
  readonly updateState: ReturnType<typeof vi.fn>;
  readonly applyDirective: ReturnType<typeof vi.fn>;
  readonly listOpen: ReturnType<typeof vi.fn>;
}

function makeDeps(opts: {
  pullRequests?: readonly PullRequest[];
  runs?: ReadonlyMap<string, Run>;
  facts?: CodeHostPullRequestFacts | ((pr: { number: number }) => CodeHostPullRequestFacts);
  readBehavior?: (input: { target: unknown; number: number }) => Promise<CodeHostPullRequestFacts>;
  projectOverrides?: Partial<Project>;
  resolveCredential?: PullRequestLifecycleDependencies['resolveCredential'];
  applyDirectiveBehavior?: (input: ApplyOrchestratedDirectiveInput) => Promise<OrchestratedRunResult>;
  now?: () => number;
} = {}): DepHandles {
  const prs = opts.pullRequests ?? [makePullRequest()];
  const runsMap = opts.runs ?? new Map<string, Run>(prs.map((p) => [p.runId, makeRun({ id: p.runId })]));

  const listOpen = vi.fn().mockResolvedValue(prs);
  const updateState = vi.fn<PullRequestRepository['updateState']>(async input => makePullRequest({ ...prs.find(pr => pr.runId === input.runId), state: input.state }));
  const pullRequests: PullRequestRepository = {
    create: vi.fn(),
    findById: vi.fn(),
    findByRun: vi.fn(async (id: string) => prs.find(pr => pr.runId === id) ?? null),
    updateState,
    listOpen
  };
  const runs: RunRepository = {
    create: vi.fn(),
    findById: vi.fn(async (id: string) => runsMap.get(id) ?? null),
    findActiveByTopic: vi.fn(),
    listByTopic: vi.fn(),
    listByTenant: vi.fn(),
    recordRunLifecycleStart: vi.fn(),
    recordRunStepTransition: vi.fn()
  };
  const topics: TopicRepository = {
    create: vi.fn(),
    findById: vi.fn(async () => makeTopic()),
    listByConversation: vi.fn()
  };
  const conversations: ConversationRepository = {
    create: vi.fn(),
    findById: vi.fn(async () => makeConversation()),
    setActiveTopic: vi.fn()
  };
  const projects: ProjectRepository = {
    create: vi.fn(),
    findById: vi.fn(async () => makeProject(opts.projectOverrides ?? {})),
    list: vi.fn(async () => []),
    update: vi.fn(async () => null)
  };

  const defaultFacts: CodeHostPullRequestFacts = {
    provider: 'github',
    number: 42,
    url: 'https://github.com/example/demo/pull/42',
    state: 'open',
    branch: 'feature/run_1'
  };
  const read = vi.fn().mockImplementation(
    opts.readBehavior ?? (async (input: { number: number }) => {
      if (typeof opts.facts === 'function') return opts.facts({ number: input.number });
      return opts.facts ?? { ...defaultFacts, number: input.number, url: `https://github.com/example/demo/pull/${input.number}` };
    })
  );
  const codeHostPort: CodeHostPort = {
    create: vi.fn(),
    read,
    findByBranch: vi.fn(),
    update: vi.fn(),
    merge: vi.fn()
  };
  const codeHosts: CodeHostRegistry = { get: vi.fn().mockReturnValue(codeHostPort) };

  const applyDirective = vi.fn(
    opts.applyDirectiveBehavior ??
      (async (input: ApplyOrchestratedDirectiveInput): Promise<OrchestratedRunResult> => ({
        run: makeRun({ id: input.runId, currentStep: 'done', terminal: true }),
        runStep: {
          id: 'step_done',
          runId: input.runId,
          phase: null,
          step: 'done',
          role: 'none',
          startedAt: timestamp,
          endedAt: timestamp,
          durationMs: 0,
          occurrence: { index: 0, attempt: 1 },
          checkpointResult: input.checkpointResult ?? null
        }
      }))
  );

  const resolveCredential = opts.resolveCredential ?? (async () => ({ token: 'TOKEN_FOR_TEST' }));

  return {
    deps: {
      runs,
      conversations,
      topics,
      projects,
      pullRequests,
      codeHosts,
      resolveCredential,
      applyDirective,
      clock: () => timestamp,
      ...(opts.now !== undefined ? { now: opts.now } : {})
    },
    read,
    updateState,
    applyDirective,
    listOpen
  };
}

describe('detectPullRequestMerges', () => {
  it('returns checked count and leaves state alone when provider says open', async () => {
    const { deps, updateState, applyDirective } = makeDeps();

    const result = await detectPullRequestMerges({ tenant, maxCount: 50, timeoutMs: 30_000 }, deps);

    expect(result).toEqual({ checked: 1, merged: 0, closed: 0, failed: 0, timedOut: false });
    expect(updateState).not.toHaveBeenCalled();
    expect(applyDirective).not.toHaveBeenCalled();
  });

  it.each(['implementation.human_review', 'failed', 'canceled'])('commits a verified merge from %s without a directive', async currentStep => {
    const run = makeRun({ currentStep, terminal: currentStep !== 'implementation.human_review' });
    const { deps, updateState, applyDirective } = makeDeps({ facts: mergedFacts, runs: new Map([[run.id, run]]) });
    const complete = vi.fn<NonNullable<RunRepository['completePullRequest']>>().mockResolvedValue({
      run: { ...run, currentStep: 'done', terminal: true }, runStep: {} as RunStep,
      pullRequest: makePullRequest({ state: 'merged' })
    });
    const notify = vi.fn();
    expect(await detectPullRequestMerges({ tenant, maxCount: 50, timeoutMs: 30_000 }, {
      ...deps, runs: { ...deps.runs, completePullRequest: complete }, onComplete: notify
    })).toMatchObject({ merged: 1, failed: 0 });
    expect(complete).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ run, mergedAt: hostMergedAt,
      observedAt: timestamp, source: 'reconcile' }));
    expect(notify).toHaveBeenCalledTimes(1);
    expect(updateState).not.toHaveBeenCalled();
    expect(applyDirective).not.toHaveBeenCalled();
  });

  it('updates state to closed, fails the run with pull_request_closed_without_merge, and does NOT advance it', async () => {
    const facts: CodeHostPullRequestFacts = {
      provider: 'github',
      number: 42,
      url: 'https://github.com/example/demo/pull/42',
      state: 'closed',
      branch: 'feature/run_1'
    };
    const applyDirectiveCalls: ApplyOrchestratedDirectiveInput[] = [];
    const applyDirectiveBehavior = async (input: ApplyOrchestratedDirectiveInput): Promise<OrchestratedRunResult> => {
      applyDirectiveCalls.push(input);
      return {
        run: makeRun({ id: input.runId, currentStep: 'done', terminal: true }),
        runStep: {
          id: 'step_done',
          runId: input.runId,
          phase: null,
          step: 'done',
          role: 'none',
          startedAt: timestamp,
          endedAt: timestamp,
          durationMs: 0,
          occurrence: { index: 0, attempt: 1 },
          checkpointResult: null
        }
      };
    };
    const { deps, updateState } = makeDeps({ facts, applyDirectiveBehavior });

    const result = await detectPullRequestMerges({ tenant, maxCount: 50, timeoutMs: 30_000 }, deps);

    // Result counts closed: 1
    expect(result).toEqual({ checked: 0, merged: 0, closed: 1, failed: 0, timedOut: false });

    // State updated to closed
    expect(updateState).toHaveBeenCalledWith(expect.objectContaining({ state: 'closed' }));

    // applyDirective called with fail directive and reason
    expect(applyDirectiveCalls).toContainEqual(expect.objectContaining({
      directive: 'fail',
      reason: 'pull_request_closed_without_merge'
    }));

    // Run is NOT advanced
    expect(applyDirectiveCalls).not.toContainEqual(expect.objectContaining({ directive: 'advance' }));
  });

  it('respects maxCount via the listOpen limit', async () => {
    const prs = [
      makePullRequest({ id: 'pr_a', runId: 'run_a', number: 1 }),
      makePullRequest({ id: 'pr_b', runId: 'run_b', number: 2 })
    ];
    const runsMap = new Map<string, Run>([
      ['run_a', makeRun({ id: 'run_a' })],
      ['run_b', makeRun({ id: 'run_b' })]
    ]);
    const { deps, read, listOpen } = makeDeps({ pullRequests: prs, runs: runsMap });

    const result = await detectPullRequestMerges({ tenant, maxCount: 2, timeoutMs: 30_000 }, deps);

    expect(listOpen).toHaveBeenCalledWith({ tenant, limit: 2 });
    expect(read).toHaveBeenCalledTimes(2);
    expect(result.checked).toBe(2);
  });

  it('stops iteration and sets timedOut when elapsed exceeds timeoutMs', async () => {
    const prs = [
      makePullRequest({ id: 'pr_a', runId: 'run_a', number: 1 }),
      makePullRequest({ id: 'pr_b', runId: 'run_b', number: 2 }),
      makePullRequest({ id: 'pr_c', runId: 'run_c', number: 3 })
    ];
    const runsMap = new Map<string, Run>([
      ['run_a', makeRun({ id: 'run_a' })],
      ['run_b', makeRun({ id: 'run_b' })],
      ['run_c', makeRun({ id: 'run_c' })]
    ]);
    // Check the deadline before and after each read.
    let tick = 0;
    const samples = [0, 0, 0, 999, 999, 1500];
    const now = vi.fn(() => {
      const s = samples[Math.min(tick, samples.length - 1)] ?? 1500;
      tick += 1;
      return s;
    });
    const { deps, read } = makeDeps({ pullRequests: prs, runs: runsMap, now });

    const result = await detectPullRequestMerges({ tenant, maxCount: 10, timeoutMs: 1000 }, deps);

    expect(result.timedOut).toBe(true);
    expect(read).toHaveBeenCalledTimes(2);
    expect(result.checked).toBe(2);
  });

  it('counts a CodeHostError on read as failed and continues to next PR', async () => {
    const prs = [
      makePullRequest({ id: 'pr_a', runId: 'run_a', number: 1 }),
      makePullRequest({ id: 'pr_b', runId: 'run_b', number: 2 })
    ];
    const runsMap = new Map<string, Run>([
      ['run_a', makeRun({ id: 'run_a' })],
      ['run_b', makeRun({ id: 'run_b' })]
    ]);
    const readBehavior = async (input: { number: number }): Promise<CodeHostPullRequestFacts> => {
      if (input.number === 1) {
        throw new CodeHostError('provider_unavailable', 'boom');
      }
      return {
        provider: 'github',
        number: input.number,
        url: 'https://github.com/example/demo/pull/2',
        state: 'open',
        branch: 'feature/run_b'
      };
    };
    const { deps } = makeDeps({ pullRequests: prs, runs: runsMap, readBehavior });

    const result = await detectPullRequestMerges({ tenant, maxCount: 10, timeoutMs: 30_000 }, deps);

    expect(result).toEqual({ checked: 1, merged: 0, closed: 0, failed: 1, timedOut: false });
  });

  it('counts missing code-host configuration as failed', async () => {
    const { deps } = makeDeps({ projectOverrides: { codeHostSetting: null } });

    const result = await detectPullRequestMerges({ tenant, maxCount: 50, timeoutMs: 30_000 }, deps);

    expect(result).toEqual({ checked: 0, merged: 0, closed: 0, failed: 1, timedOut: false });
  });

  it('counts a transaction failure without notifying or splitting the merge writes', async () => {
    const { deps, updateState } = makeDeps({ facts: mergedFacts });
    const onComplete = vi.fn();
    const result = await detectPullRequestMerges({ tenant, maxCount: 50, timeoutMs: 30_000 }, {
      ...deps, onComplete, runs: { ...deps.runs, completePullRequest: vi.fn().mockRejectedValue(new Error('write failed')) }
    });
    expect(result).toMatchObject({ merged: 0, failed: 1 });
    expect(updateState).not.toHaveBeenCalled();
    expect(onComplete).not.toHaveBeenCalled();
  });
});

const key = { tenant, runId: 'run_1' };
const storedTime = '2026-06-16T00:00:00.000Z';
const secretSentinel = 'SECRET_SENTINEL_raw_provider_response';
const mergedFacts = {
  provider: 'github', number: 42, url: 'https://github.com/example/demo/pull/42',
  state: 'merged', branch: 'feature/run_1', mergedAt: hostMergedAt
} as const;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((onResolve, onReject) => {
    resolve = onResolve;
    reject = onReject;
  });
  return { promise, resolve, reject };
}

function refreshHarness(opts: Parameters<typeof makeDeps>[0] = {}) {
  const { deps, read } = makeDeps(opts);
  let run = makeRun();
  let pr: PullRequest | null = makePullRequest();
  const gate: RunStep = {
    id: 'step_gate', runId: key.runId, step: 'pr.human_review', phase: 'pr', role: 'none',
    startedAt: timestamp, endedAt: null, durationMs: null,
    occurrence: { index: 0, attempt: 1 }, checkpointResult: null
  };
  let activeStep: RunStep | null = gate;
  let count = 0;
  const update = vi.fn<PullRequestRepository['updateState']>(async (input) => {
    if (pr === null) throw new Error('Missing PR');
    if (input.expectedState !== pr.state) throw new PullRequestStateConflictError();
    pr = { ...pr, state: input.state, updatedAt: input.updatedAt };
    return pr;
  });
  const transition = vi.fn<RunRepository['recordRunStepTransition']>(async (input) => {
    run = {
      ...run, currentStep: input.currentStep, terminal: input.terminal,
      ...(input.failureReason === undefined ? {} : { failureReason: input.failureReason })
    };
    const runStep = {
      ...input.runStep, id: `step_${++count}`, runId: input.runId,
      occurrence: { index: count, attempt: 1 }, checkpointResult: input.checkpointResult ?? null
    };
    activeStep = runStep;
    return { run, runStep };
  });
  const complete = vi.fn<NonNullable<RunRepository['completePullRequest']>>(async input => {
    if (!pr) throw new Error('No PR');
    pr = { ...pr, state: 'merged', updatedAt: input.observedAt };
    run = { ...run, currentStep: 'done', terminal: true };
    const runStep: RunStep = { ...gate, id: 'done', step: 'done', phase: null, startedAt: input.observedAt };
    activeStep = runStep;
    return { run, runStep, pullRequest: pr };
  });
  const findById = vi.fn<RunRepository['findById']>(async () => run);
  const runs: RunRepository = {
    ...deps.runs,
    findById,
    completePullRequest: complete,
    findLatestOpenRunStep: async () => activeStep,
    recordRunStepTransition: transition
  };
  const events = new InMemoryRetainedRunEventStore({ clock: () => timestamp });
  const queue = new RunDispatchQueue({ maxConcurrent: 1 });
  const orchestrator = new DefaultOrchestrator({
    runs, events, clock: () => timestamp,
    conversationIngress: { createConversationTopicMessageAndRun: vi.fn() },
    autoDispatch: { enabled: false },
    dispatchQueue: queue,
    pullRequestOpenDependencies: {
      conversations: deps.conversations, topics: deps.topics, projects: deps.projects,
      codeHosts: deps.codeHosts, resolveCredential: deps.resolveCredential,
      pullRequests: { ...deps.pullRequests, findByRun: async () => pr, updateState: update,
        listOpen: async () => pr && pr.state !== 'closed' && run.currentStep !== 'done' ? [pr] : [] }
    }
  });

  return {
    deps, read, update, transition, complete, findById, orchestrator, queue,
    refresh: () => orchestrator.refreshRunPullRequest(key),
    batch: () => orchestrator.detectMerges(tenant),
    getEvents: () => events.replayAfter({ ...key, replay: 'retained' }),
    setRun: (overrides: Partial<Run>) => { run = makeRun(overrides); },
    setPr: (overrides: Partial<PullRequest> | null) => { pr = overrides === null ? null : makePullRequest(overrides); },
    setGate: (id: string | null) => { activeStep = id === null ? null : { ...gate, id }; }
  };
}

describe('targeted pull request refresh', () => {
  it('returns the persisted open pair without mutation', async () => {
    const h = refreshHarness();
    expect(await h.refresh()).toEqual({ kind: 'refreshed', run: makeRun(), pullRequest: makePullRequest() });
    expect(h.read).toHaveBeenCalledExactlyOnceWith({
      number: 42, target: { provider: 'github', owner: 'example', name: 'demo' }, credential: { token: 'TOKEN_FOR_TEST' },
      deadlineMs: expect.any(Number)
    });
    expect(h.update).not.toHaveBeenCalled();
    expect(h.transition).not.toHaveBeenCalled();
    expect(await h.getEvents()).toEqual({ status: 'ok', events: [] });
  });

  it.each([
    { currentStep: 'pr.finalize', terminal: false },
    { currentStep: 'failed', terminal: true },
    { currentStep: 'canceled', terminal: true }
  ])('checks an open PR without changing a run at $currentStep', async state => {
    const h = refreshHarness();
    h.setRun(state);
    expect(await h.refresh()).toMatchObject({ kind: 'refreshed', run: state, pullRequest: { state: 'open' } });
    expect(h.read).toHaveBeenCalledTimes(1);
    expect(h.complete).not.toHaveBeenCalled();
    expect(h.update).not.toHaveBeenCalled();
  });

  it('does not read an incompatible done pair', async () => {
    const h = refreshHarness();
    h.setRun({ currentStep: 'done', terminal: true });
    h.setPr({ state: 'closed' });
    expect(await h.refresh()).toEqual({ kind: 'conflict', reason: 'run_ineligible' });
    expect(h.read).not.toHaveBeenCalled();
  });

  it.each([undefined, '', 'yesterday', '2026-02-30T12:00:00Z'])('requires a valid host merge time (%s)', async mergedAt => {
    const h = refreshHarness({ facts: { ...mergedFacts, mergedAt } });
    h.setPr({ state: 'merged', updatedAt: storedTime });
    expect(await h.refresh()).toEqual({ kind: 'read_failed', reason: 'provider_unavailable' });
    expect(h.complete).not.toHaveBeenCalled();
  });

  it('checks legacy merged rows for real host time and replays a completed pair', async () => {
    const h = refreshHarness({ facts: mergedFacts });
    h.setPr({ state: 'merged', updatedAt: storedTime });
    const result = await h.refresh();
    expect(result).toMatchObject({ kind: 'refreshed', run: { currentStep: 'done' }, pullRequest: { state: 'merged' } });
    expect(h.complete).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ mergedAt: hostMergedAt, observedAt: timestamp }));
    expect(await h.refresh()).toEqual(result);
    expect(await h.batch()).toMatchObject({ checked: 0, merged: 0, failed: 0 });
    expect(h.read).toHaveBeenCalledTimes(1);
    expect(h.update).not.toHaveBeenCalled();
    expect(h.transition).not.toHaveBeenCalled();
    expect(await h.getEvents()).toMatchObject({ status: 'ok', events: [{ type: 'run_state_transition' }] });
  });

  it('masks missing and foreign records and can complete a run with no open occurrence', async () => {
    const h = refreshHarness({ facts: mergedFacts });
    h.findById.mockResolvedValueOnce(null);
    expect(await h.refresh()).toEqual({ kind: 'not_found', resource: 'run' });
    h.setRun({ tenant: 'other' });
    expect(await h.refresh()).toEqual({ kind: 'not_found', resource: 'run' });
    h.setRun({});
    h.setPr(null);
    expect(await h.refresh()).toEqual({ kind: 'not_found', resource: 'pull_request' });
    h.setPr({ tenant: 'other' });
    expect(await h.refresh()).toEqual({ kind: 'not_found', resource: 'pull_request' });
    h.setPr({});
    h.setGate(null);
    expect(await h.refresh()).toMatchObject({ kind: 'refreshed', run: { currentStep: 'done' } });
    expect(h.complete).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sourceStepId: null }));
  });

  it.each([
    ['null setting', { projectOverrides: { codeHostSetting: null } }, 'credential_missing'],
    ['missing ref', { projectOverrides: { codeHostSetting: { provider: 'github' } } }, 'credential_missing'],
    ['typed resolver rejection', { resolveCredential: async () => { throw new CodeHostCredentialMissingError(); } }, 'credential_missing'],
    ['resolver fault', { resolveCredential: async () => { throw new Error(secretSentinel); } }, null]
  ] as const)('distinguishes %s without reading or writing', async (_label, opts, reason) => {
    const h = refreshHarness(opts);
    expect(await h.refresh()).toEqual(reason === null ? { kind: 'internal_failure' } : { kind: 'read_failed', reason });
    expect(h.read).not.toHaveBeenCalled();
    expect(h.update).not.toHaveBeenCalled();
    expect(h.transition).not.toHaveBeenCalled();
  });

  it.each([
    ['authentication_failed', 'authentication_failed'],
    ['resource_not_found', 'not_found'],
    ['provider_unavailable', 'provider_unavailable'],
    ['unsafe_provider_error', 'provider_unavailable']
  ] as const)('classifies a port %s without exposing its output', async (code, reason) => {
    const h = refreshHarness();
    h.read.mockRejectedValueOnce(new CodeHostError(code, secretSentinel, { url: secretSentinel }));
    expect(await h.refresh()).toEqual({ kind: 'read_failed', reason });
    expect(h.update).not.toHaveBeenCalled();
    expect(h.transition).not.toHaveBeenCalled();
  });

  it('separates unsupported providers, invalid provider facts, and missing local records', async () => {
    const h = refreshHarness();
    vi.mocked(h.deps.codeHosts.get).mockImplementationOnce(() => { throw new CodeHostError('unsupported_provider', secretSentinel); });
    expect(await h.refresh()).toEqual({ kind: 'read_failed', reason: 'provider_unavailable' });
    expect(h.read).not.toHaveBeenCalled();
    h.read.mockResolvedValueOnce({ ...mergedFacts, state: 'unknown' });
    expect(await h.refresh()).toEqual({ kind: 'read_failed', reason: 'provider_unavailable' });
    h.read.mockResolvedValueOnce({ ...mergedFacts, number: 999 });
    expect(await h.refresh()).toEqual({ kind: 'read_failed', reason: 'provider_unavailable' });
    vi.mocked(h.deps.topics.findById).mockResolvedValueOnce(null);
    expect(await h.refresh()).toEqual({ kind: 'internal_failure' });
    expect(h.update).not.toHaveBeenCalled();
    expect(h.transition).not.toHaveBeenCalled();
  });

  it('releases the lock after a completion transaction fault without publishing an event', async () => {
    const h = refreshHarness({ facts: mergedFacts });
    h.complete.mockRejectedValueOnce(new Error(secretSentinel));
    expect(await h.refresh()).toEqual({ kind: 'internal_failure' });
    expect(await h.getEvents()).toEqual({ status: 'ok', events: [] });
    expect(await h.refresh()).toMatchObject({ kind: 'refreshed', pullRequest: { state: 'merged' }, run: { currentStep: 'done' } });
    expect(h.read).toHaveBeenCalledTimes(2);
    expect(h.update).not.toHaveBeenCalled();
    expect(await h.getEvents()).toMatchObject({ events: [{ type: 'run_state_transition' }] });
  });

  it.each(['cancel', 'revise', 'reenter', 'replace'] as const)('rejects an observation made before %s', async (change) => {
    const h = refreshHarness();
    const started = deferred<void>();
    const unblock = deferred<typeof mergedFacts>();
    h.read.mockImplementationOnce(() => { started.resolve(); return unblock.promise; });
    const refreshing = h.refresh();
    await started.promise;
    if (change === 'replace') {
      h.setPr({ id: 'replacement_pr' });
    } else {
      await h.orchestrator.applyDirective({ ...key, directive: change === 'cancel' ? 'cancel' : 'revise', origin: 'human' });
      if (change === 'reenter') {
        await h.orchestrator.applyDirective({ ...key, directive: 'advance', origin: 'system' });
        await h.orchestrator.applyDirective({ ...key, directive: 'advance', origin: 'system' });
      }
    }
    unblock.resolve(mergedFacts);
    expect(await refreshing).toMatchObject({ kind: 'conflict' });
    expect(h.update).not.toHaveBeenCalled();
  });

  it('returns a failed read even if an independent check succeeds while that read is in flight', async () => {
    const h = refreshHarness({ facts: mergedFacts });
    const started = deferred<void>();
    const blocked = deferred<typeof mergedFacts>();
    h.read.mockImplementationOnce(() => { started.resolve(); return blocked.promise; });
    const refreshing = h.refresh();
    await started.promise;
    expect(await h.refresh()).toMatchObject({ kind: 'refreshed', run: { currentStep: 'done' } });
    blocked.reject(new CodeHostError('provider_unavailable', secretSentinel));
    expect(await refreshing).toEqual({ kind: 'read_failed', reason: 'provider_unavailable' });
    expect(h.complete).toHaveBeenCalledTimes(1);
    expect(h.update).not.toHaveBeenCalled();
  });

  it.each(['implementation.build', 'implementation.verify', 'repair'])('defers while dispatch owns %s', async currentStep => {
    const h = refreshHarness({ facts: mergedFacts });
    h.setRun({ currentStep });
    const release = deferred<void>();
    const work = h.queue.enqueueForRun(key.runId, () => release.promise);
    try {
      expect(await h.refresh()).toEqual({ kind: 'conflict', reason: 'run_busy' });
      expect(await h.batch()).toMatchObject({ merged: 0, closed: 0 });
      expect(h.complete).not.toHaveBeenCalled();
      expect(h.update).not.toHaveBeenCalled();
    } finally {
      release.resolve();
      await work;
    }
    expect(await h.refresh()).toMatchObject({ kind: 'refreshed', run: { currentStep: 'done' } });
  });

  it('defers after a same-occurrence dispatch takes custody during the host read', async () => {
    const h = refreshHarness({ facts: mergedFacts });
    h.setRun({ currentStep: 'implementation.human_review' });
    const reading = deferred<void>(), merge = deferred<typeof mergedFacts>(), release = deferred<void>();
    h.read.mockImplementationOnce(() => { reading.resolve(); return merge.promise; });
    const refresh = h.refresh();
    await reading.promise;
    const work = h.queue.enqueueForRun(key.runId, () => release.promise);
    try {
      merge.resolve(mergedFacts);
      expect(await refresh).toEqual({ kind: 'conflict', reason: 'run_busy' });
      expect(h.complete).not.toHaveBeenCalled();
    } finally {
      release.resolve();
      await work;
    }
    expect(await h.refresh()).toMatchObject({ kind: 'refreshed', run: { currentStep: 'done' } });
    await expect(h.orchestrator.applyDirective({ ...key, origin: 'human', directive: 'advance' }))
      .rejects.toMatchObject({ code: 'terminal_run' });
    expect(h.transition).not.toHaveBeenCalled();
  });

  it('keeps an unresolved workspace hold even if the dispatch queue is empty', async () => {
    const h = refreshHarness({ facts: mergedFacts });
    const held = vi.spyOn(h.orchestrator, 'workspaceHeld').mockResolvedValue(true);
    expect(h.queue.activeCount).toBe(0);
    expect(await h.batch()).toMatchObject({ merged: 0, closed: 0 });
    expect(await h.refresh()).toEqual({ kind: 'conflict', reason: 'run_busy' });
    expect(h.complete).not.toHaveBeenCalled();
    held.mockResolvedValue(false);
    expect(await h.refresh()).toMatchObject({ kind: 'refreshed', run: { currentStep: 'done' } });
  });

  it('refreshes under dispatch saturation while sharing the batch commit lock', async () => {
    const h = refreshHarness({ facts: mergedFacts });
    const dispatch = deferred<void>();
    const blockedDispatch = h.queue.enqueueForRun('unrelated_run', () => dispatch.promise);
    const readEntered = deferred<void>();
    const finishRead = deferred<typeof mergedFacts>();
    const betweenWrites = deferred<void>();
    const finishTransition = deferred<void>();
    h.read.mockImplementationOnce(() => { readEntered.resolve(); return finishRead.promise; });
    const commit = h.complete.getMockImplementation()!;
    h.complete.mockImplementationOnce(async (input) => {
      betweenWrites.resolve();
      await finishTransition.promise;
      return commit(input);
    });
    try {
      const refreshing = h.refresh();
      await readEntered.promise;
      const batch = h.batch();
      await betweenWrites.promise;
      const findCalls = h.findById.mock.calls.length;
      finishRead.resolve(mergedFacts);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(h.findById).toHaveBeenCalledTimes(findCalls);
      finishTransition.resolve();
      expect(await batch).toMatchObject({ merged: 1, failed: 0 });
      expect(await refreshing).toMatchObject({ kind: 'refreshed', pullRequest: { state: 'merged' }, run: { currentStep: 'done' } });
      expect(h.queue.activeCount).toBe(1);
      expect(h.complete).toHaveBeenCalledTimes(1);
      expect(await h.getEvents()).toMatchObject({ events: [{ type: 'run_state_transition' }] });
    } finally {
      dispatch.resolve();
      finishTransition.resolve();
      await blockedDispatch;
    }
  });
});
