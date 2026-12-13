import { runStepListResponseSchema, type TestEditEvidence } from '@autocatalyst/api-contract';
import type { TestingGuideRepository } from './domain-repositories.js';
import { describe, expect, it, vi } from 'vitest';
import type {
  Artifact,
  CreateConversationWithFirstRunRequest,
  Feedback,
  Principal,
  Project,
  ReconcilePullRequestsResponse,
  Run,
  RunStep
} from '@autocatalyst/api-contract';

import { ControlPlaneServiceError, DefaultControlPlaneService } from './control-plane-service.js';
import type { ArtifactRepository, FeedbackRepository, ProjectRepository, RunRepository, RunStepRepository, RunWorkspaceMetadata, RunWorkspaceMetadataRepository } from './domain-repositories.js';
import { IssueReferenceIntakeError } from './issue-reference-intake.js';
import type { IssueReferenceIntakeResolver } from './issue-reference-intake.js';
import type { Orchestrator, OrchestratedConversationResult } from './orchestrator.js';
import { OrchestratorError } from './orchestrator.js';
import { permissivePolicyDecisionPoint, type PolicyDecisionPoint } from './policy.js';
import { InMemoryRunEventBus, type RunEventStore, type RunEventSubscriber, type RunEventSubscription } from './run-events.js';
import type { WorkspaceFileSystemPort } from './spec-authoring-service.js';

const timestamp = '2026-06-08T00:00:00.000Z';
const owner = {
  id: 'user_1',
  kind: 'human' as const,
  tenantId: 'tenant_1',
  displayName: 'Ada'
};
const principal: Principal = owner;

function makeRun(overrides?: Partial<Run>): Run {
  return {
    id: 'run_1',
    topicId: 'topic_1',
    owner,
    tenant: 'tenant_1',
    workKind: 'feature',
    currentStep: 'intake',
    terminal: false,
    createdAt: timestamp,
    updatedAt: timestamp,
    ...overrides
  };
}

function makeRunStep(overrides?: Partial<RunStep>): RunStep {
  return {
    id: 'step_1',
    runId: 'run_1',
    phase: 'intake',
    step: 'intake',
    role: 'none',
    startedAt: timestamp,
    endedAt: null,
    durationMs: null,
    occurrence: { index: 0, attempt: 1 },
    checkpointResult: null,
    ...overrides
  };
}

function makeOrchestratedResult(overrides?: Partial<OrchestratedConversationResult>): OrchestratedConversationResult {
  return {
    conversation: {
      id: 'conv_1',
      projectId: 'proj_1',
      owner,
      tenant: 'tenant_1',
      identity: 'I',
      activeTopicId: 'topic_1',
      createdAt: timestamp,
      updatedAt: timestamp
    },
    topic: {
      id: 'topic_1',
      conversationId: 'conv_1',
      owner,
      tenant: 'tenant_1',
      title: 'T',
      kind: 'main',
      createdAt: timestamp,
      updatedAt: timestamp
    },
    message: {
      id: 'msg_1',
      topicId: 'topic_1',
      owner,
      tenant: 'tenant_1',
      author: owner,
      direction: 'inbound',
      body: 'hello',
      createdAt: timestamp
    } as OrchestratedConversationResult['message'],
    run: makeRun(),
    runStep: makeRunStep(),
    ...overrides
  };
}

function makeFakeOrchestrator(overrides?: Partial<Orchestrator>): Orchestrator {
  return {
    createRun: vi.fn(),
    createConversationWithFirstRun: vi.fn().mockResolvedValue(makeOrchestratedResult()),
    cancelRun: vi.fn(),
    setRunStep: vi.fn(),
    applyDirective: vi.fn(),
    dispatch: vi.fn(),
    tick: vi.fn().mockResolvedValue({ status: 'noop' }),
    replyToRun: vi.fn(),
    detectMerges: vi.fn().mockResolvedValue({ checked: 0, merged: 0, closed: 0, failed: 0, timedOut: false }),
    ...overrides
  } as Orchestrator;
}

function makeFakeRunRepo(overrides?: Partial<RunRepository>): RunRepository {
  return {
    create: vi.fn(),
    findById: vi.fn().mockResolvedValue(makeRun()),
    findActiveByTopic: vi.fn().mockResolvedValue(null),
    listByTopic: vi.fn().mockResolvedValue([]),
    listByTenant: vi.fn().mockResolvedValue({ runs: [] }),
    recordRunLifecycleStart: vi.fn(),
    recordRunStepTransition: vi.fn(),
    ...overrides
  } as RunRepository;
}

function makeFakeRunStepRepo(overrides?: Partial<RunStepRepository>): RunStepRepository {
  return {
    create: vi.fn(),
    findById: vi.fn().mockResolvedValue(null),
    listByRun: vi.fn().mockResolvedValue([]),
    ...overrides
  } as RunStepRepository;
}

function makeDenyPolicy(): PolicyDecisionPoint {
  return { authorize: vi.fn().mockResolvedValue({ allowed: false }) };
}

const validMarkdown = '---\ncreated: 2026-06-12\nlast_updated: 2026-06-12\nstatus: implementing\nissue: 41\nspecced_by: autocatalyst\n---\n# Spec Title\n';

const validArtifact: Artifact = {
  id: 'art_1',
  runId: 'run_1',
  owner,
  tenant: 'tenant_1',
  kind: 'feature_spec' as const,
  canonicalRecord: 'file' as const,
  location: 'context-human/specs/feature-spec.md',
  cachedStatus: 'draft' as const,
  publicationRefs: [],
  createdAt: timestamp,
  updatedAt: timestamp
};

const validWorkspaceMetadata: RunWorkspaceMetadata = {
  runId: 'run_1',
  workspaceHandle: 'handle_1',
  workspaceRepoRoot: '/tmp/workspace',
  createdAt: timestamp
};

function makeFakeArtifactRepository(artifact?: Artifact | null): ArtifactRepository {
  return {
    create: vi.fn(),
    findById: vi.fn(),
    listByRun: vi.fn(),
    findByRunAndKind: vi.fn().mockResolvedValue(artifact !== undefined ? artifact : validArtifact),
    updateCachedStatus: vi.fn()
  };
}

function makeFakeFeedbackRepository(): FeedbackRepository {
  return {
    create: vi.fn(),
    findById: vi.fn(),
    listByRun: vi.fn().mockResolvedValue([] as readonly Feedback[]),
    updateStatusAndAppendThread: vi.fn(),
    appendThreadEntry: vi.fn()
  };
}

function makeFakeRunWorkspaceMetadataRepository(metadata?: RunWorkspaceMetadata | null): RunWorkspaceMetadataRepository {
  return {
    upsert: vi.fn(),
    findByRunId: vi.fn().mockResolvedValue(metadata !== undefined ? metadata : validWorkspaceMetadata)
  };
}

function makeFakeWorkspaceFilesystem(content?: string): WorkspaceFileSystemPort {
  return {
    writeFile: vi.fn(),
    readFile: vi.fn().mockResolvedValue(content !== undefined ? content : validMarkdown)
  };
}

const baseProject: Project = {
  id: 'proj_1',
  owner,
  tenant: 'tenant_1',
  displayName: 'Test Project',
  repoUrl: 'https://github.com/test/repo',
  hostRepository: { provider: 'github', owner: 'test', name: 'repo' },
  workspaceRootOverride: null,
  issueTrackerSetting: null,
  codeHostSetting: null,
  credentialRefs: [],
  createdAt: timestamp,
  updatedAt: timestamp
};

function makeFakeProjectRepository(project: Project | null = baseProject): ProjectRepository {
  return {
    create: vi.fn(),
    findById: vi.fn().mockResolvedValue(project),
    list: vi.fn(async () => (project === null ? [] : [project])),
    update: vi.fn(async () => project)
  };
}

function makePassThroughResolver(): IssueReferenceIntakeResolver {
  return {
    lookup: vi.fn(),
    resolve: vi.fn().mockImplementation(async (input: { submission: { kind: string; body: string; workKind?: string; trackedIssue?: unknown } }) => {
      const sub = input.submission;
      if (sub.kind === 'free_form' || sub.kind === 'question' || sub.kind === 'list_to_file') {
        return {
          workKind: sub.workKind ?? 'feature',
          ...(sub.trackedIssue !== undefined ? { trackedIssue: sub.trackedIssue } : {}),
          messageBody: sub.body
        };
      }
      return { workKind: 'feature', messageBody: sub.body };
    })
  };
}

