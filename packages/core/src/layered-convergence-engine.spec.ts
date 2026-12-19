import { describe, it, expect, vi } from 'vitest';
import { createLayeredConvergenceEngine } from './layered-convergence-engine.js';
import { ConvergenceEngineConfigurationError, type ConvergenceEngineInput } from './convergence-engine.js';
import type {
  AltitudeCheckpointRef,
  CreateFeedbackInput,
  Feedback,
  FindingDisposition,
  ReviewerFinding,
  ReviewerResult,
  Run,
  RunStep
} from '@autocatalyst/api-contract';
import type {
  ModelRoutingResolver,
  ModelRoutingResolution
} from './model-routing-resolver.js';
import { ModelRoutingConfigurationError } from './model-routing-resolver.js';
import { FeedbackConcurrentModificationError } from './domain-repositories.js';
import type {
  FeedbackRepository,
  FeedbackStatusTransitionPersistenceInput,
  RunStepRepository,
  UpdateRunStepCheckpointInput
} from './domain-repositories.js';
import type {
  ReviewedRoleDispatcher,
  RunRoleWorkInput,
  ReviewedRoleDispatchResult
} from './reviewed-role-dispatcher.js';
import type { ResultCorrectionRequest } from '@autocatalyst/execution';
import type {
  RunWorkspaceGitPort,
  RunWorkspaceCommitFilesInput,
  RunWorkspaceCommitResult,
  CaptureCheckpointRefInput,
  CaptureCheckpointRefResult,
  ReadFileAtRefInput,
  ListFilesAtRefInput,
  ChangedFileEntry,
  GetChangedFilesInput
} from './run-workspace-git.js';
import type { RunStepDefinition } from './run-step-catalog.js';
import type { RunWorkflowDefinition } from './run-workflows.js';
import type { ResolvedStepConvergencePolicy } from './convergence-policy.js';

// ---------------------------------------------------------------------------
// Test doubles
// ---------------------------------------------------------------------------

class InMemoryFeedbackRepo implements FeedbackRepository {
  readonly created: Feedback[] = [];
  private seq = 0;
  async create(input: CreateFeedbackInput): Promise<Feedback> {
    this.seq += 1;
    const now = '2025-01-01T00:00:00.000Z';
    const fb: Feedback = {
      id: `fb_${this.seq}`,
      runId: input.runId,
      owner: input.owner,
      tenant: input.tenant,
      target: input.target,
      status: input.status,
      title: input.title,
      body: input.body,
      ...(input.anchor !== undefined ? { anchor: input.anchor } : {}),
      thread: input.thread,
      createdAt: now,
      updatedAt: now
    };
    this.created.push(fb);
    return fb;
  }
  async findById(): Promise<Feedback | null> { return null; }
  async listByRun(): Promise<readonly Feedback[]> { return this.created; }
  async updateStatusAndAppendThread(): Promise<Feedback> { throw new Error('not implemented'); }
  async appendThreadEntry(): Promise<Feedback> { throw new Error('not implemented'); }
}

class StubRunStepRepo implements RunStepRepository {
  readonly checkpoints: UpdateRunStepCheckpointInput[] = [];
  async create(): Promise<RunStep> { throw new Error('not implemented'); }
  async findById(): Promise<RunStep | null> { return null; }
  async listByRun(): Promise<readonly RunStep[]> { return []; }
  async updateCheckpoint(input: UpdateRunStepCheckpointInput): Promise<RunStep> {
    this.checkpoints.push(input);
    return {
      id: input.runStepId,
      runId: input.runId,
      phase: 'implementation',
      step: 'implementation.build',
      role: 'implementer',
      startedAt: '2025-01-01T00:00:00.000Z',
      endedAt: null,
      durationMs: null,
      occurrence: { index: 0, attempt: 1 },
      checkpointResult: input.checkpointResult
    };
  }
}

class StubGit implements RunWorkspaceGitPort {
  readonly commits: RunWorkspaceCommitFilesInput[] = [];
  readonly captures: CaptureCheckpointRefInput[] = [];
  changedFileCount = 1;
  changedFilePaths: readonly string[] = [];
  captureShouldThrow = false;
  filesAtRef: readonly string[] = [];
  fileContentByPath: Record<string, string | null> = {};
  reviewerPolicy = {
    fileAccess: 'read_only' as const,
    gitAccess: 'read_only' as const,
    forbiddenGitActions: ['commit'] as const
  };
  async commitFiles(input: RunWorkspaceCommitFilesInput): Promise<RunWorkspaceCommitResult> {
    this.commits.push(input);
    return { commitSha: `sha_${this.commits.length}`, changedFileCount: this.changedFileCount, changedFilePaths: this.changedFilePaths };
  }
  async captureCheckpointRef(input: CaptureCheckpointRefInput): Promise<CaptureCheckpointRefResult> {
    this.captures.push(input);
    if (this.captureShouldThrow) {
      throw new Error('capture ref failed');
    }
    return {
      ref: `refs/autocatalyst/runs/${input.runId}/${input.altitude}`,
      commitSha: input.commitSha
    };
  }
  async readFileAtRef(input: ReadFileAtRefInput): Promise<string | null> {
    return this.fileContentByPath[input.path] ?? null;
  }
  async listFilesAtRef(_input: ListFilesAtRefInput): Promise<readonly string[]> {
    return this.filesAtRef;
  }
  async getChangedFiles(_input: GetChangedFilesInput): Promise<readonly ChangedFileEntry[]> {
    return [];
  }
}

interface ScriptedDispatch {
  readonly role: 'implementer' | 'reviewer';
  readonly round: number;
  readonly altitude?: string;
  readonly result: ReviewedRoleDispatchResult;
}

class ScriptedDispatcher implements ReviewedRoleDispatcher {
  readonly calls: RunRoleWorkInput[] = [];
  constructor(private readonly script: ScriptedDispatch[]) {}
  async runRole(input: RunRoleWorkInput): Promise<ReviewedRoleDispatchResult> {
    this.calls.push(input);
    const altitude = input.reviewContext?.altitudeContext?.altitude;
    const match = this.script.find(
      (s) =>
        s.role === input.role &&
        s.round === input.round &&
        (s.altitude === undefined || s.altitude === altitude)
    );
    if (match === undefined) {
      throw new Error(
        `No scripted response for role=${input.role} round=${input.round} altitude=${altitude ?? 'none'}`
      );
    }
    return match.result;
  }
}

function makeResolution(profileId: string): ModelRoutingResolution {
  return {
    routeId: `route-${profileId}`,
    profileId,
    routingTableId: 'table-1',
    profile: {
      mode: 'agent',
      providerKind: 'anthropic',
      adapterId: 'claude-code',
      configurationRecordId: profileId,
      model: { model: `model-${profileId}` },
      inferenceSettings: {},
      endpoint: {},
      connectionMechanism: 'process_environment'
    },
    credentialReference: {
      required: true,
      secretHandle: 'handle',
      authTarget: 'process_environment'
    }
  };
}

function makeRouting(distinct: boolean): ModelRoutingResolver {
  const implResolution = makeResolution('impl');
  const revResolution = makeResolution('rev');
  if (distinct) {
    return {
      resolveAgentRoute: vi.fn(),
      resolveDirectRoute: vi.fn(),
      resolveDistinctAgentRoutes: vi.fn().mockResolvedValue({
        step: 'implementation.build',
        distinctBy: 'model',
        resolutionsByRole: { implementer: implResolution, reviewer: revResolution }
      })
    };
  }
  return {
    resolveAgentRoute: vi
      .fn()
      .mockResolvedValueOnce(implResolution)
      .mockResolvedValueOnce(revResolution),
    resolveDirectRoute: vi.fn(),
    resolveDistinctAgentRoutes: vi
      .fn()
      .mockRejectedValue(
        new ModelRoutingConfigurationError('role_distinct_unsatisfied', 'collision', {
          distinctBy: 'model'
        })
      )
  };
}

const stepDefBoth: RunStepDefinition = {
  id: 'implementation.build',
  phase: 'implementation',
  kind: 'work',
  waitingOn: 'ai',
  roles: ['implementer', 'reviewer']
};

const stepDefImplementerOnly: RunStepDefinition = {
  id: 'implementation.plan',
  phase: 'implementation',
  kind: 'work',
  waitingOn: 'ai',
  roles: ['implementer']
};

const fakeRun: Run = {
  id: 'run-1',
  topicId: 'topic-1',
  owner: { id: 'owner-1', kind: 'human', tenantId: 'tenant-1' },
  tenant: 'tenant-1',
  workKind: 'feature',
  currentStep: 'implementation.build',
  terminal: false,
  createdAt: '2025-01-01T00:00:00.000Z',
  updatedAt: '2025-01-01T00:00:00.000Z'
};

