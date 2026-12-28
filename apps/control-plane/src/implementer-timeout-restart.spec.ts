import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { expect, it, vi } from 'vitest';
import type { ExecutionContext, RunnerEvent } from '@autocatalyst/api-contract';
import { createExecutionRunUnitOfWork, runWorkflows, type RunRoleWorkInput, type SessionRepository } from '@autocatalyst/core';
import { CodexSessionError, type MaterializedExecutionEnvironment, type ResolvedAgentRunnerProfile, type RunnerRunInput } from '@autocatalyst/execution';
import type { DrizzleAgentConversationRepository } from '@autocatalyst/persistence';
import { admitsReviewedLiveConversation, createReviewedAttemptPort } from './reviewed-conversation.js';
import { ReviewedLiveConversations } from './reviewed-live-conversations.js';
import { createDelegatingExecutionEntryPoint } from './server.js';

const exec = promisify(execFile);
const id = 'run_fixture';
const tenant = 'tenant_fixture';
const time = '2026-12-01T00:00:00.000Z';
const profile: ResolvedAgentRunnerProfile = {
  mode: 'agent', providerKind: 'codex', adapterId: 'codex-app-server-business', profileName: 'fixture',
  model: { provider: 'openai', model: 'fixture' }, inferenceSettings: {}, endpoint: {}, connectionMechanism: 'process_environment'
};
const authorResult = {
  spec: { kind: 'feature_spec', slug: 'retry', relativePath: 'context-human/specs/feature-retry.md',
    body: '# Spec', frontmatter: {} },
  dispositions: []
};
const restartNote = 'An earlier session timed out.';
type Attempt = 'timeout' | 'lost' | 'ok' | 'no file' | 'stop unproved';
type Step = 'spec.author' | 'implementation.build';
type GuardMutation = 'held' | 'held with missing repo' | 'replace scratch' | 'missing repo' | 'wrong branch' | 'unverified hold' | 'cancel' | 'stale';

