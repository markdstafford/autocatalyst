import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { access, mkdir, mkdtemp, readdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { createControlPlaneClient, type ControlPlaneClient } from '@autocatalyst/sdk';

import { FAKE_FIXTURE_PROJECT, SPEC_PASSAGE_A, SPEC_PASSAGE_B, SPEC_REVISION_INSERT } from './constants.js';
import { failureFile, pullRequestStateFile, resolveFakeStatePaths } from './paths.js';

const execFileAsync = promisify(execFile);

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
// apps/control-plane/src/fake -> repository root.
const REPO_ROOT = resolve(THIS_DIR, '..', '..', '..', '..');
const CONTROL_PLANE_DIR = resolve(REPO_ROOT, 'apps', 'control-plane');
const MAIN_JS = join(CONTROL_PLANE_DIR, 'dist', 'src', 'main.js');
const NX_BIN = join(REPO_ROOT, 'node_modules', 'nx', 'bin', 'nx.js');

const BEARER_TOKEN = 'fake-mode-token';

interface SpawnedServer {
  readonly child: ChildProcessWithoutNullStreams;
  readonly port: number;
  readonly stateDir: string;
}

/**
 * Ensure the built production entrypoint exists. The `test` target depends on `build`,
 * so under `nx test` the artifact is already present and this is a cheap no-op. Only when
 * invoked directly (e.g. `vitest run`) with no prior build do we build here. The build is
 * deliberately NOT run unconditionally: `nx build` spawns many concurrent `tsc` workers,
 * which would starve sibling vitest forks and time their tests out.
 */
async function ensureBuilt(): Promise<void> {
  try {
    await access(MAIN_JS);
    return;
  } catch {
    // Fall through and build.
  }
  await execFileAsync(process.execPath, [NX_BIN, 'build', 'control-plane'], {
    cwd: REPO_ROOT,
    env: { ...process.env, NX_DAEMON: 'false' },
    timeout: 170_000,
    maxBuffer: 32 * 1024 * 1024
  });
  await access(MAIN_JS);
}

/** Spawn the built production entrypoint in fake mode and wait for the readiness line. */
async function spawnServer(): Promise<SpawnedServer> {
  const stateDir = await mkdtemp(join(tmpdir(), 'ac-wiring-'));
  const child = spawn(process.execPath, [MAIN_JS, '--fake-mode', '--fake-state-dir', stateDir, '--port', '0'], {
    cwd: REPO_ROOT,
    env: { ...process.env }
  }) as ChildProcessWithoutNullStreams;

  return await new Promise<SpawnedServer>((resolveReady, rejectReady) => {
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      rejectReady(new Error(`Timed out waiting for fake-mode readiness. stdout:\n${stdout}\nstderr:\n${stderr}`));
    }, 60_000);

    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf-8');
      const match = /fake-mode ready port=(\d+)/u.exec(stdout);
      if (match !== null) {
        clearTimeout(timer);
        resolveReady({ child, port: Number(match[1]), stateDir });
      }
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf-8');
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      rejectReady(new Error(`Entrypoint exited early with code ${code ?? 'null'}.\nstdout:\n${stdout}\nstderr:\n${stderr}`));
    });
  });
}

async function stopServer(server: SpawnedServer | undefined): Promise<void> {
  if (server === undefined) {
    return;
  }
  await new Promise<void>((resolveStop) => {
    server.child.once('exit', () => resolveStop());
    server.child.kill('SIGTERM');
    setTimeout(() => {
      server.child.kill('SIGKILL');
      resolveStop();
    }, 5_000);
  });
}

async function createSecretAndProject(client: ControlPlaneClient): Promise<string> {
  const { handle } = await client.createSecret({ value: 'fake-token' });
  const project = await client.createProject({
    displayName: FAKE_FIXTURE_PROJECT.displayName,
    repoUrl: FAKE_FIXTURE_PROJECT.repoUrl,
    hostRepository: {
      provider: FAKE_FIXTURE_PROJECT.hostRepository.provider,
      owner: FAKE_FIXTURE_PROJECT.hostRepository.owner,
      name: FAKE_FIXTURE_PROJECT.hostRepository.name
    },
    issueTrackerSetting: { provider: FAKE_FIXTURE_PROJECT.issueTrackerProvider, credentialRef: { id: handle, purpose: 'issue_tracker' } },
    codeHostSetting: { provider: FAKE_FIXTURE_PROJECT.codeHostProvider, credentialRef: { id: handle, purpose: 'code_host' } },
    credentialRefs: [{ id: handle, purpose: 'repo' }]
  });
  return project.id;
}