const fakeRunStep: RunStep = {
  id: 'run-step-1',
  runId: 'run-1',
  phase: 'implementation',
  step: 'implementation.build',
  role: 'implementer',
  startedAt: '2025-01-01T00:00:00.000Z',
  endedAt: null,
  durationMs: null,
  occurrence: { index: 0, attempt: 1 },
  checkpointResult: null
};

const fakeWorkflow: RunWorkflowDefinition = {
  id: 'feature',
  workKind: 'feature',
  phases: [{ id: 'implementation', label: 'Implementation' }],
  steps: ['implementation.build', 'done'],
  transitions: {
    'implementation.build': { advance: 'done', needs_input: 'implementation.awaiting_input' }
  }
};

function implResultAdvance(
  round: number,
  altitude: string,
  dispositions: FindingDisposition[] = []
): ScriptedDispatch {
  return {
    role: 'implementer',
    round,
    altitude,
    result: {
      workResult: { directive: 'advance', result: {} },
      dispositions,
      sessionId: `impl-${altitude}-${round}`,
      lastPosition: `impl-pos-${altitude}-${round}`
    }
  };
}

function reviewerResultDispatch(
  round: number,
  altitude: string,
  result: ReviewerResult
): ScriptedDispatch {
  return {
    role: 'reviewer',
    round,
    altitude,
    result: {
      workResult: { directive: 'advance', result: result as unknown as Readonly<Record<string, unknown>> },
      reviewerResult: result,
      sessionId: `rev-${altitude}-${round}`,
      lastPosition: `rev-pos-${altitude}-${round}`
    }
  };
}

function rawLayeredReviewerResultDispatch(
  round: number,
  altitude: string,
  result: unknown
): ScriptedDispatch {
  return {
    role: 'reviewer',
    round,
    altitude,
    result: {
      workResult: { directive: 'advance', result: result as Readonly<Record<string, unknown>> },
      reviewerResult: result,
      sessionId: `rev-${altitude}-${round}`,
      lastPosition: `rev-pos-${altitude}-${round}`
    }
  };
}

function policyOf(
  depth: ResolvedStepConvergencePolicy['depth'],
  maxRounds = 3
): ResolvedStepConvergencePolicy {
  return { maxRounds, depth };
}