async function fixture(options: {
  step: Step;
  attempts: readonly Attempt[];
  maxRetries?: number;
  beforeSleep?: GuardMutation;
  duringSleep?: GuardMutation;
  duringPrepare?: GuardMutation;
  onSecondDelay?: GuardMutation;
}) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'ac-timeout-restart-')));
  const hostRepository = join(base, 'host');
  const workspacesRoot = join(base, 'workspaces');
  const repoRoot = join(workspacesRoot, id, 'repo');
  const scratchRoot = join(workspacesRoot, id, 'scratch');
  const live = new ReviewedLiveConversations();
  const signal = new AbortController();
  let owned = true;
  let held = false;
  let holdUnavailable = false;
  const git = async (cwd: string, ...args: string[]) => (await exec('git', args, { cwd, env: {
    ...process.env, GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.test',
    GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.test'
  } })).stdout.trim();
  const cleanup = async () => { live.close(); await rm(base, { recursive: true, force: true }); };
  try {
    await mkdir(hostRepository);
    await mkdir(scratchRoot, { recursive: true });
    await git(hostRepository, 'init', '-b', 'main');
    await writeFile(join(hostRepository, 'tracked'), 'base\n');
    await git(hostRepository, 'add', 'tracked');
    await git(hostRepository, 'commit', '-m', 'base');
    await git(hostRepository, 'worktree', 'add', '-b', 'fixture', repoRoot);
    const head = await git(repoRoot, 'rev-parse', 'HEAD');
    const indexPath = await git(repoRoot, 'rev-parse', '--path-format=absolute', '--git-path', 'index');
    let indexBefore: Buffer;
    const seedEdits = async () => {
      await writeFile(join(repoRoot, 'tracked'), 'stage\n');
      await git(repoRoot, 'add', 'tracked');
      await writeFile(join(repoRoot, 'tracked'), 'work tree\n');
      await writeFile(join(repoRoot, 'untracked'), Buffer.from([0, 2, 255]));
      await writeFile(join(scratchRoot, 'notes'), 'unfinished scratch\n');
      indexBefore = await readFile(indexPath);
    };
    const author = options.step === 'spec.author';
    // A spec implementer never writes to the repo. Seed the host's edits instead.
    if (author) await seedEdits();
    const assertEdits = async () => {
      expect(await git(repoRoot, 'symbolic-ref', '-q', 'HEAD')).toBe('refs/heads/fixture');
      expect(await git(repoRoot, 'rev-parse', 'HEAD')).toBe(head);
      expect(await readFile(indexPath)).toEqual(indexBefore);
      expect(await readFile(join(repoRoot, 'tracked'), 'utf8')).toBe('work tree\n');
      expect(await readFile(join(repoRoot, 'untracked'))).toEqual(Buffer.from([0, 2, 255]));
      expect(await readFile(join(scratchRoot, 'notes'), 'utf8')).toBe('unfinished scratch\n');
    };
    const mutate = async (mutation: GuardMutation | undefined) => {
      if (mutation === 'held' || mutation === 'held with missing repo') held = true;
      if (mutation === 'unverified hold') holdUnavailable = true;
      if (mutation === 'stale') owned = false;
      if (mutation === 'cancel') signal.abort();
      if (mutation === 'replace scratch') {
        await rename(scratchRoot, scratchRoot + '-old');
        await mkdir(scratchRoot);
      }
      if (mutation === 'missing repo' || mutation === 'held with missing repo') await rename(repoRoot, repoRoot + '-old');
      if (mutation === 'wrong branch') await git(repoRoot, 'symbolic-ref', 'HEAD', 'refs/heads/main');
    };
    const specReview = { resultFile: 'spec-result.json', focus: 'fixture', canonicalPath: authorResult.spec.relativePath };
    const roleInput: RunRoleWorkInput = {
      runId: id, tenant, round: 1, role: 'implementer', signal: signal.signal,
      run: { id, tenant, currentStep: options.step, workKind: 'feature', topicId: 'topic_fixture',
        terminal: false, owner: { id: 'operator', kind: 'human', tenantId: tenant }, createdAt: time, updatedAt: time },
      reviewedOccurrence: { id: 'occurrence', workflow: runWorkflows.feature, stillOwns: async () => owned },
      ...(author ? { specReview, deferSpecAuthorConversation: () => undefined } : {
        normalBuildConversation: { forceFresh: false, occurrences: [], handoffRounds: [] }
      })
    };
    const baseFile = author ? specReview.resultFile : 'implementation-build-round-1-implementer-result.json';
    const workspaceRoots = [repoRoot, scratchRoot];
    const skills = { requested: [], resolved: [] };
    const accessMode = author ? 'read_only' : 'write';
    const context: ExecutionContext = {
      run: { id, tenant, workKind: 'feature', currentStep: options.step },
      task: { prompt: 'Unchanged base task', inputs: { role: 'implementer', round: 1,
        outputContract: { resultFile: baseFile }, ...(author ? { specReview } : {}) } },
      workspaceIntent: { shape: 'none' }, secretBindings: [], skills,
      toolPolicy: { allowedTools: ['bash'], workspaceScope: 'declared_workspace' },
      capabilityRequirements: {
        shell: { kind: 'bash', required: false }, paths: { canonicalWorkspacePaths: true }, lsp: { requested: false }
      }
    };
    const materialize = vi.fn(async (): Promise<MaterializedExecutionEnvironment> => ({
      context, skills, workspace: { shape: 'two_roots', repoRoot, scratchRoot, workspaceRoots,
        branchName: 'fixture', provisionedBaseRef: 'main' },
      environment: { variables: {}, secretVariableNames: [] },
      toolPolicy: { allowedTools: ['bash'], workspaceRoots, accessMode },
      capabilities: { shell: { kind: 'bash', available: true }, paths: { repoRoot, scratchRoot },
        lsp: { requested: false, available: false } }
    }));
    const launches: RunnerRunInput[] = [];
    const files: string[] = [];
    const finishOrder: boolean[] = [];
    const port = createReviewedAttemptPort({
      repository: {
        enroll: () => 'generation', begin: () => undefined, readyWorkspaceScopes: () => ({ generation: 'generation' })
      } as unknown as DrizzleAgentConversationRepository,
      roleInput, workspacesRoot, hostRepository, repositoryIdentity: 'test/repo',
      live, admitsLive: admitsReviewedLiveConversation, freshHandoff: 'Existing host handoff.',
      async workspaceHeld() {
        if (holdUnavailable) throw new Error('Cannot verify safety');
        return held;
      },
      async prepareFreshConversation() {
        if (launches.length === 1) await mutate(options.duringPrepare);
        return { mode: 'fresh_only', verifiedNonPersistence: false };
      }
    })!;
    const originalFinish = port.finish;
    port.finish = async input => { finishOrder.push(input.accepted); return originalFinish(input); };
    const entry = createDelegatingExecutionEntryPoint({
      materialize,
      factory: { async createRunner(input) {
        input.onResolvedProfile?.(profile);
        let outcome: 'timeout' | 'failed' | 'succeeded' = 'succeeded';
        return {
          async *run(input): AsyncIterable<RunnerEvent> {
            const n = launches.push(input);
            const attempt = options.attempts[n - 1];
            expect(input.recoverCodexTimeout).toBe(true);
            expect(input.environment.toolPolicy.accessMode).toBe(accessMode);
            expect(input.environment.workspace.workspaceRoots).toEqual(workspaceRoots);
            const path = input.structuredResultCapture!.resultFile;
            files.push(path);
            if (!author && n === 1) await seedEdits();
            if (n > 1) {
              await assertEdits();
              for (const old of files.slice(0, -1)) {
                expect(await readFile(join(scratchRoot, old), 'utf8')).toBe(JSON.stringify(author ? authorResult : {}));
              }
            }
            if (attempt !== 'no file') {
              await writeFile(join(scratchRoot, path), JSON.stringify(author ? authorResult : {}));
            }
            if (n === 1) await mutate(options.beforeSleep);
            if (attempt === 'timeout' || attempt === 'stop unproved') {
              outcome = 'timeout';
              throw attempt === 'timeout' ? new CodexSessionError('timeout', 'active_turn', 'session_timeout')
                : new CodexSessionError('runner_close_failed', 'active_turn', 'stop_unproved', {}, true);
            }
            if (attempt === 'lost') {
              outcome = 'failed';
              throw new CodexSessionError('codex_session_lost', 'active_turn', 'transport_closed');
            }
            yield { id: `evt_${n}`, type: 'runner_terminal_result', runId: id, step: options.step,
              importance: 'normal', createdAt: time, result: { directive: 'advance' } };
          },
          async getSessionMetadata() {
            return { outcome, startedAt: time, endedAt: time, model: profile.model, inferenceSettings: {} };
          },
          async close() { return { status: 'closed' }; }
        };
      } }
    });
    const sleep = vi.fn(async (ms: number) => {
      expect(finishOrder.at(-1)).toBe(false);
      await mutate(ms === 30_000 ? options.onSecondDelay : options.duringSleep);
    });
    const save = vi.fn<SessionRepository['create']>().mockImplementation(async data => ({
      ...data, id: 'session', sequence: 1
    }));
    const unit = createExecutionRunUnitOfWork({
      execute: entry, resolveContext: async () => context, reviewedAttempt: () => port, sleep,
      sessions: { create: save, findById: vi.fn(), listByRun: vi.fn() },
      ...(options.maxRetries === undefined ? {} : { sessionRetry: { maxRetries: options.maxRetries } })
    });
    return { cleanup, run: () => unit.run(roleInput), launches, files, materialize, sleep, assertEdits, save };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

it.each([
  { step: 'implementation.build', attempts: ['timeout', 'ok'], materializations: 1, delays: [5000], notes: [0, 1], result: 'advance' },
  { step: 'spec.author', attempts: ['timeout', 'ok'], materializations: 1, delays: [5000], notes: [0, 1], result: 'advance' },
  { step: 'spec.author', attempts: ['timeout', 'lost', 'ok'], materializations: 1, delays: [5000, 30000], notes: [0, 1, 1], result: 'advance' },
  { step: 'spec.author', attempts: ['lost', 'timeout', 'ok'], materializations: 2, delays: [5000, 30000], notes: [0, 0, 1], result: 'advance' },
  { step: 'spec.author', attempts: ['timeout', 'lost'], maxRetries: 1, materializations: 1, delays: [5000], notes: [0, 1], result: 'codex_session_lost' },
  { step: 'spec.author', attempts: ['lost', 'timeout'], maxRetries: 1, materializations: 2, delays: [5000], notes: [0, 0], result: 'timeout' },
  { step: 'implementation.build', attempts: ['timeout', 'timeout'], materializations: 1, delays: [5000], notes: [0, 1], result: 'timeout' },
  { step: 'spec.author', attempts: ['timeout', 'timeout'], materializations: 1, delays: [5000], notes: [0, 1], result: 'timeout' },
  { step: 'implementation.build', attempts: ['timeout'], maxRetries: 0, materializations: 1, delays: [], notes: [0], result: 'timeout' },
  { step: 'implementation.build', attempts: ['lost'], materializations: 1, delays: [], notes: [0], result: 'codex_session_lost' },
  { step: 'implementation.build', attempts: ['stop unproved'], materializations: 1, delays: [], notes: [0], result: 'runner_close_failed' }
] as const)('keeps work in $step with attempts $attempts and returns $result', async test => {
  const fx = await fixture(test);
  try {
    expect(await fx.run()).toMatchObject(test.result === 'advance' ? { directive: 'advance' } : { directive: 'fail', reason: test.result });
    expect(fx.materialize).toHaveBeenCalledTimes(test.materializations);
    expect(fx.sleep.mock.calls.map(([ms]) => ms)).toEqual(test.delays);
    expect(fx.launches.map(input => input.environment.context.task.prompt.split(restartNote).length - 1)).toEqual(test.notes);
    expect(fx.launches[0]?.nativeConversation?.mode).toBe('in_memory');
    expect(fx.launches.slice(1).map(input => input.nativeConversation?.mode)).toEqual(test.notes.slice(1).map(() => 'fresh_only'));
    expect(new Set(fx.files).size).toBe(test.attempts.length);
    expect(fx.save.mock.calls.map(([row]) => row.outcome)).toEqual(test.attempts.map(attempt =>
      attempt === 'timeout' || attempt === 'stop unproved' ? 'timeout' : attempt === 'lost' ? 'failed' : 'succeeded'));
    await fx.assertEdits();
  } finally { await fx.cleanup(); }
});

it.each([
  { beforeSleep: 'held', reason: 'workspace_held', waits: 0 },
  { beforeSleep: 'held with missing repo', reason: 'workspace_held', waits: 0 },
  { beforeSleep: 'missing repo', reason: 'workspace_unavailable', waits: 0 },
  { beforeSleep: 'replace scratch', reason: 'workspace_unavailable', waits: 0 },
  { beforeSleep: 'unverified hold', reason: 'workspace_unavailable', waits: 0 },
  { beforeSleep: 'stale', reason: 'cancelled', waits: 0 },
  { duringSleep: 'cancel', reason: 'cancelled', waits: 1 },
  { duringSleep: 'replace scratch', reason: 'workspace_unavailable', waits: 1 },
  { duringPrepare: 'held', reason: 'workspace_held', waits: 1 },
  { duringPrepare: 'missing repo', reason: 'workspace_unavailable', waits: 1 },
  { duringPrepare: 'wrong branch', reason: 'workspace_unavailable', waits: 1 },
  { duringPrepare: 'stale', reason: 'cancelled', waits: 1 }
] as const)('blocks unsafe or stale timeout restarts: %j', async test => {
  const fx = await fixture({ step: 'implementation.build', attempts: ['timeout'], ...test });
  try {
    expect(await fx.run()).toEqual(test.reason === 'cancelled' ? { directive: 'cancelled' } : { directive: 'fail', reason: test.reason });
    expect(fx.sleep).toHaveBeenCalledTimes(test.waits);
    expect(fx.launches).toHaveLength(1);
    expect(fx.materialize).toHaveBeenCalledTimes(1);
    expect(fx.save).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      outcome: 'timeout', usageAvailable: false, usage: expect.objectContaining({ coverage: 'unavailable' })
    }), expect.any(String));
  } finally { await fx.cleanup(); }
});

it.each([
  { attempts: ['timeout', 'lost'], onSecondDelay: 'replace scratch', reason: 'workspace_unavailable', launches: 2 },
  { attempts: ['timeout', 'no file'], reason: 'Execution failed: result_file_missing', launches: 2 },
  { attempts: ['timeout', 'lost', 'no file'], reason: 'Execution failed: result_file_missing', launches: 3 }
] as const)('does not use an earlier result or a replaced root: %j', async test => {
  const fx = await fixture({ step: 'spec.author', ...test });
  try {
    expect(await fx.run()).toEqual({ directive: 'fail', reason: test.reason });
    expect(fx.launches).toHaveLength(test.launches);
    expect(fx.materialize).toHaveBeenCalledTimes(1);
    expect(fx.files).toEqual(['spec-result.json', 'spec-result-transport-1.json', 'spec-result-transport-2.json'].slice(0, test.launches));
  } finally { await fx.cleanup(); }
});