function makeService(options?: {
  orchestrator?: Orchestrator;
  runs?: RunRepository;
  runSteps?: RunStepRepository;
  events?: RunEventStore | RunEventSubscriber;
  policy?: PolicyDecisionPoint;
  artifacts?: ArtifactRepository;
  testingGuides?: TestingGuideRepository;
  runWorkspaceMetadata?: RunWorkspaceMetadataRepository;
  workspaceFilesystem?: WorkspaceFileSystemPort;
  projects?: ProjectRepository;
  issueReferenceIntakeResolver?: IssueReferenceIntakeResolver;
}) {
  return new DefaultControlPlaneService({
    orchestrator: options?.orchestrator ?? makeFakeOrchestrator(),
    runs: options?.runs ?? makeFakeRunRepo(),
    runSteps: options?.runSteps ?? makeFakeRunStepRepo(),
    events: (options?.events ?? new InMemoryRunEventBus()) as RunEventStore,
    policy: options?.policy ?? permissivePolicyDecisionPoint,
    artifacts: options?.artifacts ?? makeFakeArtifactRepository(),
    ...(options?.testingGuides ? { testingGuides: options.testingGuides } : {}),
    feedback: makeFakeFeedbackRepository(),
    runWorkspaceMetadata: options?.runWorkspaceMetadata ?? makeFakeRunWorkspaceMetadataRepository(),
    workspaceFilesystem: options?.workspaceFilesystem ?? makeFakeWorkspaceFilesystem(),
    feedbackLifecycle: {
      feedback: makeFakeFeedbackRepository(),
      ids: () => 'id_1',
      clock: () => timestamp
    },
    projects: options?.projects ?? makeFakeProjectRepository(),
    issueReferenceIntakeResolver: options?.issueReferenceIntakeResolver ?? makePassThroughResolver(),
    pullRequests: {
      create: vi.fn(),
      findById: vi.fn(),
      findByRun: vi.fn().mockResolvedValue(null),
      updateState: vi.fn(),
      listOpen: vi.fn().mockResolvedValue([])
    },
    sessions: {
      create: vi.fn(),
      findById: vi.fn(),
      listByRun: vi.fn().mockResolvedValue([])
    }
  });
}

const baseRequest: CreateConversationWithFirstRunRequest = {
  projectId: 'proj_1',
  identity: 'I',
  topic: { title: 'T' },
  submission: {
    kind: 'free_form',
    body: 'hello',
    workKind: 'feature'
  }
};

describe('DefaultControlPlaneService.createConversationWithFirstRun', () => {
  it('authorizes with conversation.create on the collection resource', async () => {
    const policy: PolicyDecisionPoint = { authorize: vi.fn().mockResolvedValue({ allowed: true }) };
    const service = makeService({ policy });
    await service.createConversationWithFirstRun({ principal, tenant: 'tenant_1', request: baseRequest });
    expect(policy.authorize).toHaveBeenCalledWith({
      principal,
      action: 'conversation.create',
      resource: { kind: 'conversation_collection', path: '/v1/conversations' }
    });
  });

  it('throws forbidden when policy denies', async () => {
    const service = makeService({ policy: makeDenyPolicy() });
    await expect(
      service.createConversationWithFirstRun({ principal, tenant: 'tenant_1', request: baseRequest })
    ).rejects.toMatchObject({ code: 'forbidden' });
  });

  it('delegates to orchestrator and returns a valid response', async () => {
    const orchestrator = makeFakeOrchestrator();
    const service = makeService({ orchestrator });
    const result = await service.createConversationWithFirstRun({
      principal,
      tenant: 'tenant_1',
      request: baseRequest
    });
    expect(orchestrator.createConversationWithFirstRun).toHaveBeenCalledTimes(1);
    expect(result.run.id).toBe('run_1');
    expect(result.conversation.id).toBe('conv_1');
    expect(result.topic.id).toBe('topic_1');
    expect(result.runStep.id).toBe('step_1');
  });

  it('omits the message in the response when no message is returned', async () => {
    const orchestrator = makeFakeOrchestrator({
      createConversationWithFirstRun: vi.fn().mockResolvedValue(makeOrchestratedResult({ message: undefined }))
    });
    const service = makeService({ orchestrator });
    const result = await service.createConversationWithFirstRun({
      principal,
      tenant: 'tenant_1',
      request: baseRequest
    });
    expect(result.message).toBeUndefined();
  });

  it.each(['unknown_work_kind', 'invalid_transition'] as const)('maps %s from orchestrator to intake_routing_error', async code => {
    const orchestrator = makeFakeOrchestrator({
      createConversationWithFirstRun: vi
        .fn()
        .mockRejectedValue(new OrchestratorError(code, 'Cannot start this run.'))
    });
    const service = makeService({ orchestrator });
    await expect(
      service.createConversationWithFirstRun({ principal, tenant: 'tenant_1', request: baseRequest })
    ).rejects.toMatchObject({ code: 'intake_routing_error', message: 'Cannot start this run.', details: { code } });
  });

  it('maps active_run_conflict from orchestrator to service error with details', async () => {
    const orchestrator = makeFakeOrchestrator({
      createConversationWithFirstRun: vi.fn().mockRejectedValue(
        new OrchestratorError('active_run_conflict', 'conflict', {
          details: { topicId: 'topic_1', existingRunId: 'run_99' }
        })
      )
    });
    const service = makeService({ orchestrator });
    await expect(
      service.createConversationWithFirstRun({ principal, tenant: 'tenant_1', request: baseRequest })
    ).rejects.toMatchObject({
      code: 'active_run_conflict',
      details: { topicId: 'topic_1', existingRunId: 'run_99' }
    });
  });

  it('maps other orchestrator errors to persistence_failed', async () => {
    const orchestrator = makeFakeOrchestrator({
      createConversationWithFirstRun: vi
        .fn()
        .mockRejectedValue(new OrchestratorError('persistence_failed', 'boom'))
    });
    const service = makeService({ orchestrator });
    await expect(
      service.createConversationWithFirstRun({ principal, tenant: 'tenant_1', request: baseRequest })
    ).rejects.toMatchObject({ code: 'persistence_failed' });
  });
});

describe('DefaultControlPlaneService.createConversationWithFirstRun intake', () => {
  it('calls intake resolver with the submission and project', async () => {
    const resolver = makePassThroughResolver();
    const service = makeService({ issueReferenceIntakeResolver: resolver });
    await service.createConversationWithFirstRun({ principal, tenant: 'tenant_1', request: baseRequest });
    expect(resolver.resolve).toHaveBeenCalledWith(expect.objectContaining({
      submission: baseRequest.submission,
      project: expect.objectContaining({ id: 'proj_1' }),
      tenant: 'tenant_1'
    }));
  });

  it('passes resolver-settled workKind and trackedIssue to orchestrator', async () => {
    const orchestrator = makeFakeOrchestrator();
    const trackedIssue = {
      provider: 'github' as const,
      repository: { owner: 'test', name: 'repo' },
      number: 42,
      title: 'fix: do thing',
      url: 'https://github.com/test/repo/issues/42',
      labels: ['bug']
    };
    const resolver: IssueReferenceIntakeResolver = {
      lookup: vi.fn(),
      resolve: vi.fn().mockResolvedValue({
        workKind: 'bug',
        trackedIssue,
        messageBody: 'resolved body'
      })
    };
    const service = makeService({ orchestrator, issueReferenceIntakeResolver: resolver });
    await service.createConversationWithFirstRun({ principal, tenant: 'tenant_1', request: baseRequest });
    expect(orchestrator.createConversationWithFirstRun).toHaveBeenCalledWith(
      expect.objectContaining({
        workKind: 'bug',
        trackedIssue,
        message: { body: 'resolved body' }
      })
    );
  });

  it('preserves the first inbound message body for free-form issue-reference requests', async () => {
    const orchestrator = makeFakeOrchestrator();
    const issueRefRequest: CreateConversationWithFirstRunRequest = {
      projectId: 'proj_1',
      identity: 'I',
      topic: { title: 'T' },
      submission: {
        kind: 'free_form',
        body: 'please look at issue #7',
        workKind: 'feature'
      }
    };
    const resolver: IssueReferenceIntakeResolver = {
      lookup: vi.fn(),
      resolve: vi.fn().mockResolvedValue({
        workKind: 'feature',
        messageBody: 'please look at issue #7'
      })
    };
    const service = makeService({ orchestrator, issueReferenceIntakeResolver: resolver });
    await service.createConversationWithFirstRun({ principal, tenant: 'tenant_1', request: issueRefRequest });
    expect(orchestrator.createConversationWithFirstRun).toHaveBeenCalledWith(
      expect.objectContaining({ message: { body: 'please look at issue #7' } })
    );
  });

  it('returns intake_routing_error when resolver refuses and does not call orchestrator', async () => {
    const resolver: IssueReferenceIntakeResolver = {
      lookup: vi.fn(),
      resolve: vi.fn().mockRejectedValue(
        new IssueReferenceIntakeError('work_kind_unresolved', 'Cannot settle work kind.')
      )
    };
    const orchestrator = makeFakeOrchestrator();
    const service = makeService({ orchestrator, issueReferenceIntakeResolver: resolver });
    await expect(
      service.createConversationWithFirstRun({ principal, tenant: 'tenant_1', request: baseRequest })
    ).rejects.toMatchObject({ code: 'intake_routing_error', details: { code: 'work_kind_unresolved' } });
    expect(orchestrator.createConversationWithFirstRun).not.toHaveBeenCalled();
  });

  it('returns intake_routing_error when project not found', async () => {
    const orchestrator = makeFakeOrchestrator();
    const service = makeService({ orchestrator, projects: makeFakeProjectRepository(null) });
    await expect(
      service.createConversationWithFirstRun({ principal, tenant: 'tenant_1', request: baseRequest })
    ).rejects.toMatchObject({ code: 'intake_routing_error', details: { code: 'project_not_accessible' } });
    expect(orchestrator.createConversationWithFirstRun).not.toHaveBeenCalled();
  });

  it('returns intake_routing_error when project tenant does not match', async () => {
    const otherTenantProject: Project = { ...baseProject, tenant: 'tenant_2', owner: { ...owner, tenantId: 'tenant_2' } };
    const orchestrator = makeFakeOrchestrator();
    const service = makeService({ orchestrator, projects: makeFakeProjectRepository(otherTenantProject) });
    await expect(
      service.createConversationWithFirstRun({ principal, tenant: 'tenant_1', request: baseRequest })
    ).rejects.toMatchObject({ code: 'intake_routing_error', details: { code: 'project_not_accessible' } });
    expect(orchestrator.createConversationWithFirstRun).not.toHaveBeenCalled();
  });
});

