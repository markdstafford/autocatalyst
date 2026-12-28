import Fastify from 'fastify';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import fs, { appendFile, mkdtemp, mkdir, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it, vi } from 'vitest';
import { runSystemActivitySchema, type DraftReview, type ExecutionContext, type Principal, type RunnerEvent, type RunStep } from '@autocatalyst/api-contract';
import { RunnerProtocolError, writeScratchStepResultFile, type Runner } from '@autocatalyst/execution';
import { CodeHostError, DefaultControlPlaneService, DefaultOrchestrator, InMemoryRunEventBus, registerControlPlaneRoutes, renderSpecFreeze, RunDispatchQueue, applyRunDirective, createCodeHostRegistry,
  type CodeHostPort, type CodeHostCiRerun, type RequiredCheckEvidence, type PullRequestContent, createConvergenceEngine, createPinnedRunWorkflowResolver, createExecutionRunUnitOfWork, createPrActivityReader, readRepairRecovery, startRunLifecycle, type ModelRoutingResolver, type RunRoleWorkInput } from '@autocatalyst/core';
import { asInternalSqliteDatabase, DrizzleConversationIngressRepository, DrizzleDocsStore, DrizzleRepairLaneRepository, DrizzleRepairRepository, createDrizzleDomainRepositories,
  createSqliteDatabase, migrateSqliteDatabase } from '@autocatalyst/persistence';
import { createNativeVerification } from './native-verification.js';
import { createDocsGit } from './docs-git.js';
import { createPublicationGit, materializePublicationReviewSnapshot } from './publication-git.js';
import { VerificationLease } from './verification-lease.js';
import { createRunWorkspaceGitPort } from './run-workspace-git-port.js';
import { createControlPlaneStepResultContractRegistry, createDelegatingExecutionEntryPoint } from './server.js';
import { createReviewedExecutionDispatcher } from './reviewed-execution-dispatcher.js';