const workspace = { workspaceRepoRoot: '/tmp/repo', workspaceHandle: 'h' };

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('createLayeredConvergenceEngine', () => {
  it('rejects when step lacks both implementer and reviewer roles', async () => {
    const engine = createLayeredConvergenceEngine({
      dispatcher: new ScriptedDispatcher([]),
      git: new StubGit(),
      feedback: new InMemoryFeedbackRepo(),
      runSteps: new StubRunStepRepo(),
      routing: makeRouting(true),
      getPolicy: () => policyOf('build_only')
    });
    await expect(
      engine.run({
        runId: 'run-1',
        run: fakeRun,
        tenant: 'tenant-1',
        runStep: fakeRunStep,
        stepDefinition: stepDefImplementerOnly,
        workflow: fakeWorkflow
      })
    ).rejects.toBeInstanceOf(ConvergenceEngineConfigurationError);
  });

  it('build_only depth: runs single altitude with no checkpoint refs captured', async () => {
    const dispatcher = new ScriptedDispatcher([
      implResultAdvance(1, 'build'),
      reviewerResultDispatch(1, 'build', { status: 'satisfied' })
    ]);
    const git = new StubGit();
    const engine = createLayeredConvergenceEngine({
      dispatcher,
      git,
      feedback: new InMemoryFeedbackRepo(),
      runSteps: new StubRunStepRepo(),
      routing: makeRouting(true),
      getPolicy: () => policyOf('build_only')
    });
    const out = await engine.run({
      runId: 'run-1',
      run: fakeRun,
      tenant: 'tenant-1',
      runStep: fakeRunStep,
      stepDefinition: stepDefBoth,
      workflow: fakeWorkflow,
      workspace
    });
    expect(out.workResult.directive).toBe('advance');
    expect(out.checkpointResult.outcome).toBe('converged');
    expect(git.captures).toHaveLength(0);
    expect(out.checkpointResult.acceptedCheckpoints).toEqual([]);
    expect(out.checkpointResult.depth).toBe('build_only');
    expect(out.checkpointResult.currentAltitude).toBe('build');
    expect(out.checkpointResult.rounds.every((r) => r.altitude === 'build')).toBe(true);
  });

  it('layout depth: layout converges, captures ref, build converges, advances', async () => {
    const dispatcher = new ScriptedDispatcher([
      implResultAdvance(1, 'layout'),
      reviewerResultDispatch(1, 'layout', { status: 'satisfied' }),
      implResultAdvance(1, 'build'),
      reviewerResultDispatch(1, 'build', { status: 'satisfied' })
    ]);
    const git = new StubGit();
    const engine = createLayeredConvergenceEngine({
      dispatcher,
      git,
      feedback: new InMemoryFeedbackRepo(),
      runSteps: new StubRunStepRepo(),
      routing: makeRouting(true),
      getPolicy: () => policyOf('layout')
    });
    const out = await engine.run({
      runId: 'run-1',
      run: fakeRun,
      tenant: 'tenant-1',
      runStep: fakeRunStep,
      stepDefinition: stepDefBoth,
      workflow: fakeWorkflow,
      workspace
    });
    expect(out.workResult.directive).toBe('advance');
    expect(git.captures).toHaveLength(1);
    expect(git.captures[0]?.altitude).toBe('layout');
    expect(out.checkpointResult.acceptedCheckpoints?.length).toBe(1);
    expect(out.checkpointResult.acceptedCheckpoints?.[0]?.altitude).toBe('layout');
    expect(out.checkpointResult.rounds.find((r) => r.altitude === 'layout')).toBeDefined();
    expect(out.checkpointResult.rounds.find((r) => r.altitude === 'build')).toBeDefined();
    // Both implementer and reviewer receive altitude context for each altitude.
    expect(dispatcher.calls[0]?.reviewContext?.altitudeContext?.altitude).toBe('layout');
    expect(dispatcher.calls[1]?.reviewContext?.altitudeContext?.altitude).toBe('layout');
    expect(dispatcher.calls[2]?.reviewContext?.altitudeContext?.altitude).toBe('build');
    expect(dispatcher.calls[3]?.reviewContext?.altitudeContext?.altitude).toBe('build');
  });

  it('full depth: all four altitudes converge, captures three refs, advances', async () => {
    const dispatcher = new ScriptedDispatcher([
      implResultAdvance(1, 'layout'),
      reviewerResultDispatch(1, 'layout', { status: 'satisfied' }),
      implResultAdvance(1, 'public_api'),
      reviewerResultDispatch(1, 'public_api', { status: 'satisfied' }),
      implResultAdvance(1, 'private_api'),
      reviewerResultDispatch(1, 'private_api', { status: 'satisfied' }),
      implResultAdvance(1, 'build'),
      reviewerResultDispatch(1, 'build', { status: 'satisfied' })
    ]);
    const git = new StubGit();
    const engine = createLayeredConvergenceEngine({
      dispatcher,
      git,
      feedback: new InMemoryFeedbackRepo(),
      runSteps: new StubRunStepRepo(),
      routing: makeRouting(true),
      getPolicy: () => policyOf('full')
    });
    const out = await engine.run({
      runId: 'run-1',
      run: fakeRun,
      tenant: 'tenant-1',
      runStep: fakeRunStep,
      stepDefinition: stepDefBoth,
      workflow: fakeWorkflow,
      workspace
    });
    expect(out.workResult.directive).toBe('advance');
    expect(git.captures.map((c) => c.altitude)).toEqual(['layout', 'public_api', 'private_api']);
    expect(out.checkpointResult.acceptedCheckpoints?.length).toBe(3);
    expect(out.checkpointResult.depth).toBe('full');
    expect(
      out.checkpointResult.rounds.map((round) => `${round.altitude}:${round.round}`)
    ).toEqual(['layout:1', 'public_api:1', 'private_api:1', 'build:1']);
  });

  it('escalates with needs_input when early altitude exhausts max rounds before descending', async () => {
    const layoutBlocker: ReviewerFinding = {
      title: 'Layout missing',
      body: 'add module',
      severity: 'blocker'
    };
    const dispatcher = new ScriptedDispatcher([
      implResultAdvance(1, 'layout'),
      reviewerResultDispatch(1, 'layout', {
        status: 'findings',
        findings: [layoutBlocker]
      })
    ]);
    // Make the layout file a test file so the deterministic altitude validator emits a blocker.
    const git = new StubGit();
    git.filesAtRef = ['src/foo.spec.ts'];
    git.changedFilePaths = ['src/foo.spec.ts'];
    git.fileContentByPath = { 'src/foo.spec.ts': 'export const x = 1;' };
    const engine = createLayeredConvergenceEngine({
      dispatcher,
      git,
      feedback: new InMemoryFeedbackRepo(),
      runSteps: new StubRunStepRepo(),
      routing: makeRouting(true),
      getPolicy: () => policyOf('layout', 1)
    });
    const out = await engine.run({
      runId: 'run-1',
      run: fakeRun,
      tenant: 'tenant-1',
      runStep: fakeRunStep,
      stepDefinition: stepDefBoth,
      workflow: fakeWorkflow,
      workspace
    });
    expect(out.workResult.directive).toBe('needs_input');
    expect(out.checkpointResult.outcome).toBe('max_rounds');
    expect(out.checkpointResult.currentAltitude).toBe('layout');
    // Build altitude should never have been touched.
    expect(out.checkpointResult.rounds.every((r) => r.altitude === 'layout')).toBe(true);
    expect(git.captures).toHaveLength(0);
  });

  it('round numbers reset per altitude', async () => {
    const dispatcher = new ScriptedDispatcher([
      implResultAdvance(1, 'layout'),
      reviewerResultDispatch(1, 'layout', { status: 'satisfied' }),
      implResultAdvance(1, 'build'),
      reviewerResultDispatch(1, 'build', { status: 'satisfied' })
    ]);
    const engine = createLayeredConvergenceEngine({
      dispatcher,
      git: new StubGit(),
      feedback: new InMemoryFeedbackRepo(),
      runSteps: new StubRunStepRepo(),
      routing: makeRouting(true),
      getPolicy: () => policyOf('layout')
    });
    const out = await engine.run({
      runId: 'run-1',
      run: fakeRun,
      tenant: 'tenant-1',
      runStep: fakeRunStep,
      stepDefinition: stepDefBoth,
      workflow: fakeWorkflow,
      workspace
    });
    expect(out.workResult.directive).toBe('advance');
    const layoutRound = out.checkpointResult.rounds.find((r) => r.altitude === 'layout');
    const buildRound = out.checkpointResult.rounds.find((r) => r.altitude === 'build');
    expect(layoutRound?.round).toBe(1);
    expect(buildRound?.round).toBe(1);
  });

  it('captureCheckpointRef failure returns needs_input', async () => {
    const dispatcher = new ScriptedDispatcher([
      implResultAdvance(1, 'layout'),
      reviewerResultDispatch(1, 'layout', { status: 'satisfied' })
    ]);
    const git = new StubGit();
    git.captureShouldThrow = true;
    const engine = createLayeredConvergenceEngine({
      dispatcher,
      git,
      feedback: new InMemoryFeedbackRepo(),
      runSteps: new StubRunStepRepo(),
      routing: makeRouting(true),
      getPolicy: () => policyOf('layout')
    });
    const out = await engine.run({
      runId: 'run-1',
      run: fakeRun,
      tenant: 'tenant-1',
      runStep: fakeRunStep,
      stepDefinition: stepDefBoth,
      workflow: fakeWorkflow,
      workspace
    });
    expect(out.workResult.directive).toBe('needs_input');
    expect(out.checkpointResult.outcome).toBe('needs_input');
  });

  it('passes altitudeContext to dispatcher', async () => {
    const dispatcher = new ScriptedDispatcher([
      implResultAdvance(1, 'layout'),
      reviewerResultDispatch(1, 'layout', { status: 'satisfied' }),
      implResultAdvance(1, 'build'),
      reviewerResultDispatch(1, 'build', { status: 'satisfied' })
    ]);
    const engine = createLayeredConvergenceEngine({
      dispatcher,
      git: new StubGit(),
      feedback: new InMemoryFeedbackRepo(),
      runSteps: new StubRunStepRepo(),
      routing: makeRouting(true),
      getPolicy: () => policyOf('layout')
    });
    await engine.run({
      runId: 'run-1',
      run: fakeRun,
      tenant: 'tenant-1',
      runStep: fakeRunStep,
      stepDefinition: stepDefBoth,
      workflow: fakeWorkflow,
      workspace
    });
    const layoutImpl = dispatcher.calls.find(
      (c) => c.role === 'implementer' && c.reviewContext?.altitudeContext?.altitude === 'layout'
    );
    expect(layoutImpl).toBeDefined();
    const buildImpl = dispatcher.calls.find(
      (c) => c.role === 'implementer' && c.reviewContext?.altitudeContext?.altitude === 'build'
    );
    expect(buildImpl?.reviewContext?.altitudeContext?.acceptedCheckpoints?.length).toBe(1);
  });

  it('persists checkpoint after each round', async () => {
    const runSteps = new StubRunStepRepo();
    const dispatcher = new ScriptedDispatcher([
      implResultAdvance(1, 'layout'),
      reviewerResultDispatch(1, 'layout', { status: 'satisfied' }),
      implResultAdvance(1, 'build'),
      reviewerResultDispatch(1, 'build', { status: 'satisfied' })
    ]);
    const engine = createLayeredConvergenceEngine({
      dispatcher,
      git: new StubGit(),
      feedback: new InMemoryFeedbackRepo(),
      runSteps,
      routing: makeRouting(true),
      getPolicy: () => policyOf('layout')
    });
    await engine.run({
      runId: 'run-1',
      run: fakeRun,
      tenant: 'tenant-1',
      runStep: fakeRunStep,
      stepDefinition: stepDefBoth,
      workflow: fakeWorkflow,
      workspace
    });
    // 1 round for layout + 1 round for build = 2 checkpoints minimum
    expect(runSteps.checkpoints.length).toBeGreaterThanOrEqual(2);
  });

  it('escalation without needs_input edge returns fail', async () => {
    const workflowNoEscalation: RunWorkflowDefinition = {
      id: 'feature',
      workKind: 'feature',
      steps: ['implementation.build', 'done'],
      transitions: {
        'implementation.build': { advance: 'done' }
      }
    };
    const blocker: ReviewerFinding = { title: 'X', body: 'Y', severity: 'blocker' };
    const dispatcher = new ScriptedDispatcher([
      implResultAdvance(1, 'build'),
      reviewerResultDispatch(1, 'build', { status: 'findings', findings: [blocker] })
    ]);
    const engine = createLayeredConvergenceEngine({
      dispatcher,
      git: new StubGit(),
      feedback: new InMemoryFeedbackRepo(),
      runSteps: new StubRunStepRepo(),
      routing: makeRouting(true),
      getPolicy: () => policyOf('build_only', 1)
    });
    const out = await engine.run({
      runId: 'run-1',
      run: fakeRun,
      tenant: 'tenant-1',
      runStep: fakeRunStep,
      stepDefinition: stepDefBoth,
      workflow: workflowNoEscalation,
      workspace
    });
    expect(out.workResult.directive).toBe('fail');
    expect((out.workResult as { directive: 'fail'; reason: string }).reason).toBe(
      'workflow_escalation_edge_missing'
    );
  });

  it('deterministic altitude_contract findings cannot be cleared by implementer decline dispositions', async () => {
    // The implementer attempts to 'decline' an altitude_contract finding.
    // Deterministic findings bypass findingsByFeedbackId tracking so they are
    // not tracked as reviewer findings — dispositions targeting their feedbackId
    // are simply ignored, and the finding re-emits on every round.
    const git = new StubGit();
    // Spec file triggers altitude_contract violation at layout altitude
    git.filesAtRef = ['src/widget.spec.ts'];
    git.changedFilePaths = ['src/widget.spec.ts'];
    git.fileContentByPath = { 'src/widget.spec.ts': 'export const x = 1;' };

    const dispatcher = new ScriptedDispatcher([
      // Round 1 — implementer advances with no dispositions
      implResultAdvance(1, 'layout'),
      reviewerResultDispatch(1, 'layout', { status: 'satisfied' }),
      // Round 2 — implementer tries to 'decline' the deterministic finding
      {
        role: 'implementer',
        round: 2,
        altitude: 'layout',
        result: {
          workResult: { directive: 'advance', result: {} },
          // The feedbackId used by deterministic findings is their deterministicKey
          dispositions: [
            {
              feedbackId: 'altitude_contract:layout:src/widget.spec.ts:is_test_file',
              disposition: 'declined' as const,
              reason: 'not relevant'
            }
          ],
          sessionId: 'impl-layout-2',
          lastPosition: 'impl-pos-layout-2'
        }
      },
      reviewerResultDispatch(2, 'layout', { status: 'satisfied' })
    ]);

    const engine = createLayeredConvergenceEngine({
      dispatcher,
      git,
      feedback: new InMemoryFeedbackRepo(),
      runSteps: new StubRunStepRepo(),
      routing: makeRouting(true),
      // maxRounds=2 so round 2 exhausts the budget
      getPolicy: () => policyOf('layout', 2)
    });

    const out = await engine.run({
      runId: 'run-1',
      run: fakeRun,
      tenant: 'tenant-1',
      runStep: fakeRunStep,
      stepDefinition: stepDefBoth,
      workflow: fakeWorkflow,
      workspace
    });

    // Max rounds exhausted at layout altitude due to deterministic blocker re-emitting
    expect(out.workResult.directive).toBe('needs_input');
    // The layout altitude must still be blocking (not cleared by the decline)
    const lastRound = out.checkpointResult.rounds[out.checkpointResult.rounds.length - 1];
    expect(lastRound?.altitude).toBe('layout');
    const altitudeContractFinding = lastRound?.findings.find(
      (f) => f.source === 'altitude_contract' && f.blocking === true
    );
    expect(altitudeContractFinding).toBeDefined();
    expect(altitudeContractFinding?.source).toBe('altitude_contract');
    expect(altitudeContractFinding?.blocking).toBe(true);
    // openFeedbackIds tracks the blocking deterministic finding across rounds.
    expect(out.checkpointResult.openFeedbackIds.length).toBeGreaterThanOrEqual(1);
  });

  it('persists reviewer findings as feedback at early altitude', async () => {
    const feedback = new InMemoryFeedbackRepo();
    const layoutFinding: ReviewerFinding = {
      title: 'Layout suggestion',
      body: 'Consider X.',
      severity: 'warning'
    };
    const dispatcher = new ScriptedDispatcher([
      implResultAdvance(1, 'layout'),
      reviewerResultDispatch(1, 'layout', {
        status: 'findings',
        findings: [layoutFinding]
      }),
      implResultAdvance(2, 'layout', [
        { feedbackId: 'fb_1', disposition: 'declined', reason: 'out of scope' }
      ]),
      reviewerResultDispatch(2, 'layout', { status: 'satisfied' }),
      implResultAdvance(1, 'build'),
      reviewerResultDispatch(1, 'build', { status: 'satisfied' })
    ]);
    const engine = createLayeredConvergenceEngine({
      dispatcher,
      git: new StubGit(),
      feedback,
      runSteps: new StubRunStepRepo(),
      routing: makeRouting(true),
      getPolicy: () => policyOf('layout', 3)
    });
    const out = await engine.run({
      runId: 'run-1',
      run: fakeRun,
      tenant: 'tenant-1',
      runStep: fakeRunStep,
      stepDefinition: stepDefBoth,
      workflow: fakeWorkflow,
      workspace
    });
    expect(feedback.created.length).toBeGreaterThan(0);
    expect(out.workResult.directive).toBe('advance');
  });
});