describe('DefaultControlPlaneService.listRuns', () => {
  it('authorizes with run.list on the run collection resource', async () => {
    const policy: PolicyDecisionPoint = { authorize: vi.fn().mockResolvedValue({ allowed: true }) };
    const runs = makeFakeRunRepo({ listByTenant: vi.fn().mockResolvedValue({ runs: [] }) });
    const service = makeService({ policy, runs });

    await service.listRuns({ principal, tenant: 'tenant_1' });

    expect(policy.authorize).toHaveBeenCalledWith({
      principal,
      action: 'run.list',
      resource: { kind: 'run_collection', path: '/v1/runs' }
    });
  });

  it('calls listByTenant with the input tenant and returns runs', async () => {
    const run = makeRun({ id: 'run_2' });
    const runs = makeFakeRunRepo({ listByTenant: vi.fn().mockResolvedValue({ runs: [run] }) });
    const service = makeService({ runs });

    const result = await service.listRuns({ principal, tenant: 'tenant_1' });

    expect(runs.listByTenant).toHaveBeenCalledWith('tenant_1', {});
    expect(result.runs).toHaveLength(1);
    expect(result.runs[0]?.id).toBe('run_2');
    expect(result.runs[0]?.waitingOn).toBe('system');
    expect(result.runs[0]?.status).toBe('in_progress');
  });

  it('passes normalized filters, limit, and cursor into the repository and returns nextCursor', async () => {
    const run = makeRun({ id: 'run_9' });
    const nextCursor = { createdAt: timestamp, id: 'run_9' };
    const listByTenant = vi.fn().mockResolvedValue({ runs: [run], nextCursor });
    const runs = makeFakeRunRepo({ listByTenant });
    const service = makeService({ runs });

    const result = await service.listRuns({
      principal,
      tenant: 'tenant_1',
      limit: 25,
      cursor: { createdAt: timestamp, id: 'run_1' },
      filters: { status: ['failed'], projectId: ['proj_1'] }
    });

    expect(listByTenant).toHaveBeenCalledWith('tenant_1', {
      limit: 25,
      cursor: { createdAt: timestamp, id: 'run_1' },
      filters: { status: ['failed'], projectId: ['proj_1'] }
    });
    expect(result.nextCursor).toEqual(nextCursor);
  });

  it('throws forbidden and does not read persistence when policy denies', async () => {
    const runs = makeFakeRunRepo({ listByTenant: vi.fn().mockResolvedValue({ runs: [makeRun()] }) });
    const service = makeService({ policy: makeDenyPolicy(), runs });

    await expect(service.listRuns({ principal, tenant: 'tenant_1' })).rejects.toMatchObject({
      code: 'forbidden'
    });
    expect(runs.listByTenant).not.toHaveBeenCalled();
  });

  it('list and get produce the same projectId, status, and waitingOn for one run', async () => {
    const listRow: Run = { ...makeRun({ id: 'run_match', currentStep: 'spec.human_review' }), projectId: 'proj_7' };
    const storedRun = makeRun({ id: 'run_match', currentStep: 'spec.human_review' });
    const runs = makeFakeRunRepo({
      // List rows carry projectId from the repository join.
      listByTenant: vi.fn().mockResolvedValue({ runs: [listRow] }),
      // Single-run reads resolve projectId through the dedicated lookup.
      findById: vi.fn().mockResolvedValue(storedRun),
      resolveProjectId: vi.fn().mockResolvedValue('proj_7')
    });
    const service = makeService({ runs });

    const listed = (await service.listRuns({ principal, tenant: 'tenant_1' })).runs[0];
    const got = (await service.getRun({ principal, tenant: 'tenant_1', runId: 'run_match' })).run;

    expect(got.projectId).toBe('proj_7');
    expect(got.status).toBe('in_progress');
    expect(got.waitingOn).toBe('human');
    expect(listed?.projectId).toBe(got.projectId);
    expect(listed?.status).toBe(got.status);
    expect(listed?.waitingOn).toBe(got.waitingOn);
  });

  it('derives terminal statuses on get responses', async () => {
    for (const [currentStep, status] of [['done', 'done'], ['failed', 'failed'], ['canceled', 'canceled']] as const) {
      const runs = makeFakeRunRepo({
        findById: vi.fn().mockResolvedValue(makeRun({ currentStep, terminal: true })),
        resolveProjectId: vi.fn().mockResolvedValue('proj_1')
      });
      const service = makeService({ runs });
      const result = await service.getRun({ principal, tenant: 'tenant_1', runId: 'run_1' });
      expect(result.run.status).toBe(status);
    }
  });

  it('treats an unresolvable project as a data-integrity error on single-run reads', async () => {
    const runs = makeFakeRunRepo({
      findById: vi.fn().mockResolvedValue(makeRun()),
      resolveProjectId: vi.fn().mockResolvedValue(null)
    });
    const service = makeService({ runs });
    await expect(service.getRun({ principal, tenant: 'tenant_1', runId: 'run_1' }))
      .rejects.toMatchObject({ code: 'persistence_failed' });
  });
});

describe('DefaultControlPlaneService.getRun', () => {
  it('authorizes with run.read on the run resource', async () => {
    const policy: PolicyDecisionPoint = { authorize: vi.fn().mockResolvedValue({ allowed: true }) };
    const service = makeService({ policy });
    await service.getRun({ principal, tenant: 'tenant_1', runId: 'run_1' });
    expect(policy.authorize).toHaveBeenCalledWith({
      principal,
      action: 'run.read',
      resource: { kind: 'run', id: 'run_1', path: '/v1/runs/:id' }
    });
  });

  it('returns the run on success', async () => {
    const service = makeService();
    const result = await service.getRun({ principal, tenant: 'tenant_1', runId: 'run_1' });
    expect(result.run.id).toBe('run_1');
  });

  it('throws not_found when the run is missing', async () => {
    const runs = makeFakeRunRepo({ findById: vi.fn().mockResolvedValue(null) });
    const service = makeService({ runs });
    await expect(
      service.getRun({ principal, tenant: 'tenant_1', runId: 'missing' })
    ).rejects.toMatchObject({ code: 'not_found' });
  });

  it('throws forbidden on tenant mismatch', async () => {
    const runs = makeFakeRunRepo({
      findById: vi.fn().mockResolvedValue(makeRun({ tenant: 'tenant_2', owner: { ...owner, tenantId: 'tenant_2' } }))
    });
    const service = makeService({ runs });
    await expect(
      service.getRun({ principal, tenant: 'tenant_1', runId: 'run_1' })
    ).rejects.toMatchObject({ code: 'forbidden' });
  });

  it('throws forbidden when policy denies', async () => {
    const service = makeService({ policy: makeDenyPolicy() });
    await expect(
      service.getRun({ principal, tenant: 'tenant_1', runId: 'run_1' })
    ).rejects.toMatchObject({ code: 'forbidden' });
  });
});