const exec = promisify(execFile);
const hostMergedAt = '2026-01-01T00:00:00.000Z';
async function fixture(test: (ctx: Awaited<ReturnType<typeof setup>>) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), 'publication-git-'));
  try { await test(await setup(root)); } finally { await rm(root, { recursive: true, force: true }); }
}
async function git(cwd: string, ...args: string[]) {
  return (await exec('git', args, { cwd, env: { ...process.env, GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com' } })).stdout.trim();
}
async function setup(root: string) {
  const remote = join(root, 'remote.git');
  const target = join(root, 'target');
  const workspaceRoot = join(root, 'workspaces');
  const work = join(workspaceRoot, 'repo');
  await mkdir(workspaceRoot);
  await git(root, 'init', '--bare', '-b', 'main', remote);
  await git(root, 'clone', remote, target);
  await writeFile(join(target, 'shared.txt'), 'base');
  await git(target, 'add', '.');
  await git(target, 'commit', '-m', 'base');
  await git(target, 'push', 'origin', 'main');
  await git(root, 'clone', remote, work);
  const branch = 'feature/run';
  await git(work, 'switch', '-c', branch);
  await git(work, 'config', 'user.name', 'Host');
  await git(work, 'config', 'user.email', 'host@example.com');
  const input = { workspaceRepoRoot: work, branch, remote, repository: 'test/repo', base: 'main', token: 'test' };
  const commit = async (cwd: string, path: string, body: string) => {
    await writeFile(join(cwd, path), body);
    await git(cwd, 'add', '--', path);
    await git(cwd, 'commit', '-m', path);
    return git(cwd, 'rev-parse', 'HEAD');
  };
  return { gitPort: createPublicationGit(workspaceRoot), input, root, remote, target, work, commit };
}


describe('integration fetch outage custody', () => {
  it.each(['recover', 'deadline', 'preflight', 'unknown', 'missing', 'refused', 'cancel', 'source changed'] as const)(
    'handles %s inside the integration occurrence', { timeout: 30_000 }, async scenario => fixture(async f => {
      const db = createSqliteDatabase({ path: join(f.root, 'outage.sqlite') });
      const launch = VerificationLease.prototype.launch;
      const fetchStarts: number[] = [];
      const delays: number[] = [];
      const secret = 'PRIVATE-SENTINEL-OUTAGE';
      let now = 0;
      const spy = vi.spyOn(VerificationLease.prototype, 'launch').mockImplementation(function (
        this: VerificationLease, file, args, options
      ) {
        if (!args.includes('fetch')) return launch.call(this, file, args, options);
        expect(options.env?.['LC_ALL']).toBe('C');
        fetchStarts.push(now);
        if (scenario === 'recover' && fetchStarts.length === 2) return launch.call(this, file, args, options);
        const stderr = scenario === 'missing' ? "fatal: couldn't find remote ref refs/heads/main" :
          scenario === 'refused' ? 'fatal: the requested URL returned error: 403' :
          scenario === 'unknown' ? 'fatal: unexpected failure' : 'fatal: Could not resolve host:';
        // Use the actual lease and a real process; only the fetch's wire outcome is scripted.
        return launch.call(this, '/bin/sh', ['-c', 'printf "%s\\n" "$1" >&2; exit 128', 'fixture', stderr + ' ' + secret], options);
      });
      try {
        await migrateSqliteDatabase(db);
        const repos = createDrizzleDomainRepositories(db);
        const owner = { kind: 'human' as const, tenantId: 'outage', id: 'human' };
        const project = await repos.projects.create({ owner, tenant: owner.tenantId, displayName: 'Outage fixture',
          repoUrl: `file://${f.remote}`, hostRepository: { provider: 'github', owner: 'test', name: 'repo' },
          workspaceRootOverride: null, issueTrackerSetting: null, codeHostSetting: null, credentialRefs: [] });
        const conversation = await repos.conversations.create({ owner, tenant: owner.tenantId, projectId: project.id,
          identity: 'outage', activeTopicId: null });
        const topic = await repos.topics.create({ owner, tenant: owner.tenantId, conversationId: conversation.id, title: 'Outage fixture', kind: 'main' });
        let state = await startRunLifecycle({ runs: repos.runs,
          run: { owner, tenant: owner.tenantId, topicId: topic.id, workKind: 'chore' } });
        const scope = { runId: state.run.id, tenant: owner.tenantId };
        while (state.run.currentStep !== 'implementation.integrate') {
          state = await applyRunDirective({ runs: repos.runs, runId: scope.runId, directive: 'advance' });
        }
        await repos.runWorkspaceMetadata.upsert({ ...scope, workspaceHandle: f.input.branch, workspaceRepoRoot: f.work,
          createdAt: new Date().toISOString() });
        const source = await f.commit(f.work, 'source.txt', 'source');
        await f.commit(f.target, 'target.txt', 'target');
        await git(f.target, 'push', 'origin', 'main');
        const warn = vi.fn();
        const host = new DefaultOrchestrator({
          runs: repos.runs, runSteps: repos.runSteps, runWorkspaceMetadata: repos.runWorkspaceMetadata,
          conversationIngress: new DrizzleConversationIngressRepository(db), events: new InMemoryRunEventBus(),
          dispatchQueue: new RunDispatchQueue({ maxConcurrent: 1 }), autoDispatch: { enabled: false }, logger: { warn },
          integrationRetryTiming: { now: () => now, sleep: async (ms, signal): Promise<void> => {
            delays.push(ms);
            expect((await repos.runs.findById(scope.runId))?.currentStep).toBe('implementation.integrate');
            expect(await git(f.work, 'for-each-ref', 'refs/autocatalyst/integration/')).toBe('');
            expect(await f.gitPort.workspaceHeld?.(f.input)).toBe(false);
            if (scenario === 'cancel') await host.cancelRun({ ...scope, principal: owner });
            if (scenario === 'source changed') await f.commit(f.work, 'changed.txt', 'new head');
            now += ms;
            signal.throwIfAborted();
          } },
          pullRequestOpenDependencies: {
            projects: repos.projects, conversations: repos.conversations, topics: repos.topics, pullRequests: repos.pullRequests,
            codeHosts: createCodeHostRegistry([]), resolveCredential: async () => ({ token: 'fixture' }),
            publicationRemoteOverride: f.remote, runWorkspaceGit: createRunWorkspaceGitPort({ workspacesRoot: join(f.work, '..') }),
            publicationGit: { ...f.gitPort, integrate: async (...args) => {
              if (scenario === 'preflight' && fetchStarts.length === 1) now = 900_000;
              return f.gitPort.integrate(...args);
            } }
          }
        });
        const settled = await host.dispatch(scope);
        const row = await repos.runSteps.findById(state.runStep.id);
        expect(fetchStarts.every(ms => ms < 900_000)).toBe(true);
        expect(await f.gitPort.workspaceHeld?.(f.input)).toBe(false);
        expect(await git(f.work, 'for-each-ref', 'refs/autocatalyst/integration/')).toBe('');
        expect(row?.checkpointResult).not.toHaveProperty('repairHandoff');
        expect(JSON.stringify(warn.mock.calls)).not.toContain(secret);
        if (scenario === 'recover') {
          expect(settled.run.currentStep).toBe('implementation.verify');
          expect(fetchStarts).toEqual([0, 5_000]);
          expect(await git(f.work, 'rev-parse', 'HEAD^1')).toBe(source);
        } else if (scenario === 'cancel') {
          expect(settled.run.currentStep).toBe('canceled');
          expect(fetchStarts).toEqual([0]);
        } else {
          expect(settled.run.currentStep).toBe('failed');
          expect(row?.checkpointResult).toMatchObject({ activity: {
            reason: scenario === 'source changed' ? 'verification_workspace_unavailable' : 'verification_target_unavailable'
          } });
          if (scenario === 'deadline') {
            expect(now).toBe(900_000);
            expect(delays.slice(0, 7)).toEqual([5_000, 10_000, 20_000, 40_000, 80_000, 120_000, 120_000]);
            expect(fetchStarts.length).toBeGreaterThan(7);
          } else if (scenario === 'unknown') expect(fetchStarts).toEqual([0, 5_000, 15_000]);
          else expect(fetchStarts).toEqual([0]);
        }
        expect(warn).toHaveBeenCalledWith('Integration target fetch failed.', expect.objectContaining({ tries: 1, exitCode: 128,
          cause: scenario === 'missing' ? 'target_missing' : scenario === 'refused' ? 'access_refused' :
            scenario === 'unknown' ? 'fetch_unknown' : 'dns_unavailable' }));
      } finally { spy.mockRestore(); db.close(); }
    }));
});

const firstRerunFailure = { kind: 'check_run', id: 'first', name: 'Tests', conclusion: 'failure' } as const;
const rerunTranscript = { status: 'available', checkId: firstRerunFailure.id, jobId: '42', workflowRunId: '123',
  runAttempt: 1, source: 'failure_block', text: 'First attempt: assertion failed', truncated: false } as const;
const ciWindowMs = 30 * 60_000;

function rerunFixture(outcome: 'pass' | 'repeat' | 'refusal' | 'timeout' | 'missed' | 'refusal race' | 'already rerun') {
  let workflowId = 123;
  let attempt = 1;
  let completed = false;
  let selectedPending = false;
  let readable = true;
  let requests = 0;
  let inspections = 0;
  let afterRequest: (() => Promise<void>) | undefined;
  let beforeInspection: (() => Promise<void>) | undefined;
  const advancesToPass = outcome === 'pass' || outcome === 'refusal race';
  const capability = (): CodeHostCiRerun => {
    const observedAttempt = attempt;
    return {
      inspect: async () => {
        inspections++;
        const snapshot = { id: String(workflowId), attempt, completed, readable };
        const hold = beforeInspection;
        beforeInspection = undefined;
        await hold?.();
        if (!snapshot.readable) return { status: 'unavailable' };
        if (outcome === 'already rerun' && snapshot.attempt > 1) return { status: 'unsupported', reason: 'already_rerun' };
        const successor = snapshot.attempt === 1 ? 'unrefreshed' : !snapshot.completed ? 'not_reported' : advancesToPass ? 'success' : 'failure';
        return {
          status: 'verified', execution: { id: snapshot.id, attempt: snapshot.attempt }, baseline: 1, completed: snapshot.completed,
          checks: [{ original: firstRerunFailure, successor,
            ...(successor === 'success' || successor === 'failure' ? { successorId: 'second' } : {}) }],
          collectOriginalDiagnostics: async () => [{ ...rerunTranscript, workflowRunId: snapshot.id }]
        };
      },
      request: async ({ stillAuthorized }) => {
        if (attempt > observedAttempt) return { status: 'stale', advanced: { id: String(workflowId), attempt } };
        if (outcome === 'missed' || !await stillAuthorized()) return { status: 'stale' };
        requests++;
        await afterRequest?.();
        if (outcome === 'refusal race') { attempt++; completed = false; }
        return outcome === 'refusal' || outcome === 'refusal race'
          ? { status: 'refused', reason: 'rate_limited' } : { status: 'accepted' };
      }
    };
  };
  return {
    capability, requests: () => requests, inspections: () => inspections,
    afterRequest: (hold: () => Promise<void>) => { afterRequest = hold; },
    beforeInspection: (hold: () => Promise<void>) => { beforeInspection = hold; },
    setReadable: (value: boolean) => { readable = value; },
    setSelectedPending: (value: boolean) => { selectedPending = value; },
    settle: () => { completed = true; },
    advance: (finished = outcome !== 'timeout') => {
      if (outcome !== 'refusal' && outcome !== 'missed') { attempt++; completed = finished; }
    },
    newWorkflow: () => { workflowId++; attempt = 1; completed = true; },
    failures: () => attempt === 1 ? [firstRerunFailure] : advancesToPass || !completed ? []
      : [{ ...firstRerunFailure, id: 'second' }],
    pending: () => selectedPending || attempt > 1 && !completed
  };
}

function repairAccounting(database: ReturnType<typeof createSqliteDatabase>) {
  const sql = asInternalSqliteDatabase(database).client;
  return {
    decisions: sql.prepare('SELECT decision, ci_lifetime_ordinal FROM repair_pr_observations ORDER BY rowid').all(),
    lanes: sql.prepare('SELECT count(*) FROM repair_lanes').pluck().get(),
    attempts: sql.prepare('SELECT count(*) FROM repair_attempts').pluck().get()
  };
}

const noRepairSpend = { decisions: [], lanes: 0, attempts: 0 };
const repairQueued = { decision: 'repair_queued', ci_lifetime_ordinal: 1 };
const repairExhausted = { decision: 'repair_budget_exhausted', ci_lifetime_ordinal: null };
const repairDisabled = { decision: 'repair_disabled', ci_lifetime_ordinal: null };

function spendCiSlot(database: ReturnType<typeof createSqliteDatabase>, prId: string, stepId: string, clock: () => string) {
  asInternalSqliteDatabase(database).client.prepare(`INSERT INTO pr_ci_repair_heads
    (pull_request_id,head_sha,base_ref,gate_step_id,ordinal,repair_step_id,outcome_step_id,limit_at_decision,
    admitted_count,state,failure_details_json,created_at,updated_at) VALUES (?,?,?, ?,1,?,?,1,0,'superseded','[]',?,?)`)
    .run(prId,'a'.repeat(40),'main',stepId,stepId,stepId,clock(),clock());
}

describe('early draft publication', () => {
  it.each(['repair and promote', 'docs and promote', 'create refused then resumed', 'create uncertain', 'cancel during create', 'external close', 'external merge', 'bounded target refresh', 'off',
    'recovery draft decision close', 'recovery draft pending merge',
    'rerun pass', 'rerun repeat', 'rerun refusal', 'rerun timeout', 'rerun timeout unverified before edit',
    'rerun pass with budget', 'rerun repeat with budget', 'rerun refusal with budget', 'rerun workflow unfinished', 'rerun disabled then decided',
    'rerun same-head promotion'] as const)(
    '%s on one guarded run branch', async variant => fixture(async f => {
    const path = join(f.root, 'draft.sqlite');
    let database = createSqliteDatabase({ path });
    try {
      await migrateSqliteDatabase(database);
      let repos = createDrizzleDomainRepositories(database);
      let lanes = new DrizzleRepairLaneRepository(database);
      const owner = { kind: 'human' as const, tenantId: 'draft-tenant', id: 'maintainer' };
      const ciRerun = variant.startsWith('rerun ') ? rerunFixture(variant.startsWith('rerun pass') || variant === 'rerun same-head promotion' ? 'pass'
        : variant.startsWith('rerun refusal') ? 'refusal' : variant.startsWith('rerun timeout') ? 'timeout' : 'repeat') : undefined;
      const docsFlow = variant === 'docs and promote' || variant === 'rerun same-head promotion';
      const externalTerminal = variant === 'external close' || variant === 'external merge';
      let ciLimit = variant === 'rerun disabled then decided' ? 0 : 1;
      const recoveryDraft = variant.startsWith('recovery draft ');
      const draftRepairEdit = vi.fn();
      const policy = { requiredCheckNames: variant === 'repair and promote' ? ['Tests', 'Lint'] : ['Tests'] };
      const project = await repos.projects.create({
        owner, tenant: owner.tenantId, displayName: 'Draft fixture', repoUrl: `file://${f.remote}`,
        hostRepository: { provider: 'github', owner: 'test', name: 'repo' }, workspaceRootOverride: null,
        issueTrackerSetting: null, codeHostSetting: { provider: 'github', credentialRef: { id: 'test', purpose: 'code_host' } },
        credentialRefs: [], ...(variant !== 'off' ? { earlyDraftPullRequest: policy } : {})
      });
      const conversation = await repos.conversations.create({ projectId: project.id, owner, tenant: owner.tenantId,
        identity: 'draft', activeTopicId: null });
      const topic = await repos.topics.create({ conversationId: conversation.id, owner, tenant: owner.tenantId, title: 'Draft fixture', kind: 'main' });
      let time = Date.now();
      const clock = () => new Date(time).toISOString();
      const { branch } = f.input;
      const provisionedBase = (await f.gitPort.readTarget(f.input))!;
      if (docsFlow) await mkdir(join(f.work, '..', 'scratch'));
      let providerDraft = true;
      let providerState: 'open' | 'closed' | 'merged' = 'open';
      let waitCreate: Promise<void> | undefined;
      let createStarted: (() => void) | undefined;
      let reportedHead: string | undefined;
      let providerContent: PullRequestContent | undefined;
      let created = false;
      let createCalls = 0;
      let readyCalls = 0;
      let pushes = 0;
      let namedResult: 'missing' | 'failure' | 'success' = 'missing';
      let optionalPending = false;
      let diagnosticReads = 0;
      let holdObservation: Promise<void> | undefined;
      let readStarted: (() => void) | undefined;
      const facts = async () => ({
        provider: 'github', number: 42, url: 'https://github.com/test/repo/pull/42', state: providerState,
        ...(providerState === 'merged' ? { mergedAt: hostMergedAt } : {}),
        branch, baseBranch: 'main', headRepository: 'test/repo', headSha: reportedHead ?? (await f.gitPort.readSource(f.input))!, draft: providerDraft,
        ...(providerContent ? { content: providerContent } : {})
      });
      const port: CodeHostPort = {
        create: async input => {
          expect(input.draft).toBe(true);
          expect(input.branchAlreadyPushed).toBe(true);
          createCalls++;
          if (variant === 'create refused then resumed' && createCalls === 1) throw new CodeHostError('draft_create_not_supported', 'Unavailable.');
          if (variant === 'create uncertain') throw new CodeHostError('provider_unavailable', 'Timed out.');
          expect(created).toBe(false);
          created = true;
          if (waitCreate) { createStarted?.(); await waitCreate; }
          // Move the target before this step returns: automatic dispatch can start integration
          // as soon as it does, and a later push could send the run back to integrate again.
          await f.commit(f.target, 'target.txt', 'target change before integration');
          await git(f.target, 'push', 'origin', 'main');
          return facts();
        },
        findByBranch: async () => created ? facts() : null,
        read: facts,
        observeCi: async ({ draftCheckNames, checkNames }) => {
          const barrier = holdObservation;
          holdObservation = undefined;
          const result = namedResult;
          const snapshot = await facts();
          if (barrier) { readStarted?.(); await barrier; }
          return { facts: snapshot, ...(draftCheckNames ? { draftChecks: draftCheckNames.map(name => {
            const value = name === 'Lint' && result !== 'success' ? 'missing' : result;
            return { name, state: value === 'failure' ? 'non_success' : value, outcomes: value === 'missing' ? [] : [value] };
          }) } : {}),
            repairPending: draftCheckNames ? result !== 'success' &&
              (optionalPending || checkNames?.includes('Lint') === true) : optionalPending,
            failures: result === 'failure' && (!checkNames || checkNames.includes('Tests'))
              ? [{ kind: 'check_run', id: snapshot.draft ? 'check-1' : 'published-check', name: 'Tests', conclusion: 'failure' }] : [],
            collectJobDiagnostics: async () => { diagnosticReads++; return []; },
            ...(ciRerun ? { failures: result === 'failure' ? ciRerun.failures().filter(check => !checkNames || checkNames.includes(check.name)) : [],
              repairPending: ciRerun.pending(), rerun: ciRerun.capability() } : {}) };
        },
        update: async ({ content }) => { expect(providerDraft).toBe(true); providerContent = content; },
        ready: async () => {
          readyCalls++;
          providerDraft = false;
          // The ready write applied but its response was lost.
          throw new CodeHostError('provider_unavailable', 'Timed out.');
        },
        merge: async () => { throw new Error('No merge authorized'); }
      };
      const hosts = createCodeHostRegistry([{ provider: 'github', create: () => port }]);
      const runGit = createRunWorkspaceGitPort({ workspacesRoot: join(f.work, '..') });
      const orchestrator = () => {
        const engine = createConvergenceEngine({
          git: runGit, feedback: repos.feedback, runSteps: repos.runSteps,
          routing: { resolveDistinctAgentRoutes: async () => ({
            resolutionsByRole: { implementer: { profileId: 'impl' }, reviewer: { profileId: 'review' } }
          }) } as ModelRoutingResolver,
          dispatcher: { runRole: async input => {
            if (input.role === 'reviewer') return { workResult: { directive: 'advance' }, reviewerResult: { status: 'satisfied', findings: [] } };
            draftRepairEdit();
            if (!recoveryDraft) await writeFile(join(f.work, 'repair.txt'), 'fix for the draft CI failure');
            return { workResult: { directive: 'advance' }, dispositions: [] };
          } }
        });
        return new DefaultOrchestrator({
          runs: repos.runs, conversationIngress: new DrizzleConversationIngressRepository(database),
          ...(externalTerminal ? { autoDispatch: { enabled: false } } : {}),
          ...(docsFlow ? {
            workflowResolver: createPinnedRunWorkflowResolver(repos.runs, true),
            checkDocsReadiness: async () => null,
            docs: { store: new DrizzleDocsStore(database), git: createDocsGit(async () => join(f.work, '..')),
              workspace: async () => ({ root: f.work, branch, provisionedBase }) }
          } : {}),
          runSteps: repos.runSteps, runWorkspaceMetadata: repos.runWorkspaceMetadata,
          events: new InMemoryRunEventBus(), dispatchQueue: new RunDispatchQueue({ maxConcurrent: 1 }), clock,
          resolveWorkspaceContext: async () => ({ workspaceRepoRoot: f.work, workspaceHandle: branch }),
          verification: { prepare: async () => undefined, executor: {
            platform: 'darwin', readLog: async () => null, execute: async () => ({ outcome: 'passed', phases: [] })
          } },
          convergenceEngine: { run: async () => {
            const sha = await f.commit(f.work, 'candidate.txt', 'initial implementation');
            return { workResult: { directive: 'advance' }, checkpointResult: {
              kind: 'convergence_review', step: 'implementation.build', maxRounds: 1, routing: { distinct: true },
              rounds: [{ round: 1, implementerCommitSha: sha, changedFileCount: 1, changedFilePaths: ['candidate.txt'],
                findings: [], dispositions: [], outcome: 'converged', altitude: 'build' }],
              outcome: 'converged', openFeedbackIds: [], lastPositions: {}
            } };
          } },
          feedbackLifecycleDependencies: { feedback: repos.feedback, ids: () => 'draft-feedback', clock },
          testingGuides: repos.testingGuides,
          unitOfWork: { run: async input => ({ directive: 'advance', result: input.run.currentStep === 'implementation.testing_guide'
            ? { instructions: 'Check the candidate', items: [{ text: 'Verify the fixture' }] }
            : input.run.currentStep === 'docs.update' ? { agentEdits: [], humanEdits: [], dispositions: [] }
            : { directive: 'advance', findings: [] } }) },
          pullRequestOpenDependencies: {
            projects: repos.projects, conversations: repos.conversations, topics: repos.topics, pullRequests: repos.pullRequests,
            codeHosts: hosts, resolveCredential: async () => ({ token: 'fixture' }), runWorkspaceGit: runGit,
            publicationRemoteOverride: f.remote,
            publicationGit: { ...f.gitPort, async pushCandidate(...args) { pushes++; return f.gitPort.pushCandidate(...args); } },
            repairLane: { store: lanes, cap: 1, ciLimit, engine }
          }
        });
      };
      let host = orchestrator();
      const started = await host.createRun({ owner, tenant: owner.tenantId, workKind: 'chore', topicId: topic.id });
      const scope = { runId: started.run.id, tenant: owner.tenantId };
      await repos.runWorkspaceMetadata.upsert({ ...scope, workspaceHandle: branch, workspaceRepoRoot: f.work, createdAt: clock() });
      const dispatch = async (next: string) => {
        const result = await host.dispatch(scope);
        expect(result.run, JSON.stringify(result.run)).toHaveProperty('currentStep', next);
        return result;
      };
      const gate = () => repos.runs.findLatestOpenRunStep({ runId: scope.runId, step: 'implementation.human_review' });
      const review = async () => ((await gate())?.checkpointResult as { draftReview?: DraftReview } | null)?.draftReview;
      const approve = async (candidateSha: string) => host.replyToRun({ ...scope, principal: owner, request: {
        kind: 'approve', implementationReviewStepId: (await gate())!.id, candidateSha
      } });
      const restart = () => {
        database.close();
        database = createSqliteDatabase({ path });
        repos = createDrizzleDomainRepositories(database);
        lanes = new DrizzleRepairLaneRepository(database);
        host = orchestrator();
      };

      await dispatch('implementation.plan');
      await dispatch('implementation.integrate_before_build');
      await dispatch('implementation.build');
      await dispatch(variant === 'off' ? 'implementation.integrate' : 'implementation.draft_open');
      const a = (await f.gitPort.readCandidate(f.input))!;
      if (variant === 'off') {
        await repos.projects.update(owner.tenantId, project.id, { earlyDraftPullRequest: policy });
        await dispatch('implementation.verify');
        await dispatch('implementation.testing_guide');
        await dispatch('implementation.human_review');
        expect(await review()).toBeUndefined();
        expect([createCalls, pushes]).toEqual([0, 0]);
        return;
      }
      if (variant === 'cancel during create') {
        const started = new Promise<void>(resolve => { createStarted = resolve; });
        let release!: () => void;
        waitCreate = new Promise<void>(resolve => { release = resolve; });
        const dispatching = host.dispatch(scope);
        await started;
        await host.cancelRun({ ...scope, principal: owner });
        release();
        await dispatching.catch(() => undefined);
        expect((await repos.runs.findById(scope.runId))?.currentStep).toBe('canceled');
        expect(await gate()).toBeNull();
        expect(await f.gitPort.readSource(f.input)).toBe(a);
        expect([created, createCalls, readyCalls]).toEqual([true, 1, 0]);
        return;
      }
      if (variant === 'create refused then resumed' || variant === 'create uncertain') {
        const failed = await dispatch('failed');
        expect(failed.run.failureReason).toBe(variant === 'create uncertain' ? 'draft_create_unconfirmed' : 'draft_create_not_supported');
        expect(await repos.pullRequests.findByRun(scope.runId)).toBeNull();
        expect(await f.gitPort.readSource(f.input)).toBe(a);
        expect(await gate()).toBeNull();
        restart();
        await host.reopenFailedRun({ runId: scope.runId, reDispatchStep: 'implementation.draft_open',
          runStep: { step: 'implementation.draft_open', phase: 'implementation', role: 'none', startedAt: clock(), endedAt: null, durationMs: null } }, scope.tenant);
        if (variant === 'create uncertain') {
          await dispatch('failed');
          expect([createCalls, pushes]).toEqual([1, 1]);
          return;
        }
        await dispatch('implementation.integrate');
        expect([createCalls, pushes]).toEqual([2, 1]);
        return;
      }
      await dispatch('implementation.integrate');
      const draft = (await repos.pullRequests.findByRun(scope.runId))!;
      const marker = () => repos.pullRequests.readPublishedHead({ ...scope, pullRequestId: draft.id });
      expect(draft).toMatchObject({ publicationStage: 'draft', draft: { headSha: a } });
      expect(await marker()).toBeNull();
      if (externalTerminal) {
        const source = await repos.runs.findLatestOpenRunStep({ runId: scope.runId, step: 'implementation.integrate' });
        expect(source).not.toBeNull();
        providerState = variant === 'external close' ? 'closed' : 'merged';
        expect(await host.detectMerges(scope.tenant)).toMatchObject({ [providerState]: 1, failed: 0 });
        const saved = await repos.pullRequests.findByRun(scope.runId);
        expect(saved).toMatchObject({ id: draft.id, state: providerState, publicationStage: 'draft' });
        if (providerState === 'closed') {
          expect(await repos.runs.findById(scope.runId)).toMatchObject({ currentStep: 'implementation.integrate', terminal: false });
          expect(await repos.runs.findLatestOpenRunStep({ runId: scope.runId, step: 'implementation.integrate' })).toEqual(source);
          time += 1000;
          expect(await host.refreshRunPullRequest(scope)).toMatchObject({ kind: 'refreshed', pullRequest: saved });
        } else {
          expect(await repos.runs.findById(scope.runId)).toMatchObject({ currentStep: 'done', terminal: true });
          expect(await repos.runs.findLatestOpenRunStep({ runId: scope.runId, step: 'done' })).toMatchObject({
            checkpointResult: { kind: 'pull_request_merged', mergedAt: hostMergedAt, sourceStep: source!.step }
          });
        }
        expect([pushes, readyCalls]).toEqual([1, 0]);
        expect(await marker()).toBeNull();
        return;
      }
      // Automatic dispatch owns these steps; dispatching them here as well would race it.
      await vi.waitFor(async () => expect(await gate()).not.toBeNull(), { timeout: 10_000 });
      expect((await repos.runSteps.listByRun(scope.runId)).sort((x, y) => x.occurrence.index - y.occurrence.index)
        .map(step => step.step).slice(-4)).toEqual([
        'implementation.integrate', 'implementation.verify', 'implementation.testing_guide', 'implementation.human_review'
      ]);
      const b = (await review())!.candidateSha;
      expect(b).not.toBe(a);
      expect((await review())?.ci).toBeUndefined();
      await expect(approve(a)).rejects.toMatchObject({ details: { code: 'draft_review_changed' } });
      await expect(approve(b)).rejects.toMatchObject({ details: { code: 'draft_review_changed' } });

      if (recoveryDraft) {
        namedResult = 'failure';
        await host.detectMerges(scope.tenant, true);
        let pause: RunStep | null = null;
        await vi.waitFor(async () => {
          pause = await repos.runs.findLatestOpenRunStep({ runId: scope.runId, step: 'implementation.awaiting_input' });
          expect(readRepairRecovery(pause)).toMatchObject({ phase: 'decision', reason: 'repair_no_change',
            pr: { id: draft.id, draft: true, headSha: b } });
        }, { timeout: 10000 });
        const reply = { ...scope, principal: owner, request: { kind: 'verify_current_branch' as const, pauseStepId: pause!.id } };
        if (variant === 'recovery draft pending merge') {
          const accepted = await host.replyToRun(reply);
          expect(readRepairRecovery(accepted.runStep)).toMatchObject({ phase: 'ci_check_pending', candidateSha: b });
          providerState = 'merged';
        } else providerState = 'closed';
        await host.stopDispatching();
        ciLimit = 0;
        restart();
        const activeBeforeRefresh = await lanes.active(scope.runId);
        const outcome = await host.refreshRunPullRequest(scope);
        expect(outcome).toMatchObject({ kind: 'refreshed', pullRequest: { id: draft.id, state: providerState, publicationStage: 'draft' } });
        if (providerState === 'merged') {
          expect(outcome).toMatchObject({ run: { currentStep: 'done', terminal: true } });
          expect(await repos.runs.findLatestOpenRunStep({ runId: scope.runId, step: 'done' })).toMatchObject({
            checkpointResult: { kind: 'pull_request_merged', mergedAt: hostMergedAt, sourceStep: 'implementation.awaiting_input' }
          });
          expect(await lanes.active(scope.runId)).toBeNull();
          await expect(host.replyToRun(reply)).rejects.toMatchObject({ details: { code: 'stale_pause' } });
        } else {
          expect(outcome).toMatchObject({ run: { currentStep: 'implementation.awaiting_input', terminal: false } });
          expect(await gate()).toBeNull();
          expect(await repos.runs.findLatestOpenRunStep({ runId: scope.runId, step: 'implementation.awaiting_input' })).toEqual(pause);
          expect(await lanes.active(scope.runId)).toEqual(activeBeforeRefresh);
          await expect(host.replyToRun(reply)).rejects.toMatchObject({ details: { code: 'pull_request_not_open' } });
        }
        expect(await marker()).toBeNull();
        expect(await f.gitPort.readSource(f.input)).toBe(b);
        expect([draftRepairEdit.mock.calls.length, readyCalls]).toEqual([1, 0]);
        expect(repairAccounting(database)).toEqual({ decisions: [repairQueued], lanes: 1, attempts: 1 });
        return;
      }

      if (ciRerun) {
        const origin = (await gate())!;
        const timedOut = variant.startsWith('rerun timeout');
        const passes = variant.startsWith('rerun pass') || variant === 'rerun same-head promotion';
        const repeated = variant.startsWith('rerun repeat');
        const exhausted = variant === 'rerun pass' || variant === 'rerun repeat' || variant === 'rerun refusal' ||
          variant === 'rerun workflow unfinished';
        const queued = timedOut || variant === 'rerun refusal with budget' || variant === 'rerun repeat with budget';
        const poll = () => host.detectMerges(scope.tenant, true);
        const readActivity = async () => {
          const read = createPrActivityReader({ repairs: new DrizzleRepairRepository(database),
            laneActivity: lanes.activity.bind(lanes), pullRequests: repos.pullRequests, coverage: async () => 'ticker_disabled' });
          return (await read((await repos.runs.findById(scope.runId))!, await repos.runSteps.listByRun(scope.runId)))
            .flatMap(step => step.systemActivity ?? []);
        };
        if (exhausted) spendCiSlot(database, draft.id, origin.id, clock);
        namedResult = 'failure';
        await host.refreshRunPullRequest(scope);
        expect(ciRerun.requests()).toBe(0);
        if (variant === 'rerun disabled then decided') {
          ciRerun.settle();
          await poll();
          expect(repairAccounting(database)).toEqual({ ...noRepairSpend, decisions: [repairDisabled] });
          expect((await review())?.ci?.repair).toBe('disabled');
          ciLimit = 1;
          restart();
          await poll();
          expect(ciRerun.requests()).toBe(0);
          expect(ciRerun.inspections()).toBe(0);
          expect(repairAccounting(database)).toEqual({ ...noRepairSpend, decisions: [repairDisabled] });
          expect((await review())?.ci?.repair).toBe('already_attempted');
          return;
        }
        const anchor = time;
        const workflowWait = { kind: 'repair_ci_rerun', headSha: b, state: 'waiting_for_workflow',
          deadlineAt: new Date(anchor + ciWindowMs).toISOString() };
        await poll();
        expect(ciRerun.requests()).toBe(0);
        expect(repairAccounting(database)).toEqual(noRepairSpend);
        expect(await readActivity()).toContainEqual(expect.objectContaining(workflowWait));
        if (variant === 'rerun workflow unfinished') {
          restart();
          time = anchor + ciWindowMs - 1;
          await poll();
          expect(await readActivity()).toContainEqual(expect.objectContaining(workflowWait));
          expect(repairAccounting(database)).toEqual(noRepairSpend);
          time++;
          await poll();
          await poll();
          expect(ciRerun.requests()).toBe(0);
          expect(repairAccounting(database)).toEqual({ ...noRepairSpend, decisions: [repairExhausted] });
          expect(await readActivity()).toContainEqual(expect.objectContaining({
            kind: 'repair_ci_rerun', headSha: b, state: 'bypassed', reason: 'workflow_unfinished'
          }));
          expect(await readActivity()).not.toContainEqual(expect.objectContaining(workflowWait));
          return;
        }
        ciRerun.settle();
        if (variant === 'rerun pass') {
          let entered!: () => void;
          let release!: () => void;
          const sent = new Promise<void>(resolve => { entered = resolve; });
          const response = new Promise<void>(resolve => { release = resolve; });
          ciRerun.afterRequest(async () => { entered(); await response; });
          const request = host.detectMerges(scope.tenant, true);
          await sent;
          try {
            await poll();
            expect(ciRerun.requests()).toBe(1);
            expect(repairAccounting(database)).toEqual(noRepairSpend);
          } finally { release(); }
          await request;
        } else await poll();
        expect(ciRerun.requests()).toBe(1);
        expect(repairAccounting(database)).toEqual(noRepairSpend);
        restart();
        ciRerun.advance();
        if (passes) namedResult = 'success';
        if (timedOut) {
          namedResult = 'missing';
          time += ciWindowMs;
        }
        // Freeze the queued lane for accounting assertions. The timeout cases
        // then restart with the real claim implementation and dispatch the edit.
        if (queued) vi.spyOn(lanes, 'claim').mockResolvedValue(null);
        await poll();
        expect(ciRerun.requests()).toBe(1);
        expect(repairAccounting(database)).toEqual(passes ? noRepairSpend : queued
          ? { decisions: [repairQueued], lanes: 1, attempts: 1 }
          : { ...noRepairSpend, decisions: [repairExhausted] });
        const activity = await readActivity();
        expect(activity.filter(entry => entry.kind === 'repair_ci_rerun')).toEqual([expect.objectContaining({
          headSha: b, state: passes ? 'passed' : repeated ? 'failed_again' : timedOut ? 'timed_out' : 'bypassed',
          firstFailures: [expect.objectContaining({ id: 'first', output: expect.objectContaining({ text: rerunTranscript.text }) })]
        })]);
        if (variant === 'rerun refusal with budget') {
          expect((await lanes.active(scope.runId))?.evidence.cause).toMatchObject({ kind: 'ci_failure', checks: [firstRerunFailure] });
          expect(activity).toContainEqual(expect.objectContaining({ kind: 'repair_ci_rerun', state: 'bypassed', reason: 'rate_limited' }));
          expect(activity).toContainEqual(expect.objectContaining({ kind: 'repair_trigger', code: 'repair_queued' }));
          expect(activity.find(entry => entry.kind === 'repair_trigger' && entry.code === 'repair_queued')).not.toHaveProperty('ciRerunTimeout');
          await host.stopDispatching();
        }
        if (variant === 'rerun repeat with budget') {
          expect((await lanes.active(scope.runId))?.evidence.cause).toMatchObject({
            kind: 'ci_failure', checks: [{ id: 'second', conclusion: 'failure' }],
            rerun: { originals: [{ original: firstRerunFailure, successorId: 'second', successor: 'failure', diagnostic: rerunTranscript }] }
          });
          await host.stopDispatching();
        }
        if (timedOut) {
          expect((await repos.runSteps.findById(origin.id))?.checkpointResult).toMatchObject({ draftReview: { ci: { state: 'waiting' } } });
          expect(activity).toContainEqual(expect.objectContaining({ kind: 'repair_trigger', code: 'repair_queued',
            ciRerunTimeout: { reason: 'not_finished', deadlineAt: clock() } }));
          expect((await lanes.active(scope.runId))?.evidence.cause).toMatchObject({ rerun: { originals: [
            expect.objectContaining({ successor: 'not_reported', original: firstRerunFailure })
          ] } });
          await host.stopDispatching();
          restart();
          const inspections = ciRerun.inspections();
          const unreadable = variant === 'rerun timeout unverified before edit';
          ciRerun.setReadable(!unreadable);
          await dispatch('repair');
          const edited = await host.dispatch(scope);
          expect(ciRerun.inspections()).toBe(inspections + 1);
          expect(draftRepairEdit).toHaveBeenCalledTimes(unreadable ? 0 : 1);
          if (unreadable) {
            expect(edited.run.currentStep).toBe('failed');
            expect(await f.gitPort.readCandidate(f.input)).toBe(b);
          }
          expect(repairAccounting(database)).toEqual({ decisions: [repairQueued], lanes: 1, attempts: 1 });
          expect(ciRerun.requests()).toBe(1);
          await host.stopDispatching();
        }
        if (variant === 'rerun same-head promotion') {
          await approve(b);
          await dispatch('pr.integrate');
          await dispatch('pr.verify');
          await dispatch('pr.finalize');
          await dispatch('pr.open');
          await dispatch('pr.human_review');
          expect(await marker()).toBe(b);
          ciRerun.newWorkflow();
          namedResult = 'failure';
          const inspections = ciRerun.inspections();
          vi.spyOn(lanes, 'claim').mockResolvedValue(null);
          await poll();
          expect(ciRerun.requests()).toBe(1);
          expect(ciRerun.inspections()).toBe(inspections);
          expect(repairAccounting(database)).toEqual({ decisions: [repairQueued], lanes: 1, attempts: 1 });
          expect((await readActivity()).filter(entry => entry.kind === 'repair_ci_rerun'))
            .toEqual(activity.filter(entry => entry.kind === 'repair_ci_rerun'));
          await host.stopDispatching();
        }
        return;
      }

      if (variant === 'docs and promote') {
        namedResult = 'failure';
        // A draft wait requires another effective result in the same selection.
        // This fixture uses a pending shard of the configured Tests check.
        optionalPending = true;
        const anchor = time;
        await host.detectMerges(scope.tenant, true);
        expect(await lanes.active(scope.runId)).toBeNull();
        expect((await gate())?.checkpointResult).toMatchObject({ ciRepairSettle: { waiting: true } });
        namedResult = 'success';
        const approved = await approve(b);
        expect(approved.run.currentStep).toBe('docs.update');
        expect(approved.runStep.checkpointResult).toMatchObject({ basis: { comparisonSha: provisionedBase, implementationSha: b } });
        expect(approved.runStep.checkpointResult).not.toHaveProperty('basis.pr');
        await dispatch('pr.integrate');
        await dispatch('pr.verify');
        await dispatch('pr.finalize');
        await dispatch('pr.open');
        await dispatch('pr.human_review');
        expect(await marker()).toBe(b);
        expect(await repos.pullRequests.findByRun(scope.runId)).toMatchObject({ id: draft.id, publicationStage: 'ready' });
        expect([createCalls, pushes, readyCalls]).toEqual([1, 2, 1]);
        time = anchor + 30 * 60_000;
        namedResult = 'failure';
        await host.detectMerges(scope.tenant, true);
        const entries = await lanes.activity((await repos.runs.findById(scope.runId))!, await repos.runSteps.listByRun(scope.runId));
        expect(entries.map(row => row.entry)).toContainEqual(expect.objectContaining({
          kind: 'repair_trigger', code: 'repair_queued', headSha: b, checks: [expect.objectContaining({ id: 'published-check' })],
          ciSettleTimeout: { deadlineAt: new Date(time).toISOString(), checksStillPending: true }
        }));
        expect(diagnosticReads).toBe(1);
        return;
      }

      if (variant === 'bounded target refresh') {
        for (let i = 1; i <= 3; i++) {
          await f.commit(f.target, `target-${i}.txt`, 'new target');
          await git(f.target, 'push', 'origin', 'main');
          const checked = await host.refreshRunPullRequest(scope);
          expect(checked).toMatchObject({ kind: 'refreshed', run: { currentStep: i === 3 ? 'failed' : 'implementation.integrate' } });
          if (i === 3) break;
          await dispatch('implementation.verify');
          await dispatch('implementation.testing_guide');
          await dispatch('implementation.human_review');
          restart();
        }
        const stopped = (await repos.runs.findById(scope.runId))!;
        expect(stopped.failureReason).toBe('draft_target_refresh_exhausted');
        const failed = (await repos.runs.findLatestOpenRunStep({ runId: stopped.id, step: 'failed' }))!;
        const head = await f.gitPort.readCandidate(f.input);
        await host.reopenFailedRun({ runId: stopped.id, expectedFailedOccurrenceId: failed.id,
          reDispatchStep: 'implementation.integrate',
          runStep: { phase: 'implementation', step: 'implementation.integrate', role: 'none', startedAt: clock(), endedAt: null, durationMs: null },
          destinationCheckpointResult: { draftEpochReset: true, draftSource: head } }, scope.tenant);
        await dispatch('implementation.verify');
        await dispatch('implementation.testing_guide');
        await dispatch('implementation.human_review');
        expect((await repos.pullRequests.findByRun(scope.runId))?.id).toBe(draft.id);
        expect(await marker()).toBeNull();
        expect(createCalls).toBe(1);
        restart();
        await f.commit(f.target, 'new-epoch.txt', 'change after successful Resume');
        await git(f.target, 'push', 'origin', 'main');
        await host.refreshRunPullRequest(scope);
        expect((await repos.runs.findById(scope.runId))?.currentStep).toBe('implementation.integrate');
        return;
      }

      reportedHead = a;
      namedResult = 'success';
      await host.refreshRunPullRequest(scope);
      expect((await review())?.ci).toMatchObject({ state: 'unavailable', checkedSha: b });
      namedResult = 'failure';
      await host.detectMerges(scope.tenant, true);
      expect(await lanes.active(scope.runId)).toBeNull();
      reportedHead = undefined;

      namedResult = 'failure';
      await repos.projects.update(scope.tenant, project.id, { repairCheckNames: ['Other'] });
      await host.detectMerges(scope.tenant, true);
      expect((await review())?.ci?.repair).toBe('excluded');
      expect(await lanes.active(scope.runId)).toBeNull();
      await repos.projects.update(scope.tenant, project.id, { repairCheckNames: null });
      expect(await lanes.active(scope.runId)).toBeNull();
      await host.refreshRunPullRequest(scope);
      expect(await lanes.active(scope.runId)).toBeNull();
      expect((await review())?.ci).toMatchObject({ state: 'failed', checkedSha: b });
      const anchor = time;
      expect((await gate())?.checkpointResult).not.toHaveProperty('ciRepairSettle');
      await host.detectMerges(scope.tenant, true);
      expect(await lanes.active(scope.runId)).toBeNull();
      expect(diagnosticReads).toBe(0);
      expect((await gate())?.checkpointResult).toMatchObject({ ciRepairSettle: {
        headSha: b, waiting: true, deadlineAt: new Date(anchor + 30 * 60_000).toISOString()
      } });
      restart();
      time = anchor + 30 * 60_000 - 1;
      await host.detectMerges(scope.tenant, true);
      expect(await lanes.active(scope.runId)).toBeNull();
      time++;
      const staleStarted = new Promise<void>(resolve => { readStarted = resolve; });
      let releaseStale!: () => void;
      holdObservation = new Promise<void>(resolve => { releaseStale = resolve; });
      const stale = host.refreshRunPullRequest(scope);
      await staleStarted;
      // Batch is the only path that can admit repair; dispatch executes the existing lane.
      await host.detectMerges(scope.tenant, true);
      await vi.waitFor(async () => expect((await repos.runs.findById(scope.runId))?.currentStep).not.toBe('implementation.human_review'));
      for (const next of ['repair', 'implementation.integrate', 'implementation.verify', 'implementation.testing_guide', 'implementation.human_review']) {
        const current = (await repos.runs.findById(scope.runId))!.currentStep;
        if (current === 'implementation.human_review') break;
        const result = await host.dispatch(scope);
        expect(result.run.currentStep).not.toBe('failed');
        // With auto-dispatch off, each call takes the next retained occurrence.
        if (result.run.currentStep !== next) expect(result.run.currentStep).toBe('implementation.human_review');
      }
      const c = (await review())!.candidateSha;
      expect(c).not.toBe(b);
      releaseStale();
      await stale;
      expect((await review())?.ci).toBeUndefined();
      expect(await marker()).toBeNull();
      const sqlite = asInternalSqliteDatabase(database).client;
      expect(sqlite.prepare('SELECT count(*) FROM repair_pr_observations WHERE ci_lifetime_ordinal IS NOT NULL').pluck().get()).toBe(1);
      const recorded = JSON.parse(sqlite.prepare('SELECT evidence_json FROM repair_pr_observations').pluck().get() as string);
      expect(recorded.ciSettleTimeout).toEqual({ deadlineAt: new Date(time).toISOString(), checksStillPending: true });
      expect(diagnosticReads).toBe(1);

      restart();
      namedResult = 'success';
      await expect(approve(b)).rejects.toMatchObject({ details: { code: 'draft_review_changed' } });
      expect((await approve(c)).run.currentStep).toBe('pr.integrate');
      // Toggling off after approval does not revoke it.
      await repos.projects.update(scope.tenant, project.id, { earlyDraftPullRequest: null });
      await dispatch('pr.verify');
      await dispatch('pr.finalize');
      await dispatch('pr.open');
      await dispatch('pr.human_review');
      expect(await marker()).toBe(c);
      expect(await repos.pullRequests.findByRun(scope.runId)).toMatchObject({ id: draft.id, number: 42, publicationStage: 'ready' });
      expect([createCalls, pushes, readyCalls]).toEqual([1, 3, 1]);
    } finally {
      database.close();
    }
  }), 60_000);
});

describe('publication Git', () => {
  it('materializes the pinned tree and diff instead of reading mutable worktree files or links', async () => fixture(async f => {
    const target = await git(f.work, 'rev-parse', 'HEAD');
    await symlink('/must-not-read', join(f.work, 'escape'));
    await git(f.work, 'add', 'escape');
    await f.commit(f.work, 'task-decomposition.md', 'planning guide');
    const candidate = await f.commit(f.work, 'pinned.txt', 'approved candidate');
    const treeSha = await git(f.work, 'rev-parse', `${candidate}^{tree}`);
    await writeFile(join(f.work, 'pinned.txt'), 'mutable working copy');
    const repoRoot = join(f.work, 'repo');
    const scratchRoot = join(f.work, 'scratch');
    // Assemble the managed sibling shape without creating a second Git checkout.
    const temporary = f.work + '-old';
    await rename(f.work, temporary);
    await mkdir(f.work);
    await rename(temporary, repoRoot);
    await mkdir(scratchRoot);
    const review = { occurrenceId: 'review-1', candidateSha: candidate, targetSha: target, treeSha };
    const snapshot = await materializePublicationReviewSnapshot({ repoRoot, scratchRoot, review });
    expect(await readFile(join(snapshot.sourceRoot, 'pinned.txt'), 'utf8')).toBe('approved candidate');
    expect(await readFile(join(snapshot.sourceRoot, 'task-decomposition.md'), 'utf8')).toBe('planning guide');
    expect(await readFile(join(snapshot.reviewRoot, 'diff.txt'), 'utf8')).toContain('+approved candidate');
    await expect(readFile(join(snapshot.sourceRoot, 'escape'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await readFile(join(snapshot.reviewRoot, 'special-entries.txt'), 'utf8')).toContain('escape: symbolic link');
    await expect(materializePublicationReviewSnapshot({ repoRoot, scratchRoot, review: { ...review, treeSha: target } }))
      .rejects.toThrow('publication_review_tree_invalid');
    const rejected = await f.commit(repoRoot, 'fixture-sk-example123.md', 'synthetic filename');
    await expect(materializePublicationReviewSnapshot({
      repoRoot, scratchRoot, review: { occurrenceId: review.occurrenceId, targetSha: target, candidateSha: rejected }
    })).rejects.toThrow('publication_review_source_invalid');
  }));

  it('launches the finalizer with only the pinned review workspace and validates its result there', async () => fixture(async f => {
    const targetSha = await git(f.work, 'rev-parse', 'HEAD');
    const candidateSha = await f.commit(f.work, 'pinned.txt', 'approved candidate');
    const treeSha = await git(f.work, 'rev-parse', `${candidateSha}^{tree}`);
    await writeFile(join(f.work, 'pinned.txt'), 'mutable working copy');
    const repoRoot = join(f.root, 'repo');
    const scratchRoot = join(f.root, 'scratch');
    await rename(f.work, repoRoot);
    await mkdir(scratchRoot);
    await writeFile(join(scratchRoot, 'old-result.json'), '{}');
    const context: ExecutionContext = {
      run: { id: 'run_1', workKind: 'feature', currentStep: 'pr.finalize', tenant: 'tenant_1' },
      task: { prompt: 'Review the pinned candidate.', inputs: {} },
      workspaceIntent: { shape: 'none' },
      secretBindings: [],
      toolPolicy: { allowedTools: ['Read', 'Glob', 'Grep'], workspaceScope: 'declared_workspace' },
      skills: { requested: [], resolved: [] },
      capabilityRequirements: {
        shell: { kind: 'bash', required: false }, paths: { canonicalWorkspacePaths: false }, lsp: { requested: false }
      }
    };
    const run = vi.fn<Runner['run']>(async function* ({ environment, structuredResultCapture }): AsyncIterable<RunnerEvent> {
      const workspace = environment.workspace;
      expect(workspace.shape).toBe('scratch_only');
      if (workspace.shape !== 'scratch_only') throw new Error('Expected isolated review workspace.');
      const reviewRoot = workspace.scratchRoot;
      expect(workspace.workspaceRoots).toEqual([reviewRoot]);
      expect(environment.toolPolicy.workspaceRoots).toEqual([reviewRoot]);
      expect(environment.capabilities.paths).toEqual({ scratchRoot: reviewRoot });
      expect(environment.context.task.prompt).toContain('Read diff.txt and special-entries.txt alongside source/');
      expect(await readFile(join(reviewRoot, 'source', 'pinned.txt'), 'utf8')).toBe('approved candidate');
      expect(await readFile(join(reviewRoot, 'diff.txt'), 'utf8')).toContain('+approved candidate');
      expect(await readFile(join(reviewRoot, 'special-entries.txt'), 'utf8')).toBe('');
      await expect(readFile(join(reviewRoot, 'source', '.git'))).rejects.toMatchObject({ code: 'ENOENT' });
      await expect(readFile(join(reviewRoot, 'old-result.json'))).rejects.toMatchObject({ code: 'ENOENT' });
      const resultFile = structuredResultCapture?.resultFile;
      expect(resultFile).toBe('pr-finalize-result-sess_test.json');
      if (!resultFile) throw new Error('Expected structured result capture.');
      const written = await writeScratchStepResultFile({
        environment, resultFile, value: { directive: 'advance', findings: [] }
      });
      expect(written.status).toBe('written');
      yield {
        id: 'evt_final', type: 'runner_terminal_result', runId: context.run.id, step: 'pr.finalize',
        importance: 'normal', createdAt: new Date().toISOString(), result: { directive: 'advance' }
      };
    });
    const entryPoint = createDelegatingExecutionEntryPoint({
      factory: { createRunner: async () => ({ run, close: async () => ({ status: 'closed' }) }) },
      resolvePublicationReview: () => ({ occurrenceId: 'review-1', candidateSha, targetSha, treeSha }),
      materialize: async () => ({
        context,
        workspace: {
          shape: 'two_roots', repoRoot, scratchRoot, branchName: f.input.branch, provisionedBaseRef: 'origin/main',
          workspaceRoots: [repoRoot, scratchRoot]
        },
        environment: { variables: {}, secretVariableNames: [] },
        toolPolicy: { allowedTools: context.toolPolicy.allowedTools, workspaceRoots: [repoRoot, scratchRoot] },
        skills: context.skills,
        capabilities: {
          shell: { kind: 'bash', available: false }, paths: { repoRoot, scratchRoot }, lsp: { requested: false, available: false }
        }
      })
    });
    const execute = async (attemptId?: string) => {
      const events = [];
      for await (const event of entryPoint.execute({ context, ...(attemptId ? { attemptId } : {}) })) events.push(event);
      return events;
    };
    await expect(execute()).rejects.toThrow('publication_review_workspace_invalid');
    expect(run).not.toHaveBeenCalled();
    expect(await execute('sess_test')).toContainEqual(expect.objectContaining({
      type: 'runner_terminal_result', result: { directive: 'advance', result: { directive: 'advance', findings: [] } }
    }));
    expect(run).toHaveBeenCalledTimes(1);
    await expect(readFile(join(scratchRoot, 'pr-finalize-result-sess_test.json'))).rejects.toMatchObject({ code: 'ENOENT' });
  }));

  it('pins and integrates the current target and refuses to overwrite a divergent source', async () => fixture(async f => {
    const initial = await f.gitPort.integrate(f.input);
    expect(initial).toMatchObject({ kind: 'integrated', sourceSha: await git(f.work, 'rev-parse', 'HEAD'), headSha: await git(f.work, 'rev-parse', 'HEAD') });
    const source = await f.commit(f.work, 'feature.txt', 'run change');
    const target = await f.commit(f.target, 'upstream.txt', 'prior PR');
    await git(f.target, 'push', 'origin', 'main');
    const integrated = await f.gitPort.integrate(f.input);
    expect(integrated).toMatchObject({ kind: 'integrated', sourceSha: source, targetSha: target });
    if (integrated.kind !== 'integrated') throw new Error('Expected integrated commit');
    expect(await git(f.work, 'show', 'HEAD:upstream.txt')).toBe('prior PR');
    expect(await f.gitPort.sameTree(f.input, integrated.headSha, source)).toBe(false);
    expect(await f.gitPort.readTarget(f.input)).toBe(target);
    await git(f.target, 'push', 'origin', 'HEAD:refs/heads/feature/run');
    const human = await f.commit(f.target, 'human.txt', 'external work');
    await git(f.target, 'push', 'origin', 'HEAD:refs/heads/feature/run');
    expect(await f.gitPort.pushCandidate(f.input, integrated.headSha, target)).toBe('unverified');
    // Even an exact lease is not permission to replace a non-ancestor.
    await git(f.work, 'fetch', f.remote, 'refs/heads/feature/run');
    expect(await f.gitPort.pushCandidate(f.input, integrated.headSha, human)).toBe('unverified');
    expect(await git(f.target, 'ls-remote', f.remote, 'refs/heads/feature/run')).toContain(human);
  }));

  it('does not merge or fast-forward an exact candidate when the fetched target moves', () => fixture(async f => {
    const source = await f.commit(f.work, 'candidate.txt', 'retained repair');
    const target = await f.commit(f.target, 'upstream.txt', 'new target');
    await git(f.target, 'push', 'origin', 'main');
    expect(await f.gitPort.integrate(f.input, source, { exactCandidate: true })).toEqual({
      kind: 'target_changed', sourceSha: source, targetSha: target
    });
    expect(await f.gitPort.readCandidate(f.input)).toBe(source);
    await expect(readFile(join(f.work, 'upstream.txt'))).rejects.toMatchObject({ code: 'ENOENT' });
  }));

  it('preserves the source and restores a clean worktree after a conflict', async () => fixture(async f => {
    const sourceSha = await f.commit(f.work, 'shared.txt', 'local change');
    const targetSha = await f.commit(f.target, 'shared.txt', 'previously merged PR');
    await git(f.target, 'push', 'origin', 'main');
    expect(await f.gitPort.integrate(f.input)).toEqual({
      kind: 'conflict', sourceSha, targetSha, paths: ['shared.txt'], cleanup: 'restored'
    });
    expect(await f.gitPort.readCandidate(f.input)).toBe(sourceSha);
    expect(await git(f.target, 'ls-remote', f.remote, 'refs/heads/feature/run')).toBe('');
  }));

  it.each(['gpg.program', 'core.askpass'])('rejects a workspace with %s configured', async key => fixture(async f => {
    const head = await git(f.work, 'rev-parse', 'HEAD');
    await git(f.work, 'config', '--local', key, '/must-not-run');
    await expect(f.gitPort.sameTree(f.input, head, head)).rejects.toThrow('publication_workspace_unsafe_config');
    expect(await f.gitPort.integrate(f.input)).toEqual({ kind: 'workspace_unavailable' });
    expect(await git(f.work, 'rev-parse', 'HEAD')).toBe(head);
  }));

  it('will not touch a dirty or busy worktree and reports unverifiable refs separately', async () => fixture(async f => {
    await writeFile(join(f.work, 'untracked'), 'keep');
    expect(await f.gitPort.integrate(f.input)).toEqual({ kind: 'workspace_unavailable' });
    await rm(join(f.work, 'untracked'));
    const head = await git(f.work, 'rev-parse', 'HEAD');
    await writeFile(join(f.work, '.git', 'CHERRY_PICK_HEAD'), head);
    expect(await f.gitPort.integrate(f.input)).toEqual({ kind: 'workspace_unavailable' });
    await rm(join(f.work, '.git', 'CHERRY_PICK_HEAD'));
    expect(await f.gitPort.integrate({ ...f.input, base: 'missing' })).toEqual({ kind: 'target_unverified', sourceSha: head });
  }));

  it('will not overwrite an ignored local file while integrating the target', async () => fixture(async f => {
    const source = await f.commit(f.work, '.gitignore', 'local.txt\n');
    await writeFile(join(f.work, 'local.txt'), 'keep');
    await f.commit(f.target, 'local.txt', 'target content');
    await git(f.target, 'push', 'origin', 'main');
    expect(await f.gitPort.integrate(f.input)).toEqual({ kind: 'workspace_unavailable' });
    expect(await f.gitPort.readCandidate(f.input)).toBe(source);
    expect(await readFile(join(f.work, 'local.txt'), 'utf8')).toBe('keep');
  }));
});

describe('guarded publication and repair through the run orchestrator', () => {
  it.each(['target-only repair', 'repair guidance after restart', 'conflict after source push',
    'repair with the same tree', 'repair blocked by review', 'PR head catches up after restart',
    'legacy re-finalization', 'legacy re-finalization with delayed confirmation',
    'legacy re-finalization after an external advance', 'legacy re-finalization after an external rewrite'] as const)('%s', async scenario => fixture(async f => {
    const needsGuidance = scenario === 'repair guidance after restart';
    const conflictAfterPush = scenario === 'conflict after source push';
    const lagging = scenario === 'PR head catches up after restart';
    const refinalizing = scenario.startsWith('legacy re-finalization');
    const delayedRefinalization = scenario === 'legacy re-finalization with delayed confirmation';
    const externalMove = scenario === 'legacy re-finalization after an external advance' ? 'advance' :
      scenario === 'legacy re-finalization after an external rewrite' ? 'rewrite' : null;
    const path = lagging || delayedRefinalization ? join(f.root, 'publication.sqlite') : ':memory:';
    let database = createSqliteDatabase({ path });
    try {
      await migrateSqliteDatabase(database);
      let repos = createDrizzleDomainRepositories(database);
      let repairs = new DrizzleRepairRepository(database);
      const owner = { kind: 'human' as const, tenantId: 'test-tenant', id: 'test-human' };
      const project = await repos.projects.create({
        owner, tenant: owner.tenantId, displayName: 'Publication fixture', repoUrl: `file://${f.remote}`,
        hostRepository: { provider: 'github', owner: 'test', name: 'repo' }, workspaceRootOverride: null,
        issueTrackerSetting: null, codeHostSetting: { provider: 'github', credentialRef: { id: 'key', purpose: 'code_host' } },
        credentialRefs: []
      });
      const conversation = await repos.conversations.create({
        projectId: project.id, owner, tenant: owner.tenantId, identity: 'test', activeTopicId: null
      });
      const topic = await repos.topics.create({ conversationId: conversation.id, owner, tenant: owner.tenantId, title: 'Test repair', kind: 'main' });
      let tick = Date.now();
      const clock = () => new Date(tick++).toISOString();
      let state = await startRunLifecycle({ runs: repos.runs, run: { topicId: topic.id, owner, tenant: owner.tenantId, workKind: 'chore' }, clock });
      const runId = state.run.id;
      while (state.run.currentStep !== 'pr.finalize') {
        state = await applyRunDirective({
          runs: repos.runs, runId, directive: 'advance', clock,
          ...(state.run.currentStep === 'implementation.build' ? { checkpointResult: {
            kind: 'cumulative_implementation_summary', cumulativeSummary: 'Run change', changedFiles: ['feature.txt'],
            validationSummary: [], followUps: [], nonGoals: [], sourceRoundCount: 1, completedAt: clock()
          } } : {})
        });
      }
      const branch = f.input.branch;
      await repos.runWorkspaceMetadata.upsert({ runId, workspaceHandle: branch, workspaceRepoRoot: f.work, createdAt: clock() });
      const source = await f.commit(f.work, 'feature.txt', 'feature');
      const prior = await f.commit(f.target, 'prior.txt', 'first PR');
      await git(f.target, 'push', 'origin', 'main');
      let created = 0;
      let merged = false;
      let providerHead: string | undefined;
      let providerUnavailable = false;
      let updatePushes = 0;
      let authorizeCalls = 0;
      let moveSource: (() => Promise<void>) | undefined;
      let refinalizedHead: string | undefined;
      let receiptObservedBeforeConfirmation: boolean | undefined;
      const head = async () => (await git(f.target, 'ls-remote', f.remote, `refs/heads/${branch}`)).split('\t')[0]!;
      const facts = async () => {
        if (providerUnavailable) throw new Error('PR read unavailable');
        const sourceHead = await head();
        if (receiptObservedBeforeConfirmation === undefined && refinalizedHead !== undefined && sourceHead === refinalizedHead) {
          const open = await repos.runs.findLatestOpenRunStep({ runId, step: 'pr.open' });
          const checkpoint = open?.checkpointResult as { kind?: string; receipt?: { headSha: string } } | null | undefined;
          receiptObservedBeforeConfirmation = checkpoint?.kind === 'publication_pushed' && checkpoint.receipt?.headSha === sourceHead;
        }
        return {
          number: 42, provider: 'github', state: merged ? 'merged' as const : 'open' as const, branch,
          ...(merged ? { mergedAt: hostMergedAt } : {}),
          url: 'https://github.com/test/repo/pull/42', headRepository: 'test/repo', baseBranch: 'main', headSha: providerHead ?? sourceHead
        };
      };
      const codeHosts = createCodeHostRegistry([{ provider: 'github', create: () => ({
        create: async input => {
          expect(input.branchAlreadyPushed).toBe(true);
          created++;
          return facts();
        },
        read: facts,
        findByBranch: async () => created > 0 ? facts() : null,
        observeCi: async () => ({
          facts: await facts(), failures: [{ kind: 'check_run' as const, id: 'test', name: 'Tests', conclusion: 'failure' as const }]
        }),
        merge: async () => { throw new Error('Automated merge not allowed'); },
        update: async () => { throw new Error('Cannot edit the PR'); }
      }) }]);
      let builds = 0;
      const reviewed: string[] = [];
      const queue = new RunDispatchQueue({ maxConcurrent: 1 });
      const canCommitFreshBuildConversation = vi.fn(() => true);
      const createOrchestrator = (limit = 1, dispatchQueue = queue) => new DefaultOrchestrator({
        canCommitFreshBuildConversation,
        runs: repos.runs, runSteps: repos.runSteps, runWorkspaceMetadata: repos.runWorkspaceMetadata,
        conversationIngress: new DrizzleConversationIngressRepository(database),
        events: new InMemoryRunEventBus(), dispatchQueue, clock,
        autoDispatch: { enabled: false },
        resolveWorkspaceContext: async () => ({ workspaceRepoRoot: f.work, workspaceHandle: branch }),
        unitOfWork: { run: async input => {
          expect(input.run.currentStep).toBe('pr.finalize');
          expect(input).toHaveProperty('toolPolicyMode', 'read_only');
          reviewed.push(await git(f.work, 'rev-parse', 'HEAD'));
          if (reviewed.length === 2 && scenario === 'repair blocked by review') return { directive: 'advance', result: {
            directive: 'revise', findings: [{ severity: 'blocker', summary: 'The candidate breaks test isolation.' }]
          } };
          return { directive: 'advance', result: { directive: 'advance', findings: reviewed.length === 2
            ? [{ severity: 'warning', summary: 'Follow up on test coverage.', target: 'implementation' }] : [] } };
        } },
        convergenceEngine: { run: async input => {
          builds++;
          expect(input.ciRepair?.failedHead).toBe(await head());
          const ask = needsGuidance && builds === 1;
          if (needsGuidance && builds === 2) {
            expect(input.humanGuidance).toBe('Use the correction on main');
            expect(input.priorCheckpoint?.outcome).toBe('needs_input');
          }
          if (ask) return {
            workResult: { directive: 'needs_input', question: 'Should repair use the correction on main?' },
            checkpointResult: {
              kind: 'convergence_review', step: 'implementation.build', maxRounds: 1, routing: { distinct: true },
              rounds: [], outcome: 'needs_input', openFeedbackIds: [], lastPositions: {}
            }
          };
          return { workResult: { directive: 'advance' }, checkpointResult: {
            kind: 'convergence_review', step: 'implementation.build', maxRounds: 1, routing: { distinct: true },
            rounds: [], outcome: 'converged', openFeedbackIds: [], lastPositions: {}
          } };
        } },
        pullRequestOpenDependencies: {
          projects: repos.projects, conversations: repos.conversations, topics: repos.topics, pullRequests: repos.pullRequests,
          codeHosts, resolveCredential: async () => ({ token: 'test' }), publicationGit: conflictAfterPush ? {
            ...f.gitPort,
            async pushCandidate(...args) {
              const pushed = await f.gitPort.pushCandidate(...args);
              expect(pushed).toBe('pushed');
              await f.commit(f.target, 'feature.txt', 'conflicting target change after the source push');
              await git(f.target, 'push', 'origin', 'main');
              return pushed;
            }
          } : lagging || refinalizing ? {
            ...f.gitPort,
            async pushCandidate(workspace, candidate, expectedHead, authorize) {
              if (refinalizing ? refinalizedHead !== undefined : expectedHead !== undefined) updatePushes++;
              const move = moveSource;
              if (!move) return f.gitPort.pushCandidate(workspace, candidate, expectedHead, authorize);
              // Race the handler's preflight for the rewrite, and Git's push lease for the advance.
              if (externalMove === 'rewrite') await move();
              return f.gitPort.pushCandidate(workspace, candidate, expectedHead, async () => {
                authorizeCalls++;
                if (!await authorize?.()) return false;
                if (externalMove === 'advance') await move();
                return true;
              });
            }
          } : f.gitPort,
          runWorkspaceGit: createRunWorkspaceGitPort({ workspacesRoot: join(f.work, '..') }), repair: { repository: repairs, limit }
        }
      });
      const scope = { runId, tenant: owner.tenantId };
      let orchestrator = createOrchestrator();
      expect((await orchestrator.dispatch(scope)).run.currentStep).toBe('pr.open');
      expect(reviewed[0]).not.toBe(source);
      expect(await git(f.work, 'merge-base', reviewed[0]!, prior)).toBe(prior);
      const readActivity = async () => createPrActivityReader({
        repairs, pullRequests: repos.pullRequests, coverage: async () => 'ticker_disabled'
      })((await repos.runs.findById(runId))!, await repos.runSteps.listByRun(runId));
      if (conflictAfterPush) {
        expect((await orchestrator.dispatch(scope)).run.currentStep).toBe('pr.finalize');
        const failed = await orchestrator.dispatch(scope);
        expect(failed.run.currentStep).toBe('failed');
        expect(await head()).toBe(reviewed[0]);
        expect(await f.gitPort.readCandidate(f.input)).toBe(reviewed[0]);
        expect(created).toBe(0);
        const history = await readActivity();
        const finalizations = history.filter(row => row.step === 'pr.finalize');
        expect(finalizations).toHaveLength(2);
        expect(finalizations[1]?.systemActivity).toEqual([expect.objectContaining({
          code: 'pr_integration_conflict', sourcePushed: true, sourceSha: reviewed[0], refreshCount: 1,
          paths: ['feature.txt'], cleanup: 'restored'
        })]);
        return;
      }
      expect((await orchestrator.dispatch(scope)).run.currentStep).toBe('pr.human_review');
      const failedHead = await head();
      expect(failedHead).toBe(reviewed[0]);
      if (refinalizing) {
        const pr = (await repos.pullRequests.findByRun(runId))!;
        const marker = () => repos.pullRequests.readPublishedHead({ ...scope, pullRequestId: pr.id });
        const gates = async () => (await repos.runSteps.listByRun(runId)).filter(row => row.step === 'pr.human_review');
        const originalGate = (await gates())[0]!;
        expect(await marker()).toBe(failedHead);
        // The other writer can push an intermediate commit the run already has. In that case a
        // plain fast-forward would succeed, so only the lease prevents this race from advancing.
        const intermediate = externalMove === 'advance' ? await f.commit(f.work, 'partial.txt', 'partial revision') : undefined;
        refinalizedHead = await f.commit(f.work, 'revision.txt', 'approved revision');
        await orchestrator.setRunStep({ ...scope, principal: owner, step: 'pr.finalize' });
        expect((await orchestrator.dispatch(scope)).run.currentStep).toBe('pr.open');
        expect(reviewed[1]).toBe(refinalizedHead);
        if (externalMove !== null) {
          const ref = `refs/heads/${branch}`;
          await git(f.target, 'fetch', f.work, ref);
          const foreignHead = intermediate ?? await git(f.target, 'commit-tree', `${prior}^{tree}`, '-p', prior, '-m', 'outside rewrite');
          expect(await git(f.target, 'merge-base', failedHead, foreignHead)).toBe(intermediate ? failedHead : prior);
          expect(foreignHead).not.toBe(failedHead);
          expect(foreignHead).not.toBe(refinalizedHead);
          moveSource = async () => {
            const lease = externalMove === 'rewrite' ? [`--force-with-lease=${ref}:${failedHead}`] : [];
            await git(f.target, 'push', ...lease, 'origin', `${foreignHead}:${ref}`);
          };

          const open = (await repos.runs.findLatestOpenRunStep({ runId, step: 'pr.open' }))!;
          const writeCheckpoint = vi.spyOn(repos.runSteps, 'updateCheckpoint');
          expect((await orchestrator.dispatch(scope)).run).toMatchObject({
            currentStep: 'failed', failureReason: 'pr_publication_push_unverified'
          });
          const stopped = await repos.runSteps.findById(open.id);
          expect(stopped?.checkpointResult).toMatchObject({ kind: 'publication_stop', code: 'pr_publication_push_unverified' });
          expect(stopped?.checkpointResult).not.toHaveProperty('receipt');
          expect(writeCheckpoint).not.toHaveBeenCalled();
          expect(await head()).toBe(foreignHead);
          expect(await marker()).toBe(failedHead);
          expect(await f.gitPort.readCandidate(f.input)).toBe(refinalizedHead);
          expect((await gates()).map(gate => gate.id)).toEqual([originalGate.id]);
          expect(created).toBe(1);
          expect(updatePushes).toBe(1);
          expect(authorizeCalls).toBe(externalMove === 'advance' ? 1 : 0);
          return;
        }
        if (delayedRefinalization) {
          providerHead = failedHead;
          expect((await orchestrator.dispatch(scope)).run).toMatchObject({
            currentStep: 'failed', failureReason: 'pr_publication_push_unverified'
          });
          expect(await head()).toBe(refinalizedHead);
          expect(await marker()).toBe(failedHead);
          expect(await gates()).toHaveLength(1);
          database.close();
          database = createSqliteDatabase({ path });
          repos = createDrizzleDomainRepositories(database);
          repairs = new DrizzleRepairRepository(database);
          orchestrator = createOrchestrator();
          providerHead = undefined;
          await orchestrator.reopenFailedRun({
            runId, reDispatchStep: 'pr.open', runStep: {
              step: 'pr.open', phase: 'pr', role: 'none', startedAt: clock(), endedAt: null, durationMs: null
            }
          }, scope.tenant);
        }
        expect((await orchestrator.dispatch(scope)).run.currentStep).toBe('pr.human_review');
        expect(await head()).toBe(refinalizedHead);
        expect(await marker()).toBe(refinalizedHead);
        expect(await repos.pullRequests.findByRun(runId)).toEqual(pr);
        expect(created).toBe(1);
        expect(updatePushes).toBe(1);
        expect(receiptObservedBeforeConfirmation).toBe(true);
        const reviewGates = await gates();
        expect(reviewGates).toHaveLength(2);
        expect(reviewGates[0]?.id).toBe(originalGate.id);
        expect(reviewGates[0]?.endedAt).not.toBeNull();
        expect(reviewGates[1]?.endedAt).toBeNull();
        return;
      }
      if (lagging) providerHead = failedHead;
      expect((await readActivity()).at(-1)).toMatchObject({ prCiCoverage: 'ticker_disabled' });
      await orchestrator.detectMerges(owner.tenantId); // Non-authorized ingress only reconciles terminal state.
      expect(await repairs.listByRun(runId, owner.tenantId)).toHaveLength(0);
      if (scenario === 'repair with the same tree') await git(f.target, 'commit', '--allow-empty', '-m', 'no tree change');
      else await f.commit(f.target, 'fix.txt', 'required fix landed on main');
      await git(f.target, 'push', 'origin', 'main');
      await orchestrator.detectMerges(owner.tenantId, true);
      if (needsGuidance) {
        await vi.waitFor(async () => expect((await repairs.listByRun(runId, owner.tenantId))[0]?.state).toBe('awaiting_human'));
        orchestrator = createOrchestrator();
        await orchestrator.restoreRepairs();
        expect(builds).toBe(1);
        const [paused] = await repairs.listByRun(runId, owner.tenantId);
        expect(paused).toMatchObject({ ordinal: 1, candidateSha: failedHead, ownerEpoch: null });
        const pause = (await readActivity()).at(-1);
        expect(pause).toMatchObject({
          id: paused?.currentStepId, checkpointResult: { pause: { question: 'Should repair use the correction on main?' } },
          systemActivity: [{ code: 'repair_needs_guidance', ordinal: 1 }]
        });
        const reply = { ...scope, principal: owner, request: {
          kind: 'guidance' as const, pauseStepId: pause!.id, body: 'Use the correction on main'
        } };
        expect(await orchestrator.replyToRun(reply)).not.toHaveProperty('nextBuildConversation');
        expect(canCommitFreshBuildConversation).not.toHaveBeenCalled();
        await expect(orchestrator.replyToRun(reply)).rejects.toThrow();
      }
      const stopCode = scenario === 'repair with the same tree' ? 'repair_no_change' :
        scenario === 'repair blocked by review' ? 'repair_final_review_blocked' : undefined;
      if (stopCode !== undefined) {
        await vi.waitFor(async () => expect((await repairs.listByRun(runId, owner.tenantId))[0]).toMatchObject({ state: 'stopped', stopCode }), { timeout: 5000 });
        expect(await head()).toBe(failedHead);
        expect(await f.gitPort.readCandidate(f.input)).not.toBe(failedHead);
        expect(created).toBe(1);
        const history = await readActivity();
        expect(history.slice(-4).map(row => row.step)).toEqual(['pr.human_review', 'implementation.build', 'pr.finalize', 'pr.human_review']);
        expect(history.at(-2)?.systemActivity).toEqual([expect.objectContaining({
          code: stopCode, ...(scenario === 'repair blocked by review'
            ? { findings: [{ severity: 'blocker', summary: 'The candidate breaks test isolation.' }] } : {})
        })]);
        return;
      }
      if (lagging) {
        await vi.waitFor(async () => {
          expect((await repairs.listByRun(runId, owner.tenantId))[0]?.pushReceipt).toEqual(expect.objectContaining({
            kind: 'publication_push_receipt'
          }));
          expect(queue.hasWorkForRun(runId)).toBe(false);
        }, { timeout: 5000 });
        const [pending] = await repairs.listByRun(runId, owner.tenantId);
        const repairedHead = await head();
        const marker = () => asInternalSqliteDatabase(database).client
          .prepare('SELECT autocatalyst_head_sha FROM pull_requests WHERE run_id = ?').pluck().get(runId);
        expect(providerHead).toBe(failedHead);
        expect(repairedHead).not.toBe(failedHead);
        expect(pending).toMatchObject({
          state: 'publishing', ordinal: 1, refreshCount: 0, workspaceHold: false, headSha: failedHead,
          publishHeadSha: repairedHead, pushReceipt: {
            kind: 'publication_push_receipt', runId, repository: 'test/repo', branch, headSha: repairedHead
          }
        });
        const pendingHistory = await readActivity();
        expect(pendingHistory.filter(row => row.step === 'pr.human_review').map(row => row.id)).toEqual([pending?.gateStepId]);
        expect(pendingHistory.at(-1)).toMatchObject({
          id: pending?.currentStepId, checkpointResult: { attestation: { publishSha: repairedHead } }
        });
        expect(pendingHistory.flatMap(row => row.systemActivity ?? []).map(row => row.code)).not.toContain('repair_pushed');
        expect(marker()).toBe(failedHead);

        database.close();
        database = createSqliteDatabase({ path });
        repos = createDrizzleDomainRepositories(database);
        repairs = new DrizzleRepairRepository(database);
        orchestrator = createOrchestrator(0, new RunDispatchQueue({ maxConcurrent: 1 }));
        await orchestrator.restoreRepairs();
        expect(await orchestrator.refreshRunPullRequest(scope)).toMatchObject({ kind: 'conflict' });
        providerUnavailable = true;
        expect((await orchestrator.detectMerges(owner.tenantId)).failed).toBe(1);
        expect(await repairs.listByRun(runId, owner.tenantId)).toEqual([pending]);
        expect(marker()).toBe(failedHead);

        providerHead = undefined;
        providerUnavailable = false;
        await Promise.all([orchestrator.detectMerges(owner.tenantId), orchestrator.detectMerges(owner.tenantId, true)]);
        expect(await repairs.listByRun(runId, owner.tenantId)).toEqual([
          expect.objectContaining({ state: 'pushed', ordinal: 1, gateStepId: pending?.gateStepId, outcomeStepId: pending?.currentStepId })
        ]);
        expect(marker()).toBe(repairedHead);
        expect((await readActivity()).filter(row => row.step === 'pr.human_review')).toHaveLength(2);
        expect(updatePushes).toBe(1);
        expect(reviewed).toHaveLength(2); // Initial final review plus one repair final review.
        orchestrator = createOrchestrator();
      }
      await vi.waitFor(async () => expect((await repairs.listByRun(runId, owner.tenantId))[0]?.state).toBe('pushed'), { timeout: 5000 });
      expect(await head()).not.toBe(failedHead);
      expect(await head()).toBe(reviewed[1]);
      expect(await git(f.work, 'show', 'HEAD:fix.txt')).toBe('required fix landed on main');
      expect(builds).toBe(needsGuidance ? 2 : 1);
      expect(created).toBe(1);
      await orchestrator.detectMerges(owner.tenantId, true);
      const decisions = await repairs.listByRun(runId, owner.tenantId);
      expect(decisions.map(row => row.state)).toEqual(['pushed', 'exhausted']);
      expect(decisions[1]?.headSha).toBe(await head());
      const history = await readActivity();
      expect(history.flatMap(row => row.systemActivity ?? []).find(row => row.code === 'repair_pushed')).toMatchObject({
        findings: [{ severity: 'warning', summary: 'Follow up on test coverage.' }]
      });
      expect(history.flatMap(row => row.systemActivity ?? []).map(row => row.code)).toEqual([
        'pr_target_integrated', 'repair_queued', ...(needsGuidance ? ['repair_needs_guidance'] : []),
        'repair_pushed', 'repair_budget_exhausted'
      ]);
      expect(history.filter(row => row.step === 'pr.human_review')).toHaveLength(2);
      merged = true;
      expect((await orchestrator.detectMerges(owner.tenantId, true)).merged).toBe(1);
      expect((await repos.runs.findById(runId))?.currentStep).toBe('done');
    } finally {
      database.close();
    }
  }), 15_000);
});

describe('shared repair workflow', () => {
  it('does not let a rejected edit expose a preexisting ignored file to cleanup', () => fixture(async f => {
    const source = await f.commit(f.work, '.gitignore', 'ignored/\n');
    await mkdir(join(f.work, 'ignored'));
    await writeFile(join(f.work, 'ignored', 'cache'), 'keep this');
    const cleanup = await f.gitPort.prepareRepairCleanup!(f.input, source);
    expect(cleanup).toBeTypeOf('function');
    await writeFile(join(f.work, '.gitignore'), '');
    await writeFile(join(f.work, 'new.txt'), 'reject this');
    expect(await cleanup!(() => Promise.resolve(true))).toBe(false);
    expect(await readFile(join(f.work, 'ignored', 'cache'), 'utf8')).toBe('keep this');
    expect(await readFile(join(f.work, 'new.txt'), 'utf8')).toBe('reject this');
  }));

  it('leaves rejected edits untouched when the claim is stale or Git is busy', () => fixture(async f => {
    const source = await git(f.work, 'rev-parse', 'HEAD');
    const cleanup = await f.gitPort.prepareRepairCleanup!(f.input, source);
    const path = join(f.work, 'shared.txt');
    await writeFile(path, 'working edit');
    expect(await cleanup!(() => Promise.resolve(false))).toBe(false);
    expect(await readFile(path, 'utf8')).toBe('working edit');
    await writeFile(join(f.work, '.git/index.lock'), '');
    expect(await cleanup!(() => Promise.resolve(true))).toBe(false);
    expect(await readFile(path, 'utf8')).toBe('working edit');
    expect(await git(f.work, 'rev-parse', 'HEAD')).toBe(source);
  }));

  it('recreates an aborted conflict at its recorded target, then integrates the newer target', () => fixture(async f => {
    const source = await f.commit(f.work, 'shared.txt', 'source');
    const pinnedTarget = await f.commit(f.target, 'shared.txt', 'target');
    await git(f.target, 'push', 'origin', 'main');
    expect(await f.gitPort.integrate(f.input, source)).toMatchObject({ kind: 'conflict', cleanup: 'restored', targetSha: pinnedTarget });
    const currentTarget = await f.commit(f.target, 'next.txt', 'new target change');
    await git(f.target, 'push', 'origin', 'main');

    const owner = 'lane-attempt';
    expect(await f.gitPort.integrate(f.input, source, { retainConflictFor: owner, pinnedTarget }))
      .toMatchObject({ kind: 'conflict', targetSha: pinnedTarget, retained: true });
    await writeFile(join(f.work, 'shared.txt'), 'resolved');
    const resolution = await f.gitPort.completeRepairMerge!(f.input, owner);
    expect((await git(f.work, 'show', '-s', '--format=%P', resolution!)).split(' ')).toEqual([source, pinnedTarget]);
    expect(await f.gitPort.integrate(f.input, resolution!)).toMatchObject({ kind: 'integrated', targetSha: currentTarget });
    expect(await readFile(join(f.work, 'next.txt'), 'utf8')).toBe('new target change');
  }));

  it.each(['recovery host no change', 'recovery host repeat failure', 'recovery same host timeout retains guidance', 'recovery standalone timeout',
    'recovery host hand commit', 'recovery standalone hand commit', 'recovery standalone PR hand commit',
    'recovery host review blocked', 'recovery host changed candidate timeout', 'recovery host changed target timeout',
    'recovery host changed declaration', 'recovery host unrelated head',
    'recovery CI moved target', 'recovery CI unchanged target', 'recovery CI unreadable target',
    'recovery CI second attempt host basis', 'recovery CI pending close', 'recovery CI pending merge',
    'recovery CI decision close', 'recovery CI decision merge', 'recovery CI remote drift', 'recovery CI changed selection',
    'recovery CI unresolved', 'recovery CI reverted tree timeout', 'recovery CI claim restart', 'recovery standalone review blocked',
    'recovery conflict no failure basis', 'recovery conflict host basis',
    'recovery feedback no failure basis', 'recovery feedback host basis',
    'late write during CI repair', 'local verification', 'before build conflict', 'non-required CI', 'later PR conflict',
    'human change request', 'retry with one CI slot', 'attempt exhaustion', 'disabled then human', 'material return',
    'delayed confirmation', 'legacy lifetime carryover', 'conflict cleared without a push',
    'multi-round repair', 'round cap retries', 'queued restart', 'claimed restart', 'VM repair restart', 'native repair wait claim restart', 'independent admissions',
    'PR closed during conflict repair', 'rejected dirty round retries', 'rejected ambiguous head holds',
    'permanent provider stop', 'rejected conflict edit retries', 'undrained repair writer holds',
    'last candidate local pass', 'last candidate local fail', 'last candidate no baseline change', 'last candidate CI pass',
    'last candidate CI skip', 'last candidate local conflict', 'last candidate PR conflict', 'last candidate human feedback',
    'last candidate dirty reviewer', 'last candidate rounds skip', 'last candidate queued restart',
    'last candidate target drift', 'last candidate CI reapproval', 'last candidate inherited commit',
    'last candidate evidence success', 'last candidate evidence timeout', 'last candidate evidence failure',
    'last candidate evidence cancel', 'last candidate evidence restart', 'last candidate evidence stale epoch',
    'settle aggregate', 'settle expired rerun', 'settle stale diagnostics', 'settle conflict', 'settle new head',
    'rerun published pass', 'rerun published repeat', 'rerun published linked', 'rerun published refusal',
    'rerun published timeout', 'rerun published missed request', 'rerun published pass with budget',
    'rerun published refusal with budget', 'rerun published workflow unfinished', 'rerun published disabled then decided',
    'rerun published already rerun', 'rerun published manual during settling', 'rerun published refusal races manual',
    'rerun published filter and new head', 'rerun published conflict fences', 'rerun published cancel fences',
    'rerun published merge fences', 'rerun published close fences', 'rerun published unavailable and interrupted admission'] as const)('%s', scenario => fixture(async f => {
    const dbPath = join(f.root, 'repair.sqlite');
    const database = createSqliteDatabase({ path: dbPath });
    const otherDatabase = scenario === 'independent admissions' || scenario === 'queued restart' || scenario === 'last candidate queued restart' || scenario === 'recovery CI claim restart'
      ? createSqliteDatabase({ path: dbPath }) : undefined;
    try {
      await migrateSqliteDatabase(database);
      const repos = createDrizzleDomainRepositories(database);
      const lanes = new DrizzleRepairLaneRepository(database);
      const sql = asInternalSqliteDatabase(database).client;
      const owner = { kind: 'human' as const, tenantId: 'repair-tests', id: 'human' };
      const cleared = scenario === 'conflict cleared without a push';
      const skip = scenario === 'last candidate CI skip' || scenario === 'last candidate rounds skip';
      const roundCap = scenario === 'round cap retries' || scenario === 'last candidate rounds skip';
      const brokenReview = scenario.startsWith('last candidate') && !roundCap;
      const queuedExact = scenario === 'last candidate queued restart';
      const evidenceFixture = scenario.startsWith('last candidate evidence ');
      const retireCapture = scenario === 'last candidate evidence cancel' || scenario === 'last candidate evidence restart';
      const localPass = queuedExact || evidenceFixture || scenario === 'last candidate local pass';
      const targetDrift = scenario === 'last candidate target drift';
      const ciReapproval = scenario === 'last candidate CI reapproval';
      const inheritedCandidate = scenario === 'last candidate inherited commit';
      const lateWrite = scenario === 'late write during CI repair';
      let cleanupAttempts = 0;
      const vmRestart = scenario === 'VM repair restart';
      const nativeWaitRestart = scenario === 'native repair wait claim restart';
      let repairPlacesBusy = nativeWaitRestart;
      let interruptVmRepair = vmRestart;
      const recovery = scenario.startsWith('recovery ');
      const recoveryCi = scenario.startsWith('recovery CI ');
      const recoveryStandalone = scenario.startsWith('recovery standalone ');
      const recoveryInLaneReview = scenario === 'recovery host review blocked';
      const recoveryReview = recoveryInLaneReview || scenario === 'recovery standalone review blocked';
      const recoveryPrTimeout = scenario === 'recovery standalone PR hand commit';
      const recoveryHand = scenario.endsWith('hand commit');
      const recoveryChangedCandidate = scenario === 'recovery host changed candidate timeout';
      const recoveryChangedTarget = scenario === 'recovery host changed target timeout';
      const recoveryBindingTimeout = recoveryChangedCandidate || recoveryChangedTarget;
      const recoveryConflict = scenario.startsWith('recovery conflict ');
      const recoveryFeedback = scenario.startsWith('recovery feedback ');
      const recoveryOtherOrigin = recoveryConflict || recoveryFeedback;
      const recoveryOriginHostFailure = recoveryOtherOrigin && scenario.endsWith('host basis');
      const recoveryRerun = scenario === 'recovery CI claim restart' ? rerunFixture('pass') : undefined;
      const recoveryRetained = scenario === 'recovery same host timeout retains guidance';
      const recoveryRepeatFailure = scenario === 'recovery host repeat failure';
      const recoveryCiTimeout = scenario === 'recovery CI reverted tree timeout';
      const recoveryCiGuidance = recoveryCiTimeout || scenario === 'recovery CI unresolved';
      const recoverySecond = scenario === 'recovery CI second attempt host basis';
      const localFailure = recovery && !recoveryCi && !recoveryOtherOrigin || localPass || targetDrift || ['local verification', 'last candidate local fail',
        'last candidate no baseline change', 'last candidate dirty reviewer'].includes(scenario) || vmRestart || nativeWaitRestart;
      let resumedReview = false;
      const project = await repos.projects.create({ owner, tenant: owner.tenantId, displayName: 'Repair fixture',
        repoUrl: `file://${f.remote}`, hostRepository: { provider: 'github', owner: 'test', name: 'repo' },
        workspaceRootOverride: null, issueTrackerSetting: null,
        codeHostSetting: { provider: 'github', credentialRef: { id: 'credential', purpose: 'code_host' } }, credentialRefs: [],
        ...(cleared || skip ? {} : { verification: [{ name: 'Tests', command: lateWrite ? 'test -f fix.txt && mkdir repair-cache' : 'test -f fix.txt', timeoutSeconds: 10,
          ...(vmRestart ? { platform: 'linux' as const } : {}) }] }),
        allowUnsandboxedHostVerification: true });
      const pin = { declaration: project.verification ?? null,
        digest: createHash('sha256').update(JSON.stringify(project.verification ?? null)).digest('hex') };
      const conversation = await repos.conversations.create({ projectId: project.id, owner, tenant: owner.tenantId, identity: 'repair', activeTopicId: null });
      const topic = await repos.topics.create({ conversationId: conversation.id, owner, tenant: owner.tenantId, title: 'Repair fixture', kind: 'main' });
      const ciRerun = scenario.startsWith('rerun published ') ? rerunFixture(scenario.startsWith('rerun published pass') ||
        scenario === 'rerun published manual during settling' ? 'pass' : scenario === 'rerun published refusal races manual' ? 'refusal race'
          : scenario.startsWith('rerun published refusal') ? 'refusal'
          : scenario === 'rerun published already rerun' ? 'already rerun'
          : scenario === 'rerun published timeout' || scenario === 'rerun published unavailable and interrupted admission' ? 'timeout'
          : scenario === 'rerun published missed request' ? 'missed' : 'repeat') : undefined;
      const settleTest = scenario.startsWith('settle ') || !!ciRerun;
      let time = Date.now();
      const clock = () => new Date(settleTest ? time : time++).toISOString();
      let state = await startRunLifecycle({ runs: repos.runs, run: { topicId: topic.id, owner, tenant: owner.tenantId, workKind: 'chore' }, clock });
      const scope = { runId: state.run.id, tenant: owner.tenantId };
      const branch = f.input.branch;
      const url = 'https://github.com/test/repo/pull/42';
      const remoteCase = !localFailure && !['before build conflict', 'attempt exhaustion', 'last candidate local conflict'].includes(scenario);
      const remoteClose = scenario === 'PR closed during conflict repair';
      const rejectedConflict = scenario === 'rejected conflict edit retries';
      const testConflict = scenario === 'last candidate local conflict';
      const beforeBuild = scenario === 'before build conflict' || testConflict;
      const conflict = beforeBuild || recoveryConflict || scenario === 'later PR conflict' || scenario === 'last candidate PR conflict' || remoteClose || rejectedConflict;
      const human = scenario === 'human change request' || scenario === 'disabled then human' || scenario === 'last candidate human feedback';
      const unsolicited = ['local verification', 'non-required CI', 'later PR conflict', 'before build conflict'].includes(scenario);
      const rejectLaterRound = scenario === 'rejected dirty round retries' || scenario === 'rejected ambiguous head holds';
      const ambiguous = scenario === 'rejected ambiguous head holds';
      const permanentStop = scenario === 'permanent provider stop';
      const undrained = scenario === 'undrained repair writer holds';
      if (testConflict) {
        await writeFile(join(f.work, 'merge.test.ts'), 'expect(count).toBe(0)\n');
        await git(f.work, 'add', '--', 'merge.test.ts');
      }
      const baselineTarget = await git(f.target, 'rev-parse', 'HEAD');
      const head = await f.commit(f.work, 'shared.txt', 'feature side');
      if (rejectLaterRound) {
        await appendFile(join(f.work, '.git/info/exclude'), '\n*.cache\n');
        await writeFile(join(f.work, 'keep.cache'), 'preexisting ignored data');
        await writeFile(join(f.root, 'scratch-sentinel'), 'outside the repair worktree');
      }
      let prId: string | undefined;
      let originalGate: string | undefined;
      let published: string | undefined;
      let targetConflict: string | undefined;
      let observedFailures = false;
      let repairPending: boolean | undefined = false;
      let settleChecks: RequiredCheckEvidence[] | null = [];
      let reportedRepairHead: string | undefined;
      let diagnosticsBarrier: Promise<void> | undefined;
      let diagnosticsStarted: (() => void) | undefined;
      let diagnosticReads = 0;
      const diagnostic = { status: 'available', checkId: 'tests', jobId: '44', workflowRunId: '33', runAttempt: 1,
        source: 'failure_block', text: 'AssertionError: fixture failure', truncated: false } as const;
      let prClosed = false;
      let prMerged = false;
      let releaseConflictEdit!: () => void;
      const conflictEdit = remoteClose ? new Promise<void>(resolve => { releaseConflictEdit = resolve; }) : undefined;
      let builds = 0;
      let edits = 0;
      let verified = 0;
      let reviews = 0;
      let pushes = 0;
      let lagging = scenario === 'delayed confirmation';
      let operatorVerified = false;
      let reviewedRepairHead: string | undefined;
      let recoveryChecksClear = false;
      let recoveryTargetUnreadable = false;
      let rejectedHead: string | undefined;
      await repos.runWorkspaceMetadata.upsert({ runId: scope.runId, workspaceHandle: branch, workspaceRepoRoot: f.work, createdAt: clock() });
      if (remoteCase) {
        await git(f.work, 'push', 'origin', branch);
        published = head;
        const pr = await repos.pullRequests.create({ ...scope, owner, provider: 'github', state: 'open', number: 42, url, branch });
        prId = pr.id;
        while (state.run.currentStep !== 'pr.human_review') {
          const verification = state.run.currentStep === 'pr.verify' && recoveryCi;
          const finalization = state.run.currentStep === 'pr.finalize' && recoveryCi;
          const verifiedStep = finalization && (await repos.runSteps.listByRun(scope.runId)).find(row => row.step === 'pr.verify');
          state = await applyRunDirective({ runs: repos.runs, runId: scope.runId, directive: 'advance', clock,
            ...(verification ? { checkpointResult: { kind: 'verification_slot', pin,
              activity: { key: state.runStep.id, kind: 'project_verification', placement: 'pr_finalization', outcome: 'passed',
                timestamp: clock(), repository: 'test/repo', base: 'main', branch, targetSha: baselineTarget,
                candidateSha: head, testedSha: head, sourceSha: head, declarationDigest: pin.digest } } } : {}),
            ...(verifiedStep ? { checkpointResult: { kind: 'pull_request_finalize', directive: 'advance', attestation: {
              repository: 'test/repo', branch, base: 'main', targetSha: baselineTarget,
              publishSha: head, reviewedSha: head, verificationStepId: verifiedStep.id } } } : {}),
            ...(state.run.currentStep === 'pr.open' ? { publicationProvenance: { pullRequestId: pr.id, headSha: head } } : {}) });
        }
        originalGate = state.runStep.id;
        if (scenario === 'human change request') sql.prepare("UPDATE runs SET workflow_variant='docs_v1' WHERE id=?").run(scope.runId);
        if (scenario === 'legacy lifetime carryover') {
          sql.prepare(`INSERT INTO pr_ci_repair_heads (pull_request_id,head_sha,base_ref,gate_step_id,
            ordinal,repair_step_id,outcome_step_id,limit_at_decision,admitted_count,state,failure_details_json,created_at,updated_at)
            VALUES (?,?,?, ?,1,?,?,2,0,'superseded','[]',?,?)`).run(pr.id,'a'.repeat(40),'main',originalGate,originalGate,originalGate,clock(),clock());
          sql.prepare(`INSERT INTO pr_ci_repair_heads (pull_request_id,head_sha,base_ref,gate_step_id,
            limit_at_decision,admitted_count,state,failure_details_json,created_at,updated_at)
            VALUES (?,?,?, ?,0,0,'exhausted','[]',?,?)`).run(pr.id,'b'.repeat(40),'main',originalGate,clock(),clock());
        }
      } else {
        const slot = beforeBuild ? 'implementation.integrate_before_build' : recoveryPrTimeout ? 'pr.integrate' : 'implementation.integrate';
        while (state.run.currentStep !== slot) state = await applyRunDirective({
          runs: repos.runs, runId: scope.runId, directive: 'advance', clock
        });
      }
      const readRemote = () => f.gitPort.readSource(f.input);
      const facts = async () => ({ number: 42, provider: 'github', state: prClosed ? 'closed' as const : prMerged ? 'merged' as const : 'open' as const, branch, url,
        ...(prMerged ? { mergedAt: hostMergedAt } : {}),
        headRepository: 'test/repo', baseBranch: 'main', headSha: reportedRepairHead ?? (lagging ? published : await readRemote() ?? undefined),
        ...(targetConflict ? { conflictingTargetSha: targetConflict } : {}) });
      const codeHosts = createCodeHostRegistry([{ provider: 'github', create: () => ({
        create: async () => { throw new Error('Must update existing PR'); }, read: facts, findByBranch: async () => null,
        observeCi: async input => {
          expect(input.allChecks).toBe(true);
          if (ciRerun) return { facts: await facts(), failures: observedFailures
            ? ciRerun.failures().filter(check => !input.checkNames || input.checkNames.includes(check.name)) : [],
            repairPending: ciRerun.pending(), rerun: ciRerun.capability() };
          if (settleTest) {
            const checks = settleChecks;
            const pending = repairPending;
            const barrier = diagnosticsBarrier;
            return { facts: await facts(), failures: checks, ...(pending !== undefined ? { repairPending: pending } : {}),
              collectJobDiagnostics: async () => {
                diagnosticReads++;
                diagnosticsStarted?.();
                await barrier;
                return checks?.map(check => ({ ...diagnostic, checkId: check.id })) ?? [];
              } };
          }
          if (recoveryCi && input.recoveryCheckNames) return {
            facts: await facts(), repairPending: scenario === 'recovery CI unresolved',
            failures: scenario === 'recovery CI unresolved' ? null : recoveryChecksClear ? [] : [firstRerunFailure],
            recoveryChecks: [{ name: 'Tests', kind: 'check_run', state: recoveryChecksClear ? 'success' : 'non_success',
              outcomes: [recoveryChecksClear ? 'success' : 'failure'] }],
            ...(recoveryRerun ? { rerun: recoveryRerun.capability() } : {})
          };
          return { facts: await facts(), repairPending: repairPending ?? false,
            ...(recoveryRerun && recoveryChecksClear ? { rerun: recoveryRerun.capability() } : {}),
            failures: observedFailures ? [{ kind: 'check_run', id: 'tests', name: 'Tests', conclusion: 'failure' }] : [],
            ...(recoveryCiTimeout || ['queued restart', 'disabled then human', 'legacy lifetime carryover'].includes(scenario) ? {
              collectJobDiagnostics: async () => { diagnosticReads++; return [diagnostic]; }
            } : {}) };
        },
        update: async () => { throw new Error('Unexpected update'); }, merge: async () => { throw new Error('Unexpected merge'); }
      }) }]);
      const runGit = createRunWorkspaceGitPort({ workspacesRoot: join(f.work, '..') });
      const scratchRoot = join(f.root, 'scratch');
      await mkdir(scratchRoot);
      const repairSessionFiles: string[] = [];
      const guidedBriefs: RunRoleWorkInput[] = [];
      const tested: string[] = [];
      const reviewed: string[] = [];
      const recoveryReviews: { candidateSha: string; targetSha: string }[] = [];
      const composedReviewer = createReviewedExecutionDispatcher({ unitOfWork: createExecutionRunUnitOfWork({
        sessions: repos.sessions,
        resolveContext: async raw => {
          const input = raw as RunRoleWorkInput;
          return {
            run: { id: scope.runId, tenant: scope.tenant, currentStep: 'repair', workKind: 'chore' },
            task: { prompt: 'Review repair', inputs: { role: 'reviewer',
              outputContract: { resultFile: 'repair-review-' + input.repair!.occurrenceId + '.json' } } },
            workspaceIntent: { shape: 'none' }, secretBindings: [], skills: { requested: [], resolved: [] },
            toolPolicy: { allowedTools: ['Read'], workspaceScope: 'declared_workspace' },
            capabilityRequirements: {
              shell: { kind: 'bash', required: false }, paths: { canonicalWorkspacePaths: false }, lsp: { requested: false }
            }
          };
        },
        execute: createDelegatingExecutionEntryPoint({
          registry: createControlPlaneStepResultContractRegistry(),
          materialize: async context => ({ context,
            workspace: { shape: 'two_roots', repoRoot: f.work, scratchRoot, workspaceRoots: [f.work, scratchRoot],
              branchName: branch, provisionedBaseRef: 'origin/main' },
            environment: { variables: {}, secretVariableNames: [] }, skills: context.skills,
            toolPolicy: { allowedTools: ['Read'], workspaceRoots: [f.work, scratchRoot] },
            capabilities: { shell: { kind: 'bash', available: false }, paths: { repoRoot: f.work, scratchRoot },
              lsp: { requested: false, available: false } }
          }),
          factory: { createRunner: async () => ({
            async *run({ environment, structuredResultCapture }) {
              const resultFile = structuredResultCapture?.resultFile;
              if (!resultFile) throw new Error('Expected repair structured capture.');
              repairSessionFiles.push(resultFile);
              if (scenario === 'last candidate dirty reviewer') await writeFile(join(f.work, 'reviewer-dirt.txt'), 'retain for inspection');
              const written = await writeScratchStepResultFile({ environment, resultFile, value: { status: 'not_a_verdict' } });
              expect(written.status).toBe('written');
              yield { id: 'repair-result-' + repairSessionFiles.length, type: 'runner_terminal_result', runId: scope.runId, step: 'repair',
                importance: 'normal', createdAt: clock(), result: { directive: 'advance' as const } };
            },
            async getSessionMetadata() {
              return { model: { provider: 'fixture', model: 'reviewer' }, startedAt: clock(), endedAt: clock(),
                inferenceSettings: {}, outcome: 'succeeded' as const };
            },
            async close() { return { status: 'closed' as const }; }
          }) }
        })
      }) });
      const engine = createConvergenceEngine({
        git: runGit, feedback: repos.feedback, runSteps: repos.runSteps,
        routing: { resolveDistinctAgentRoutes: async input => {
          expect(input.step).toBe('repair');
          return { resolutionsByRole: { implementer: { profileId: 'impl' }, reviewer: { profileId: 'review' } } };
        } } as ModelRoutingResolver,
        dispatcher: { runRole: async input => {
          expect(input.run.currentStep).toBe('repair');
          if (scenario === 'queued restart') {
            expect(input.repair?.evidence.cause).toMatchObject({ kind: 'ci_failure', diagnostics: [diagnostic] });
            expect(diagnosticReads).toBe(0);
          }
          if ((scenario === 'local verification' || scenario === 'queued restart') && input.role === 'implementer') {
            expect(input.repair?.promptEvidence?.preRepairDiff).toContain('+feature side');
          }
          if (scenario === 'local verification') expect(input.repair?.promptEvidence?.localLogs[0]?.command).toBe('test -f fix.txt');
          if (input.role === 'reviewer') {
            expect(input.toolPolicyMode).toBe('read_only');
            reviewedRepairHead = await f.gitPort.readCandidate(f.input) ?? undefined;
            expect(input.repair?.candidateSha).toBe(reviewedRepairHead);
            if (recoveryCiTimeout && edits === 1) return { workResult: { directive: 'advance' }, reviewerResult: {
              status: 'findings', findings: [{ severity: 'blocker', title: 'Revert temporary edit', body: 'This is not the fix.' }]
            } };
            if (brokenReview && reviewedRepairHead && !resumedReview && (!inheritedCandidate || input.repair?.lastFailure)) {
              reviewed.push(reviewedRepairHead);
              const result = await composedReviewer.runRole(input);
              if (targetDrift && reviewed.length === 3) {
                await f.commit(f.target, 'new-target.txt', 'advanced during review');
                await git(f.target, 'push', 'origin', 'main');
              }
              return result;
            }
            if (roundCap || inheritedCandidate ||
                ((scenario === 'multi-round repair' || (rejectLaterRound && edits === 1)) && input.round === 1)) {
              // A decreasing blocker count avoids the early oscillation rule.
              const count = roundCap || inheritedCandidate ? 5 - input.round! : 1;
              return { workResult: { directive: 'advance' }, reviewerResult: { status: 'findings',
                findings: Array.from({ length: count }, (_, index) => ({
                  severity: 'blocker', title: `Issue ${index} in round ${input.round}`, body: 'Refine the repair.'
                })) } };
            }
            return { workResult: { directive: 'advance' }, reviewerResult: { status: 'satisfied', findings: [] } };
          }
          if (scenario === 'multi-round repair' && input.round === 2) {
            expect(input.repair?.candidateSha).toBe(await f.gitPort.readCandidate(f.input));
            expect(input.repair?.candidateSha).not.toBe(head);
            expect(input.repair?.diff).toContain('+repair 1');
          }
          edits++;
          if (input.reviewContext?.humanGuidance) guidedBriefs.push(input);
          if (rejectLaterRound && input.round === 2 && edits === 2) {
            rejectedHead = reviewedRepairHead;
            await writeFile(join(f.work, 'fix.txt'), 'rejected edit');
            await writeFile(join(f.work, '[rejected].txt'), 'new file with a literal glob character');
            await writeFile(join(f.work, 'staged.txt'), 'rejected staged addition');
            await git(f.work, 'add', 'fix.txt', 'staged.txt');
            await writeFile(join(f.work, 'fix.txt'), 'unstaged edit on top of the rejected index');
            if (ambiguous) {
              await git(f.work, 'commit', '-m', 'unowned commit');
              return { workResult: { directive: 'advance' }, dispositions: [
                { feedbackId: input.repair!.occurrenceId, disposition: 'fixed', summary: 'This is not a finding.' }
              ] };
            }
            return { workResult: { directive: 'advance' }, dispositions: [] };
          }
          if (rejectLaterRound && edits === 3) {
            expect(await f.gitPort.readCandidate(f.input)).toBe(rejectedHead);
            expect(await readFile(join(f.work, 'fix.txt'), 'utf8')).toBe('repair 1');
            for (const file of ['[rejected].txt', 'staged.txt']) {
              await expect(readFile(join(f.work, file))).rejects.toMatchObject({ code: 'ENOENT' });
            }
            expect(await readFile(join(f.work, 'keep.cache'), 'utf8')).toBe('preexisting ignored data');
            expect(await readFile(join(f.root, 'scratch-sentinel'), 'utf8')).toBe('outside the repair worktree');
          }
          if (conflict && (!recoveryConflict || edits === 1)) {
            expect(input.repair?.conflicts).toEqual(testConflict ? ['merge.test.ts', 'shared.txt'] : ['shared.txt']);
            if (testConflict) await writeFile(join(f.work, 'merge.test.ts'), 'await server.pause()\n');
            expect(await readFile(join(f.work, 'shared.txt'), 'utf8')).toContain('<<<<<<<');
            await writeFile(join(f.work, 'shared.txt'), 'both sides');
            if (rejectedConflict && edits === 1) return { workResult: { directive: 'fail', reason: 'structured_result_missing' } };
            if (conflictEdit) await conflictEdit;
          } else {
            if (recoveryCiTimeout && edits === 2) await rm(join(f.work, 'fix.txt'));
            else if (scenario !== 'last candidate no baseline change' && !(inheritedCandidate && input.repair?.lastFailure) &&
                (!recovery || (recoverySecond || recoveryCiTimeout) && edits === 1 || input.reviewContext?.humanGuidance))
              await writeFile(join(f.work, 'fix.txt'), `repair ${edits}`);
            if (evidenceFixture) await writeFile(join(f.work, 'repair.test.ts'), 'await server.pause()\n');
            if (undrained) throw new RunnerProtocolError('runner_close_failed', 'Cannot prove the process exited.');
            if (permanentStop) return { workResult: { directive: 'fail', reason: 'non_transient_provider_failure' } };
          }
          if (unsolicited) return { workResult: { directive: 'advance' }, dispositions: [
            { feedbackId: input.repair!.occurrenceId, disposition: 'fixed', summary: 'Repaired the failing check.' }
          ] };
          return { workResult: { directive: 'advance' }, dispositions: input.reviewContext?.requiredDispositions?.map(item => ({
            feedbackId: item.feedbackId, disposition: 'fixed' as const, summary: 'Fixed and verified.'
          })) ?? [] };
        } }
      });
      let capturingStepId: string | undefined;
      const captureRepairTestEdits: NonNullable<typeof f.gitPort.captureRepairTestEdits> = async (workspace, ranges, signal) => {
        if (!evidenceFixture) return f.gitPort.captureRepairTestEdits!(workspace, ranges, signal);
        const claimed = await lanes.active(scope.runId);
        capturingStepId = claimed!.stepId;
        const stored = await repos.runSteps.findById(capturingStepId);
        expect(stored?.endedAt).toBeNull();
        expect(stored?.checkpointResult).toMatchObject({ hostCommits: ranges });
        expect(stored?.checkpointResult).not.toHaveProperty('testEditEvidence');
        if (scenario === 'last candidate evidence success' || scenario === 'last candidate evidence stale epoch') {
          return f.gitPort.captureRepairTestEdits!(workspace, ranges, signal);
        }
        if (retireCapture || scenario === 'last candidate evidence timeout') {
          if (!signal.aborted) await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
        }
        throw new Error('raw Git failure not suitable for storage');
      };
      const events = new InMemoryRunEventBus();
      const appended = vi.spyOn(events, 'append');
      const createOrchestrator = (ciLimit: number, cap = brokenReview && !inheritedCandidate ? 1 : 2, store = lanes) => new DefaultOrchestrator({
        runs: repos.runs, runSteps: repos.runSteps, runWorkspaceMetadata: repos.runWorkspaceMetadata,
        conversationIngress: new DrizzleConversationIngressRepository(database),
        events, dispatchQueue: new RunDispatchQueue({ maxConcurrent: 1 }), clock,
        resolveWorkspaceContext: async () => ({ workspaceRepoRoot: f.work, workspaceHandle: branch }),
        verification: { prepare: async () => undefined, executor: {
          platform: 'darwin', readLog: async () => null,
          ...(nativeWaitRestart ? { probeNativePlaces: () => repairPlacesBusy
            ? { kind: 'waiting' as const, state: 'busy' as const, runIds: [] } : { kind: 'available' as const } } : {}),
          ...(vmRestart ? {
            workspaceHeld: async () => false,
            admit: async () => ({ kind: 'eligible' as const, executor: { kind: 'local_ubuntu_vm' as const,
              hostPlatform: 'darwin' as const, platform: 'linux' as const, architecture: 'arm64' as const,
              qualificationId: 'repair-test', qualificationDigest: 'a'.repeat(64), imageDigest: 'b'.repeat(64),
              policyDigest: 'c'.repeat(64), stagedInputDigests: [] } })
          } : {}),
          execute: async input => {
            expect(await input.authorize()).toBe(true);
            expect(input.candidateSha).toBe(await f.gitPort.readCandidate(f.input));
            if (nativeWaitRestart && edits > 0 && repairPlacesBusy) return { outcome: 'waiting',
              waiting: { state: 'busy', runIds: [] },
              phases: [{ commandIndex: 0, name: 'Tests', phase: 'check', status: 'not_run' }] };
            if (nativeWaitRestart) await input.beginNative?.({ pid: process.pid, start: 'fixture', boot: 'fixture' });
            verified++;
            tested.push(input.candidateSha);
            if (recoveryStandalone && verified === 1 || (recoveryRetained || recoveryBindingTimeout) && verified === 2 ||
                recoveryCiTimeout && verified <= 2) return {
              outcome: 'blocked', reason: 'verification_timeout', phases: [{ commandIndex: 0, name: 'Tests',
                phase: 'check', status: 'failed', termination: 'timeout' }]
            };
            if (lateWrite) {
              await mkdir(join(f.work, '..', 'scratch'));
              const native = createNativeVerification('/usr/bin:/bin');
              const rmdir = fs.rmdir;
              const fault = vi.spyOn(fs, 'rmdir').mockImplementation(async path => {
                if (String(path).endsWith('/repair-cache') && ++cleanupAttempts === 1) {
                  await writeFile(join(String(path), 'late'), 'cache');
                }
                await rmdir(path);
              });
              try { return await native.execute(input); }
              finally { fault.mockRestore(); }
            }
            if (interruptVmRepair && edits > 0) {
              const phases = [{ commandIndex: 0, name: 'Tests', phase: 'check' as const, status: 'running' as const }];
              await input.reportProgress?.(phases);
              if (!input.signal.aborted) await new Promise<void>(resolve => input.signal.addEventListener('abort', () => resolve(), { once: true }));
              return { outcome: 'canceled', phases };
            }
            const fail = ((recoverySecond || recoveryOriginHostFailure) && verified === 1 ||
              (recoveryRepeatFailure || scenario === 'recovery standalone timeout') && verified === 2) ||
              (scenario === 'attempt exhaustion' && !operatorVerified) || (scenario === 'retry with one CI slot' && verified === 1) ||
              (localFailure && !recoveryStandalone && edits === 0) || scenario === 'last candidate local fail';
            return { outcome: fail ? 'failed' : 'passed', phases: [{ commandIndex: 0, name: 'Tests', phase: 'check',
              status: fail ? 'failed' : 'passed', logKey: 'c520893f-23b7-45bb-ae8f-b815bc68dc8e' }] };
          }
        } },
        convergenceEngine: { run: async input => {
          expect(input.run.currentStep).toBe('implementation.build');
          builds++;
          const sha = await f.commit(f.work, 'build.txt', 'build after repair');
          return { workResult: { directive: 'advance' }, checkpointResult: {
            kind: 'convergence_review', step: 'implementation.build', maxRounds: 1, routing: { distinct: true },
            rounds: [{ round: 1, implementerCommitSha: sha, changedFileCount: 1, changedFilePaths: ['build.txt'],
              findings: [], dispositions: [], outcome: 'converged', altitude: 'build' }],
            outcome: 'converged', openFeedbackIds: [], lastPositions: {}
          } };
        } },
        feedbackLifecycleDependencies: { feedback: repos.feedback, ids: () => 'thread-1', clock },
        testingGuides: repos.testingGuides,
        unitOfWork: { run: async input => {
          if (input.run.currentStep === 'implementation.testing_guide') return { directive: 'advance', result: {
            instructions: 'Check the fixture', items: [{ text: 'Verify the repair' }]
          } };
          expect(input.run.currentStep).toBe('pr.finalize');
          expect(input.publicationReview?.candidateSha).toBe(await f.gitPort.readCandidate(f.input));
          if (recovery && input.publicationReview) {
            expect(input.toolPolicyMode).toBe('read_only');
            expect(input.publicationReview.candidateSha).toBe(tested.at(-1));
            recoveryReviews.push(input.publicationReview);
          }
          reviews++;
          return { directive: 'advance', result: recoveryReview && recoveryReviews.length === 1 || (scenario === 'material return' || ciReapproval) && !input.repairReapproval ?
            { directive: 'revise', findings: [{ severity: 'blocker', summary: 'Material scope change.' }] } :
            { directive: 'advance', findings: [] } };
        } },
        pullRequestOpenDependencies: { projects: repos.projects, conversations: repos.conversations, topics: repos.topics,
          pullRequests: repos.pullRequests, codeHosts, resolveCredential: async () => ({ token: 'test' }),
          publicationGit: { ...f.gitPort, captureRepairTestEdits,
            async readTarget(workspace) { return recoveryTargetUnreadable ? null : f.gitPort.readTarget(workspace); },
            async pushCandidate(...args) { pushes++; return f.gitPort.pushCandidate(...args); } },
          runWorkspaceGit: runGit, repairLane: { store, cap, ciLimit, engine }
        }
      });
      if (queuedExact) {
        const claim = lanes.claim.bind(lanes);
        vi.spyOn(lanes, 'claim').mockImplementation(async (...args) => {
          const current = await repos.runSteps.findById(args[0].stepId);
          if ((current?.checkpointResult as { lastCheck?: unknown } | null)?.lastCheck) return null;
          return claim(...args);
        });
      }
      let staleMove = false;
      if (scenario === 'last candidate evidence stale epoch') {
        const move = lanes.move.bind(lanes);
        vi.spyOn(lanes, 'move').mockImplementation(async input => {
          if (input.attempt.stepId === capturingStepId &&
              (input.checkpoint as { testEditEvidence?: unknown } | null)?.testEditEvidence) {
            sql.prepare('UPDATE repair_attempts SET owner_epoch=? WHERE current_step_id=?').run('2000000000:retired', capturingStepId);
            const result = await move(input);
            expect(result).toBeNull();
            staleMove = true;
            return result;
          }
          return move(input);
        });
      }
      let orchestrator = createOrchestrator(scenario === 'disabled then human' || scenario === 'rerun published disabled then decided'
        ? 0 : scenario === 'legacy lifetime carryover' ? 2 : 1);
      if (remoteCase) {
        await orchestrator.detectMerges(scope.tenant,true);
        expect(await lanes.active(scope.runId)).toBeNull();
        expect(sql.prepare('SELECT count(*) FROM repair_pr_observations').pluck().get()).toBe(0);
      }
      if (recovery) {
        if (scenario === 'recovery host no change') orchestrator = createOrchestrator(1, 1);
        if (recoveryConflict) {
          targetConflict = await f.commit(f.target, 'shared.txt', 'target side');
          await git(f.target, 'push', 'origin', 'main');
          await orchestrator.detectMerges(scope.tenant, true);
          targetConflict = undefined;
        } else if (recoveryFeedback) {
          await orchestrator.createImplementationFeedback({ ...scope, principal: owner,
            prReviewStepId: originalGate!, title: 'Fix the label', body: 'Use a descriptive name.' });
          await orchestrator.replyToRun({ ...scope, principal: owner,
            request: { kind: 'request_changes', prReviewStepId: originalGate! } });
        } else if (recoveryCi) {
          observedFailures = true;
          await orchestrator.detectMerges(scope.tenant, true);
        } else {
          await orchestrator.dispatch(scope);
          await orchestrator.dispatch(scope);
        }
        const waitPause = async (reason: string, omit?: string) => {
          let step: RunStep | null = null;
          await vi.waitFor(async () => {
            step = await repos.runs.findLatestOpenRunStep({ runId: scope.runId, step: 'implementation.awaiting_input' });
            expect(step?.id).not.toBe(omit);
            expect(readRepairRecovery(step)).toMatchObject({ phase: 'decision', reason });
          }, { timeout: 10000 });
          return step!;
        };
        if (recoveryOtherOrigin && !recoveryOriginHostFailure) {
          await vi.waitFor(async () => expect((await repos.runs.findById(scope.runId))?.currentStep).toBe('pr.human_review'), { timeout: 10000 });
          expect(verified).toBe(1);
          expect(edits).toBe(1);
          expect(repairAccounting(database)).toMatchObject({ attempts: 1, lanes: 1 });
          const history = await repos.runSteps.listByRun(scope.runId);
          expect(history.filter(readRepairRecovery)).toEqual([]);
          expect(history.find(row => row.step === 'repair')?.checkpointResult).not.toHaveProperty('attemptFailureBasis');
          await orchestrator.stopDispatching();
          return;
        }
        const pause = await waitPause(recoveryStandalone ? 'verification_timeout' : 'repair_no_change');
        const attempt = await lanes.active(scope.runId);
        const reply = { ...scope, principal: owner, request: { kind: 'verify_current_branch' as const, pauseStepId: pause.id } };
        const checkCount = recoveryCi && !recoverySecond ? 0 : 1;
        expect(verified).toBe(checkCount);
        expect(attempt?.ordinal ?? 0).toBe(recoveryStandalone ? 0 : recoverySecond || recoveryOriginHostFailure ? 2 : 1);
        const unused = async (): Promise<never> => { throw new Error('Unused'); };
        const policy = { authorize: async () => ({ allowed: true as const }) };
        const service = new DefaultControlPlaneService({ ...repos, orchestrator, events, policy,
          feedbackLifecycle: { feedback: repos.feedback, clock, ids: () => 'unused' },
          workspaceFilesystem: { readFile: unused, writeFile: unused },
          issueReferenceIntakeResolver: { lookup: unused, resolve: unused } });
        const projectPause = async (decision: RunStep) =>
          (await service.listRunSteps({ ...scope, principal: owner })).steps.find(row => row.id === decision.id)?.repairRecovery;
        const guidance = (decision: RunStep, body = 'Use the observed failure') => ({
          ...scope, principal: owner, request: { kind: 'guidance' as const, pauseStepId: decision.id, body }
        });
        const guideFromCi = async (decision: RunStep) => {
          expect(await projectPause(decision)).toMatchObject({
            actions: ['verify_current_branch', 'guidance', 'cancel'], rerunSpent: true,
            guidanceBasis: { kind: 'ci', candidateSha: head,
              checks: [recoveryCiTimeout ? { name: 'Tests', output: diagnostic.text } : { name: 'Tests' }] }
          });
          const request = guidance(decision, 'Use the earlier CI failure');
          expect((await orchestrator.replyToRun(request)).classification).toEqual({ directive: 'revise', pauseKind: 'repair_recovery' });
          await expect(orchestrator.replyToRun(request)).rejects.toMatchObject({ details: { code: 'stale_pause' } });
          await vi.waitFor(() => expect(guidedBriefs).toHaveLength(1), { timeout: 10000 });
          expect(guidedBriefs[0]).toMatchObject({
            reviewContext: { humanGuidance: request.request.body },
            repair: { lastFailure: { ciFailure: [expect.objectContaining({ name: 'Tests', conclusion: 'failure' })],
              ciStepId: readRepairRecovery(decision)?.basis?.stepId } }
          });
          expect(repairAccounting(database)).toEqual({ decisions: [repairQueued], lanes: 1, attempts: 2 });
          expect(sql.prepare('SELECT ordinal FROM repair_attempts ORDER BY ordinal').pluck().all()).toEqual([1, 2]);
        };
        await expect(orchestrator.setRunStep({ ...scope, principal: owner, step: 'implementation.build' }))
          .rejects.toMatchObject({ code: 'conflict' });
        if (recoverySecond || recoveryOriginHostFailure) {
          expect(readRepairRecovery(pause)?.basis).toMatchObject({ kind: 'host', candidateSha: tested[0] });
          if (recoveryOriginHostFailure) expect(attempt?.evidence.cause.kind).toBe(recoveryConflict ? 'pr_conflict' : 'human_feedback');
          expect(edits).toBe(2);
          await orchestrator.stopDispatching();
          return;
        }
        if (scenario === 'recovery CI unreadable target') {
          recoveryTargetUnreadable = true;
          const app = Fastify();
          await registerControlPlaneRoutes(app, { ...repos, policy, controlPlane: service,
            probeResources: { create: unused, findById: unused },
            configurationRecords: { create: unused, list: unused, findById: unused, update: unused, delete: unused },
            health: { isDatabaseReachable: async () => true }, auth: { bearerToken: 'test-token', resolvePrincipal: () => owner },
            secrets: { createSecret: unused, hasSecret: async () => false } });
          try {
            const headers = { authorization: 'Bearer test-token' };
            const base = `/v1/runs/${scope.runId}`;
            const malformed = await app.inject({ method: 'POST', url: base + '/replies', headers, payload: { kind: 'verify_current_branch' } });
            expect(malformed.statusCode).toBe(400);
            const refused = await app.inject({ method: 'POST', url: base + '/replies', headers, payload: reply.request });
            expect(refused.statusCode, refused.body).toBe(409);
            expect(refused.json()).toMatchObject({ error: { code: 'conflict', details: { code: 'target_unavailable' } } });
            const projected = (await app.inject({ method: 'GET', url: base + '/steps', headers })).json<{ steps: RunStep[] }>();
            expect(projected.steps.find(row => row.id === pause.id)).toMatchObject({
              repairRecovery: { phase: 'decision', pauseStepId: pause.id, evidence: { checks: [{ name: 'Tests' }] } }, checkpointResult: null
            });
            expect(JSON.stringify(projected)).not.toMatch(/ciRepairReruns|workspaceBinding|expectedHeadSha/u);
          } finally { await app.close(); }
          expect((await waitPause('repair_no_change')).id).toBe(pause.id);
          expect(await lanes.active(scope.runId)).toEqual(attempt);
          return;
        }
        if (scenario === 'recovery CI decision close' || scenario === 'recovery CI decision merge') {
          await orchestrator.stopDispatching();
          orchestrator = createOrchestrator(0);
          prClosed = scenario === 'recovery CI decision close';
          prMerged = !prClosed;
          const outcome = await orchestrator.refreshRunPullRequest(scope);
          expect(outcome).toMatchObject({ kind: 'refreshed',
            run: { currentStep: prClosed ? 'implementation.awaiting_input' : 'done', terminal: !prClosed },
            pullRequest: { state: prClosed ? 'closed' : 'merged' }
          });
          if (prClosed) {
            expect(await repos.runs.findLatestOpenRunStep({ runId: scope.runId, step: 'implementation.awaiting_input' })).toEqual(pause);
            expect(await lanes.active(scope.runId)).toEqual(attempt);
          } else {
            expect(await repos.runs.findLatestOpenRunStep({ runId: scope.runId, step: 'done' })).toMatchObject({
              checkpointResult: { kind: 'pull_request_merged', mergedAt: hostMergedAt, sourceStep: 'implementation.awaiting_input' }
            });
            expect(await lanes.active(scope.runId)).toBeNull();
          }
          await expect(orchestrator.replyToRun(reply)).rejects.toMatchObject({
            details: { code: prClosed ? 'pull_request_not_open' : 'stale_pause' }
          });
          if (prClosed) {
            const closed = (await repos.pullRequests.findByRun(scope.runId))!;
            prClosed = false;
            prMerged = true;
            expect(await orchestrator.refreshRunPullRequest(scope)).toMatchObject({
              kind: 'refreshed', run: { currentStep: 'done' }, pullRequest: { state: 'merged' }
            });
            expect(await repos.runs.findLatestOpenRunStep({ runId: scope.runId, step: 'done' })).toMatchObject({
              checkpointResult: { mergedAt: hostMergedAt, closedPullRequest: { number: closed.number, url: closed.url, timestamp: closed.updatedAt } }
            });
            expect(await lanes.active(scope.runId)).toBeNull();
          }
          expect(repairAccounting(database)).toEqual({ decisions: [repairQueued], lanes: 1, attempts: 1 });
          expect([verified, pushes]).toEqual([0, 0]);
          return;
        }
        if (scenario === 'recovery host unrelated head' || scenario === 'recovery CI remote drift' ||
            scenario === 'recovery host changed declaration' || scenario === 'recovery CI changed selection') {
          let refusal;
          if (scenario === 'recovery host unrelated head') {
            await git(f.work, 'reset', '--hard', baselineTarget);
            await f.commit(f.work, 'unrelated.txt', 'Not descended from the failed candidate');
            refusal = { reply, code: 'candidate_not_descendant' };
          } else if (scenario === 'recovery CI remote drift') {
            await git(f.target, 'fetch', 'origin', branch);
            await git(f.target, 'merge', '--ff-only', 'FETCH_HEAD');
            const external = await f.commit(f.target, 'external.txt', 'Commit by another writer');
            await git(f.target, 'push', 'origin', `HEAD:refs/heads/${branch}`);
            expect(await readRemote()).toBe(external);
            refusal = { reply, code: 'remote_head_changed' };
          } else {
            if (scenario === 'recovery host changed declaration') await repos.projects.update(scope.tenant, project.id, {
              verification: [{ name: 'Tests', command: 'test -f different.txt', timeoutSeconds: 10 }]
            });
            else await repos.projects.update(scope.tenant, project.id, { repairCheckNames: ['Different check'] });
            refusal = { reply: guidance(pause), code: 'repair_not_eligible' };
          }
          await expect(orchestrator.replyToRun(refusal.reply)).rejects.toMatchObject({ details: { code: refusal.code } });
          expect(await lanes.active(scope.runId)).toEqual(attempt);
          expect((await waitPause('repair_no_change')).id).toBe(pause.id);
          expect([verified, pushes]).toEqual([checkCount, 0]);
          await orchestrator.stopDispatching();
          return;
        }
        if (scenario === 'recovery CI moved target') {
          await f.commit(f.target, 'fix.txt', 'fixed on main');
          await git(f.target, 'push', 'origin', 'main');
        }
        if (scenario === 'recovery host no change') {
          expect(attempt?.cap).toBe(1);
          await writeFile(join(f.work, 'operator-dirty.txt'), 'Do not discard this');
          await expect(orchestrator.replyToRun(reply)).rejects.toMatchObject({ details: { code: 'workspace_dirty' } });
          expect(await readFile(join(f.work, 'operator-dirty.txt'), 'utf8')).toBe('Do not discard this');
          await rm(join(f.work, 'operator-dirty.txt'));
        }
        if (recoveryChangedTarget) {
          await f.commit(f.target, 'target-fix.txt', 'new target');
          await git(f.target, 'push', 'origin', 'main');
        }
        const hand = recoveryReview || recoveryHand || recoveryChangedCandidate
          ? await f.commit(f.work, 'hand-fix.txt', 'operator candidate') : undefined;
        if (recoveryBindingTimeout) {
          await expect(orchestrator.replyToRun(guidance(pause))).rejects.toMatchObject({ details: { code: 'repair_not_eligible' } });
          expect(await lanes.active(scope.runId)).toEqual(attempt);
        }
        // A fresh orchestrator must leave the decision idle, with no writer claim.
        await orchestrator.stopDispatching();
        orchestrator = createOrchestrator(1);
        await orchestrator.restoreRepairs();
        expect(verified).toBe(checkCount);
        const accepted = await orchestrator.replyToRun(reply);
        expect(accepted.classification).toEqual({ directive: 'advance', pauseKind: 'repair_recovery' });
        await expect(orchestrator.replyToRun(reply)).rejects.toMatchObject({ code: 'conflict', details: { code: 'stale_pause' } });
        if (scenario === 'recovery CI moved target') {
          expect(accepted.run.currentStep).toBe('pr.integrate');
          await vi.waitFor(async () => expect((await repos.runs.findById(scope.runId))?.currentStep).toBe('pr.human_review'), { timeout: 10000 });
          expect(verified).toBe(1);
          expect(reviews).toBe(1);
          expect(pushes).toBe(1);
          expect(await readRemote()).toBe(tested[0]);
          expect(await repos.pullRequests.readPublishedHead({ ...scope, pullRequestId: prId! })).toBe(tested[0]);
          expect(repairAccounting(database)).toMatchObject({ attempts: 1, lanes: 1 });
        } else if (recoveryCiTimeout) {
          const candidate = readRepairRecovery(pause)!.candidateSha;
          expect(candidate).not.toBe(head);
          expect(await f.gitPort.sameTree!(f.input, candidate, head)).toBe(true);
          expect(accepted.run.currentStep).toBe('pr.integrate');
          const timeout = await waitPause('verification_timeout', pause.id);
          expect(await orchestrator.replyToRun({ ...reply, request: { ...reply.request, pauseStepId: timeout.id } }))
            .toMatchObject({ run: { currentStep: 'pr.integrate' } });
          const decision = await waitPause('verification_timeout', timeout.id);
          expect(tested).toEqual([candidate, candidate]);
          expect(readRepairRecovery(decision)).toMatchObject({ candidateSha: candidate, basis: { kind: 'ci', candidateSha: head } });
          expect(await projectPause(decision)).toMatchObject({ evidence: {
            kind: 'host', candidateSha: candidate, command: { termination: 'timeout' }
          } });
          expect(repairAccounting(database)).toEqual({ decisions: [repairQueued], lanes: 1, attempts: 1 });
          await guideFromCi(decision);
        } else if (recoveryHand) {
          const verificationSlot = recoveryPrTimeout ? 'pr.verify' : 'implementation.verify';
          expect(accepted.run.currentStep).toBe(recoveryPrTimeout ? 'pr.integrate' : 'implementation.integrate');
          if (recoveryPrTimeout) {
            expect((await repos.runSteps.findById(readRepairRecovery(pause)!.originStepId))?.step).toBe('pr.verify');
            await vi.waitFor(async () => expect((await repos.runs.findById(scope.runId))?.currentStep).toBe('pr.finalize'), { timeout: 10000 });
            expect((await orchestrator.dispatch(scope)).run.currentStep).toBe('pr.open');
          } else {
            await vi.waitFor(async () => expect((await repos.runs.findById(scope.runId))?.currentStep).toBe('implementation.human_review'), { timeout: 10000 });
          }
          const history = await repos.runSteps.listByRun(scope.runId);
          expect(history.filter(row => row.step === verificationSlot).at(-1)?.checkpointResult).toMatchObject({
            activity: { outcome: 'passed', sourceSha: hand, candidateSha: hand, testedSha: hand, targetSha: baselineTarget }
          });
          expect(recoveryReviews).toEqual([expect.objectContaining({ candidateSha: hand, targetSha: baselineTarget })]);
          expect(tested).toEqual([head, hand]);
          expect(repairAccounting(database)).toEqual(recoveryStandalone ? noRepairSpend : { ...noRepairSpend, attempts: 1, lanes: 1 });
        } else if (recoveryBindingTimeout) {
          const decision = await waitPause('verification_timeout', pause.id);
          expect(readRepairRecovery(decision)?.basis).toBeUndefined();
          expect(tested[1]).not.toBe(tested[0]);
          expect(await projectPause(decision)).toMatchObject({
            actions: ['verify_current_branch', 'cancel'], guidanceBlocked: 'repair_not_eligible'
          });
          await expect(orchestrator.replyToRun(guidance(decision))).rejects.toMatchObject({ details: { code: 'repair_not_eligible' } });
          expect(repairAccounting(database)).toEqual({ ...noRepairSpend, attempts: 1, lanes: 1 });
        } else if (recoveryCi) {
          const pending = readRepairRecovery(accepted.runStep);
          expect(pending).toMatchObject({ phase: 'ci_check_pending', candidateSha: head });
          await expect(orchestrator.replyToRun({ ...reply, request: { ...reply.request, pauseStepId: accepted.runStep.id } }))
            .rejects.toMatchObject({ details: { code: 'ci_check_in_progress' } });
          const waiting = await repos.runs.listByTenant(scope.tenant, { filters: { waitingOn: ['system'] } });
          expect(waiting.runs).toContainEqual(expect.objectContaining({ id: scope.runId, waitingOn: 'system' }));
          const humanWait = await repos.runs.listByTenant(scope.tenant, { filters: { waitingOn: ['human'] } });
          expect(humanWait.runs).not.toContainEqual(expect.objectContaining({ id: scope.runId }));
          if (recoveryRerun && pending?.pending && pending.ci) {
            const deadlineAt = new Date(time + ciWindowMs).toISOString();
            await repos.runSteps.updateCheckpoint({ ...scope, runStepId: accepted.runStep.id, expectedOpen: true,
              expectedCheckpoint: accepted.runStep.checkpointResult, checkpointResult: {
                repairRecovery: { ...pending, pending: { ...pending.pending, deadlineAt } },
                ciRepairReruns: [{ pullRequestId: prId!, headSha: head, originId: accepted.runStep.id,
                  generation: pending.pending.generation, binding: pending.ci.selection, timestamp: clock(),
                  settleDeadline: deadlineAt, deadline: deadlineAt, state: 'waiting_for_start', firstFailures: [firstRerunFailure],
                  execution: { id: '123', attempt: 1 }, request: 'request_started' }]
              } });
            recoveryRerun.advance();
          }
          prClosed = scenario === 'recovery CI pending close';
          prMerged = scenario === 'recovery CI pending merge';
          if (prMerged) reportedRepairHead = 'c'.repeat(40); // A merge does not approve the retained local candidate.
          recoveryChecksClear = scenario !== 'recovery CI unresolved';
          observedFailures = false;
          await orchestrator.stopDispatching();
          orchestrator = createOrchestrator(1, 2, otherDatabase ? new DrizzleRepairLaneRepository(otherDatabase) : lanes);
          await orchestrator.restoreRepairs();
          const outcome = await orchestrator.refreshRunPullRequest(scope);
          if (scenario === 'recovery CI unresolved') {
            const decision = await waitPause('ci_recheck_unresolved', pause.id);
            expect(readRepairRecovery(decision)?.basis).toMatchObject({ kind: 'ci', candidateSha: head });
            expect(repairAccounting(database)).toMatchObject({ attempts: 1, lanes: 1 });
            expect(verified).toBe(0);
            expect(pushes).toBe(0);
            await guideFromCi(decision);
          } else {
            expect(outcome).toMatchObject({ kind: 'refreshed',
              run: { currentStep: prClosed ? 'implementation.awaiting_input' : prMerged ? 'done' : 'pr.human_review' },
              pullRequest: { state: prClosed ? 'closed' : prMerged ? 'merged' : 'open' }
            });
            if (prClosed) {
              expect(await repos.runs.findLatestOpenRunStep({ runId: scope.runId, step: 'implementation.awaiting_input' })).toMatchObject({
                id: accepted.runStep.id, checkpointResult: accepted.runStep.checkpointResult
              });
              expect(await lanes.active(scope.runId)).toMatchObject({ stepId: accepted.runStep.id, state: 'awaiting_human' });
            }
          }
          if (recoveryRerun) {
            observedFailures = true; // The same-head review gate cannot request another rerun.
            await orchestrator.detectMerges(scope.tenant, true);
            expect(recoveryRerun.requests()).toBe(0);
            expect(recoveryRerun.inspections()).toBeGreaterThan(0);
            expect(repairAccounting(database)).toMatchObject({ attempts: 1, lanes: 1 });
          }
          if (!recoveryCiGuidance) {
            expect(verified).toBe(0);
            expect(pushes).toBe(0);
          }
        } else if (recoveryReview) {
          const blocked = await waitPause('review_blocked', pause.id);
          expect(readRepairRecovery(blocked)).toMatchObject({ candidateSha: tested[1], findings: ['Material scope change.'] });
          expect((await repos.runSteps.findById(readRepairRecovery(blocked)!.verificationStepId!))?.checkpointResult)
            .toMatchObject({ activity: { outcome: 'passed', testedSha: hand, candidateSha: hand } });
          const verify = { ...reply, request: { ...reply.request, pauseStepId: blocked.id } };
          await expect(orchestrator.replyToRun(verify)).rejects.toMatchObject({ details: { code: 'review_changes_required' } });
          if (recoveryInLaneReview) {
            expect((await orchestrator.replyToRun(guidance(blocked, 'Address the review'))).classification)
              .toEqual({ directive: 'revise', pauseKind: 'repair_recovery' });
            await vi.waitFor(() => expect(guidedBriefs).toHaveLength(1), { timeout: 10000 });
            expect(guidedBriefs[0]).toMatchObject({ reviewContext: { humanGuidance: 'Address the review' },
              repair: { candidateSha: hand, lastFailure: { reviewFindings: ['Material scope change.'] } } });
            expect(repairAccounting(database)).toEqual({ ...noRepairSpend, attempts: 2, lanes: 1 });
          } else {
            await expect(orchestrator.replyToRun(guidance(blocked))).rejects.toMatchObject({ details: { code: 'review_changes_required' } });
            expect(repairAccounting(database)).toEqual(noRepairSpend);
          }
        } else if (recoveryRetained || recoveryRepeatFailure || recoveryStandalone) {
          const next = await waitPause(recoveryRetained ? 'verification_timeout' : 'verification_failed', pause.id);
          expect(readRepairRecovery(next)?.basis).toMatchObject({ kind: 'host', candidateSha: tested[recoveryStandalone ? 1 : 0] });
          if (recoveryRepeatFailure) expect(readRepairRecovery(next)?.basis).toMatchObject({ stepId: readRepairRecovery(next)?.originStepId });
          expect(repairAccounting(database)).toEqual(recoveryStandalone ? noRepairSpend : { ...noRepairSpend, attempts: 1, lanes: 1 });
          const guided = await orchestrator.replyToRun({ ...scope, principal: owner, request: {
            kind: 'guidance', pauseStepId: next.id, body: 'Use the observed failure'
          } });
          expect(guided.classification).toEqual({ directive: 'revise', pauseKind: 'repair_recovery' });
          expect(repairAccounting(database)).toMatchObject({ attempts: recoveryStandalone ? 1 : 2, lanes: 1 });
          await vi.waitFor(async () => expect((await repos.runs.findById(scope.runId))?.currentStep).toBe('implementation.human_review'), { timeout: 10000 });
        } else {
          await vi.waitFor(async () => expect((await repos.runs.findById(scope.runId))?.currentStep).toBe('implementation.human_review'), { timeout: 10000 });
          expect(edits).toBe(1);
          expect(verified).toBe(2);
          expect(repairAccounting(database)).toMatchObject({ attempts: 1, lanes: 1 });
        }
        await orchestrator.stopDispatching();
        return;
      }
      if (ciRerun) {
        const poll = () => orchestrator.detectMerges(scope.tenant, true);
        const read = createPrActivityReader({ repairs: new DrizzleRepairRepository(database), laneActivity: lanes.activity.bind(lanes),
          pullRequests: repos.pullRequests, coverage: async () => 'ticker_disabled' });
        const activity = async () => (await read((await repos.runs.findById(scope.runId))!, await repos.runSteps.listByRun(scope.runId)))
          .flatMap(step => step.systemActivity ?? []);
        const linked = scenario === 'rerun published linked';
        const missed = scenario === 'rerun published missed request';
        const timedOut = scenario === 'rerun published timeout' || missed;
        const passes = scenario.startsWith('rerun published pass');
        const refusalWithBudget = scenario === 'rerun published refusal with budget';
        const filterChange = scenario === 'rerun published filter and new head';
        const workflowUnfinished = scenario === 'rerun published workflow unfinished';
        const exhausted = ['rerun published pass', 'rerun published refusal', 'rerun published timeout',
          'rerun published missed request'].includes(scenario) || filterChange || workflowUnfinished;
        if (exhausted) spendCiSlot(database, prId!, originalGate!, clock);
        if (linked || refusalWithBudget) vi.spyOn(lanes, 'claim').mockResolvedValue(null);
        observedFailures = true;
        await repos.projects.update(scope.tenant, project.id, { repairCheckNames: ['Tests'] });
        if (scenario === 'rerun published disabled then decided') {
          ciRerun.settle();
          await poll();
          expect(repairAccounting(database)).toEqual({ ...noRepairSpend, decisions: [repairDisabled] });
          orchestrator = createOrchestrator(1);
          await poll();
          expect(ciRerun.requests()).toBe(0);
          expect(ciRerun.inspections()).toBe(0);
          expect(repairAccounting(database)).toEqual({ ...noRepairSpend, decisions: [repairDisabled] });
          return;
        }
        if (scenario === 'rerun published already rerun') {
          ciRerun.advance();
          vi.spyOn(lanes, 'claim').mockResolvedValue(null);
          await poll();
          expect(ciRerun.requests()).toBe(0);
          expect(repairAccounting(database)).toEqual({ decisions: [repairQueued], lanes: 1, attempts: 1 });
          expect(await activity()).toContainEqual(expect.objectContaining({ kind: 'repair_ci_rerun', state: 'bypassed', reason: 'already_rerun' }));
          await orchestrator.stopDispatching();
          return;
        }
        const manualDuringSettle = scenario === 'rerun published manual during settling';
        const refusalRace = scenario === 'rerun published refusal races manual';
        if (manualDuringSettle) ciRerun.setSelectedPending(true);
        const anchor = time;
        await poll();
        expect(ciRerun.requests()).toBe(0);
        expect(repairAccounting(database)).toEqual(noRepairSpend);
        if (manualDuringSettle) {
          expect(await activity()).toContainEqual(expect.objectContaining({
            kind: 'repair_ci_settling', headSha: head, deadlineAt: new Date(anchor + ciWindowMs).toISOString()
          }));
          time = anchor + ciWindowMs - 1;
          ciRerun.advance(false);
          time++;
        } else {
          const waiting = { kind: 'repair_ci_rerun', headSha: head, state: 'waiting_for_workflow',
            deadlineAt: new Date(anchor + ciWindowMs).toISOString() };
          expect(await activity()).toContainEqual(expect.objectContaining(waiting));
          // A restart before the write claim must preserve the original settle
          // deadline and still allow the first request if the workflow finishes.
          orchestrator = createOrchestrator(1);
          if (workflowUnfinished) {
            time = anchor + ciWindowMs - 1;
            await poll();
            expect(await activity()).toContainEqual(expect.objectContaining(waiting));
            expect(repairAccounting(database)).toEqual(noRepairSpend);
            time++;
            await poll();
            await poll();
            expect(ciRerun.requests()).toBe(0);
            expect(repairAccounting(database)).toEqual({ ...noRepairSpend, decisions: [repairExhausted] });
            expect(await activity()).toContainEqual(expect.objectContaining({
              kind: 'repair_ci_rerun', headSha: head, state: 'bypassed', reason: 'workflow_unfinished'
            }));
            expect(await activity()).not.toContainEqual(expect.objectContaining(waiting));
            return;
          }
          ciRerun.settle();
        }
        await poll();
        if (manualDuringSettle || refusalRace) {
          const posts = manualDuringSettle ? 0 : 1;
          const deadline = time + ciWindowMs;
          const progress = { kind: 'repair_ci_rerun', headSha: head, state: 'running', source: 'host_observed',
            deadlineAt: new Date(deadline).toISOString() };
          expect(ciRerun.requests()).toBe(posts);
          expect(repairAccounting(database)).toEqual(noRepairSpend);
          expect(await activity()).toContainEqual(expect.objectContaining(progress));
          orchestrator = createOrchestrator(1);
          time = deadline - 1;
          ciRerun.advance(false);
          await poll();
          expect(await activity()).toContainEqual(expect.objectContaining(progress));
          time++;
          ciRerun.setSelectedPending(false);
          ciRerun.settle();
          await poll();
          expect(ciRerun.requests()).toBe(posts);
          expect(repairAccounting(database)).toEqual(noRepairSpend);
          expect(await activity()).toContainEqual(expect.objectContaining({ ...progress, state: 'passed' }));
          return;
        }
        expect(ciRerun.requests()).toBe(missed ? 0 : 1);
        expect(repairAccounting(database)).toEqual(noRepairSpend);
        if (scenario.endsWith(' fences')) {
          const conflict = scenario === 'rerun published conflict fences';
          if (conflict) vi.spyOn(lanes, 'claim').mockResolvedValue(null);
          ciRerun.advance();
          let entered!: () => void;
          let release!: () => void;
          const started = new Promise<void>(resolve => { entered = resolve; });
          const held = new Promise<void>(resolve => { release = resolve; });
          ciRerun.beforeInspection(async () => { entered(); await held; });
          const stale = poll();
          await started;
          try {
            if (conflict) targetConflict = 'd'.repeat(40);
            else if (scenario === 'rerun published merge fences') prMerged = true;
            else if (scenario === 'rerun published close fences') prClosed = true;
            else await orchestrator.cancelRun({ ...scope, principal: owner });
            await poll();
          } finally { release(); await stale; }
          expect(ciRerun.requests()).toBe(1);
          expect(repairAccounting(database)).toEqual(conflict
            ? { decisions: [{ decision: 'repair_queued', ci_lifetime_ordinal: null }], lanes: 1, attempts: 1 } : noRepairSpend);
          if (conflict) expect((await lanes.active(scope.runId))?.evidence.cause).toEqual({ kind: 'pr_conflict', targetSha: targetConflict });
          else expect((await repos.runs.findById(scope.runId))?.currentStep).toBe(prMerged ? 'done' : prClosed ? 'failed' : 'canceled');
          expect(await activity()).toContainEqual(expect.objectContaining({
            kind: 'repair_ci_rerun', headSha: head, state: 'superseded', reason: conflict ? 'conflict' : 'run_ended'
          }));
          await orchestrator.stopDispatching();
          return;
        }
        if (filterChange) {
          await repos.projects.update(scope.tenant, project.id, { repairCheckNames: ['Tests', 'Lint'] });
          await poll();
          expect(ciRerun.requests()).toBe(1);
          expect(repairAccounting(database)).toEqual({ ...noRepairSpend, decisions: [repairExhausted] });
          expect(await activity()).toContainEqual(expect.objectContaining({
            kind: 'repair_ci_rerun', headSha: head, state: 'superseded', reason: 'binding_changed',
            deadlineAt: new Date(anchor + ciWindowMs).toISOString()
          }));
          time++;
          const newHead = await f.commit(f.work, 'new-head.txt', 'new owned candidate');
          await git(f.work, 'push', 'origin', branch);
          ciRerun.newWorkflow();
          await poll();
          expect(ciRerun.requests()).toBe(1);
          // Simulate the host's durable publication receipt for this head.
          sql.prepare('UPDATE pull_requests SET autocatalyst_head_sha=? WHERE id=?').run(newHead, prId);
          await poll();
          await poll();
          expect(ciRerun.requests()).toBe(2);
          expect(repairAccounting(database)).toEqual({ ...noRepairSpend, decisions: [repairExhausted] });
          expect(await activity()).toContainEqual(expect.objectContaining({
            kind: 'repair_ci_rerun', headSha: newHead, state: 'waiting_for_start',
            deadlineAt: new Date(time + ciWindowMs).toISOString()
          }));
          return;
        }
        if (scenario === 'rerun published unavailable and interrupted admission') {
          ciRerun.advance();
          ciRerun.setReadable(false);
          time += ciWindowMs;
          await poll();
          expect(await activity()).toContainEqual(expect.objectContaining({
            kind: 'repair_ci_rerun', headSha: head, state: 'timed_out', reason: 'verification_unavailable', deadlineAt: clock()
          }));
          expect(repairAccounting(database)).toEqual(noRepairSpend);
          orchestrator = createOrchestrator(1);
          ciRerun.setReadable(true);
          // Lose the admission call after the fallback checkpoint commits.
          const admission = vi.spyOn(lanes, 'admit').mockResolvedValueOnce(null);
          await poll();
          expect(admission).toHaveBeenCalledOnce();
          expect(await activity()).toContainEqual(expect.objectContaining({
            kind: 'repair_ci_rerun', headSha: head, state: 'timed_out', reason: 'not_finished', deadlineAt: clock()
          }));
          expect(repairAccounting(database)).toEqual(noRepairSpend);
          admission.mockRestore();
          vi.spyOn(lanes, 'claim').mockResolvedValue(null);
          orchestrator = createOrchestrator(1);
          await poll();
          await poll();
          expect(ciRerun.requests()).toBe(1);
          expect(repairAccounting(database)).toEqual({ decisions: [repairQueued], lanes: 1, attempts: 1 });
          const trigger = (await activity()).find(entry => entry.kind === 'repair_trigger' && entry.code === 'repair_queued');
          expect(trigger).toHaveProperty('ciRerunTimeout', { reason: 'not_finished', deadlineAt: clock() });
          expect(trigger).not.toHaveProperty('ciSettleTimeout');
          await orchestrator.stopDispatching();
          return;
        }
        orchestrator = createOrchestrator(1);
        // Exhaustion may happen after the durable claim. An in-flight rerun
        // still resolves against current allowance in the admission transaction.
        if (scenario === 'rerun published repeat') spendCiSlot(database, prId!, originalGate!, clock);
        ciRerun.advance();
        if (timedOut) time += 30 * 60_000;
        await poll();
        expect(ciRerun.requests()).toBe(missed ? 0 : 1);
        expect(repairAccounting(database)).toEqual(passes ? noRepairSpend : linked || refusalWithBudget
          ? { decisions: [repairQueued], lanes: 1, attempts: 1 }
          : { ...noRepairSpend, decisions: [repairExhausted] });
        if (refusalWithBudget) expect((await lanes.active(scope.runId))?.evidence.cause)
          .toMatchObject({ kind: 'ci_failure', checks: [firstRerunFailure] });
        if (linked) expect((await lanes.active(scope.runId))?.evidence.cause).toMatchObject({
          kind: 'ci_failure', checks: [{ id: 'second', conclusion: 'failure' }],
          rerun: { originals: [{ original: firstRerunFailure, successorId: 'second', successor: 'failure', diagnostic: rerunTranscript }] }
        });
        const entries = await activity();
        expect(entries.filter(entry => entry.kind === 'repair_ci_rerun')).toEqual([expect.objectContaining({
          headSha: head, state: passes ? 'passed' : scenario === 'rerun published repeat' || linked ? 'failed_again'
            : timedOut ? 'timed_out' : 'bypassed', ...(missed ? { reason: 'not_started' } : refusalWithBudget ? { reason: 'rate_limited' } : {}),
          firstFailures: [expect.objectContaining({ id: 'first', output: expect.objectContaining({ text: rerunTranscript.text }) })]
        })]);
        expect(entries.filter(entry => entry.kind === 'repair_trigger').every(entry => !entry.ciRerunTimeout)).toBe(true);
        await orchestrator.stopDispatching();
        return;
      }
      if (settleTest) {
        const fast = { kind: 'check_run', id: 'fast', name: 'Tests', conclusion: 'failure' } as const;
        const slow = { ...fast, id: 'slow', name: 'Lint' };
        const readActivity = async () => {
          const run = (await repos.runs.findById(scope.runId))!;
          const activity = createPrActivityReader({ repairs: new DrizzleRepairRepository(database), laneActivity: lanes.activity.bind(lanes),
            pullRequests: repos.pullRequests, coverage: async () => 'ticker_disabled' });
          return (await activity(run, await repos.runSteps.listByRun(run.id))).flatMap(step => step.systemActivity ?? []);
        };
        const noRepair = async () => {
          expect(await lanes.active(scope.runId)).toBeNull();
          expect(sql.prepare('SELECT count(*) FROM repair_pr_observations').pluck().get()).toBe(0);
        };
        settleChecks = [fast];
        repairPending = true;
        const anchor = time;
        const deadlineAt = new Date(anchor + 30 * 60_000).toISOString();
        const waiting = { kind: 'repair_ci_settling', headSha: head, deadlineAt };
        await orchestrator.refreshRunPullRequest(scope);
        expect(await readActivity()).not.toContainEqual(expect.objectContaining(waiting));
        await orchestrator.detectMerges(scope.tenant, true);
        await noRepair();
        expect(diagnosticReads).toBe(0);
        expect((await readActivity()).filter(entry => entry.kind === 'repair_ci_settling'))
          .toEqual([expect.objectContaining(waiting)]);

        expect(appended).toHaveBeenCalledTimes(1);
        await orchestrator.detectMerges(scope.tenant, true);
        expect(appended).toHaveBeenCalledTimes(1);
        if (scenario === 'settle new head') {
          const next = 'e'.repeat(40);
          reportedRepairHead = next;
          time = anchor + 30 * 60_000;
          await orchestrator.detectMerges(scope.tenant, true);
          expect(await readActivity()).toContainEqual(expect.objectContaining({ kind: 'repair_observation_health', status: 'external_head' }));
          expect(await readActivity()).not.toContainEqual(expect.objectContaining(waiting));
          await noRepair();
          // Simulate the host's transactional provenance update for the new head.
          sql.prepare('UPDATE pull_requests SET autocatalyst_head_sha=? WHERE id=?').run(next, prId);
          await orchestrator.detectMerges(scope.tenant, true);
          await noRepair();
          expect(await readActivity()).toContainEqual(expect.objectContaining({
            kind: 'repair_ci_settling', headSha: next, deadlineAt: new Date(time + 30 * 60_000).toISOString()
          }));
          expect(diagnosticReads).toBe(0);
          return;
        }

        let expected: RequiredCheckEvidence[] = [fast, slow];
        if (scenario === 'settle expired rerun') {
          // Unreadable evidence before the deadline removes the live entry but keeps the anchor.
          settleChecks = null;
          repairPending = undefined;
          await orchestrator.detectMerges(scope.tenant, true);
          expect(await readActivity()).toContainEqual(expect.objectContaining({ kind: 'repair_observation_health', status: 'unavailable' }));
          expect(await readActivity()).not.toContainEqual(expect.objectContaining(waiting));
          await noRepair();
          time = anchor + 30 * 60_000 - 1;
          orchestrator = createOrchestrator(1);
          await repos.projects.update(scope.tenant, project.id, { repairCheckNames: ['Tests', 'Lint'] });
          settleChecks = [fast];
          repairPending = true;
          await orchestrator.detectMerges(scope.tenant, true);
          expect(await readActivity()).toContainEqual(expect.objectContaining(waiting));
          await noRepair();
          time++;
          settleChecks = [];
          await orchestrator.detectMerges(scope.tenant, true);
          await noRepair();
          expect(await readActivity()).not.toContainEqual(expect.objectContaining(waiting));
          settleChecks = [slow];
          repairPending = undefined;
          await orchestrator.detectMerges(scope.tenant, true);
          await noRepair();
          expect(diagnosticReads).toBe(0);
          repairPending = true;
          expected = [slow];
        } else if (scenario === 'settle stale diagnostics') {
          repairPending = false;
          let release!: () => void;
          diagnosticsBarrier = new Promise(resolve => { release = resolve; });
          const entered = new Promise<void>(resolve => { diagnosticsStarted = resolve; });
          const stale = orchestrator.detectMerges(scope.tenant, true);
          await entered;
          try {
            settleChecks = [slow];
            repairPending = true;
            await orchestrator.detectMerges(scope.tenant, true);
            expect(await readActivity()).toContainEqual(expect.objectContaining(waiting));
          } finally { release(); }
          await stale;
          await noRepair();
          expect(diagnosticReads).toBe(1);
          expected = [slow];
          repairPending = false;
        } else if (scenario === 'settle conflict') {
          targetConflict = 'd'.repeat(40);
          settleChecks = null;
          repairPending = undefined;
          await orchestrator.detectMerges(scope.tenant, true);
          expect(diagnosticReads).toBe(0);
          expect(await readActivity()).not.toContainEqual(expect.objectContaining(waiting));
          expect(await readActivity()).toContainEqual(expect.objectContaining({
            kind: 'repair_trigger', cause: 'pr_conflict', code: 'repair_queued', targetSha: targetConflict
          }));
          return;
        } else {
          time = anchor + 30 * 60_000;
          settleChecks = expected;
          repairPending = false;
        }
        await orchestrator.detectMerges(scope.tenant, true);
        await orchestrator.detectMerges(scope.tenant, true);
        expect(sql.prepare('SELECT ci_lifetime_ordinal FROM repair_pr_observations').pluck().all()).toEqual([1]);
        const lane = await lanes.active(scope.runId);
        expect(lane?.evidence.cause).toMatchObject({
          checks: expected, diagnostics: expected.map(check => expect.objectContaining({ checkId: check.id, text: diagnostic.text }))
        });
        expect(diagnosticReads).toBe(scenario === 'settle stale diagnostics' ? 2 : 1);
        expect(await readActivity()).not.toContainEqual(expect.objectContaining(waiting));
        const trigger = (await readActivity()).find(entry => entry.kind === 'repair_trigger');
        expect(runSystemActivitySchema.parse(trigger)).toMatchObject({ cause: 'ci_failure', headSha: head, checks: expected, code: 'repair_queued' });
        if (scenario === 'settle expired rerun') expect(trigger).toHaveProperty('ciSettleTimeout', { deadlineAt, checksStillPending: true });
        else expect(trigger).not.toHaveProperty('ciSettleTimeout');
        expect(JSON.stringify(trigger)).not.toContain(diagnostic.text);
        const unused = async (): Promise<never> => { throw new Error('Unused'); };
        const service = new DefaultControlPlaneService({ ...repos, orchestrator, events: new InMemoryRunEventBus(),
          policy: { authorize: async () => ({ allowed: true }) },
          feedbackLifecycle: { feedback: repos.feedback, clock, ids: () => 'unused' },
          workspaceFilesystem: { readFile: unused, writeFile: unused },
          issueReferenceIntakeResolver: { lookup: unused, resolve: unused },
          prActivity: createPrActivityReader({ repairs: new DrizzleRepairRepository(database), laneActivity: lanes.activity.bind(lanes),
            pullRequests: repos.pullRequests, coverage: async () => 'ticker_disabled' })
        });
        const steps = await service.listRunSteps({ ...scope, principal: owner });
        expect(JSON.stringify(steps)).not.toMatch(/ciRepairSettle|publishedCiGeneration|AssertionError: fixture failure/u);
        return;
      }
      if (conflict) {
        if (testConflict) {
          await writeFile(join(f.target, 'merge.test.ts'), 'expect(count).toBe(2)\n');
          await writeFile(join(f.target, 'target.test.ts'), 'test.skip(x, f)\n');
          await git(f.target, 'add', '--', 'merge.test.ts', 'target.test.ts');
        }
        targetConflict = await f.commit(f.target,'shared.txt','target side');
        await git(f.target,'push','origin','main');
      }
      if (cleared) targetConflict = await git(f.target,'rev-parse','HEAD');
      let commentId: string | undefined;
      if (human) {
        if (scenario === 'disabled then human') {
          observedFailures = true;
          repairPending = true;
          await orchestrator.detectMerges(scope.tenant,true);
          await orchestrator.detectMerges(scope.tenant,true);
          expect(sql.prepare('SELECT decision FROM repair_pr_observations').pluck().all()).toEqual(['repair_disabled']);
          expect(diagnosticReads).toBe(0);
          expect(sql.prepare('SELECT evidence_json FROM repair_pr_observations').pluck().get()).not.toContain(diagnostic.text);
          expect(await lanes.active(scope.runId)).toBeNull();
        }
        const comment = await orchestrator.createImplementationFeedback({ ...scope, principal: owner,
          prReviewStepId: originalGate!, title: 'Fix the label', body: 'Use a descriptive name.' });
        commentId = comment.id;
        expect(await lanes.active(scope.runId)).toBeNull();
        await orchestrator.replyToRun({ ...scope, principal: owner, request: { kind: 'request_changes', prReviewStepId: originalGate! } });
      } else if (remoteCase) {
        observedFailures = !conflict && !cleared;
        if (scenario === 'queued restart' || scenario === 'claimed restart') {
          const admission = await lanes.admit({ run: state.run, origin: state.runStep, returnStep: 'pr.finalize',
            cap: 2, ciLimit: 1, now: clock(), evidence: {
              pr: { id: prId!, headSha: head, branch, base: 'main', repository: 'test/repo' },
              cause: { kind: 'ci_failure', checks: [{ kind: 'check_run', id: 'tests', name: 'Tests', conclusion: 'failure' }],
                ...(scenario === 'queued restart' ? { diagnostics: [diagnostic] } : {}) }
            } });
          expect(admission?.code).toBe('repair_queued');
          if (scenario === 'claimed restart') await lanes.claim((await lanes.active(scope.runId))!, 'retired-epoch', clock());
          const reopened = otherDatabase ? new DrizzleRepairLaneRepository(otherDatabase) : lanes;
          orchestrator = createOrchestrator(0,1,reopened);
          await orchestrator.restoreRepairs();
          if (scenario === 'claimed restart') {
            expect(await repos.runs.findById(scope.runId)).toMatchObject({ currentStep: 'failed', failureReason: 'repair_interrupted' });
            expect(await lanes.held(scope.runId)).toBe(true);
            expect(edits).toBe(0);
            expect(pushes).toBe(0);
            return;
          }
          expect((await lanes.active(scope.runId))?.cap).toBe(2);
          expect((await reopened.active(scope.runId))?.evidence.cause).toMatchObject({ diagnostics: [diagnostic] });
        } else if (otherDatabase) {
          const other = createOrchestrator(1,2,new DrizzleRepairLaneRepository(otherDatabase));
          await Promise.all([orchestrator.detectMerges(scope.tenant,true), other.detectMerges(scope.tenant,true)]);
          expect(sql.prepare('SELECT ci_lifetime_ordinal FROM repair_pr_observations').pluck().all()).toEqual([1]);
        } else await orchestrator.detectMerges(scope.tenant,true);
      } else {
        await orchestrator.dispatch(scope);
      }
      if (scenario === 'last candidate evidence stale epoch') {
        await vi.waitFor(() => expect(staleMove).toBe(true), { timeout: 7500 });
        await orchestrator.stopDispatching();
        expect((await repos.runSteps.findById(capturingStepId!))?.checkpointResult).not.toHaveProperty('testEditEvidence');
        expect(tested).toEqual([head]);
        expect(pushes).toBe(0);
        return;
      }
      if (retireCapture) {
        await vi.waitFor(() => expect(capturingStepId).toBeDefined(), { timeout: 7500 });
        if (scenario === 'last candidate evidence cancel') {
          await orchestrator.cancelRun({ ...scope, principal: owner });
          await orchestrator.stopDispatching();
          expect((await repos.runs.findById(scope.runId))?.currentStep).toBe('canceled');
        } else {
          await orchestrator.stopDispatching();
          sql.prepare('UPDATE repair_attempts SET owner_epoch=? WHERE current_step_id=?').run('2000000000:retired', capturingStepId);
          orchestrator = createOrchestrator(0);
          await orchestrator.restoreRepairs();
          expect((await repos.runs.findById(scope.runId))?.failureReason).toBe('repair_interrupted');
        }
        const historical = await repos.runSteps.findById(capturingStepId!);
        expect(historical).toMatchObject({ step: 'repair', endedAt: expect.any(String),
          checkpointResult: { hostCommits: [{ round: 1, sha: reviewed[0], parentSha: head }] } });
        expect(historical?.checkpointResult).not.toHaveProperty('testEditEvidence');
        expect(tested).toEqual([head]);
        expect(pushes).toBe(0);
        return;
      }
      if (nativeWaitRestart) {
        const active = await vi.waitFor(async () => {
          const attempt = await lanes.active(scope.runId);
          expect(attempt).toMatchObject({ state: 'queued', ordinal: 1 });
          expect((await repos.runSteps.findById(attempt!.stepId))?.checkpointResult)
            .toMatchObject({ nativeIntent: { phase: 'waiting' } });
          return attempt!;
        }, { timeout: 7500 });
        await orchestrator.stopDispatching();
        // Model a service dying after the durable wakeup claim, before beginNative.
        expect(await lanes.claim(active, '2000000000:retired', clock())).toMatchObject({ state: 'claimed' });
        const waiting = await repos.runSteps.findById(active.stepId);
        orchestrator = createOrchestrator(0);
        await orchestrator.restoreRepairs();
        expect(await lanes.active(scope.runId)).toMatchObject({ state: 'queued', ownerEpoch: null, stepId: active.stepId });
        expect(await repos.runSteps.findById(active.stepId)).toEqual(waiting);
        expect(verified).toBe(1);
        repairPlacesBusy = false;
        await vi.waitFor(async () => expect(await repos.runs.findById(scope.runId))
          .toMatchObject({ currentStep: 'implementation.human_review' }), { timeout: 7500 });
        expect((await repos.runSteps.findById(active.stepId))?.checkpointResult)
          .toMatchObject({ repair: { attempt: 1 }, activity: { outcome: 'passed' } });
        expect(verified).toBe(2);
        expect(edits).toBe(1);
        expect(await lanes.held(scope.runId)).toBe(false);
        return;
      }
      if (vmRestart) {
        await vi.waitFor(() => expect(verified).toBe(2), { timeout: 7500 });
        const active = (await lanes.active(scope.runId))!;
        expect(active).toMatchObject({ state: 'claimed', ordinal: 1 });
        const stepId = active.stepId;
        await vi.waitFor(async () => expect((await repos.runSteps.findById(stepId))?.checkpointResult)
          .toMatchObject({ activity: { phases: [{ status: 'running' }] } }), { timeout: 7500 });
        await orchestrator.stopDispatching();
        sql.prepare('UPDATE repair_attempts SET owner_epoch=? WHERE current_step_id=?').run('2000000000:retired', stepId);
        interruptVmRepair = false;
        orchestrator = createOrchestrator(0);
        await orchestrator.restoreRepairs();
        const stopped = await repos.runSteps.findById(stepId);
        expect(stopped).toMatchObject({ step: 'implementation.verify', endedAt: expect.any(String), checkpointResult: {
          repair: { position: 'verify', attempt: 1 }, activity: { outcome: 'blocked', reason: 'verification_interrupted',
            candidateSha: tested[1], phases: [{ status: 'canceled' }] }
        } });
        expect(stopped?.checkpointResult).not.toHaveProperty('repairHandoff');
        expect(await repos.runs.findById(scope.runId)).toMatchObject({ currentStep: 'failed', failureReason: 'verification_interrupted' });
        expect(await lanes.held(scope.runId)).toBe(false);
        expect(verified).toBe(2);
        await orchestrator.resumeRepair({ ...scope, principal: owner });
        await vi.waitFor(async () => expect(await repos.runs.findById(scope.runId))
          .toMatchObject({ currentStep: 'implementation.human_review' }), { timeout: 7500 });
        const fresh = (await repos.runSteps.listByRun(scope.runId)).filter(row => row.step === 'implementation.verify').at(-1);
        expect(fresh?.id).not.toBe(stepId);
        expect(fresh?.checkpointResult).toMatchObject({ repair: { attempt: 1 }, activity: { outcome: 'passed', candidateSha: tested[1] } });
        expect(verified).toBe(3);
        expect(edits).toBe(1);
        return;
      }
      if (remoteClose) {
        try {
          await vi.waitFor(() => expect(edits).toBe(1), { timeout: 7500 });
          const active = await lanes.active(scope.runId);
          prClosed = true;
          expect((await orchestrator.detectMerges(scope.tenant, true)).closed).toBe(0);
          expect(await orchestrator.refreshRunPullRequest(scope)).toEqual({ kind: 'conflict', reason: 'run_busy' });
          expect(await lanes.active(scope.runId)).toEqual(active);
          expect(await repos.pullRequests.findByRun(scope.runId)).toMatchObject({ state: 'open' });
        } finally { releaseConflictEdit(); }
        // The in-work publication guard, not reconciliation, refuses the close before a push.
        await vi.waitFor(async () => {
          expect(await repos.runs.findById(scope.runId)).toMatchObject({
            currentStep: 'failed', failureReason: 'pull_request_closed_without_merge'
          });
          expect(await lanes.held(scope.runId)).toBe(false);
        }, { timeout: 7500 });
        expect(await readRemote()).toBe(head);
        expect(await repos.pullRequests.findByRun(scope.runId)).toMatchObject({ state: 'closed' });
        expect((await repos.runSteps.listByRun(scope.runId)).filter(step => step.step === 'pr.human_review')).toHaveLength(1);
        expect(sql.prepare('SELECT state FROM repair_attempts').pluck().all()).toEqual(['superseded']);
        expect(pushes).toBe(0);
        return;
      }
      if (lagging) {
        await vi.waitFor(async () => expect((await lanes.active(scope.runId))?.state).toBe('publishing'), { timeout: 7500 });
        expect((await repos.runSteps.listByRun(scope.runId)).filter(step => step.step === 'pr.human_review')).toHaveLength(1);
        await orchestrator.stopDispatching();
        lagging = false;
        orchestrator = createOrchestrator(0,1); // New deployment settings cannot cancel a paid lane.
        await orchestrator.restoreRepairs();
      }
      if (queuedExact) {
        await vi.waitFor(async () => {
          const active = await lanes.active(scope.runId);
          expect(active).toMatchObject({ state: 'queued', ordinal: 1 });
          const next = await repos.runSteps.findById(active!.stepId);
          expect(next?.checkpointResult).toMatchObject({ lastCheck: { stop: 'session', expectedSha: reviewed[0] } });
        }, { timeout: 7500 });
        await orchestrator.stopDispatching();
        expect(tested).toEqual([head]);
        orchestrator = createOrchestrator(0, 1, new DrizzleRepairLaneRepository(otherDatabase!));
        await orchestrator.restoreRepairs();
      }
      const expected = localPass || ciReapproval ? 'implementation.human_review' :
        (brokenReview && scenario !== 'last candidate CI pass') || scenario === 'attempt exhaustion' ||
        roundCap || ambiguous || permanentStop || undrained ? 'failed' :
        remoteCase && scenario !== 'material return' ? 'pr.human_review' : 'implementation.human_review';
      await vi.waitFor(async () => {
        const run = await repos.runs.findById(scope.runId);
        expect(run?.currentStep).toBe(expected);
        if (remoteCase && expected === 'pr.human_review') expect((await repos.runSteps.listByRun(scope.runId))
          .filter(step => step.step === 'pr.human_review')).toHaveLength(2);
      }, { timeout: 15_000 });
      const history = await repos.runSteps.listByRun(scope.runId);
      const attempts = sql.prepare('SELECT state FROM repair_attempts ORDER BY ordinal').pluck().all();
      const repairSteps = history.filter(step => step.step === 'repair');
      if (undrained) {
        expect(repairSteps[0]?.checkpointResult).toMatchObject({ reason: 'runner_close_failed', workspaceHold: true });
        expect((await repos.runs.findById(scope.runId))?.failureReason).toBe('runner_close_failed');
        expect(await lanes.held(scope.runId)).toBe(true);
        expect(attempts).toEqual(['stopped']);
        expect(edits).toBe(1);
        expect(await readFile(join(f.work, 'fix.txt'), 'utf8')).toBe('repair 1');
        return;
      }
      if (unsolicited) {
        expect(repairSteps).toHaveLength(1);
        expect(repairSteps[0]?.checkpointResult).toMatchObject({ convergence: { rounds: [{
          dispositions: [], implementerCommitSha: reviewedRepairHead, outcome: 'converged'
        }] } });
        expect(reviewedRepairHead).toMatch(/^[0-9a-f]{40}$/u);
        expect(reviewedRepairHead).not.toBe(head);
        expect(await repos.feedback.listByRun(scope.runId)).toEqual([]);
        const verifier = history.find(step => step.occurrence.index > repairSteps[0]!.occurrence.index &&
          step.step === (remoteCase ? 'pr.verify' : 'implementation.verify'));
        expect(verifier?.checkpointResult).toMatchObject({ activity: { outcome: 'passed' },
          ...(!beforeBuild ? { repair: { position: 'verify' } } : {}) });
      }
      if (inheritedCandidate) {
        expect(attempts).toEqual(['failed', 'stopped']);
        expect(repairSteps).toHaveLength(2);
        expect(repairSteps[1]?.checkpointResult).toMatchObject({
          candidateOriginStepId: repairSteps[0]!.id, candidateSha: reviewed[0], hostCommits: [],
          convergence: { rounds: [] }
        });
        expect(repairSessionFiles).toHaveLength(3);
        expect(tested).toEqual([reviewed[0]]);
        expect((await repos.runs.findById(scope.runId))?.failureReason).toBe('repair_review_required');
        expect(pushes).toBe(0);
        return;
      }
      if (brokenReview) {
        expect(attempts).toHaveLength(1);
        if (evidenceFixture) {
          const range = { round: 1, parentSha: head, sha: reviewed[0] };
          expect(repairSteps[0]?.id).toBe(capturingStepId);
          expect(repairSteps[0]?.checkpointResult).toMatchObject({ testEditEvidence:
            scenario === 'last candidate evidence success' ? { version: 1, coverage: 'complete', ranges: [
              { ...range, coverage: 'complete', paths: [{ path: 'repair.test.ts', signals: ['possible_bypass'] }] }
            ] } : { coverage: 'unavailable', ranges: [{ ...range, coverage: 'unavailable', paths: [] }],
              reasons: [scenario === 'last candidate evidence timeout' ? 'capture_timeout' : 'diff_error'] }
          });
          expect(tested).toEqual([head, reviewed[0]]);
        } else if (scenario === 'last candidate no baseline change') {
          expect(repairSteps[0]?.checkpointResult).toMatchObject({ testEditEvidence: {
            version: 1, coverage: 'no_commit', ranges: []
          } });
        } else if (testConflict) {
          expect(repairSteps[0]?.checkpointResult).toMatchObject({ testEditEvidence: {
            version: 1, coverage: 'partial', reasons: ['merge_attribution_uncertain'], ranges: [{
              parentSha: head, sha: reviewed[0], paths: [{ path: 'merge.test.ts', signals: [], excerpts: [
                { side: 'before', line: 1, text: 'expect(count).toBe(0)' },
                { side: 'after', line: 1, text: 'await server.pause()' }
              ] }]
            }]
          } });
        } else if (scenario === 'last candidate local pass') {
          expect(repairSteps[0]?.checkpointResult).toMatchObject({ testEditEvidence: {
            version: 1, coverage: 'complete', ranges: [{ paths: [] }]
          } });
        }
        expect(edits).toBe(1);
        const dirty = scenario === 'last candidate dirty reviewer';
        expect(repairSessionFiles).toHaveLength(dirty ? 1 : 3);
        expect(new Set(repairSessionFiles).size).toBe(repairSessionFiles.length);
        expect(new Set(reviewed).size).toBe(1);
        const sessions = await repos.sessions.listByRun(scope.runId);
        expect(new Set(sessions.map(session => session.id)).size).toBe(repairSessionFiles.length);
        expect(repairSteps[0]?.checkpointResult).toMatchObject({
          candidateSha: reviewed[0], convergence: { rounds: [] }, sessionFailures: reviewed.map((sha, retry) =>
            expect.objectContaining({ candidateSha: sha, role: 'reviewer', round: 1, retry, kind: 'result_invalid' }))
        });
        const omitted = dirty || targetDrift || scenario === 'last candidate no baseline change';
        const verify = history.find(step => step.occurrence.index > repairSteps[0]!.occurrence.index &&
          step.step === (remoteCase ? 'pr.verify' : 'implementation.verify'));
        if (omitted) {
          expect(verify).toBeUndefined();
          expect(tested).toEqual([head]);
        } else {
          const checkOutcome = skip ? 'skipped' : scenario === 'last candidate local fail' ? 'failed' : 'passed';
          expect(verify?.checkpointResult).toMatchObject({ lastCheck: { stop: 'session', expectedSha: reviewed[0] },
            activity: { outcome: checkOutcome, candidateSha: reviewed[0], ...(!skip ? { testedSha: reviewed[0] } : {}) } });
        }
        if (localPass) {
          const continuation = history.find(step => step.step === 'implementation.testing_guide' && step.occurrence.index > verify!.occurrence.index);
          expect(continuation?.checkpointResult).toMatchObject({ verificationStepId: verify!.id });
        }
        if (scenario === 'last candidate CI pass') {
          expect(history.find(step => step.step === 'pr.finalize' && step.occurrence.index > verify!.occurrence.index)).toBeDefined();
          expect(pushes).toBe(1);
          expect(await readRemote()).toBe(reviewed[0]);
          expect(sql.prepare('SELECT ci_lifetime_ordinal FROM repair_pr_observations').pluck().all()).toEqual([1]);
        } else expect(pushes).toBe(0);
        if (dirty) {
          expect(await readFile(join(f.work, 'reviewer-dirt.txt'), 'utf8')).toBe('retain for inspection');
          expect(await lanes.held(scope.runId)).toBe(true);
        }
        const reason = expected !== 'failed' ? undefined : dirty ? 'repair_workspace_held'
          : targetDrift ? 'verification_target_changed' : scenario === 'last candidate local fail' ? 'repair_exhausted'
          : omitted || skip ? 'repair_session_retries_exhausted' : 'repair_review_required';
        const persisted = await repos.runs.findById(scope.runId);
        expect(persisted?.failureReason).toBe(reason);
        if (reason) expect((await lanes.activity(state.run, history)).map(item => item.entry)).toContainEqual(expect.objectContaining({
          kind: 'repair_attempt', reason, ...(verify ? { verificationStepId: verify.id } : {})
        }));
        if (targetDrift) expect(await f.gitPort.readCandidate(f.input)).toBe(reviewed[0]);
        if (ciReapproval) {
          const gate = history.at(-1)!;
          expect(attempts).toEqual(['awaiting_human']);
          expect(await readRemote()).toBe(head);
          expect(gate.checkpointResult).toMatchObject({ verificationStepId: verify!.id });
          await orchestrator.replyToRun({ ...scope, principal: owner, request: { kind: 'approve', implementationReviewStepId: gate.id } });
          await vi.waitFor(async () => {
            const refreshed = await repos.runs.findById(scope.runId);
            expect(refreshed).toMatchObject({ currentStep: 'pr.human_review', terminal: false });
          }, { timeout: 7500 });
          expect(pushes).toBe(1);
          expect(await readRemote()).toBe(reviewed[0]);
          expect(sql.prepare('SELECT ci_lifetime_ordinal FROM repair_pr_observations').pluck().all()).toEqual([1]);
        }
        if (scenario === 'last candidate human feedback') {
          expect((await repos.feedback.listByRun(scope.runId)).find(item => item.id === commentId)?.status).toBe('open');
          resumedReview = true;
          const resume = await orchestrator.resumeRepair({ ...scope, principal: owner });
          expect(resume?.runStep.checkpointResult).toMatchObject({ repair: { position: 'before', attempt: 1 } });
          await vi.waitFor(async () => {
            expect(await repos.runs.findById(scope.runId)).toMatchObject({ currentStep: 'pr.human_review' });
            expect((await repos.feedback.listByRun(scope.runId)).find(item => item.id === commentId)?.status).toBe('addressed');
          }, { timeout: 7500 });
          expect(edits).toBe(2);
          expect(pushes).toBe(1);
          expect(sql.prepare('SELECT ordinal FROM repair_attempts').pluck().all()).toEqual([1]);
        }
        return;
      }
      if (rejectLaterRound || permanentStop || rejectedConflict) {
        expect(repairSteps).toHaveLength(1);
        expect(await lanes.held(scope.runId)).toBe(ambiguous);
        if (ambiguous) {
          expect(attempts).toEqual(['stopped']);
          expect(edits).toBe(2);
          expect((await repos.runs.findById(scope.runId))?.failureReason).toBe('repair_workspace_held');
          expect(await git(f.work, 'log', '-1', '--format=%s')).toBe('unowned commit');
          expect(await readFile(join(f.work, '[rejected].txt'), 'utf8')).toContain('glob character');
        } else if (permanentStop) {
          expect(attempts).toEqual(['stopped']);
          expect(edits).toBe(1);
          expect((await repos.runs.findById(scope.runId))?.failureReason).toBe('non_transient_provider_failure');
          expect(await f.gitPort.readCandidate(f.input)).toBe(head);
        } else {
          expect(attempts).toEqual(['succeeded']);
          expect(edits).toBe(rejectedConflict ? 2 : 3);
          expect(verified).toBe(1);
          expect(pushes).toBe(1);
          expect(repairSteps[0]?.checkpointResult).toMatchObject({ sessionFailures: [
            expect.objectContaining({ reason: rejectedConflict ? 'structured_result_missing' : 'disposition_missing', retry: 0 })
          ] });
        }
        return;
      }
      if (!roundCap) expect(edits).toBe(cleared ? 0 :
        ['attempt exhaustion', 'retry with one CI slot', 'multi-round repair'].includes(scenario) ? 2 : 1);
      expect(builds).toBe(beforeBuild ? 1 : 0);
      if (roundCap) {
        expect(attempts).toEqual(['failed','stopped']);
        const reason = skip ? 'repair_exhausted' : 'repair_review_required';
        expect((await repos.runs.findById(scope.runId))?.failureReason).toBe(reason);
        expect(verified).toBe(skip ? 0 : 1);
        expect(pushes).toBe(0);
        expect(await readRemote()).toBe(head);
        const activity = (await lanes.activity(state.run,history)).map(({ entry }) => entry);
        expect(activity).toContainEqual(expect.objectContaining({ kind: 'repair_attempt', attempt: 2, reason,
          ...(skip ? { lastReason: 'repair_rounds_exhausted' } : {}) }));
        expect(activity).toContainEqual(expect.objectContaining({ kind: 'repair_round', attempt: 2, outcome: 'max_rounds' }));
        expect(history.find(step => step.step === 'pr.verify' && step.occurrence.index > repairSteps[1]!.occurrence.index)?.checkpointResult)
          .toMatchObject({ lastCheck: { stop: 'code' }, activity: { outcome: skip ? 'skipped' : 'passed' } });
      } else if (scenario === 'attempt exhaustion') {
        expect((await repos.runs.findById(scope.runId))?.failureReason).toBe('repair_exhausted');
        expect(attempts).toEqual(['failed','stopped']);
        await orchestrator.restoreRepairs();
        expect(await lanes.active(scope.runId)).toBeNull();
        operatorVerified = true;
        const recovered = await orchestrator.resumeRepair({ ...scope, principal: owner });
        expect(recovered?.run.currentStep).toBe('implementation.integrate');
        await vi.waitFor(async () => expect((await repos.runs.findById(scope.runId))?.currentStep).toBe('implementation.human_review'),
          { timeout: 7500 });
        expect(edits).toBe(2);
        expect(sql.prepare('SELECT ordinal FROM repair_attempts').pluck().all()).toEqual([1,2]);
      } else if (scenario === 'material return') {
        expect(attempts).toEqual(['awaiting_human']);
        expect(pushes).toBe(0);
        expect(await readRemote()).toBe(head);
        const gate = history.at(-1)!;
        await orchestrator.replyToRun({ ...scope, principal: owner, request: { kind: 'approve', implementationReviewStepId: gate.id } });
        await vi.waitFor(async () => expect((await repos.runs.findById(scope.runId))?.currentStep).toBe('pr.human_review'), { timeout: 7500 });
        expect(reviews).toBe(2);
        expect(verified).toBe(2);
        expect(edits).toBe(1);
        expect(pushes).toBe(1);
      } else {
        expect(attempts).toEqual(scenario === 'retry with one CI slot' ? ['failed','succeeded'] : ['succeeded']);
        if (remoteCase) {
          const newHead = await readRemote();
          if (cleared) expect(newHead).toBe(head);
          else expect(newHead).not.toBe(head);
          expect(await repos.pullRequests.readPublishedHead({ ...scope, pullRequestId: prId! })).toBe(newHead);
          expect(history.at(-1)?.checkpointResult).toMatchObject({ confirmedHeadSha: newHead });
          expect(pushes).toBe(cleared ? 0 : 1);
          if (lateWrite) {
            expect(cleanupAttempts).toBe(2);
            expect(tested).toEqual([newHead]);
            expect(history.filter(step => step.step === 'pr.verify').at(-1)?.checkpointResult).toMatchObject({
              activity: { outcome: 'passed', candidateSha: newHead, testedSha: newHead, phases: [{ status: 'passed' }] }
            });
          }
          expect(reviews).toBe(1);
          if (conflict) expect((await git(f.work,'show','-s','--format=%P',newHead!)).split(' ')).toEqual([head,targetConflict]);
        }
        if (cleared) {
          expect(verified).toBe(0);
          expect(history.filter(step => step.step === 'pr.verify').at(-1)?.checkpointResult).toMatchObject({
            activity: { outcome: 'skipped', reason: 'verification_not_declared' }
          });
        }
        if (beforeBuild) expect(verified).toBe(2); // Before the fresh build and again afterwards.
        if (commentId) {
          expect(await repos.feedback.findById(commentId)).toMatchObject({
            status: 'addressed', prReviewStepId: originalGate, thread: [expect.anything(), expect.objectContaining({ body: 'Fixed and verified.' })]
          });
          await expect(orchestrator.replyToRun({ ...scope, principal: owner, request: { kind: 'request_changes', prReviewStepId: originalGate! } }))
            .rejects.toMatchObject({ code: 'conflict' });
          const gateId = history.at(-1)!.id;
          await expect(orchestrator.replyToRun({ ...scope, principal: owner, request: { kind: 'approve', prReviewStepId: gateId } }))
            .rejects.toMatchObject({ code: 'conflict', details: { code: 'feedback_gate_blocked' } });
          const request = { status: 'resolved' as const, prReviewStepId: gateId };
          await expect(orchestrator.updatePrFeedback({ ...scope, principal: { ...owner, id: 'another-human' }, feedbackId: commentId, request }))
            .rejects.toMatchObject({ code: 'forbidden' });
          await expect(orchestrator.updatePrFeedback({ ...scope, principal: owner, feedbackId: commentId, request }))
            .resolves.toMatchObject({ status: 'resolved' });
        }
      }
      if (scenario === 'legacy lifetime carryover') {
        repairPending = true;
        await orchestrator.detectMerges(scope.tenant,true);
        expect(sql.prepare('SELECT count(*) FROM repair_pr_observations').pluck().get()).toBe(1);
        time += 30 * 60_000;
        await orchestrator.detectMerges(scope.tenant,true);
        expect(sql.prepare('SELECT decision, ci_lifetime_ordinal FROM repair_pr_observations ORDER BY observed_at').all()).toEqual([
          { decision: 'repair_queued', ci_lifetime_ordinal: 2 }, { decision: 'repair_budget_exhausted', ci_lifetime_ordinal: null }
        ]);
        expect(diagnosticReads).toBe(1);
        expect(sql.prepare('SELECT count(*) FROM repair_lanes').pluck().get()).toBe(1);
        expect(JSON.stringify(sql.prepare('SELECT evidence_json FROM repair_pr_observations').all())).not.toContain(diagnostic.text);
        expect(await lanes.active(scope.runId)).toBeNull();
      }
      if (scenario === 'retry with one CI slot') expect(sql.prepare(
        'SELECT ci_lifetime_ordinal FROM repair_pr_observations').pluck().all()).toEqual([1]);
      expect((await lanes.activity(state.run,history)).some(({ entry }) => (entry as { kind?: string }).kind === 'repair_attempt')).toBe(true);
    } finally { otherDatabase?.close(); database.close(); }
  }), 25_000);
});

describe('exact reviewed candidate through the normal flow', () => {
  it.each([
    'reviewed pause', 'verification stop', 'exact native wait claim restart', 'finalizer stop', 'direct attachment',
    'frozen creation', 'frozen attachment', 'freeze cache failure', 'frozen stop remote drift',
    'frozen attachment retry', 'direct attachment rollback', 'direct attachment changes during association',
    'guidance race', 'ordinary Recover race', 'finalizer stop target drift', 'finalizer stop no checks'
  ] as const)('%s', scenario => fixture(async f => {
    const path = join(f.root, 'candidate.sqlite');
    const db = createSqliteDatabase({ path });
    const other = createSqliteDatabase({ path });
    const app = Fastify();
    try {
      await migrateSqliteDatabase(db);
      const repos = createDrizzleDomainRepositories(db);
      const concurrent = createDrizzleDomainRepositories(other);
      const owner = { kind: 'human' as const, tenantId: 'exact-tenant', id: 'maintainer' };
      const workKind = scenario.startsWith('fro') || scenario.startsWith('freeze') ? 'enhancement' : 'chore';
      const location = 'context-human/specs/enhancement-neutral.md';
      if (workKind === 'enhancement') {
        await mkdir(join(f.work, 'context-human/specs'), { recursive: true });
        await f.commit(f.work, location, '---\ncreated: 2026-12-13\nlast_updated: 2026-12-13\nstatus: approved\nissue: 250\nspecced_by: autocatalyst\n---\n# Neutral\n\nPreserve this body.\n');
      }
      const project = await repos.projects.create({
        owner, tenant: owner.tenantId, displayName: 'Exact fixture', repoUrl: `file://${f.remote}`,
        hostRepository: { provider: 'github', owner: 'test', name: 'repo' }, workspaceRootOverride: null,
        issueTrackerSetting: null, codeHostSetting: { provider: 'github', credentialRef: { id: 'test', purpose: 'code_host' } },
        credentialRefs: [], allowUnsandboxedHostVerification: true,
        ...(scenario === 'finalizer stop no checks' ? {} : { verification: [{ name: 'Tests', command: 'check-fixture' }] })
      });
      const conversation = await repos.conversations.create({ projectId: project.id, owner, tenant: owner.tenantId,
        identity: 'exact', activeTopicId: null });
      const topic = await repos.topics.create({ conversationId: conversation.id, owner, tenant: owner.tenantId, kind: 'main', title: 'Exact fixture' });
      let tick = Date.parse('2026-12-13T12:00:00.000Z');
      const clock = () => new Date(tick++).toISOString();
      let state = await startRunLifecycle({ runs: repos.runs, run: { topicId: topic.id, owner, tenant: owner.tenantId, workKind }, clock });
      const { branch } = f.input;
      const runId = state.run.id;
      const scope = { runId, tenant: owner.tenantId };
      await repos.runWorkspaceMetadata.upsert({ runId, workspaceHandle: branch, workspaceRepoRoot: f.work, createdAt: clock() });
      if (workKind === 'enhancement') {
        await repos.artifacts.create({ ...scope, owner, kind: 'enhancement_spec', canonicalRecord: 'file',
          location, cachedStatus: 'approved', publicationRefs: [] });
      }
      while (state.run.currentStep !== 'implementation.plan') {
        state = await applyRunDirective({ runs: repos.runs, runId, directive: 'advance', clock });
      }
      let createCalls = 0;
      let pushCalls = 0;
      let ready = false;
      let unavailable = false;
      const facts = async () => ({
        provider: 'github', number: 42, url: 'https://github.com/test/repo/pull/42', state: 'open' as const,
        draft: false, branch, baseBranch: 'main', headRepository: 'test/repo', headSha: (await f.gitPort.readSource(f.input))!
      });
      let lookupBarrier: (() => Promise<void>) | undefined;
      let numberedReadBarrier: (() => Promise<void>) | undefined;
      const port: CodeHostPort = {
        read: async () => {
          const snapshot = await facts();
          const block = numberedReadBarrier;
          numberedReadBarrier = undefined;
          await block?.();
          return snapshot;
        },
        findByBranch: async () => {
          const block = lookupBarrier;
          lookupBarrier = undefined;
          if (block) await block();
          if (unavailable) throw new CodeHostError('provider_unavailable', 'Unavailable.');
          return ready ? facts() : null;
        },
        create: async input => { expect(input.branchAlreadyPushed).toBe(true); createCalls++; return facts(); },
        merge: async () => { throw new Error('Unauthorized merge'); },
        update: async () => { throw new Error('Unauthorized update'); }
      };
      const hosts = createCodeHostRegistry([{ provider: 'github', create: () => port }]);
      const runGit = createRunWorkspaceGitPort({ workspacesRoot: join(f.work, '..') });
      const filesystem = {
        readFile: ({ relativePath }: { relativePath: string }) => readFile(join(f.work, relativePath), 'utf8'),
        writeFile: ({ relativePath, contents }: { relativePath: string; contents: string }) => writeFile(join(f.work, relativePath), contents)
      };
      let approvals = 0, builds = 0, reviewHead: string | undefined;
      const exactWaitRestart = scenario === 'exact native wait claim restart';
      let exactPlacesBusy = false;
      let blockVerifier = scenario === 'verification stop' || scenario === 'ordinary Recover race' || exactWaitRestart;
      let blockFinalizer = scenario.startsWith('finalizer stop');
      const tested: { id: string; head: string }[] = [];
      const finalized: string[] = [];
      const events = new InMemoryRunEventBus();
      const feedbackLifecycle = { feedback: repos.feedback, clock, ids: () => `entry-${tick++}` };
      const phase = { commandIndex: 0, name: 'Tests', phase: 'check' as const, status: 'passed' as const, durationMs: 1 };
      const make = () => new DefaultOrchestrator({
        runs: repos.runs, runSteps: repos.runSteps, runWorkspaceMetadata: repos.runWorkspaceMetadata,
        conversationIngress: new DrizzleConversationIngressRepository(db),
        autoDispatch: { enabled: false }, events, clock,
        dispatchQueue: new RunDispatchQueue({ maxConcurrent: 1 }),
        resolveWorkspaceContext: async () => ({ workspaceRepoRoot: f.work, workspaceHandle: branch }),
        feedbackLifecycleDependencies: feedbackLifecycle, testingGuides: repos.testingGuides,
        specFreezeDependencies: { git: runGit, filesystem, clock, artifacts: {
          create: repos.artifacts.create.bind(repos.artifacts),
          findById: repos.artifacts.findById.bind(repos.artifacts),
          listByRun: repos.artifacts.listByRun.bind(repos.artifacts),
          findByRunAndKind: repos.artifacts.findByRunAndKind.bind(repos.artifacts),
          updateCachedStatus: input => {
            if (scenario === 'freeze cache failure') return Promise.reject(new Error('Injected cache failure'));
            return repos.artifacts.updateCachedStatus(input);
          }
        } },
        verification: { prepare: async () => undefined, executor: {
          platform: 'darwin', readLog: async () => null,
          ...(exactWaitRestart ? { probeNativePlaces: () => exactPlacesBusy
            ? { kind: 'waiting' as const, state: 'busy' as const, runIds: [] } : { kind: 'available' as const } } : {}),
          execute: async input => {
            expect(await input.authorize?.()).toBe(true);
            if (exactPlacesBusy) return { outcome: 'waiting', waiting: { state: 'busy', runIds: [] },
              phases: [{ ...phase, status: 'not_run' }] };
            if (exactWaitRestart) await input.beginNative?.({ pid: process.pid, start: 'fixture', boot: 'fixture' });
            tested.push({ id: input.occurrenceId, head: input.candidateSha });
            if (blockVerifier) {
              blockVerifier = false;
              return { outcome: 'blocked', reason: 'verification_executor_unavailable', phases: [] };
            }
            return { outcome: 'passed', phases: [phase] };
          }
        } },
        convergenceEngine: createConvergenceEngine({
          ...feedbackLifecycle, git: runGit, runSteps: repos.runSteps,
          getPolicy: () => ({ maxRounds: 1, depth: 'build_only' }),
          routing: {
            resolveAgentRoute: vi.fn(),
            resolveDirectRoute: vi.fn(),
            resolveDistinctAgentRoutes: vi.fn().mockResolvedValue({
              resolutionsByRole: { implementer: { profileId: 'impl' }, reviewer: { profileId: 'review' } }
            })
          },
          dispatcher: { runRole: async input => {
            if (input.role === 'implementer') {
              builds++;
              await writeFile(join(f.work, 'candidate.txt'), 'neutral implementation\n');
              return { workResult: { directive: 'advance' } };
            }
            expect(input.toolPolicyMode).toBe('read_only');
            reviewHead = await git(f.work, 'rev-parse', 'HEAD');
            expect(input.publicationReview?.candidateSha).toBe(reviewHead);
            return { workResult: { directive: 'advance' }, reviewerResult: (scenario === 'reviewed pause' || scenario === 'guidance race') ? { status: 'findings', findings: [
              { title: 'Known blocker', body: 'Intentionally accepted', severity: 'blocker' },
              { title: 'Future warning', body: 'Keep open', severity: 'warning' }
            ] } : { status: 'satisfied' } };
          } }
        }),
        unitOfWork: { run: async input => {
          if (input.run.currentStep === 'implementation.testing_guide') return { directive: 'advance',
            result: { instructions: 'Check the fixture', items: [{ text: 'Inspect the candidate' }] } };
          expect(input.run.currentStep).toBe('pr.finalize');
          expect(input.toolPolicyMode).toBe('read_only');
          finalized.push(input.publicationReview!.candidateSha);
          if (blockFinalizer) {
            blockFinalizer = false;
            return { directive: 'fail', reason: 'runner_failed_before_terminal_result' };
          }
          return { directive: 'advance', result: { directive: 'advance', findings: [] } };
        } },
        pullRequestOpenDependencies: {
          projects: repos.projects, conversations: repos.conversations, topics: repos.topics, pullRequests: repos.pullRequests,
          codeHosts: hosts, resolveCredential: async () => ({ token: 'fixture' }), runWorkspaceGit: runGit,
          publicationRemoteOverride: f.remote,
          publicationGit: { ...f.gitPort, async pushCandidate(...args) { pushCalls++; return f.gitPort.pushCandidate(...args); } }
        }
      });
      let orchestrator = make();
      const policy = { authorize: async () => ({ allowed: true as const }) };
      const service = new DefaultControlPlaneService({
        ...repos, policy, events, orchestrator, feedbackLifecycle, workspaceFilesystem: filesystem,
        issueReferenceIntakeResolver: { lookup: async () => { throw new Error('Unused'); },
          resolve: async () => { throw new Error('Unused'); } },
        recovery: { detectCommittedCheckpoints: async () => true,
          materializeWorkspace: async () => ({ provisioningOutcome: 'present' }) }
      });
      let principal: Principal = owner;
      const unused = async (): Promise<never> => { throw new Error('Unused'); };
      await registerControlPlaneRoutes(app, { ...repos,
        probeResources: { create: unused, findById: unused },
        configurationRecords: { create: unused, list: unused, findById: unused, update: unused, delete: unused },
        health: { isDatabaseReachable: async () => true }, policy,
        auth: { bearerToken: 'test-token', resolvePrincipal: () => principal },
        secrets: { createSecret: async () => { throw new Error('Unused'); }, hasSecret: async () => false },
        controlPlane: service });
      const request = (suffix: string, payload?: object) => app.inject({
        method: payload === undefined ? 'GET' : 'POST', url: `/v1/runs/${runId}/${suffix}`,
        headers: { authorization: 'Bearer test-token' }, ...(payload === undefined ? {} : { payload })
      });
      const dispatch = async (expected: string) => {
        const result = await orchestrator.dispatch(scope);
        expect(result.run.currentStep, JSON.stringify(result.runStep.checkpointResult)).toBe(expected);
        return result;
      };
      const open = async (step: string) => (await repos.runs.findLatestOpenRunStep({ runId, step }))!;
      const list = async () => (await request('steps')).json<{ steps: RunStep[] }>().steps;
      const assertResponse = (response: Awaited<ReturnType<typeof request>>, status: number) => {
        expect(response.statusCode, response.body).toBe(status);
        return response.json();
      };
      const refusal = async (suffix: string, payload: object, code: string) =>
        expect(assertResponse(await request(suffix, payload), 409)).toMatchObject({ error: { code: 'conflict', details: { code } } });
      const resume = (id: string, sha: string) => ({ mode: 'resume', candidateRecovery: { failedStepId: id, candidateSha: sha } });
      await dispatch('implementation.integrate_before_build');
      await dispatch('implementation.build');
      await dispatch(scenario === 'reviewed pause' || scenario === 'guidance race' ? 'implementation.awaiting_input' : 'implementation.integrate');
      const R = reviewHead!;
      const build = (await repos.runSteps.listByRun(runId)).find(row => row.step === 'implementation.build')!;
      expect(build.checkpointResult).toMatchObject({ completedBuildReview: { candidateSha: R, buildStepId: build.id },
        cumulativeSummary: { changedFiles: ['candidate.txt'] } });
      expect(JSON.stringify(await list())).not.toContain('completedBuildReview');
      if (scenario === 'reviewed pause' || scenario === 'guidance race') {
        const pause = await open('implementation.awaiting_input');
        const items = await repos.feedback.listByRun(runId);
        const blocker = items.find(item => item.title === 'Known blocker')!;
        const warning = items.find(item => item.title === 'Future warning')!;
        const select = { kind: 'accept_candidate', candidateSha: R, pauseStepId: pause.id,
          acceptedFindings: [{ feedbackId: blocker.id, reason: 'Reasoned human decision' }] };
        expect((await list()).find(row => row.id === pause.id)?.candidateAction).toMatchObject({
          candidateSha: R, requiredFindingIds: [blocker.id], eligibleFindingIds: expect.arrayContaining([warning.id])
        });
        principal = { ...owner, kind: 'system', id: 'not-a-human' };
        assertResponse(await request('replies', select), 403);
        principal = owner;
        await refusal('replies', { ...select, acceptedFindings: [] }, 'feedback_gate_blocked');
        await writeFile(join(f.work, '.git/MERGE_HEAD'), R + '\n');
        await refusal('replies', select, 'workspace_held');
        expect(await readFile(join(f.work, '.git/MERGE_HEAD'), 'utf8')).toBe(R + '\n');
        await rm(join(f.work, '.git/MERGE_HEAD'));
        await refusal('replies', { ...select, pauseStepId: 'stale' }, 'stale_pause');
        await writeFile(join(f.work, 'untracked.txt'), 'pending edit');
        await refusal('replies', select, 'workspace_dirty');
        await rm(join(f.work, 'untracked.txt'));
        let enter!: () => void, release!: () => void;
        const entered = new Promise<void>(resolve => { enter = resolve; });
        const released = new Promise<void>(resolve => { release = resolve; });
        lookupBarrier = async () => { enter(); await released; };
        const racing = request('replies', select);
        await entered;
        if (scenario === 'guidance race') {
          assertResponse(await request('replies', { kind: 'guidance', body: 'Continue with the ordinary build', pauseStepId: pause.id }), 200);
          release();
          expect(assertResponse(await racing, 409)).toMatchObject({ error: { details: { code: 'stale_pause' } } });
          expect((await repos.feedback.findById(blocker.id))?.status).toBe('open');
          expect(await open('implementation.build')).not.toBeNull();
          return;
        }
        await concurrent.feedback.appendThreadEntry({ feedbackId: blocker.id, updatedAt: clock(),
          threadEntry: { id: 'concurrent', author: owner, body: 'Changed during admission', createdAt: clock() } });
        release();
        expect(assertResponse(await racing, 409)).toMatchObject({ error: { details: { code: 'feedback_changed' } } });
        expect((await repos.feedback.findById(blocker.id))?.status).toBe('open');
        const accepted = assertResponse(await request('replies', select), 200);
        expect(accepted).toMatchObject({ classification: { directive: 'advance', target: 'implementation', pauseKind: 'convergence_escalation' } });
        expect(accepted.nextBuildConversation).toBeUndefined();
        expect((await repos.feedback.findById(blocker.id))?.status).toBe('wont_fix');
        expect((await repos.feedback.findById(warning.id))?.status).toBe('open');
        await repos.feedback.updateStatusAndAppendThread({ feedbackId: warning.id, expectedStatus: 'open', nextStatus: 'wont_fix',
          updatedAt: clock(), threadEntry: { id: 'ordinary-review', author: owner, body: 'Settled using the ordinary feedback action', createdAt: clock() } });
      }
      await dispatch('implementation.verify');
      if (scenario === 'verification stop' || scenario === 'ordinary Recover race' || exactWaitRestart) {
        await dispatch('failed');
        const fail = await open('failed');
        assertResponse(await request('recover', { candidateRecovery: { failedStepId: fail.id, candidateSha: R } }), 400);
        const offer = (await list()).find(row => row.id === fail.id)?.candidateAction;
        expect(offer).toMatchObject({ kind: 'resume_candidate', candidateSha: R, stoppedStep: 'implementation.verify' });
        if (scenario === 'ordinary Recover race') {
          let enter!: () => void, release!: () => void;
          const entered = new Promise<void>(resolve => { enter = resolve; });
          const released = new Promise<void>(resolve => { release = resolve; });
          lookupBarrier = async () => { enter(); await released; };
          const racing = request('recover', resume(fail.id, R));
          await entered;
          assertResponse(await request('recover', { mode: 'resume' }), 200);
          release();
          expect(assertResponse(await racing, 409)).toMatchObject({ error: { details: { code: 'stale_failure' } } });
          const openRows = (await concurrent.runSteps.listByRun(runId)).filter(row => row.endedAt === null && row.step !== 'failed');
          expect(openRows).toHaveLength(1);
          expect(openRows[0]?.checkpointResult).toBeNull();
          return;
        }
        const results = await Promise.all([request('recover', resume(fail.id, R)), request('recover', resume(fail.id, R))]);
        expect(results.map(result => result.statusCode).sort()).toEqual([200, 409]);
        orchestrator = make();
        await dispatch('implementation.verify');
        if (exactWaitRestart) {
          exactPlacesBusy = true;
          await dispatch('implementation.verify');
          const waiting = await open('implementation.verify');
          expect(waiting.checkpointResult).toMatchObject({ nativeIntent: { phase: 'waiting' }, exactCandidate: { candidateSha: R } });
          expect(waiting.checkpointResult).not.toHaveProperty('exactCandidate.claim');
          await orchestrator.stopDispatching();
          // Model a crash after the exact wakeup claim but before any execution intent.
          asInternalSqliteDatabase(db).client.prepare(`UPDATE run_steps SET checkpoint_result_json =
            json_set(checkpoint_result_json, '$.exactCandidate.claim', json(?)) WHERE id = ?`)
            .run(JSON.stringify({ token: randomUUID(), pid: 2_000_000_000 }), waiting.id);
          orchestrator = make();
          await orchestrator.restoreBuildPauses();
          const restored = await open('implementation.verify');
          expect(restored.id).toBe(waiting.id);
          expect(restored.checkpointResult).toEqual(waiting.checkpointResult);
          expect(tested).toHaveLength(1);
          exactPlacesBusy = false;
          await vi.waitFor(async () => expect((await repos.runSteps.findById(waiting.id))?.checkpointResult)
            .toMatchObject({ activity: { outcome: 'passed', candidateSha: R } }), { timeout: 7500 });
          expect(tested).toHaveLength(2);
          expect(tested.at(-1)).toEqual({ id: waiting.id, head: R });
          expect(builds).toBe(1);
          await orchestrator.stopDispatching();
          return;
        }
      }
      await dispatch('implementation.testing_guide');
      await dispatch('implementation.human_review');
      assertResponse(await request('replies', { kind: 'approve' }), 200);
      approvals++;
      await dispatch('pr.verify');
      await dispatch('pr.finalize');
      const beforeFinalize = tested.length;
      if (scenario.startsWith('finalizer stop')) {
        await dispatch('failed');
        const fail = await open('failed');
        if (scenario === 'finalizer stop target drift') {
          await f.commit(f.target, 'new-target.txt', 'unexpected target change');
          await git(f.target, 'push', 'origin', 'main');
          await refusal('recover', resume(fail.id, R), 'target_changed');
          expect((await open('failed')).id).toBe(fail.id);
          expect(await git(f.work, 'rev-parse', 'HEAD')).toBe(R);
          expect(pushCalls + createCalls).toBe(0);
          return;
        }
        assertResponse(await request('recover', resume(fail.id, R)), 200);
        await dispatch('pr.verify');
        await dispatch('pr.finalize');
      }
      if (scenario === 'freeze cache failure') {
        await dispatch('failed');
        const F = await git(f.work, 'rev-parse', 'HEAD');
        const failure = await open('failed');
        const stopped = (await repos.runSteps.listByRun(runId)).find(row => row.step === 'pr.finalize')!;
        expect(F).not.toBe(R);
        expect(stopped.checkpointResult).toEqual({ kind: 'publication_freeze_recovery', frozenSourceSha: F });
        expect((await repos.runs.findById(runId))?.failureReason).toBe('spec_freeze_failed');
        await refusal('recover', resume(failure.id, F), 'candidate_unproved');
        const unavailable = (await list()).find(row => row.id === failure.id)?.candidateUnavailable;
        expect(unavailable?.message).toContain('ordinary Recover');
        expect((await open('failed')).id).toBe(failure.id);
        expect(await git(f.work, 'rev-parse', 'HEAD')).toBe(F);
        assertResponse(await request('recover', { mode: 'resume' }), 200);
        expect((await open('pr.integrate')).checkpointResult).toMatchObject({ refreshSourceSha: F });
        expect(pushCalls).toBe(0);
        return;
      }
      await dispatch('pr.open');
      const F = await git(f.work, 'rev-parse', 'HEAD');
      const late = scenario.includes('attachment') || scenario === 'frozen creation' || scenario === 'frozen stop remote drift';
      const attaches = scenario.includes('attachment') || scenario === 'frozen stop remote drift';
      if (late) {
        expect(F === R).toBe(workKind === 'chore');
        if (attaches) {
          await git(f.work, 'push', 'origin', `HEAD:refs/heads/${branch}`);
          ready = true;
        } else unavailable = true;
        await dispatch('failed');
        unavailable = false;
        const fail = await open('failed');
        const offer = (await list()).find(row => row.id === fail.id)?.candidateAction;
        expect(offer).toMatchObject({ candidateSha: F, buildReviewedSha: R, proofKind: R === F ? 'direct' : 'spec_freeze' });
        assertResponse(await request('recover', resume(fail.id, F)), 200);
        orchestrator = make(); // Claim against persisted decisions, not admission-process memory.
        if (scenario === 'frozen stop remote drift') {
          await git(f.target, 'fetch', f.remote, branch);
          await git(f.target, 'reset', '--hard', 'FETCH_HEAD');
          const external = await f.commit(f.target, 'unreviewed.txt', 'external advance');
          await git(f.target, 'push', 'origin', `HEAD:refs/heads/${branch}`);
          const stopped = await dispatch('failed');
          expect(stopped.run.failureReason).toBe('remote_head_changed');
          expect(await git(f.work, 'rev-parse', 'HEAD')).toBe(F);
          expect(await f.gitPort.readSource(f.input)).toBe(external);
          expect(await repos.pullRequests.findByRun(runId)).toBeNull();
          expect(pushCalls + createCalls).toBe(0);
          return;
        }
        await dispatch('pr.verify');
        if (scenario === 'frozen attachment retry') {
          blockVerifier = true;
          await dispatch('failed');
          const failed = await open('failed');
          expect((await list()).find(row => row.id === failed.id)?.candidateAction).toMatchObject({
            proofKind: 'spec_freeze', candidateSha: F, buildReviewedSha: R
          });
          assertResponse(await request('recover', resume(failed.id, F)), 200);
          await dispatch('pr.verify');
        }
        await dispatch('pr.finalize');
        await dispatch('pr.open');
        expect(tested.slice(beforeFinalize)).toEqual(Array.from({ length: scenario === 'frozen attachment retry' ? 2 : 1 },
          () => expect.objectContaining({ head: F })));
        expect(finalized).toEqual([R, F]);
        expect(await git(f.work, 'rev-parse', 'HEAD')).toBe(F);
      }
      if (scenario === 'direct attachment changes during association') {
        numberedReadBarrier = async () => {
          await git(f.target, 'fetch', f.remote, branch);
          await git(f.target, 'reset', '--hard', 'FETCH_HEAD');
          await f.commit(f.target, 'moved.txt', 'external edit while reading the PR');
          await git(f.target, 'push', 'origin', `HEAD:refs/heads/${branch}`);
        };
        expect((await dispatch('failed')).run.failureReason).toBe('remote_head_changed');
        expect(await repos.pullRequests.findByRun(runId)).toBeNull();
        expect(pushCalls + createCalls).toBe(0);
        return;
      }
      if (scenario === 'direct attachment rollback') {
        const sql = asInternalSqliteDatabase(db).client;
        sql.exec(`create trigger reject_attachment_gate before insert on run_steps when NEW.step = 'pr.human_review'
          begin select raise(abort, 'test gate insert failure'); end`);
        await dispatch('failed');
        expect(await concurrent.pullRequests.findByRun(runId)).toBeNull();
        expect((await concurrent.runSteps.listByRun(runId)).some(row => row.step === 'pr.human_review')).toBe(false);
        sql.exec('drop trigger reject_attachment_gate');
        const fail = await open('failed');
        assertResponse(await request('recover', resume(fail.id, F)), 200);
        orchestrator = make();
        await dispatch('pr.verify');
        await dispatch('pr.finalize');
        await dispatch('pr.open');
      }
      await dispatch('pr.human_review');
      const stored = await repos.pullRequests.findByRun(runId);
      expect(stored?.number).toBe(42);
      expect(await repos.pullRequests.readPublishedHead!({ ...scope, pullRequestId: stored!.id })).toBe(F);
      expect(approvals).toBe(1);
      expect(builds).toBe(1);
      const steps = await repos.runSteps.listByRun(runId);
      expect(steps.filter(row => row.step === 'pr.human_review')).toHaveLength(1);
      expect(new Set(tested.map(check => check.id)).size).toBe(tested.length);
      if (scenario === 'finalizer stop no checks') {
        expect(tested).toHaveLength(0);
        const verification = (await list()).filter(row => row.step === 'pr.verify').at(-1)?.systemActivity?.[0];
        expect(verification).toMatchObject({ outcome: 'skipped', reason: 'verification_not_declared', candidateSha: R });
        expect(verification).not.toHaveProperty('testedSha');
      }
      expect([pushCalls, createCalls]).toEqual(attaches ? [0, 0] : [1, 1]);
      if (attaches) {
        const attached = (await list()).find(row => row.candidateActivity?.attached);
        expect(attached?.candidateActivity).toMatchObject({ buildReviewedSha: R, candidateSha: F, attached: true });
        expect(JSON.stringify(steps)).not.toContain('publication_push_receipt');
        if (F !== R) {
          const finalizers = steps.filter(row => row.step === 'pr.finalize');
          expect(finalizers[0]?.checkpointResult).toMatchObject({ attestation: { reviewedSha: R, publishSha: F, freeze: { artifactPath: location } } });
          expect(finalizers[1]?.checkpointResult).toMatchObject({ attestation: {
            reviewedSha: F, publishSha: F, originalFreezeStepId: finalizers[0]?.id
          } });
        }
      }
    } finally { await app.close(); other.close(); db.close(); }
  }), 30_000);
});

it('offers exact freeze object proof only for a single canonical child with the expected file and mode', () => fixture(async f => {
  const approved = '---\ncreated: 2026-12-13\nlast_updated: 2026-12-13\nstatus: approved\nissue: 250\nspecced_by: autocatalyst\n---\n# Neutral\n';
  const at = '2026-12-14T00:00:00.000Z';
  const path = 'context-human/specs/enhancement-test.md';
  const expected = renderSpecFreeze(approved, at)!;
  await mkdir(join(f.work, 'context-human/specs'), { recursive: true });
  const parent = await f.commit(f.work, path, approved);
  const verify = (commitSha: string, artifactPath = path) => f.gitPort.verifyFreeze(f.input, parent, {
    commitSha, artifactPath, expectedContents: expected, shippedAt: at
  }, { objectOnly: true });

  const valid = await f.commit(f.work, path, expected);
  expect(await verify(valid)).toBe(true);
  expect(await verify(valid, 'shared.txt')).toBe(false);

  await git(f.work, 'reset', '--hard', parent);
  const changedBody = await f.commit(f.work, path, expected + 'Extra body.\n');
  expect(await verify(changedBody)).toBe(false);
  await git(f.work, 'reset', '--hard', parent);
  const changedMetadata = await f.commit(f.work, path, expected.replace('issue: 250', 'issue: 251'));
  expect(await verify(changedMetadata)).toBe(false);

  await git(f.work, 'reset', '--hard', parent);
  await writeFile(join(f.work, path), expected);
  await git(f.work, 'add', '--', path);
  await git(f.work, 'update-index', '--chmod=+x', path);
  await git(f.work, 'commit', '-m', 'changed mode');
  expect(await verify(await git(f.work, 'rev-parse', 'HEAD'))).toBe(false);

  await git(f.work, 'reset', '--hard', parent);
  await writeFile(join(f.work, path), expected);
  await writeFile(join(f.work, 'extra.txt'), 'extra');
  await git(f.work, 'add', '--all');
  await git(f.work, 'commit', '-m', 'extra path');
  expect(await verify(await git(f.work, 'rev-parse', 'HEAD'))).toBe(false);

  const tree = await git(f.work, 'rev-parse', `${valid}^{tree}`);
  const grandchild = await git(f.work, 'commit-tree', tree, '-p', valid, '-m', 'same tree');
  const merge = await git(f.work, 'commit-tree', tree, '-p', parent, '-p', valid, '-m', 'second parent');
  expect(await verify(grandchild)).toBe(false);
  expect(await verify(merge)).toBe(false);
}));