describe('createLayeredConvergenceEngine — reviewer dispatch failures', () => {
  it('preserves layered reviewer fail reasons before parsing reviewer output', async () => {
    const dispatcher = new ScriptedDispatcher([
      implResultAdvance(1, 'build'),
      { role: 'reviewer', round: 1, altitude: 'build', result: { workResult: { directive: 'fail', reason: 'transient_provider_failure' }, lastPosition: 'layered-reviewer-pos-1' } }
    ]);
    const engine = createLayeredConvergenceEngine({ dispatcher, git: new StubGit(), feedback: new InMemoryFeedbackRepo(), runSteps: new StubRunStepRepo(), routing: makeRouting(true), getPolicy: () => ({ maxRounds: 2, depth: 'build_only' }) });
    const out = await engine.run({ runId: 'run-1', run: fakeRun, tenant: 'tenant-1', runStep: fakeRunStep, stepDefinition: stepDefBoth, workflow: fakeWorkflow });
    expect(out.workResult).toEqual({ directive: 'fail', reason: 'transient_provider_failure' });
    expect(out.checkpointResult.lastPositions?.reviewer).toBe('layered-reviewer-pos-1');
  });

  it('preserves layered reviewer needs_input before parsing reviewer output', async () => {
    const dispatcher = new ScriptedDispatcher([
      implResultAdvance(1, 'build'),
      { role: 'reviewer', round: 1, altitude: 'build', result: { workResult: { directive: 'needs_input', question: 'Reviewer needs a recovered provider session.' }, lastPosition: 'layered-reviewer-pos-2' } }
    ]);
    const engine = createLayeredConvergenceEngine({ dispatcher, git: new StubGit(), feedback: new InMemoryFeedbackRepo(), runSteps: new StubRunStepRepo(), routing: makeRouting(true), getPolicy: () => ({ maxRounds: 2, depth: 'build_only' }) });
    const out = await engine.run({ runId: 'run-1', run: fakeRun, tenant: 'tenant-1', runStep: fakeRunStep, stepDefinition: stepDefBoth, workflow: fakeWorkflow });
    expect(out.workResult).toEqual({ directive: 'needs_input', question: 'Reviewer needs a recovered provider session.' });
    expect(out.checkpointResult.outcome).toBe('needs_input');
  });
});

describe('createLayeredConvergenceEngine - acceptedCheckpoints semantics', () => {
  it('acceptedCheckpoints contain ref, commitSha, acceptedAt', async () => {
    const dispatcher = new ScriptedDispatcher([
      implResultAdvance(1, 'layout'),
      reviewerResultDispatch(1, 'layout', { status: 'satisfied' }),
      implResultAdvance(1, 'build'),
      reviewerResultDispatch(1, 'build', { status: 'satisfied' })
    ]);
    const engine = createLayeredConvergenceEngine({
      dispatcher,
      git: new StubGit(),
      feedback: new InMemoryFeedbackRepo(),
      runSteps: new StubRunStepRepo(),
      routing: makeRouting(true),
      getPolicy: () => policyOf('layout'),
      clock: () => '2025-06-01T12:00:00.000Z'
    });
    const out = await engine.run({
      runId: 'run-1',
      run: fakeRun,
      tenant: 'tenant-1',
      runStep: fakeRunStep,
      stepDefinition: stepDefBoth,
      workflow: fakeWorkflow,
      workspace
    });
    const checkpoint: AltitudeCheckpointRef = out.checkpointResult.acceptedCheckpoints![0]!;
    expect(checkpoint.altitude).toBe('layout');
    expect(checkpoint.ref).toContain('layout');
    expect(checkpoint.commitSha).toMatch(/^sha_/);
    expect(checkpoint.acceptedAt).toBe('2025-06-01T12:00:00.000Z');
  });
});

// ---------------------------------------------------------------------------
// A ScriptedGit that returns a scripted sequence of commit results.
// This lets tests simulate no-op rounds (commitSha === null).
// ---------------------------------------------------------------------------

interface ScriptedCommitResult {
  readonly commitSha: string | null;
  readonly changedFileCount: number;
  readonly changedFilePaths: readonly string[];
}

class ScriptedGit extends StubGit {
  private readonly commitResults: ScriptedCommitResult[];
  private commitIndex = 0;

  constructor(commitResults: ScriptedCommitResult[], opts?: {
    filesAtRef?: readonly string[];
    fileContentByPath?: Record<string, string | null>;
  }) {
    super();
    this.commitResults = commitResults;
    if (opts?.filesAtRef !== undefined) this.filesAtRef = opts.filesAtRef;
    if (opts?.fileContentByPath !== undefined) this.fileContentByPath = opts.fileContentByPath;
  }

  override async commitFiles(input: RunWorkspaceCommitFilesInput): Promise<RunWorkspaceCommitResult> {
    this.commits.push(input);
    const result = this.commitResults[this.commitIndex] ?? {
      commitSha: null,
      changedFileCount: 0,
      changedFilePaths: []
    };
    this.commitIndex += 1;
    return result;
  }
}