describe('DefaultControlPlaneService.listRunSteps', () => {
  it('authorizes with run_steps.list on the steps resource', async () => {
    const policy: PolicyDecisionPoint = { authorize: vi.fn().mockResolvedValue({ allowed: true }) };
    const service = makeService({ policy });
    await service.listRunSteps({ principal, tenant: 'tenant_1', runId: 'run_1' });
    expect(policy.authorize).toHaveBeenCalledWith({
      principal,
      action: 'run_steps.list',
      resource: { kind: 'run_steps', id: 'run_1', path: '/v1/runs/:id/steps' }
    });
  });

  it('returns steps for the run', async () => {
    const step = makeRunStep();
    const runSteps = makeFakeRunStepRepo({ listByRun: vi.fn().mockResolvedValue([step]) });
    const service = makeService({ runSteps });
    const result = await service.listRunSteps({ principal, tenant: 'tenant_1', runId: 'run_1' });
    expect(result.steps).toEqual([step]);
  });

  it('projects only valid evidence from closed repair edit checkpoints, without the generic copy', async () => {
    const repair = { laneId: 'fixture-lane', attempt: 1, position: 'edit' };
    const comparison = { round: 1, parentSha: 'a'.repeat(40), sha: 'b'.repeat(40) };
    const evidence: TestEditEvidence = { version: 1, coverage: 'complete', reasons: [], ranges: [
      { ...comparison, coverage: 'complete', reasons: [], paths: [] }
    ] };
    const checkpoint = { kind: 'repair_edit', repair, hostCommits: [comparison], testEditEvidence: evidence };
    const steps = [
      makeRunStep({ step: 'repair', endedAt: timestamp, checkpointResult: checkpoint }),
      makeRunStep({ step: 'repair', endedAt: timestamp, checkpointResult: { ...checkpoint, testEditEvidence: { ...evidence, version: 2 } } }),
      makeRunStep({ step: 'repair', endedAt: timestamp, checkpointResult: { ...checkpoint, hostCommits: [] } }),
      makeRunStep({ step: 'repair', endedAt: timestamp, checkpointResult: { kind: 'repair_edit', repair, hostCommits: [comparison] } }),
      makeRunStep({ step: 'repair', checkpointResult: checkpoint }),
      makeRunStep({ step: 'implementation.build', endedAt: timestamp, checkpointResult: checkpoint })
    ];
    const runSteps = makeFakeRunStepRepo({ listByRun: vi.fn().mockResolvedValue(steps) });
    const service = makeService({ runSteps });
    const result = await service.listRunSteps({ principal, tenant: 'tenant_1', runId: 'run_1' });
    expect(runStepListResponseSchema.safeParse(result).success).toBe(true);
    expect(result.steps.map(step => step.testEditEvidence)).toEqual([evidence, undefined, undefined, undefined, undefined, undefined]);
    for (const step of result.steps) expect(step.checkpointResult).not.toHaveProperty('testEditEvidence');
    expect(steps[0]?.checkpointResult).toMatchObject({ testEditEvidence: evidence });
  });

  it('throws not_found when the run is missing', async () => {
    const runs = makeFakeRunRepo({ findById: vi.fn().mockResolvedValue(null) });
    const service = makeService({ runs });
    await expect(
      service.listRunSteps({ principal, tenant: 'tenant_1', runId: 'missing' })
    ).rejects.toMatchObject({ code: 'not_found' });
  });

  it('throws forbidden on tenant mismatch', async () => {
    const runs = makeFakeRunRepo({
      findById: vi.fn().mockResolvedValue(makeRun({ tenant: 'tenant_2', owner: { ...owner, tenantId: 'tenant_2' } }))
    });
    const service = makeService({ runs });
    await expect(
      service.listRunSteps({ principal, tenant: 'tenant_1', runId: 'run_1' })
    ).rejects.toMatchObject({ code: 'forbidden' });
  });

  it('throws forbidden when policy denies', async () => {
    const service = makeService({ policy: makeDenyPolicy() });
    await expect(
      service.listRunSteps({ principal, tenant: 'tenant_1', runId: 'run_1' })
    ).rejects.toMatchObject({ code: 'forbidden' });
  });
});

describe('DefaultControlPlaneService.subscribeRunEvents', () => {
  it('authorizes with run_events.stream on the events resource', async () => {
    const policy: PolicyDecisionPoint = { authorize: vi.fn().mockResolvedValue({ allowed: true }) };
    const service = makeService({ policy });
    const sub = await service.subscribeRunEvents({ principal, tenant: 'tenant_1', runId: 'run_1' });
    sub.close();
    expect(policy.authorize).toHaveBeenCalledWith({
      principal,
      action: 'run_events.stream',
      resource: { kind: 'run_events', id: 'run_1', path: '/v1/runs/:id/events' }
    });
  });

  it('throws not_found before opening a subscription when the run is missing', async () => {
    const runs = makeFakeRunRepo({ findById: vi.fn().mockResolvedValue(null) });
    const subscribe = vi.fn();
    const events: RunEventSubscriber = { subscribe };
    const service = makeService({ runs, events });
    await expect(
      service.subscribeRunEvents({ principal, tenant: 'tenant_1', runId: 'missing' })
    ).rejects.toMatchObject({ code: 'not_found' });
    expect(subscribe).not.toHaveBeenCalled();
  });

  it('throws forbidden on tenant mismatch', async () => {
    const runs = makeFakeRunRepo({
      findById: vi.fn().mockResolvedValue(makeRun({ tenant: 'tenant_2', owner: { ...owner, tenantId: 'tenant_2' } }))
    });
    const service = makeService({ runs });
    await expect(
      service.subscribeRunEvents({ principal, tenant: 'tenant_1', runId: 'run_1' })
    ).rejects.toMatchObject({ code: 'forbidden' });
  });

  it('throws forbidden when policy denies', async () => {
    const service = makeService({ policy: makeDenyPolicy() });
    await expect(
      service.subscribeRunEvents({ principal, tenant: 'tenant_1', runId: 'run_1' })
    ).rejects.toMatchObject({ code: 'forbidden' });
  });

  it('returns a live subscription (lastEventId is not passed to subscribe — it is replay-only)', async () => {
    const fakeSub: RunEventSubscription = {
      events: { [Symbol.asyncIterator]: () => ({ next: () => Promise.resolve({ value: undefined as never, done: true }) }) },
      close: vi.fn()
    };
    const subscribe = vi.fn().mockReturnValue(fakeSub);
    const events = {
      subscribe,
      append: vi.fn(),
      replayAfter: vi.fn().mockResolvedValue({ status: 'ok', events: [] })
    } as unknown as RunEventSubscriber;
    const service = makeService({ events });
    const sub = await service.subscribeRunEvents({
      principal,
      tenant: 'tenant_1',
      runId: 'run_1',
      lastEventId: 'evt_42'
    });
    expect(subscribe).toHaveBeenCalledWith({ runId: 'run_1', tenant: 'tenant_1' });
    expect(sub).toBe(fakeSub);
  });
});

describe('DefaultControlPlaneService.tick', () => {
  it('authorizes with run.tick on the run resource when a runId is provided', async () => {
    const policy: PolicyDecisionPoint = { authorize: vi.fn().mockResolvedValue({ allowed: true }) };
    const orchestrator = makeFakeOrchestrator({
      tick: vi.fn().mockResolvedValue({ status: 'dispatched', runId: 'run_1' })
    });
    const service = makeService({ policy, orchestrator });
    await service.tick({ principal, tenant: 'tenant_1', runId: 'run_1' });
    expect(policy.authorize).toHaveBeenCalledWith({
      principal,
      action: 'run.tick',
      resource: { kind: 'run', id: 'run_1', path: '/v1/runs/:id' }
    });
  });

  it('authorizes against the conversation collection when no runId is provided', async () => {
    const policy: PolicyDecisionPoint = { authorize: vi.fn().mockResolvedValue({ allowed: true }) };
    const service = makeService({ policy });
    await service.tick({ principal, tenant: 'tenant_1' });
    expect(policy.authorize).toHaveBeenCalledWith({
      principal,
      action: 'run.tick',
      resource: { kind: 'conversation_collection', path: '/v1/conversations' }
    });
  });

  it('returns noop when no runId is provided', async () => {
    const service = makeService();
    const result = await service.tick({ principal, tenant: 'tenant_1' });
    expect(result).toEqual({ status: 'noop' });
  });

  it('returns dispatched for a specific run', async () => {
    const orchestrator = makeFakeOrchestrator({
      tick: vi.fn().mockResolvedValue({ status: 'dispatched', runId: 'run_1' })
    });
    const service = makeService({ orchestrator });
    const result = await service.tick({ principal, tenant: 'tenant_1', runId: 'run_1' });
    expect(result).toEqual({ status: 'dispatched', runId: 'run_1' });
  });

  it('throws forbidden when policy denies', async () => {
    const service = makeService({ policy: makeDenyPolicy() });
    await expect(
      service.tick({ principal, tenant: 'tenant_1', runId: 'run_1' })
    ).rejects.toBeInstanceOf(ControlPlaneServiceError);
  });

  it('maps a cross-tenant OrchestratorError to a typed ControlPlaneServiceError forbidden', async () => {
    const orchestrator = makeFakeOrchestrator({
      tick: vi.fn().mockRejectedValue(
        new OrchestratorError('forbidden', "Run 'run_1' is not accessible to tenant 'tenant_1'.")
      )
    });
    const service = makeService({ orchestrator });
    const error = await service.tick({ principal, tenant: 'tenant_1', runId: 'run_1' }).catch((e) => e);
    expect(error).toBeInstanceOf(ControlPlaneServiceError);
    expect((error as ControlPlaneServiceError).code).toBe('forbidden');
  });

  it('maps a missing-run OrchestratorError from tick to not_found', async () => {
    const orchestrator = makeFakeOrchestrator({
      tick: vi.fn().mockRejectedValue(new OrchestratorError('missing_run', "Run 'run_1' does not exist."))
    });
    const service = makeService({ orchestrator });
    const error = await service.tick({ principal, tenant: 'tenant_1', runId: 'run_1' }).catch((e) => e);
    expect(error).toBeInstanceOf(ControlPlaneServiceError);
    expect((error as ControlPlaneServiceError).code).toBe('not_found');
  });
});