async function startRun(client: ControlPlaneClient, projectId: string, issueNumber: number): Promise<string> {
  const response = await client.createConversationWithFirstRun({
    projectId,
    identity: 'full-wiring-test',
    topic: { title: `Work on issue ${issueNumber}` },
    submission: { kind: 'issue_reference', body: `please work on issue ${issueNumber}`, issue: { number: issueNumber } }
  });
  return response.run.id;
}

async function waitForStep(client: ControlPlaneClient, runId: string, step: string, timeoutMs = 60_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let last = '';
  while (Date.now() < deadline) {
    const run = await client.getRun(runId);
    last = run.currentStep;
    if (run.currentStep === step) {
      return;
    }
    if (run.currentStep === 'failed' && step !== 'failed') {
      throw new Error(`Run ${runId} failed while waiting for ${step}: ${run.failureReason ?? 'unknown'}`);
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Timed out waiting for run ${runId} to reach ${step}; last step was ${last}.`);
}

function codePointIndex(haystack: string, needle: string): number {
  const byteIndex = haystack.indexOf(needle);
  return byteIndex < 0 ? -1 : [...haystack.slice(0, byteIndex)].length;
}

async function waitForRevisedSpec(client: ControlPlaneClient, runId: string, timeoutMs = 60_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const run = await client.getRun(runId);
    if (run.currentStep === 'spec.human_review') {
      const spec = await client.getRunSpec(runId);
      if (spec.markdown.includes(SPEC_REVISION_INSERT.trimEnd())) {
        return spec.markdown;
      }
    } else if (run.currentStep === 'failed') {
      throw new Error(`Run ${runId} failed while waiting for the revised spec: ${run.failureReason ?? 'unknown'}`);
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Timed out waiting for the revised spec for run ${runId}.`);
}

async function expectGuideHistory(client: ControlPlaneClient, runId: string, passes: number): Promise<void> {
  const steps = (await client.listRunSteps(runId)).steps.map(step => step.step).filter(step => step.startsWith('implementation.') && step !== 'implementation.plan');
  expect(steps).toEqual(Array.from({ length: passes }, () => [
    'implementation.integrate_before_build', 'implementation.build', 'implementation.integrate', 'implementation.verify',
    'implementation.testing_guide', 'implementation.human_review'
  ]).flat());
  const sessions = (await client.listRunSessions(runId)).sessions.filter(session => session.step === 'implementation.testing_guide');
  expect(sessions).toHaveLength(passes);
  expect(sessions.every(session => session.role === 'implementer' && session.outcome === 'succeeded')).toBe(true);
}

describe('production entrypoint fake-mode wiring (spawned child process)', () => {
  let server: SpawnedServer | undefined;
  let client: ControlPlaneClient;
  let projectId: string;

  beforeAll(async () => {
    await ensureBuilt();
    server = await spawnServer();
    client = createControlPlaneClient({ baseUrl: `http://127.0.0.1:${server.port}`, bearerToken: BEARER_TOKEN });
    projectId = await createSecretAndProject(client);
  }, 200_000);

  afterAll(async () => {
    await stopServer(server);
  });

  it('drives a feature run from issue intake through anchored feedback to done over real HTTP', async () => {
    const stateDir = server!.stateDir;
    const runId = await startRun(client, projectId, 1);

    await waitForStep(client, runId, 'spec.human_review');
    expect((await client.listRunSessions(runId)).sessions.map(session => session.role)).toEqual(['implementer', 'reviewer']);

    // First spec pass contains passage B; anchor feedback to passage A.
    const firstSpec = await client.getRunSpec(runId);
    expect(firstSpec.markdown).toContain(SPEC_PASSAGE_B);
    const aBefore = codePointIndex(firstSpec.markdown, SPEC_PASSAGE_A);
    expect(aBefore).toBeGreaterThanOrEqual(0);

    await client.replyToRun(runId, {
      kind: 'feedback',
      title: 'Clarify name trimming',
      body: 'Please state how surrounding whitespace in a name is handled.',
      anchor: {
        kind: 'artifact_range',
        artifactId: firstSpec.artifact.id,
        from: aBefore,
        to: aBefore + [...SPEC_PASSAGE_A].length,
        quotedText: SPEC_PASSAGE_A
      }
    });

    const revised = await waitForRevisedSpec(client, runId);
    expect(revised).toContain(SPEC_REVISION_INSERT.trimEnd());
    expect(revised).not.toContain(SPEC_PASSAGE_B);
    expect(revised.trimEnd().endsWith('Pass 2.')).toBe(true);
    expect((await client.listRunSessions(runId)).sessions.map(session => session.role))
      .toEqual(['implementer', 'reviewer', 'implementer', 'reviewer']);

    // Approve the spec gate, then the implementation gate, reaching the PR gate.
    await client.replyToRun(runId, { kind: 'approve', body: 'Approved spec.' });
    await waitForStep(client, runId, 'implementation.human_review');
    const first = await client.getRunTestingGuide(runId);
    expect(first.revision).toBe(1);
    expect(first.items.map(item => item.text[0])).toEqual(['A', 'B', 'C', 'D']);
    const [a, , c, d] = first.items;
    expect(await client.getTestingGuideResults(runId)).toEqual({
      guideRevision: 1, state: 'working', outcome: 'inconclusive', items: first.items.map(({ id }) => ({ id }))
    });
    expect(await client.listRunTestResults(runId)).toEqual({ testResults: [] });
    const working = await client.saveTestingGuideResults(runId, { guideRevision: 1, items: [
      { id: a!.id, outcome: 'passed', note: 'Fast.' },
      { id: c!.id, outcome: 'failed', note: 'Lowercase output.' },
      { id: d!.id, outcome: 'passed', note: 'Original D worked.' }
    ] });
    const general = await client.createRunFeedback(runId, {
      target: 'implementation', title: 'Help text', body: 'The help text has a typo.'
    });
    expect((await client.getRun(runId)).currentStep).toBe('implementation.human_review');
    await expect(client.replyToRun(runId, { kind: 'approve' })).rejects.toMatchObject({
      status: 409, response: { error: { code: 'conflict', details: { code: 'failed_test_items', failedItemIds: [c!.id] } } }
    });
    expect(await client.getTestingGuideResults(runId)).toEqual(working);
    await client.replyToRun(runId, { kind: 'request_changes' });
    await waitForStep(client, runId, 'implementation.human_review');
    const second = await client.getRunTestingGuide(runId);
    expect(second.revision).toBe(2);
    expect(second.items.slice(0, 3)).toEqual(first.items.slice(0, 3));
    expect(second.items.map(item => item.text[0])).toEqual(['A', 'B', 'C', 'D', 'E']);
    expect(second.items.slice(3).every(item => !first.items.some(old => old.id === item.id))).toBe(true);
    const seededSecondPass = await client.getTestingGuideResults(runId);
    expect(seededSecondPass).toEqual({
      guideRevision: 2, state: 'working', outcome: 'passed',
      items: second.items.map(({ id }) => id === a!.id ? { id, outcome: 'passed', note: 'Fast.' } : { id })
    });
    const feedback = (await client.listRunFeedback(runId)).feedback.filter(item => item.target === 'implementation');
    expect(feedback).toHaveLength(2);
    const generated = feedback.find(item => item.title === c!.text);
    expect(generated).toMatchObject({ status: 'addressed', body: 'Lowercase output.' });
    expect(feedback).toContainEqual(expect.objectContaining({ id: general.id, status: 'addressed' }));
    await expectGuideHistory(client, runId, 2);
    const paths = resolveFakeStatePaths(stateDir);
    const hostRepo = FAKE_FIXTURE_PROJECT.hostRepository;
    const scratch = join(paths.workspacesRoot, hostRepo.owner, hostRepo.name, runId, 'scratch');
    await writeFile(join(scratch, 'old-result.json'), '{}');
    await client.replyToRun(runId, { kind: 'approve', body: 'Approved implementation.' });
    await waitForStep(client, runId, 'pr.human_review');
    // A rebuilt production process must use the pinned attempt root, even with older scratch output.
    const [review] = (await readdir(scratch)).filter(name => name.startsWith('publication-review-'));
    expect(review).toEqual(expect.any(String));
    const reviewRoot = join(scratch, review!);
    const codePath = 'fake-implementer-round-1.txt';
    const reviewedCode = await readFile(join(reviewRoot, 'source', codePath), 'utf8');
    expect(await readFile(join(reviewRoot, 'diff.txt'), 'utf8')).toContain('+' + reviewedCode);
    expect(await readFile(join(reviewRoot, 'special-entries.txt'), 'utf8')).toBe('');
    const [finalizer] = (await client.listRunSessions(runId)).sessions.filter(session => session.step === 'pr.finalize');
    expect(finalizer).toMatchObject({ role: 'reviewer', outcome: 'succeeded' });
    const resultFile = 'pr-finalize-result-' + finalizer!.id + '.json';
    expect(JSON.parse(await readFile(join(reviewRoot, resultFile), 'utf8'))).toMatchObject({ directive: 'advance' });
    await expect(access(join(reviewRoot, 'source', '.git'))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(access(join(reviewRoot, 'old-result.json'))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(access(join(scratch, resultFile))).rejects.toMatchObject({ code: 'ENOENT' });
    const { pullRequest } = await client.getRunPullRequest(runId);
    expect((await execFileAsync('git', ['--git-dir', paths.fixtureRemote, 'show',
      `refs/heads/${pullRequest.branch}:${codePath}`])).stdout).toBe(reviewedCode);
    const { testResults } = await client.listRunTestResults(runId);
    expect(testResults).toHaveLength(2);
    const [failed, passed] = testResults;
    expect(failed).toMatchObject({ id: working.testResultId, state: 'final', guideRevision: 1, outcome: 'failed' });
    expect(failed!.feedbackRefs).toHaveLength(2);
    expect(failed!.feedbackRefs).toEqual(expect.arrayContaining([general.id, generated!.id]));
    expect(failed!.items.find(item => item.id === c!.id)?.feedbackId).toBe(generated!.id);
    expect(passed).toMatchObject({ state: 'final', guideRevision: 2, outcome: 'passed', feedbackRefs: [] });
    expect(await client.getTestingGuideResults(runId)).toMatchObject({ state: 'final', testResultId: passed!.id });
    expect((await client.listRunFeedback(runId)).feedback.filter(item => item.target === 'implementation')
      .every(item => item.status === 'resolved')).toBe(true);

    // Flip the PR state file to merged and reconcile; the run reaches done.
    expect(pullRequest.number).toBe(101);
    await writeFile(pullRequestStateFile(paths, pullRequest.number), 'merged\n', 'utf-8');
    await client.reconcilePullRequests();

    await waitForStep(client, runId, 'done');
  }, 180_000);

  it('seeds implementation review with a revision-one guide', async () => {
    const { port, stateDir } = server!;
    const { stdout } = await execFileAsync(process.execPath, [
      join(CONTROL_PLANE_DIR, 'dist', 'src', 'fake', 'seed-fake.js'), '--scenario', 'implementation-review',
      '--base-url', `http://127.0.0.1:${port}`, '--fake-state-dir', stateDir, '--json'
    ], { cwd: REPO_ROOT, timeout: 60_000 });
    const { runId } = JSON.parse(stdout.trim()) as { runId: string };
    const guide = await client.getRunTestingGuide(runId);
    expect(guide.revision).toBe(1);
    expect(guide.items.map(item => item.text[0])).toEqual(['A', 'B', 'C', 'D']);
  }, 90_000);

  it('stores the first chore guide and recovers a first-pass guide failure without consuming a revision', async () => {
    const chore = await startRun(client, projectId, 4);
    await waitForStep(client, chore, 'implementation.human_review');
    expect((await client.getRunTestingGuide(chore)).revision).toBe(1);
    await expectGuideHistory(client, chore, 1);

    const paths = resolveFakeStatePaths(server!.stateDir);
    const controlFile = failureFile(paths, 10);
    await writeFile(controlFile, JSON.stringify({ step: 'implementation.testing_guide' }), 'utf-8');
    const runId = await startRun(client, projectId, 10);
    await waitForStep(client, runId, 'failed');
    await access(`${controlFile}.fired`);
    await expect(client.getRunTestingGuide(runId)).rejects.toMatchObject({ status: 404 });
    expect((await client.recoverRun(runId)).mode).toBe('resume');
    await waitForStep(client, runId, 'implementation.human_review');
    const guide = await client.getRunTestingGuide(runId);
    expect(guide.revision).toBe(1);
    expect(guide.items.map(item => item.text[0])).toEqual(['A', 'B', 'C', 'D']);
    const occurrences = (await client.listRunSteps(runId)).steps.filter(step => step.step === 'implementation.testing_guide');
    expect(new Set(occurrences.map(step => step.id)).size).toBe(2);
  }, 90_000);

  it('fails a run when a failure file targets spec.author', async () => {
    const stateDir = server!.stateDir;
    const paths = resolveFakeStatePaths(stateDir);
    await mkdir(paths.failuresDir, { recursive: true });
    await writeFile(failureFile(paths, 6), JSON.stringify({ step: 'spec.author' }), 'utf-8');

    const runId = await startRun(client, projectId, 6);
    await waitForStep(client, runId, 'failed');

    const run = await client.getRun(runId);
    expect(run.currentStep).toBe('failed');
    expect(typeof run.failureReason).toBe('string');
    expect((run.failureReason ?? '').length).toBeGreaterThan(0);
  }, 180_000);
});