describe('createLayeredConvergenceEngine - no-op round regression tests', () => {
  it('Bug 1 (RED): deterministic check still fires on no-op follow-up round after early-contract violation', async () => {
    // Round 1: implementer commits a spec file (altitude_contract violation at layout),
    // reviewer is satisfied (no reviewer findings). The deterministic check emits a blocker.
    // Round 2: implementer makes NO changes (no-op commit, commitSha === null).
    // Reviewer is satisfied. The deterministic check MUST still fire using accumulated
    // altitude data — the violation must NOT silently clear.

    const git = new ScriptedGit(
      [
        // Round 1 commit: changes a spec file — triggers altitude_contract violation
        { commitSha: 'sha_r1', changedFileCount: 1, changedFilePaths: ['src/widget.spec.ts'] },
        // Round 2 commit: no-op — implementer changes nothing
        { commitSha: null, changedFileCount: 0, changedFilePaths: [] }
      ],
      {
        filesAtRef: ['src/widget.spec.ts'],
        fileContentByPath: { 'src/widget.spec.ts': 'export const x = 1;' }
      }
    );

    const dispatcher = new ScriptedDispatcher([
      implResultAdvance(1, 'layout'),
      reviewerResultDispatch(1, 'layout', { status: 'satisfied' }),
      implResultAdvance(2, 'layout'),
      reviewerResultDispatch(2, 'layout', { status: 'satisfied' })
    ]);

    const engine = createLayeredConvergenceEngine({
      dispatcher,
      git,
      feedback: new InMemoryFeedbackRepo(),
      runSteps: new StubRunStepRepo(),
      routing: makeRouting(true),
      // maxRounds=2 so round 2 exhausts the budget
      getPolicy: () => policyOf('layout', 2)
    });

    const out = await engine.run({
      runId: 'run-1',
      run: fakeRun,
      tenant: 'tenant-1',
      runStep: fakeRunStep,
      stepDefinition: stepDefBoth,
      workflow: fakeWorkflow,
      workspace
    });

    // Must escalate — the altitude_contract violation from round 1 must persist into round 2
    // even though round 2 was a no-op.
    expect(out.workResult.directive).toBe('needs_input');
    expect(out.checkpointResult.outcome).toBe('max_rounds');

    // The last round must still have the blocking altitude_contract finding
    const lastRound = out.checkpointResult.rounds[out.checkpointResult.rounds.length - 1];
    expect(lastRound?.altitude).toBe('layout');
    const contractFinding = lastRound?.findings.find(
      (f) => f.source === 'altitude_contract' && f.blocking === true
    );
    expect(contractFinding).toBeDefined();
  });

  it('Bug 1 (ORANGE): deterministic build-drift check still fires on no-op follow-up round', async () => {
    // Setup: layout altitude converges in round 1 (checkpoint captured).
    // Build altitude round 1: implementer commits actual changes, reviewer is satisfied,
    //   but drift validator finds a blocker (layout checkpoint file is missing at build ref).
    //   The round ends with a blocking drift finding → must continue to round 2.
    // Build altitude round 2: implementer makes NO changes (no-op, commitSha === null).
    //   The build drift check MUST still fire using lastHeadSha (sha_build_r1).
    //   If it fires, the drift finding persists and the engine escalates after max rounds.
    //   If it silently clears (the bug), the engine would advance.

    const layoutSha = 'sha_layout_r1';
    const buildSha = 'sha_build_r1';
    const layoutRef = `refs/autocatalyst/runs/run-1/layout`;

    // commitFiles sequence: layout r1, build r1, build r2 (no-op)
    const git = new ScriptedGit(
      [
        // Layout round 1: valid declaration file — no altitude_contract violation
        { commitSha: layoutSha, changedFileCount: 1, changedFilePaths: ['src/types.ts'] },
        // Build round 1: implementation commit
        { commitSha: buildSha, changedFileCount: 1, changedFilePaths: ['src/impl.ts'] },
        // Build round 2: no-op (implementer makes no changes)
        { commitSha: null, changedFileCount: 0, changedFilePaths: [] }
      ],
      {
        filesAtRef: [],
        fileContentByPath: {
          // Layout file is a pure type declaration — passes altitude_contract check at layout
          'src/types.ts': 'export type Foo = { bar: string };'
        }
      }
    );

    // Track listFilesAtRef calls to verify the drift check fires in round 2.
    const listFilesCallsByRef: string[] = [];
    git.listFilesAtRef = async (input: ListFilesAtRefInput) => {
      listFilesCallsByRef.push(input.ref);
      if (input.ref === layoutRef) {
        // Layout checkpoint has src/types.ts
        return ['src/types.ts'];
      }
      if (input.ref === buildSha) {
        // Build ref is missing src/types.ts → triggers source_path_removed drift finding
        return ['src/impl.ts'];
      }
      return [];
    };
    // readFileAtRef: return content for types.ts at the layout ref
    git.readFileAtRef = async (input: ReadFileAtRefInput) => {
      if (input.path === 'src/types.ts') {
        return 'export type Foo = { bar: string };';
      }
      return null;
    };

    const dispatcher = new ScriptedDispatcher([
      implResultAdvance(1, 'layout'),
      reviewerResultDispatch(1, 'layout', { status: 'satisfied' }),
      // Build round 1: reviewer satisfied — drift check is the only blocker
      implResultAdvance(1, 'build'),
      reviewerResultDispatch(1, 'build', { status: 'satisfied' }),
      // Build round 2: implementer no-op, reviewer satisfied
      implResultAdvance(2, 'build'),
      reviewerResultDispatch(2, 'build', { status: 'satisfied' })
    ]);

    const engine = createLayeredConvergenceEngine({
      dispatcher,
      git,
      feedback: new InMemoryFeedbackRepo(),
      runSteps: new StubRunStepRepo(),
      routing: makeRouting(true),
      // maxRounds=2 so round 2 exhausts the budget; drift persists → escalate
      getPolicy: () => policyOf('layout', 2)
    });

    const out = await engine.run({
      runId: 'run-1',
      run: fakeRun,
      tenant: 'tenant-1',
      runStep: fakeRunStep,
      stepDefinition: stepDefBoth,
      workflow: fakeWorkflow,
      workspace
    });

    // The build altitude must have run 2 rounds.
    const buildRounds = out.checkpointResult.rounds.filter(r => r.altitude === 'build');
    expect(buildRounds.length).toBe(2);

    // The last build round is the no-op round.
    const lastBuildRound = buildRounds[buildRounds.length - 1];
    expect(lastBuildRound?.implementerCommitSha).toBeNull();

    // The drift check MUST have fired in round 2 using lastHeadSha = sha_build_r1.
    // validateBuildContractPreservation calls listFilesAtRef({ ref: buildCommitSha })
    // and listFilesAtRef({ ref: checkpoint.ref }) per round.
    // With the fix: round 1 calls it, round 2 calls it again (total ≥ 2 calls with sha_build_r1).
    // Without the fix: round 2 skips the check → only 1 call with sha_build_r1.
    const buildShaCallCount = listFilesCallsByRef.filter(ref => ref === buildSha).length;
    expect(buildShaCallCount).toBeGreaterThanOrEqual(2);

    // The drift finding must persist into round 2 (not silently clear).
    const round2DriftFinding = buildRounds[1]?.findings.find(
      f => f.source === 'build_drift' && f.blocking === true
    );
    expect(round2DriftFinding).toBeDefined();

    // Escalation because drift persists through both rounds.
    expect(out.workResult.directive).toBe('needs_input');
  });

  it('Bug 1 (checkpoint): no-op accepting round still captures checkpoint ref', async () => {
    // Scenario: layout altitude runs 2 rounds.
    // Round 1: implementer commits (sha_layout_r1), reviewer finds a blocker.
    // Round 2: implementer makes NO changes (no-op, commitSha === null), reviewer is satisfied.
    // The checkpoint ref must still be captured using sha_layout_r1 (last non-null
    // implementerCommitSha from the layout altitude's rounds).

    const git = new ScriptedGit(
      [
        // Layout round 1: actual commit with a valid declaration file (no altitude_contract violation)
        { commitSha: 'sha_layout_r1', changedFileCount: 1, changedFilePaths: ['src/types.ts'] },
        // Layout round 2: no-op (implementer says done, reviewer now satisfied)
        { commitSha: null, changedFileCount: 0, changedFilePaths: [] },
        // Build round 1: actual commit
        { commitSha: 'sha_build_r1', changedFileCount: 1, changedFilePaths: ['src/impl.ts'] }
      ],
      {
        fileContentByPath: {
          // Pure type declaration — passes altitude_contract validator at layout
          'src/types.ts': 'export type Foo = { bar: string };'
        }
      }
    );

    const layoutBlocker: ReviewerFinding = {
      title: 'Missing module',
      body: 'Add the module file.',
      severity: 'blocker'
    };

    const dispatcher = new ScriptedDispatcher([
      implResultAdvance(1, 'layout'),
      reviewerResultDispatch(1, 'layout', { status: 'findings', findings: [layoutBlocker] }),
      // Round 2: implementer provides disposition for the reviewer blocker (fb_1 is the first feedback)
      {
        role: 'implementer',
        round: 2,
        altitude: 'layout',
        result: {
          workResult: { directive: 'advance', result: {} },
          dispositions: [{ feedbackId: 'fb_1', disposition: 'fixed' as const, summary: 'Added the module file.' }],
          sessionId: 'impl-layout-2',
          lastPosition: 'impl-pos-layout-2'
        }
      },
      reviewerResultDispatch(2, 'layout', { status: 'satisfied' }),
      implResultAdvance(1, 'build'),
      reviewerResultDispatch(1, 'build', { status: 'satisfied' })
    ]);

    const engine = createLayeredConvergenceEngine({
      dispatcher,
      git,
      feedback: new InMemoryFeedbackRepo(),
      runSteps: new StubRunStepRepo(),
      routing: makeRouting(true),
      getPolicy: () => policyOf('layout', 3),
      clock: () => '2025-06-01T12:00:00.000Z'
    });

    const out = await engine.run({
      runId: 'run-1',
      run: fakeRun,
      tenant: 'tenant-1',
      runStep: fakeRunStep,
      stepDefinition: stepDefBoth,
      workflow: fakeWorkflow,
      workspace
    });

    // Engine must converge
    expect(out.workResult.directive).toBe('advance');

    // Checkpoint ref must be captured — even though the accepting round (round 2) was a no-op
    expect(git.captures).toHaveLength(1);
    expect(git.captures[0]?.altitude).toBe('layout');
    // The captured commitSha must be the last non-null SHA from layout rounds (sha_layout_r1)
    expect(git.captures[0]?.commitSha).toBe('sha_layout_r1');

    // acceptedCheckpoints must include the layout checkpoint
    expect(out.checkpointResult.acceptedCheckpoints).toHaveLength(1);
    expect(out.checkpointResult.acceptedCheckpoints?.[0]?.altitude).toBe('layout');
    expect(out.checkpointResult.acceptedCheckpoints?.[0]?.commitSha).toBe('sha_layout_r1');
  });
});