describe('DefaultControlPlaneService.getRunSpec', () => {
  it('returns artifact, markdown, and parsed frontmatter for a valid feature run', async () => {
    const service = makeService();
    const result = await service.getRunSpec({ principal, tenant: 'tenant_1', runId: 'run_1' });
    expect(result.artifact.id).toBe('art_1');
    expect(result.markdown).toBe(validMarkdown);
    expect(result.frontmatter.status).toBe('implementing');
  });

  it('selects enhancement_spec artifact kind for an enhancement run', async () => {
    const enhancementRun = makeRun({ workKind: 'enhancement', id: 'run_1' });
    const enhancementArtifact: Artifact = { ...validArtifact, kind: 'enhancement_spec' };
    const runs = makeFakeRunRepo({ findById: vi.fn().mockResolvedValue(enhancementRun) });
    const artifacts = makeFakeArtifactRepository(enhancementArtifact);
    const service = makeService({ runs, artifacts });
    const result = await service.getRunSpec({ principal, tenant: 'tenant_1', runId: 'run_1' });
    expect(result.artifact.kind).toBe('enhancement_spec');
    expect(artifacts.findByRunAndKind).toHaveBeenCalledWith({ runId: 'run_1', kind: 'enhancement_spec' });
  });

  it('throws not_found when the run is missing', async () => {
    const runs = makeFakeRunRepo({ findById: vi.fn().mockResolvedValue(null) });
    const service = makeService({ runs });
    await expect(
      service.getRunSpec({ principal, tenant: 'tenant_1', runId: 'missing' })
    ).rejects.toMatchObject({ code: 'not_found' });
  });

  it('throws not_found on cross-tenant run', async () => {
    const runs = makeFakeRunRepo({
      findById: vi.fn().mockResolvedValue(makeRun({ tenant: 'tenant_2', owner: { ...owner, tenantId: 'tenant_2' } }))
    });
    const service = makeService({ runs });
    await expect(
      service.getRunSpec({ principal, tenant: 'tenant_1', runId: 'run_1' })
    ).rejects.toMatchObject({ code: 'not_found' });
  });

  it('throws not_found for unsupported work kind', async () => {
    const runs = makeFakeRunRepo({
      findById: vi.fn().mockResolvedValue(makeRun({ workKind: 'bug' }))
    });
    const service = makeService({ runs });
    await expect(
      service.getRunSpec({ principal, tenant: 'tenant_1', runId: 'run_1' })
    ).rejects.toMatchObject({ code: 'not_found' });
  });

  it('throws not_found when no spec artifact exists', async () => {
    const artifacts = makeFakeArtifactRepository(null);
    const service = makeService({ artifacts });
    await expect(
      service.getRunSpec({ principal, tenant: 'tenant_1', runId: 'run_1' })
    ).rejects.toMatchObject({ code: 'not_found' });
  });

  it('throws not_found when artifact is not file-canonical', async () => {
    const nonFileArtifact: Artifact = { ...validArtifact, canonicalRecord: 'issue' };
    const artifacts = makeFakeArtifactRepository(nonFileArtifact);
    const service = makeService({ artifacts });
    await expect(
      service.getRunSpec({ principal, tenant: 'tenant_1', runId: 'run_1' })
    ).rejects.toMatchObject({ code: 'not_found' });
  });

  it('throws persistence_failed when workspace metadata is missing', async () => {
    const runWorkspaceMetadata = makeFakeRunWorkspaceMetadataRepository(null);
    const service = makeService({ runWorkspaceMetadata });
    await expect(
      service.getRunSpec({ principal, tenant: 'tenant_1', runId: 'run_1' })
    ).rejects.toMatchObject({ code: 'persistence_failed' });
  });

  it('throws persistence_failed when workspace metadata lookup throws', async () => {
    const runWorkspaceMetadata: RunWorkspaceMetadataRepository = {
      upsert: vi.fn(),
      findByRunId: vi.fn().mockRejectedValue(new Error('DB error'))
    };
    const service = makeService({ runWorkspaceMetadata });
    await expect(
      service.getRunSpec({ principal, tenant: 'tenant_1', runId: 'run_1' })
    ).rejects.toMatchObject({ code: 'persistence_failed' });
  });

  it('throws persistence_failed when file read throws', async () => {
    const workspaceFilesystem: WorkspaceFileSystemPort = {
      writeFile: vi.fn(),
      readFile: vi.fn().mockRejectedValue(new Error('ENOENT'))
    };
    const service = makeService({ workspaceFilesystem });
    await expect(
      service.getRunSpec({ principal, tenant: 'tenant_1', runId: 'run_1' })
    ).rejects.toMatchObject({ code: 'persistence_failed' });
  });

  it('throws persistence_failed when frontmatter is malformed', async () => {
    const workspaceFilesystem = makeFakeWorkspaceFilesystem('no frontmatter here\n');
    const service = makeService({ workspaceFilesystem });
    await expect(
      service.getRunSpec({ principal, tenant: 'tenant_1', runId: 'run_1' })
    ).rejects.toMatchObject({ code: 'persistence_failed' });
  });

  it('throws forbidden when policy denies', async () => {
    const service = makeService({ policy: makeDenyPolicy() });
    await expect(
      service.getRunSpec({ principal, tenant: 'tenant_1', runId: 'run_1' })
    ).rejects.toMatchObject({ code: 'forbidden' });
  });

  it('authorizes with run_spec.read on the run_spec resource', async () => {
    const policy: PolicyDecisionPoint = { authorize: vi.fn().mockResolvedValue({ allowed: true }) };
    const service = makeService({ policy });
    await service.getRunSpec({ principal, tenant: 'tenant_1', runId: 'run_1' });
    expect(policy.authorize).toHaveBeenCalledWith({
      principal,
      action: 'run_spec.read',
      resource: { kind: 'run_spec', id: 'run_1', path: '/v1/runs/:id/spec' }
    });
  });
});

describe('DefaultControlPlaneService run waiting-state', () => {
  it('getRun returns waitingOn: human for spec.human_review step', async () => {
    const runs = makeFakeRunRepo({ findById: vi.fn().mockResolvedValue(makeRun({ currentStep: 'spec.human_review', workKind: 'feature' })) });
    const service = makeService({ runs });
    const result = await service.getRun({ principal, tenant: 'tenant_1', runId: 'run_1' });
    expect(result.run.waitingOn).toBe('human');
  });

  it('getRun returns waitingOn: ai for spec.author step', async () => {
    const runs = makeFakeRunRepo({ findById: vi.fn().mockResolvedValue(makeRun({ currentStep: 'spec.author' })) });
    const service = makeService({ runs });
    const result = await service.getRun({ principal, tenant: 'tenant_1', runId: 'run_1' });
    expect(result.run.waitingOn).toBe('ai');
  });

  it('getRun returns waitingOn: system for intake step', async () => {
    const service = makeService();
    const result = await service.getRun({ principal, tenant: 'tenant_1', runId: 'run_1' });
    expect(result.run.waitingOn).toBe('system');
  });

  it('getRun returns waitingOn: none for done step', async () => {
    const runs = makeFakeRunRepo({ findById: vi.fn().mockResolvedValue(makeRun({ currentStep: 'done', terminal: true })) });
    const service = makeService({ runs });
    const result = await service.getRun({ principal, tenant: 'tenant_1', runId: 'run_1' });
    expect(result.run.waitingOn).toBe('none');
  });

  it('listRuns returns waitingOn for each run', async () => {
    const fakeRunsRepo = makeFakeRunRepo({
      listByTenant: vi.fn().mockResolvedValue({
        runs: [
          makeRun({ id: 'run_1', currentStep: 'spec.human_review', workKind: 'feature' }),
          makeRun({ id: 'run_2', currentStep: 'spec.author', workKind: 'enhancement' })
        ]
      })
    });
    const service = makeService({ runs: fakeRunsRepo });
    const result = await service.listRuns({ principal, tenant: 'tenant_1' });
    expect(result.runs[0]?.waitingOn).toBe('human');
    expect(result.runs[1]?.waitingOn).toBe('ai');
  });

  it('getRun throws persistence_failed for unknown currentStep', async () => {
    const runs = makeFakeRunRepo({ findById: vi.fn().mockResolvedValue(makeRun({ currentStep: 'unknown.step.xyz' as never })) });
    const service = makeService({ runs });
    await expect(service.getRun({ principal, tenant: 'tenant_1', runId: 'run_1' }))
      .rejects.toMatchObject({ code: 'persistence_failed' });
  });

  it('createConversationWithFirstRun run does NOT include waitingOn', async () => {
    const service = makeService();
    const result = await service.createConversationWithFirstRun({
      principal,
      tenant: 'tenant_1',
      request: baseRequest
    });
    expect(result.run.waitingOn).toBeUndefined();
  });
});