describe('createLayeredConvergenceEngine — reviewer result tolerance', () => {
  it('fails instead of fabricating a satisfied verdict when the reviewer returns an empty object', async () => {
    const dispatcher = new ScriptedDispatcher([
      implResultAdvance(1, 'build'),
      rawLayeredReviewerResultDispatch(1, 'build', {})
    ]);
    const engine = createLayeredConvergenceEngine({
      dispatcher,
      git: new StubGit(),
      feedback: new InMemoryFeedbackRepo(),
      runSteps: new StubRunStepRepo(),
      routing: makeRouting(true),
      getPolicy: () => ({ maxRounds: 2, depth: 'build_only' })
    });

    const out = await engine.run({
      runId: 'run-1',
      run: fakeRun,
      tenant: 'tenant-1',
      runStep: fakeRunStep,
      stepDefinition: stepDefBoth,
      workflow: fakeWorkflow
    });

    expect(out.workResult).toEqual({ directive: 'fail', reason: 'reviewer_result_invalid' });
  });

  it('converges at build altitude when reviewer returns only empty findings', async () => {
    const dispatcher = new ScriptedDispatcher([
      implResultAdvance(1, 'build'),
      rawLayeredReviewerResultDispatch(1, 'build', { findings: [] })
    ]);
    const engine = createLayeredConvergenceEngine({
      dispatcher,
      git: new StubGit(),
      feedback: new InMemoryFeedbackRepo(),
      runSteps: new StubRunStepRepo(),
      routing: makeRouting(true),
      getPolicy: () => ({ maxRounds: 2, depth: 'build_only' })
    });

    const out = await engine.run({
      runId: 'run-1',
      run: fakeRun,
      tenant: 'tenant-1',
      runStep: fakeRunStep,
      stepDefinition: stepDefBoth,
      workflow: fakeWorkflow
    });

    expect(out.workResult.directive).toBe('advance');
    expect(out.checkpointResult.rounds[0]?.findings).toEqual([]);
  });

  it('routes layered ambiguous reviewer output to configured correction and continues', async () => {
    const correctionRequests: ResultCorrectionRequest[] = [];
    const dispatcher = new ScriptedDispatcher([
      implResultAdvance(1, 'build'),
      rawLayeredReviewerResultDispatch(1, 'build', { findings: [{ title: 'Missing status', body: 'Ambiguous.', severity: 'blocker' }] })
    ]);
    const engine = createLayeredConvergenceEngine({
      dispatcher,
      git: new StubGit(),
      feedback: new InMemoryFeedbackRepo(),
      runSteps: new StubRunStepRepo(),
      routing: makeRouting(true),
      getPolicy: () => ({ maxRounds: 2, depth: 'build_only' }),
      reviewerResultMaxCorrectionAttempts: 1,
      reviewerResultCorrectionRequester: {
        async requestCorrection(request) {
          correctionRequests.push(request);
          return { status: 'satisfied', findings: [] };
        }
      }
    });

    const out = await engine.run({
      runId: 'run-1',
      run: fakeRun,
      tenant: 'tenant-1',
      runStep: fakeRunStep,
      stepDefinition: stepDefBoth,
      workflow: fakeWorkflow
    });

    expect(out.workResult.directive).toBe('advance');
    expect(correctionRequests.map((request) => request.attempt)).toEqual([1]);
  });

  it('fails layered convergence with reviewer_result_invalid after correction exhaustion', async () => {
    const dispatcher = new ScriptedDispatcher([
      implResultAdvance(1, 'build'),
      rawLayeredReviewerResultDispatch(1, 'build', { status: 'unknown' })
    ]);
    const engine = createLayeredConvergenceEngine({
      dispatcher,
      git: new StubGit(),
      feedback: new InMemoryFeedbackRepo(),
      runSteps: new StubRunStepRepo(),
      routing: makeRouting(true),
      getPolicy: () => ({ maxRounds: 2, depth: 'build_only' }),
      reviewerResultMaxCorrectionAttempts: 1,
      reviewerResultCorrectionRequester: {
        async requestCorrection() {
          return { status: 'unknown' };
        }
      }
    });

    const out = await engine.run({
      runId: 'run-1',
      run: fakeRun,
      tenant: 'tenant-1',
      runStep: fakeRunStep,
      stepDefinition: stepDefBoth,
      workflow: fakeWorkflow
    });

    expect(out.workResult).toEqual({ directive: 'fail', reason: 'reviewer_result_invalid' });
  });

  it('keeps layered role_distinct_unsatisfied non-fatal for a satisfied reviewer verdict', async () => {
    const dispatcher = new ScriptedDispatcher([
      implResultAdvance(1, 'build'),
      rawLayeredReviewerResultDispatch(1, 'build', { status: 'satisfied', findings: [] })
    ]);
    const engine = createLayeredConvergenceEngine({
      dispatcher,
      git: new StubGit(),
      feedback: new InMemoryFeedbackRepo(),
      runSteps: new StubRunStepRepo(),
      routing: makeRouting(false),
      getPolicy: () => ({ maxRounds: 2, depth: 'build_only' })
    });

    const out = await engine.run({
      runId: 'run-1',
      run: fakeRun,
      tenant: 'tenant-1',
      runStep: fakeRunStep,
      stepDefinition: stepDefBoth,
      workflow: fakeWorkflow
    });

    expect(out.workResult.directive).toBe('advance');
    expect(out.checkpointResult.routing.warningCode).toBe('role_distinct_unsatisfied');
  });
});

// ---------------------------------------------------------------------------
// Human revise feedback (implementation.human_review --revise--> implementation.build)
// ---------------------------------------------------------------------------

describe('createLayeredConvergenceEngine — open human implementation feedback', () => {
  // Supports the status transition the addressing path needs (findById + updateStatusAndAppendThread).
  class FullFeedbackRepo implements FeedbackRepository {
    private store = new Map<string, Feedback>();
    private seq = 0;
    readonly created: Feedback[] = [];

    seed(fb: Feedback): void {
      this.store.set(fb.id, fb);
    }
    async create(input: CreateFeedbackInput): Promise<Feedback> {
      this.seq += 1;
      const now = '2025-01-01T00:00:00.000Z';
      const fb: Feedback = {
        id: `fb_created_${this.seq}`,
        runId: input.runId,
        owner: input.owner,
        tenant: input.tenant,
        target: input.target,
        status: input.status,
        title: input.title,
        body: input.body,
        ...(input.anchor !== undefined ? { anchor: input.anchor } : {}),
        thread: input.thread,
        createdAt: now,
        updatedAt: now
      };
      this.store.set(fb.id, fb);
      this.created.push(fb);
      return fb;
    }
    async findById(id: string): Promise<Feedback | null> {
      return this.store.get(id) ?? null;
    }
    async listByRun(): Promise<readonly Feedback[]> {
      return [...this.store.values()];
    }
    async updateStatusAndAppendThread(input: FeedbackStatusTransitionPersistenceInput): Promise<Feedback> {
      const existing = this.store.get(input.feedbackId);
      if (existing === undefined) throw new Error('not found');
      const updated: Feedback = {
        ...existing,
        status: input.nextStatus,
        thread: [...existing.thread, input.threadEntry],
        updatedAt: input.updatedAt
      };
      this.store.set(input.feedbackId, updated);
      return updated;
    }
    async appendThreadEntry(): Promise<Feedback> { throw new Error('not implemented'); }
  }

  function openHumanImplementationFeedback(): Feedback {
    const now = '2025-01-01T00:00:00.000Z';
    return {
      id: 'fb_human_impl',
      runId: 'run-1',
      owner: { id: 'owner-1', kind: 'human', tenantId: 'tenant-1' },
      tenant: 'tenant-1',
      target: 'implementation',
      status: 'open',
      title: 'Revise the approach',
      body: 'Please use a different algorithm.',
      thread: [
        {
          id: 'thread_human_1',
          author: { id: 'owner-1', kind: 'human', tenantId: 'tenant-1' },
          body: 'Please use a different algorithm.',
          createdAt: now
        }
      ],
      createdAt: now,
      updatedAt: now
    };
  }

  it('delivers open human feedback as a required disposition and marks it addressed once the implementer addresses it', async () => {
    const feedback = new FullFeedbackRepo();
    feedback.seed(openHumanImplementationFeedback());

    const dispatcher = new ScriptedDispatcher([
      implResultAdvance(1, 'build', [
        { feedbackId: 'fb_human_impl', disposition: 'fixed', summary: 'Switched to the requested algorithm.' }
      ]),
      reviewerResultDispatch(1, 'build', { status: 'satisfied' })
    ]);
    const git = new StubGit();
    git.changedFileCount = 2;
    git.changedFilePaths = ['src/algorithm.ts', 'src/algorithm.spec.ts'];

    const engine = createLayeredConvergenceEngine({
      dispatcher,
      git,
      feedback,
      runSteps: new StubRunStepRepo(),
      routing: makeRouting(true),
      getPolicy: () => policyOf('build_only'),
      clock: () => '2025-01-02T00:00:00.000Z',
      idGenerator: (() => { let n = 0; return () => `gen_${++n}`; })()
    });

    const out = await engine.run({
      runId: 'run-1',
      run: fakeRun,
      tenant: 'tenant-1',
      runStep: fakeRunStep,
      stepDefinition: stepDefBoth,
      workflow: fakeWorkflow
    });

    // (a) The build round received the feedback as a required disposition.
    const round1Impl = dispatcher.calls.find((c) => c.role === 'implementer' && c.round === 1);
    const required = round1Impl?.reviewContext?.requiredDispositions ?? [];
    expect(required.map((r) => r.feedbackId)).toContain('fb_human_impl');

    // (b) The implementer addressed it: the round committed a non-empty change set.
    expect(out.workResult.directive).toBe('advance');
    const round1 = out.checkpointResult.rounds.find((r) => r.round === 1);
    expect(round1?.changedFilePaths.length ?? 0).toBeGreaterThan(0);
    expect(round1?.dispositions.some((d) => d.feedbackId === 'fb_human_impl')).toBe(true);

    // (c) The feedback is no longer open — it is addressed (the approval gate resolves it later).
    const updated = await feedback.findById('fb_human_impl');
    expect(updated?.status).toBe('addressed');

    // No open implementation feedback remains in the converged checkpoint.
    expect(out.checkpointResult.openFeedbackIds).not.toContain('fb_human_impl');
  });

  it('does not advance out of implementation.build while open human feedback is left unaddressed', async () => {
    const feedback = new FullFeedbackRepo();
    feedback.seed(openHumanImplementationFeedback());

    // Implementer makes no change set and files no disposition across all rounds.
    const dispatcher = new ScriptedDispatcher([
      implResultAdvance(1, 'build'),
      reviewerResultDispatch(1, 'build', { status: 'satisfied' }),
      implResultAdvance(2, 'build'),
      reviewerResultDispatch(2, 'build', { status: 'satisfied' })
    ]);
    const git = new StubGit();
    git.changedFileCount = 0;
    git.changedFilePaths = [];

    const engine = createLayeredConvergenceEngine({
      dispatcher,
      git,
      feedback,
      runSteps: new StubRunStepRepo(),
      routing: makeRouting(true),
      getPolicy: () => policyOf('build_only', 2)
    });

    const out = await engine.run({
      runId: 'run-1',
      run: fakeRun,
      tenant: 'tenant-1',
      runStep: fakeRunStep,
      stepDefinition: stepDefBoth,
      workflow: fakeWorkflow
    });

    // The run must not advance: a zero-change round cannot converge while feedback is open.
    expect(out.workResult.directive).not.toBe('advance');

    // The feedback is still open — never silently closed.
    const updated = await feedback.findById('fb_human_impl');
    expect(updated?.status).toBe('open');
  });

  it('resolves the reviewer feedback it authored once convergence succeeds, so it cannot block the human gate', async () => {
    const feedback = new FullFeedbackRepo();
    const reviewerBlocker: ReviewerFinding = {
      title: 'Missing null check',
      body: 'Guard against a null handle before use.',
      severity: 'blocker'
    };

    // Round 1: reviewer raises a blocker (engine persists it as open, model-authored feedback).
    // Round 2: implementer disposes it 'fixed' and the reviewer is satisfied → convergence.
    const dispatcher = new ScriptedDispatcher([
      implResultAdvance(1, 'build'),
      reviewerResultDispatch(1, 'build', { status: 'findings', findings: [reviewerBlocker] }),
      {
        role: 'implementer',
        round: 2,
        altitude: 'build',
        result: {
          workResult: { directive: 'advance', result: {} },
          dispositions: [{ feedbackId: 'fb_created_1', disposition: 'fixed' as const, summary: 'Added the null guard.' }],
          sessionId: 'impl-build-2',
          lastPosition: 'impl-pos-build-2'
        }
      },
      reviewerResultDispatch(2, 'build', { status: 'satisfied' })
    ]);

    const engine = createLayeredConvergenceEngine({
      dispatcher,
      git: new StubGit(),
      feedback,
      runSteps: new StubRunStepRepo(),
      routing: makeRouting(true),
      getPolicy: () => policyOf('build_only', 3),
      clock: () => '2025-01-02T00:00:00.000Z'
    });

    const out = await engine.run({
      runId: 'run-1',
      run: fakeRun,
      tenant: 'tenant-1',
      runStep: fakeRunStep,
      stepDefinition: stepDefBoth,
      workflow: fakeWorkflow
    });

    expect(out.workResult.directive).toBe('advance');

    // The reviewer feedback the engine created must not be left open (it would block
    // implementation.human_review). It is resolved by convergence.
    const reviewerFeedback = await feedback.findById('fb_created_1');
    expect(reviewerFeedback?.status).toBe('resolved');
  });

  function resumedReviewerFeedback(id: string, overrides: Partial<Feedback> = {}): Feedback {
    const item = openHumanImplementationFeedback();
    return {
      ...item, id, thread: [{ ...item.thread[0]!, author: { id: 'reviewer', kind: 'model', tenantId: item.tenant } }],
      ...overrides
    };
  }

  function runResumedBuild(feedback: FullFeedbackRepo, ids: string[], overrides: Partial<ConvergenceEngineInput> = {}) {
    const engine = createLayeredConvergenceEngine({
      dispatcher: new ScriptedDispatcher([
        implResultAdvance(1, 'build'),
        reviewerResultDispatch(1, 'build', { status: 'satisfied' })
      ]),
      git: new StubGit(),
      feedback,
      runSteps: new StubRunStepRepo(),
      routing: makeRouting(true),
      getPolicy: () => policyOf('build_only', 3)
    });
    return engine.run({
      runId: fakeRun.id, run: fakeRun, tenant: fakeRun.tenant, runStep: fakeRunStep,
      stepDefinition: stepDefBoth, workflow: fakeWorkflow, resumedReviewerFeedbackIds: ids, ...overrides
    });
  }

  it('settles only scoped reviewers and appends one note even if settlement is repeated', async () => {
    const feedback = new FullFeedbackRepo();
    const open = resumedReviewerFeedback('open');
    const addressed = resumedReviewerFeedback('addressed', { status: 'addressed' });
    const human = { ...openHumanImplementationFeedback(), status: 'addressed' as const };
    const deterministic = resumedReviewerFeedback('deterministic', {
      thread: [{ ...open.thread[0]!, author: { id: 'system', kind: 'system', tenantId: open.tenant } }]
    });
    const unchanged = [
      human, deterministic,
      resumedReviewerFeedback('another-run', { runId: 'other-run' }),
      resumedReviewerFeedback('another-tenant', { tenant: 'other-tenant' }),
      resumedReviewerFeedback('artifact', { target: 'artifact' }),
      resumedReviewerFeedback('resolved', { status: 'resolved' }),
      resumedReviewerFeedback('declined', { status: 'wont_fix' }),
      resumedReviewerFeedback('unrelated-reviewer')
    ];
    for (const item of [open, addressed, ...unchanged]) feedback.seed(item);
    const ids = [open.id, open.id, addressed.id, ...unchanged.slice(0, -1).map(item => item.id)];
    for (let i = 0; i < 2; i++) {
      expect((await runResumedBuild(feedback, ids)).workResult.directive).toBe('advance');
    }
    for (const item of [open, addressed]) {
      const settled = await feedback.findById(item.id);
      expect(settled?.status).toBe('resolved');
      expect(settled?.thread).toEqual([
        ...item.thread, expect.objectContaining({ author: { id: 'system', kind: 'system', tenantId: item.tenant } })
      ]);
    }
    for (const item of unchanged) expect(await feedback.findById(item.id)).toEqual(item);
  });

  it('does not settle a resumed finding after loss of dispatch ownership', async () => {
    const feedback = new FullFeedbackRepo();
    const prior = resumedReviewerFeedback('prior');
    feedback.seed(prior);
    expect(await runResumedBuild(feedback, [prior.id], { commitResult: async () => undefined })).toMatchObject({
      cancelled: true
    });
    expect(await feedback.findById(prior.id)).toEqual(prior);
  });

  it.each([true, false])('only stores revision verification and notes for the exact reviewed HEAD (%s)', async stable => {
    const prior = resumedReviewerFeedback('historical');
    const feedback = new FullFeedbackRepo();
    feedback.seed(prior);
    const readCleanHead = vi.fn().mockResolvedValueOnce('sha_1').mockResolvedValueOnce(stable ? 'sha_1' : 'changed');
    // The note even reuses the old finding's title, body, and ID: it cannot
    // override the independently verified disposition as a finding would.
    const note = { title: prior.title, body: prior.body, severity: 'info' as const };
    const runSteps = new StubRunStepRepo();
    const engine = createLayeredConvergenceEngine({
      dispatcher: new ScriptedDispatcher([
        implResultAdvance(1, 'build', [{ feedbackId: prior.id, disposition: 'fixed', summary: 'Added input validation.' }]),
        reviewerResultDispatch(1, 'build', {
          status: 'satisfied',
          findings: [{ ...note, externalId: prior.id }],
          verifiedRevisionFindings: [{ feedbackId: prior.id, verification: 'fixed', reason: 'Checked the empty input test.' }]
        })
      ]),
      git: Object.assign(new StubGit(), { readCleanHead }),
      feedback, runSteps, routing: makeRouting(true), getPolicy: () => policyOf('build_only')
    });
    const result = await engine.run({
      runId: fakeRun.id, run: fakeRun, tenant: fakeRun.tenant, runStep: fakeRunStep, workspace,
      stepDefinition: stepDefBoth, workflow: fakeWorkflow,
      revisionReviewerFindings: new Map([[prior.id, {
        feedbackId: prior.id, title: prior.title, body: prior.body, severity: 'blocker'
      }]])
    });
    if (stable) {
      expect(result.workResult.directive).toBe('advance');
      expect(result.checkpointResult.rounds[0]?.notes).toEqual([note]);
      expect(runSteps.checkpoints.at(-1)?.checkpointResult).toMatchObject({ rounds: [{ notes: [note] }] });
      expect((await feedback.findById(prior.id))?.status).toBe('resolved');
    } else {
      expect(result.workResult).toEqual({ directive: 'fail', reason: 'reviewer_feedback_settlement_failed' });
      expect(result.checkpointResult.rounds[0]?.notes).toBeUndefined();
      expect(runSteps.checkpoints).toHaveLength(1); // Round snapshot only; no settlement receipt.
      expect(runSteps.checkpoints[0]?.checkpointResult).not.toHaveProperty('revisionSettlement');
      expect(await feedback.findById(prior.id)).toEqual(prior);
    }
    expect(readCleanHead).toHaveBeenCalledTimes(2);
  });

  it.each(['wont_fix', 'addressed', 'write error'] as const)(
    'does not overwrite a competing status, or advance with an unsettled finding (%s)',
    async (scenario) => {
      const feedback = new FullFeedbackRepo();
      const prior = resumedReviewerFeedback('prior');
      feedback.seed(prior);
      const competing = { ...prior, status: scenario === 'write error' ? prior.status : scenario };
      const write = vi.spyOn(feedback, 'updateStatusAndAppendThread').mockImplementationOnce(async () => {
        if (scenario === 'write error') throw new Error('write failed');
        feedback.seed(competing);
        throw new FeedbackConcurrentModificationError(prior.id, 'open', scenario);
      });
      const result = await runResumedBuild(feedback, [prior.id]);
      expect(result.workResult).toMatchObject(scenario === 'wont_fix'
        ? { directive: 'advance' }
        : { directive: 'fail', reason: 'reviewer_feedback_settlement_failed' });
      expect(write).toHaveBeenCalledTimes(1);
      expect(await feedback.findById(prior.id)).toEqual(competing);
    }
  );
});