function makeServiceWithFeedback(feedbackRepo: FeedbackRepository): DefaultControlPlaneService {
  return new DefaultControlPlaneService({
    orchestrator: makeFakeOrchestrator(),
    runs: makeFakeRunRepo(),
    runSteps: makeFakeRunStepRepo(),
    events: new InMemoryRunEventBus(),
    policy: permissivePolicyDecisionPoint,
    artifacts: makeFakeArtifactRepository(validArtifact),
    feedback: feedbackRepo,
    runWorkspaceMetadata: makeFakeRunWorkspaceMetadataRepository(validWorkspaceMetadata),
    workspaceFilesystem: makeFakeWorkspaceFilesystem(),
    feedbackLifecycle: {
      feedback: feedbackRepo,
      ids: () => 'id_1',
      clock: () => timestamp
    },
    projects: makeFakeProjectRepository(),
    issueReferenceIntakeResolver: makePassThroughResolver(),
    pullRequests: {
      create: vi.fn(),
      findById: vi.fn(),
      findByRun: vi.fn().mockResolvedValue(null),
      updateState: vi.fn(),
      listOpen: vi.fn().mockResolvedValue([])
    },
    sessions: {
      create: vi.fn(),
      findById: vi.fn(),
      listByRun: vi.fn().mockResolvedValue([])
    }
  });
}

describe('DefaultControlPlaneService.createRunFeedback', () => {
  it('creates artifact feedback and returns it', async () => {
    const feedbackRepo = makeFakeFeedbackRepository();
    const createdFeedback: Feedback = {
      id: 'fb_1',
      runId: 'run_1',
      owner,
      tenant: 'tenant_1',
      target: 'artifact' as const,
      status: 'open' as const,
      title: 'Scope unclear',
      body: 'Please clarify.',
      thread: [{ id: 'th_1', author: owner, body: 'Please clarify.', createdAt: timestamp }],
      createdAt: timestamp,
      updatedAt: timestamp
    };
    vi.spyOn(feedbackRepo, 'create').mockResolvedValue(createdFeedback);
    const service = makeServiceWithFeedback(feedbackRepo);
    const result = await service.createRunFeedback({
      principal,
      tenant: 'tenant_1',
      runId: 'run_1',
      request: { target: 'artifact', title: 'Scope unclear', body: 'Please clarify.' }
    });
    expect(result.status).toBe('open');
    expect(result.target).toBe('artifact');
    expect(result.id).toBe('fb_1');
  });

  it('rejects model principals', async () => {
    const modelPrincipal = { kind: 'model' as const, id: 'model_1', tenantId: 'tenant_1' };
    const service = makeService();
    await expect(service.createRunFeedback({
      principal: modelPrincipal,
      tenant: 'tenant_1',
      runId: 'run_1',
      request: { target: 'artifact', title: 'Title', body: 'Body' }
    })).rejects.toMatchObject({ code: 'unauthorized' });
  });

  it('returns not_found for missing run', async () => {
    const runs = makeFakeRunRepo({ findById: vi.fn().mockResolvedValue(null) });
    const service = makeService({ runs });
    await expect(service.createRunFeedback({
      principal,
      tenant: 'tenant_1',
      runId: 'run_missing',
      request: { target: 'artifact', title: 'Title', body: 'Body' }
    })).rejects.toMatchObject({ code: 'not_found' });
  });

  it('returns not_found for cross-tenant run', async () => {
    const service = makeService();
    await expect(service.createRunFeedback({
      principal,
      tenant: 'tenant_other',
      runId: 'run_1',
      request: { target: 'artifact', title: 'Title', body: 'Body' }
    })).rejects.toMatchObject({ code: 'not_found' });
  });

  it('maps repository failures to persistence_failed', async () => {
    const feedbackRepo = makeFakeFeedbackRepository();
    vi.spyOn(feedbackRepo, 'create').mockRejectedValue(new Error('db failure'));
    const service = makeServiceWithFeedback(feedbackRepo);
    await expect(service.createRunFeedback({
      principal,
      tenant: 'tenant_1',
      runId: 'run_1',
      request: { target: 'artifact', title: 'Title', body: 'Body' }
    })).rejects.toMatchObject({ code: 'persistence_failed' });
  });
});

describe('DefaultControlPlaneService.listRunFeedback', () => {
  it('lists feedback for the tenant-verified run', async () => {
    const feedbackItem: Feedback = {
      id: 'fb_1', runId: 'run_1', owner, tenant: 'tenant_1',
      target: 'artifact' as const, status: 'open' as const,
      title: 'Scope unclear', body: 'Please clarify.',
      thread: [{ id: 'th_1', author: owner, body: 'Please clarify.', createdAt: timestamp }],
      createdAt: timestamp, updatedAt: timestamp
    };
    const feedbackRepo = makeFakeFeedbackRepository();
    vi.spyOn(feedbackRepo, 'listByRun').mockResolvedValue([feedbackItem]);
    const service = makeServiceWithFeedback(feedbackRepo);
    const result = await service.listRunFeedback({ principal, tenant: 'tenant_1', runId: 'run_1' });
    expect(result.feedback).toHaveLength(1);
    expect(result.feedback[0]?.id).toBe('fb_1');
  });

  it('returns not_found for missing run', async () => {
    const service = makeService({ runs: makeFakeRunRepo({ findById: vi.fn().mockResolvedValue(null) }) });
    await expect(service.listRunFeedback({ principal, tenant: 'tenant_1', runId: 'run_missing' }))
      .rejects.toMatchObject({ code: 'not_found' });
  });

  it('returns not_found for cross-tenant run', async () => {
    const service = makeService();
    await expect(service.listRunFeedback({ principal, tenant: 'tenant_other', runId: 'run_1' }))
      .rejects.toMatchObject({ code: 'not_found' });
  });

  it('maps repository failures to persistence_failed', async () => {
    const feedbackRepo = makeFakeFeedbackRepository();
    vi.spyOn(feedbackRepo, 'listByRun').mockRejectedValue(new Error('db failure'));
    const service = makeServiceWithFeedback(feedbackRepo);
    await expect(service.listRunFeedback({ principal, tenant: 'tenant_1', runId: 'run_1' }))
      .rejects.toMatchObject({ code: 'persistence_failed' });
  });
});