it.each(['continue', 'interrupt implementer', 'interrupt reviewer', 'terminal read', 'new altitude'] as const)(
  'honors build round and role boundaries: %s', async scenario => {
    const controller = new AbortController();
    const interruptedRole = scenario === 'interrupt implementer' ? 'implementer' :
      scenario === 'interrupt reviewer' ? 'reviewer' : undefined;
    const signal = scenario === 'terminal read' || scenario === 'new altitude' ? undefined : controller.signal;
    const runSteps = new StubRunStepRepo();
    const checkpoint = vi.spyOn(runSteps, 'updateCheckpoint');
    const readRun = vi.fn(async () => scenario === 'terminal read' || scenario === 'new altitude'
      ? { ...fakeRun, terminal: true, currentStep: 'canceled' } : fakeRun);
    const firstAltitude = scenario === 'new altitude' ? 'layout' : 'build';
    const findings = (round: number): ReviewerResult => ({
      status: 'findings', findings: Array.from({ length: 3 - round }, (_, index) => ({
        title: `Fix round ${round} finding ${index}`, body: `Required change ${round}.`, severity: 'blocker'
      }))
    });
    const scripts = new ScriptedDispatcher([
      implResultAdvance(1, firstAltitude),
      reviewerResultDispatch(1, firstAltitude, scenario === 'new altitude' ? { status: 'satisfied' } : findings(1)),
      implResultAdvance(2, 'build'), reviewerResultDispatch(2, 'build', findings(2)),
      implResultAdvance(3, 'build'), reviewerResultDispatch(3, 'build', { status: 'satisfied' })
    ]);
    let entered!: () => void;
    let release!: () => void;
    const launch = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const runRole = vi.fn<ReviewedRoleDispatcher['runRole']>(async input => {
      expect(input.signal).toBe(signal);
      if (input.role === interruptedRole) {
        entered();
        await gate;
        return { workResult: { directive: 'cancelled' } };
      }
      const result = await scripts.runRole(input);
      if (input.role !== 'implementer') return result;
      return { ...result, dispositions: input.reviewContext?.requiredDispositions?.map(({ feedbackId }) => ({
        feedbackId, disposition: 'fixed', summary: 'Fixed in this round.'
      })) ?? [] };
    });
    const engine = createLayeredConvergenceEngine({
      dispatcher: { runRole }, git: new StubGit(), feedback: new InMemoryFeedbackRepo(), runSteps,
      routing: makeRouting(true), getPolicy: () => policyOf(firstAltitude === 'layout' ? 'layout' : 'build_only'), readRun
    });
    const work = engine.run({
      runId: fakeRun.id, run: fakeRun, tenant: fakeRun.tenant, runStep: fakeRunStep, stepDefinition: stepDefBoth,
      workflow: fakeWorkflow, workspace, ...(signal ? { signal } : {})
    });
    if (interruptedRole) {
      await launch;
      controller.abort();
      release();
    }
    const result = await work;
    if (scenario === 'continue') {
      expect(result).toMatchObject({ workResult: { directive: 'advance' }, checkpointResult: { outcome: 'converged' } });
      expect(result.checkpointResult?.rounds).toHaveLength(3);
      expect(runRole).toHaveBeenCalledTimes(6);
      expect(checkpoint).toHaveBeenCalledTimes(3);
      expect(readRun).toHaveBeenCalledTimes(2);
    } else {
      expect(result).toEqual({ cancelled: true, workResult: { directive: 'cancelled' } });
      expect(runRole).toHaveBeenCalledTimes(interruptedRole === 'implementer' ? 1 : 2);
      expect(checkpoint).toHaveBeenCalledTimes(interruptedRole ? 0 : 1);
      if (interruptedRole) expect(readRun).not.toHaveBeenCalled();
      else expect(readRun).toHaveBeenCalledExactlyOnceWith({ runId: fakeRun.id, tenant: fakeRun.tenant });
    }
  });