describe('DefaultControlPlaneService.appendRunFeedbackThreadReply', () => {
  const baseFeedback: Feedback = {
    id: 'fb_1',
    runId: 'run_1',
    owner,
    tenant: 'tenant_1',
    target: 'artifact' as const,
    status: 'open' as const,
    title: 'Scope unclear',
    body: 'Please clarify.',
    thread: [{ id: 'th_1', author: owner, body: 'Please clarify.', createdAt: timestamp }],
    createdAt: timestamp,
    updatedAt: timestamp
  };

  it('appends a thread reply and returns the updated feedback', async () => {
    const feedbackWithReply: Feedback = {
      ...baseFeedback,
      thread: [
        ...baseFeedback.thread,
        { id: 'th_2', author: owner, body: 'A follow-up reply.', createdAt: timestamp }
      ]
    };
    const feedbackRepo = makeFakeFeedbackRepository();
    vi.spyOn(feedbackRepo, 'findById').mockResolvedValue(baseFeedback);
    vi.spyOn(feedbackRepo, 'appendThreadEntry').mockResolvedValue(feedbackWithReply);
    const service = makeServiceWithFeedback(feedbackRepo);
    const result = await service.appendRunFeedbackThreadReply({
      principal,
      tenant: 'tenant_1',
      runId: 'run_1',
      feedbackId: 'fb_1',
      body: 'A follow-up reply.'
    });
    expect(result.thread).toHaveLength(2);
    expect(result.thread[1]?.body).toBe('A follow-up reply.');
  });

  it('rejects model principals', async () => {
    const modelPrincipal = { kind: 'model' as const, id: 'model_1', tenantId: 'tenant_1' };
    const service = makeService();
    await expect(service.appendRunFeedbackThreadReply({
      principal: modelPrincipal,
      tenant: 'tenant_1',
      runId: 'run_1',
      feedbackId: 'fb_1',
      body: 'Reply'
    })).rejects.toMatchObject({ code: 'unauthorized' });
  });

  it('returns not_found for missing run', async () => {
    const service = makeService({ runs: makeFakeRunRepo({ findById: vi.fn().mockResolvedValue(null) }) });
    await expect(service.appendRunFeedbackThreadReply({
      principal,
      tenant: 'tenant_1',
      runId: 'run_missing',
      feedbackId: 'fb_1',
      body: 'Reply'
    })).rejects.toMatchObject({ code: 'not_found' });
  });

  it('returns not_found for cross-tenant run', async () => {
    const service = makeService();
    await expect(service.appendRunFeedbackThreadReply({
      principal,
      tenant: 'tenant_other',
      runId: 'run_1',
      feedbackId: 'fb_1',
      body: 'Reply'
    })).rejects.toMatchObject({ code: 'not_found' });
  });

  it('returns not_found for missing feedback', async () => {
    const feedbackRepo = makeFakeFeedbackRepository();
    vi.spyOn(feedbackRepo, 'findById').mockResolvedValue(null);
    const service = makeServiceWithFeedback(feedbackRepo);
    await expect(service.appendRunFeedbackThreadReply({
      principal,
      tenant: 'tenant_1',
      runId: 'run_1',
      feedbackId: 'fb_missing',
      body: 'Reply'
    })).rejects.toMatchObject({ code: 'not_found' });
  });

  it('returns not_found for feedback belonging to a different run', async () => {
    const feedbackFromOtherRun: Feedback = { ...baseFeedback, runId: 'run_other' };
    const feedbackRepo = makeFakeFeedbackRepository();
    vi.spyOn(feedbackRepo, 'findById').mockResolvedValue(feedbackFromOtherRun);
    const service = makeServiceWithFeedback(feedbackRepo);
    await expect(service.appendRunFeedbackThreadReply({
      principal,
      tenant: 'tenant_1',
      runId: 'run_1',
      feedbackId: 'fb_1',
      body: 'Reply'
    })).rejects.toMatchObject({ code: 'not_found' });
  });

  it('maps repository failures to persistence_failed', async () => {
    const feedbackRepo = makeFakeFeedbackRepository();
    vi.spyOn(feedbackRepo, 'findById').mockResolvedValue(baseFeedback);
    vi.spyOn(feedbackRepo, 'appendThreadEntry').mockRejectedValue(new Error('db failure'));
    const service = makeServiceWithFeedback(feedbackRepo);
    await expect(service.appendRunFeedbackThreadReply({
      principal,
      tenant: 'tenant_1',
      runId: 'run_1',
      feedbackId: 'fb_1',
      body: 'Reply'
    })).rejects.toMatchObject({ code: 'persistence_failed' });
  });
});

describe('DefaultControlPlaneService.replyToRun', () => {
  it('authorizes and delegates run replies to the orchestrator', async () => {
    const runs = makeFakeRunRepo({
      findById: vi.fn().mockResolvedValue(makeRun({ currentStep: 'spec.human_review' }))
    });
    const orchestrator = makeFakeOrchestrator({
      replyToRun: vi.fn().mockResolvedValue({
        run: makeRun({ currentStep: 'spec.human_review' }),
        runStep: makeRunStep({ step: 'spec.human_review' }),
        classification: { directive: 'advance', target: 'artifact' }
      })
    });
    const service = makeService({ orchestrator, runs });

    const result = await service.replyToRun({
      principal,
      tenant: 'tenant_1',
      runId: 'run_1',
      request: { kind: 'approve' }
    });

    expect(result.classification).toEqual({ directive: 'advance', target: 'artifact' });
    expect(orchestrator.replyToRun).toHaveBeenCalledTimes(1);
  });

  it('throws forbidden when policy denies', async () => {
    const service = makeService({ policy: makeDenyPolicy() });
    await expect(service.replyToRun({
      principal,
      tenant: 'tenant_1',
      runId: 'run_1',
      request: { kind: 'approve' }
    })).rejects.toMatchObject({ code: 'forbidden' });
  });

  it('rejects model principals', async () => {
    const modelPrincipal = { kind: 'model' as const, id: 'model_1', tenantId: 'tenant_1' };
    const runs = makeFakeRunRepo({
      findById: vi.fn().mockResolvedValue(makeRun({ currentStep: 'spec.human_review' }))
    });
    const service = makeService({ runs });
    await expect(service.replyToRun({
      principal: modelPrincipal,
      tenant: 'tenant_1',
      runId: 'run_1',
      request: { kind: 'approve' }
    })).rejects.toMatchObject({ code: 'unauthorized' });
  });

  it('throws not_found when the run is missing', async () => {
    const runs = makeFakeRunRepo({ findById: vi.fn().mockResolvedValue(null) });
    const service = makeService({ runs });
    await expect(service.replyToRun({
      principal,
      tenant: 'tenant_1',
      runId: 'run_missing',
      request: { kind: 'approve' }
    })).rejects.toMatchObject({ code: 'not_found' });
  });

  it('throws not_found for cross-tenant run', async () => {
    const service = makeService();
    await expect(service.replyToRun({
      principal,
      tenant: 'tenant_other',
      runId: 'run_1',
      request: { kind: 'approve' }
    })).rejects.toMatchObject({ code: 'not_found' });
  });

  it('throws conflict when run is terminal', async () => {
    const runs = makeFakeRunRepo({
      findById: vi.fn().mockResolvedValue(makeRun({ currentStep: 'done', terminal: true }))
    });
    const service = makeService({ runs });
    await expect(service.replyToRun({
      principal,
      tenant: 'tenant_1',
      runId: 'run_1',
      request: { kind: 'approve' }
    })).rejects.toMatchObject({ code: 'conflict' });
  });

  it('returns an actionable conflict naming recovery when replying to a failed run', async () => {
    const runs = makeFakeRunRepo({
      findById: vi.fn().mockResolvedValue(makeRun({ currentStep: 'failed', terminal: true }))
    });
    const service = makeService({ runs });
    await expect(service.replyToRun({
      principal,
      tenant: 'tenant_1',
      runId: 'run_1',
      request: { kind: 'approve' }
    })).rejects.toMatchObject({ code: 'conflict', message: expect.stringContaining('/v1/runs/run_1/recover') });
  });

  it('returns a conflict stating cancellation cannot be recovered when replying to a canceled run', async () => {
    const runs = makeFakeRunRepo({
      findById: vi.fn().mockResolvedValue(makeRun({ currentStep: 'canceled', terminal: true }))
    });
    const service = makeService({ runs });
    await expect(service.replyToRun({
      principal,
      tenant: 'tenant_1',
      runId: 'run_1',
      request: { kind: 'approve' }
    })).rejects.toMatchObject({ code: 'conflict', message: expect.stringContaining('cannot be recovered') });
  });

  it('throws conflict when run is not at a human-waiting step', async () => {
    const runs = makeFakeRunRepo({
      findById: vi.fn().mockResolvedValue(makeRun({ currentStep: 'implementation.build' }))
    });
    const service = makeService({ runs });
    await expect(service.replyToRun({
      principal,
      tenant: 'tenant_1',
      runId: 'run_1',
      request: { kind: 'approve' }
    })).rejects.toMatchObject({ code: 'conflict' });
  });

  it('throws invalid_transition when feedback gate blocks the reply', async () => {
    const runs = makeFakeRunRepo({
      findById: vi.fn().mockResolvedValue(makeRun({ currentStep: 'spec.human_review' }))
    });
    const orchestrator = makeFakeOrchestrator({
      replyToRun: vi.fn().mockRejectedValue(
        new OrchestratorError('invalid_transition', 'Feedback blocks review approval.')
      )
    });
    const service = makeService({ orchestrator, runs });
    await expect(service.replyToRun({
      principal,
      tenant: 'tenant_1',
      runId: 'run_1',
      request: { kind: 'approve' }
    })).rejects.toMatchObject({ code: 'invalid_transition' });
  });

  it('throws conflict (409) when orchestrator signals feedback_gate_blocked on approval', async () => {
    const runs = makeFakeRunRepo({
      findById: vi.fn().mockResolvedValue(makeRun({ currentStep: 'implementation.human_review' }))
    });
    const orchestrator = makeFakeOrchestrator({
      replyToRun: vi.fn().mockRejectedValue(
        new OrchestratorError('invalid_transition', 'Feedback blocks review approval.', {
          details: { code: 'feedback_gate_blocked', blockingFeedbackIds: ['fb_1'] }
        })
      )
    });
    const service = makeService({ orchestrator, runs });
    await expect(service.replyToRun({
      principal,
      tenant: 'tenant_1',
      runId: 'run_1',
      request: { kind: 'approve' }
    })).rejects.toMatchObject({ code: 'conflict' });
  });

  it('throws unsupported_pause when orchestrator signals an unsupported pause kind', async () => {
    const runs = makeFakeRunRepo({
      findById: vi.fn().mockResolvedValue(makeRun({ currentStep: 'implementation.awaiting_input' }))
    });
    const orchestrator = makeFakeOrchestrator({
      replyToRun: vi.fn().mockRejectedValue(
        new OrchestratorError('invalid_transition', 'Unsupported awaiting-input pause.', {
          details: { code: 'unsupported_pause' }
        })
      )
    });
    const service = makeService({ orchestrator, runs });
    await expect(service.replyToRun({
      principal,
      tenant: 'tenant_1',
      runId: 'run_1',
      request: { kind: 'guidance', body: 'Use option A.' }
    })).rejects.toMatchObject({ code: 'unsupported_pause' });
  });
});

describe('DefaultControlPlaneService.reconcilePullRequests', () => {
  const reconcilePrincipal = { kind: 'human' as const, id: 'user_1', tenantId: 'tenant_1', displayName: 'Ada' };

  it('calls orchestrator.detectMerges with the tenant and returns the result', async () => {
    const expectedResult: ReconcilePullRequestsResponse = { checked: 3, merged: 1, closed: 0, failed: 0, timedOut: false };
    const orchestrator = makeFakeOrchestrator({
      detectMerges: vi.fn().mockResolvedValue(expectedResult)
    });
    const service = makeService({ orchestrator });
    const result = await service.reconcilePullRequests({ principal: reconcilePrincipal, tenant: 'tenant_1' });
    expect(orchestrator.detectMerges).toHaveBeenCalledWith('tenant_1', true);
    expect(orchestrator.tick).not.toHaveBeenCalled();
    expect(orchestrator.dispatch).not.toHaveBeenCalled();
    expect(result).toEqual(expectedResult);
  });

  it('throws forbidden when policy denies and does not call orchestrator', async () => {
    const orchestrator = makeFakeOrchestrator();
    const service = makeService({ policy: makeDenyPolicy(), orchestrator });
    await expect(
      service.reconcilePullRequests({ principal: reconcilePrincipal, tenant: 'tenant_1' })
    ).rejects.toMatchObject({ code: 'forbidden' });
    expect(orchestrator.detectMerges).not.toHaveBeenCalled();
    expect(orchestrator.tick).not.toHaveBeenCalled();
    expect(orchestrator.dispatch).not.toHaveBeenCalled();
  });

  it('throws forbidden when tenant does not match principal tenantId and does not call orchestrator', async () => {
    const orchestrator = makeFakeOrchestrator();
    const service = makeService({ orchestrator });
    await expect(
      service.reconcilePullRequests({ principal: reconcilePrincipal, tenant: 'tenant_other' })
    ).rejects.toMatchObject({ code: 'forbidden' });
    expect(orchestrator.detectMerges).not.toHaveBeenCalled();
    expect(orchestrator.tick).not.toHaveBeenCalled();
    expect(orchestrator.dispatch).not.toHaveBeenCalled();
  });

  it('maps OrchestratorError to ControlPlaneServiceError with persistence_failed code', async () => {
    const orchestrator = makeFakeOrchestrator({
      detectMerges: vi.fn().mockRejectedValue(new OrchestratorError('persistence_failed', 'DB exploded'))
    });
    const service = makeService({ orchestrator });
    await expect(
      service.reconcilePullRequests({ principal: reconcilePrincipal, tenant: 'tenant_1' })
    ).rejects.toMatchObject({ code: 'persistence_failed' });
  });
});

describe('getRunTestingGuide', () => {
  const input = { principal, tenant: 'tenant_1', runId: 'run_1' };
  it('uses the testing guide policy before any repository call', async () => {
    const findById = vi.fn(), findLatestByRun = vi.fn();
    const authorize = vi.fn().mockResolvedValue({ allowed: false });
    const service = makeService({ runs: makeFakeRunRepo({ findById }), testingGuides: { findLatestByRun, findByRunAndRevision: vi.fn(), create: vi.fn() },
      policy: { authorize } });
    await expect(service.getRunTestingGuide(input)).rejects.toMatchObject({ code: 'forbidden' });
    expect(authorize).toHaveBeenCalledExactlyOnceWith({
      principal, action: 'run_testing_guide.read', resource: { kind: 'run_testing_guide', id: 'run_1', path: '/v1/runs/:id/testing-guide' }
    });
    expect(findById).not.toHaveBeenCalled();
    expect(findLatestByRun).not.toHaveBeenCalled();
  });

  it.each([null, makeRun({ tenant: 'tenant_other' }), makeRun({ workKind: 'question' }), makeRun({ workKind: 'file_issue' }), makeRun()])(
    'hides absent, missing and cross-tenant testing guides', async run => {
      const findLatestByRun = vi.fn().mockResolvedValue(null);
      const service = makeService({ runs: makeFakeRunRepo({ findById: vi.fn().mockResolvedValue(run) }),
        testingGuides: { findLatestByRun, findByRunAndRevision: vi.fn(), create: vi.fn() } });
      await expect(service.getRunTestingGuide(input)).rejects.toMatchObject({ code: 'not_found' });
      expect(findLatestByRun).toHaveBeenCalledTimes(run?.tenant === input.tenant ? 1 : 0);
    }
  );

  it('returns only the public guide with no workspace available', async () => {
    const guide = { id: 'guide', runId: input.runId, revision: 2, instructions: 'Run the build.',
      items: [{ id: 'item', text: 'Test it.' }], createdAt: timestamp };
    const findLatestByRun = vi.fn().mockResolvedValue({ ...guide, runStepId: 'private' });
    const workspace = makeFakeRunWorkspaceMetadataRepository();
    const service = makeService({ runs: makeFakeRunRepo({ findById: vi.fn().mockResolvedValue(makeRun()) }),
      testingGuides: { findLatestByRun, findByRunAndRevision: vi.fn(), create: vi.fn() }, runWorkspaceMetadata: workspace });
    await expect(service.getRunTestingGuide(input)).resolves.toEqual(guide);
    expect(workspace.findByRunId).not.toHaveBeenCalled();
  });
});

describe('testing results authorization', () => {
  const input = { principal, tenant: 'tenant_1', runId: 'run_1' };
  const attempts = [
    { action: 'run_testing_guide_results.read', kind: 'run_testing_guide_results', path: '/v1/runs/:id/testing-guide/results',
      call: (service: DefaultControlPlaneService) => service.getTestingGuideResults(input) },
    { action: 'run_testing_guide_results.write', kind: 'run_testing_guide_results', path: '/v1/runs/:id/testing-guide/results',
      call: (service: DefaultControlPlaneService) => service.saveTestingGuideResults({ ...input, request: { guideRevision: 1, items: [] } }) },
    { action: 'run_test_results.list', kind: 'run_test_results', path: '/v1/runs/:id/test-results',
      call: (service: DefaultControlPlaneService) => service.listRunTestResults(input) }
  ];

  it.each(attempts)('authorizes $action before calling a repository', async ({ action, kind, path, call }) => {
    const findById = vi.fn();
    const authorize = vi.fn().mockResolvedValue({ allowed: false });
    await expect(call(makeService({ runs: makeFakeRunRepo({ findById }), policy: { authorize } })))
      .rejects.toMatchObject({ code: 'forbidden' });
    expect(authorize).toHaveBeenCalledExactlyOnceWith({ principal, action, resource: { kind, id: input.runId, path } });
    expect(findById).not.toHaveBeenCalled();
  });

  it.each([null, makeRun({ tenant: 'other' })])('hides missing and cross-tenant runs from all three operations', async run => {
    const service = makeService({ runs: makeFakeRunRepo({ findById: vi.fn().mockResolvedValue(run) }) });
    for (const { call } of attempts) await expect(call(service)).rejects.toMatchObject({ code: 'not_found' });
  });

  it('does not let a model save a testing result', async () => {
    const findById = vi.fn();
    const service = makeService({ runs: makeFakeRunRepo({ findById }) });
    await expect(service.saveTestingGuideResults({ ...input, principal: { ...principal, kind: 'model' },
      request: { guideRevision: 1, items: [] } })).rejects.toMatchObject({ code: 'unauthorized' });
    expect(findById).not.toHaveBeenCalled();
  });
});
