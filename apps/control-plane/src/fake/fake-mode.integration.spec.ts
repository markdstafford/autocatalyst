import { randomUUID } from 'node:crypto';
import fs, { access, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';

import type { FastifyInstance } from 'fastify';
import type { Principal } from '@autocatalyst/api-contract';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { asInternalSqliteDatabase, createDrizzleDomainRepositories, createSqliteDatabase, DrizzleArtifactRepository, DrizzlePullRequestRepository, DrizzleRunRepository, DrizzleRunStepRepository } from '@autocatalyst/persistence';

import { createDeploymentVerification } from '../verification-deployment.js';
import { createNativeVerification } from '../native-verification.js';
import { VerificationLease, verificationLeaseName } from '../verification-lease.js';
import { readControlPlaneAppConfig } from '../config.js';
import { createControlPlaneServer, type ControlPlaneServerOptions } from '../server.js';
import { createControlPlaneClient } from '@autocatalyst/sdk';
import { admitNativeVerification, DefaultOrchestrator, InMemoryRunEventBus, publicationEpoch, RunDispatchQueue, unstartedPhases, type VerificationExecutionPort, type ControlPlaneService } from '@autocatalyst/core';
import * as execution from '@autocatalyst/execution';
import { readLaunchCounter } from './launch-context.js';
import * as scriptedResults from './scripted-results.js';
import * as scriptedLaunch from './scripted-launch.js';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  FAKE_FIXTURE_PROJECT,
  FAKE_TENANT,
  SPEC_EMOJI,
  SPEC_OPEN_QUESTIONS_HEADING,
  SPEC_PASSAGE_A,
  SPEC_PASSAGE_B,
  SPEC_PASSAGE_C,
  SPEC_PASSAGE_D,
  SPEC_REVISION_INSERT
} from './constants.js';
import { failureFile, pullRequestStateFile, resolveFakeStatePaths } from './paths.js';
import { createScriptedCodeHostExecuteGh } from './scripted-gh.js';

const AUTH = { authorization: 'Bearer fake-mode-token' } as const;

interface Harness {
  readonly app: FastifyInstance;
  readonly stateDir: string;
}

const harnesses: Harness[] = [];

afterEach(async () => {
  while (harnesses.length > 0) {
    const harness = harnesses.pop();
    await harness?.app.close();
  }
});

async function startFakeServer(extra: Partial<ControlPlaneServerOptions> = {}, existingStateDir?: string): Promise<Harness> {
  const stateDir = existingStateDir ?? await mkdtemp(join(tmpdir(), 'ac-fake-'));
  const config = readControlPlaneAppConfig(['--fake-mode', '--fake-state-dir', stateDir], {});
  const home = join(await realpath(stateDir), 'native-account');
  await mkdir(home, { recursive: true, mode: 0o700 });
  const epoch = randomUUID();
  const app = await createControlPlaneServer({ ...config, nativeVerificationHost: {
    account: () => ({ homedir: home, uid: userInfo().uid }),
    identity: { boot: () => 'fixture-boot', start: pid => pid === process.pid ? epoch : 'fixture-' + pid }
  }, ...extra });
  const harness: Harness = { app, stateDir };
  harnesses.push(harness);
  return harness;
}

async function createSecretAndProject(app: FastifyInstance): Promise<string> {
  const secretResp = await app.inject({ method: 'POST', url: '/v1/secrets', headers: AUTH, payload: { value: 'fake-token' } });
  expect(secretResp.statusCode).toBe(201);
  const handle = secretResp.json().handle as string;

  const projectResp = await app.inject({
    method: 'POST',
    url: '/v1/projects',
    headers: AUTH,
    payload: {
      displayName: FAKE_FIXTURE_PROJECT.displayName,
      repoUrl: FAKE_FIXTURE_PROJECT.repoUrl,
      hostRepository: {
        provider: FAKE_FIXTURE_PROJECT.hostRepository.provider,
        owner: FAKE_FIXTURE_PROJECT.hostRepository.owner,
        name: FAKE_FIXTURE_PROJECT.hostRepository.name
      },
      issueTrackerSetting: { provider: 'github', credentialRef: { id: handle, purpose: 'issue_tracker' } },
      codeHostSetting: { provider: 'github', credentialRef: { id: handle, purpose: 'code_host' } },
      credentialRefs: [{ id: handle, purpose: 'repo' }]
    }
  });
  expect(projectResp.statusCode).toBe(201);
  return projectResp.json().id as string;
}

async function startRunFromIssue(app: FastifyInstance, projectId: string, issueNumber: number): Promise<string> {
  const resp = await app.inject({
    method: 'POST',
    url: '/v1/conversations',
    headers: AUTH,
    payload: {
      projectId,
      identity: 'fake-mode-test',
      topic: { title: `Work on issue ${issueNumber}` },
      submission: { kind: 'issue_reference', body: `please work on issue ${issueNumber}`, issue: { number: issueNumber } }
    }
  });
  expect(resp.statusCode).toBe(201);
  return resp.json().run.id as string;
}

async function getRun(app: FastifyInstance, runId: string): Promise<{ currentStep: string; waitingOn?: string; failureReason?: string }> {
  const resp = await app.inject({ method: 'GET', url: `/v1/runs/${runId}`, headers: AUTH });
  expect(resp.statusCode).toBe(200);
  return resp.json() as { currentStep: string; waitingOn?: string; failureReason?: string };
}

async function waitForStep(app: FastifyInstance, runId: string, step: string, timeoutMs = 45_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  let last = '';
  while (Date.now() < deadline) {
    const run = await getRun(app, runId);
    last = run.currentStep;
    if (run.currentStep === step) {
      return;
    }
    if (run.currentStep === 'failed' && step !== 'failed') {
      throw new Error(`Run ${runId} failed while waiting for ${step}: ${run.failureReason ?? 'unknown'}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 120));
  }
  throw new Error(`Timed out waiting for run ${runId} to reach ${step}; last step was ${last}.`);
}

async function approve(app: FastifyInstance, runId: string): Promise<void> {
  const resp = await app.inject({ method: 'POST', url: `/v1/runs/${runId}/replies`, headers: AUTH, payload: { kind: 'approve', body: 'Approved.' } });
  expect(resp.statusCode).toBe(200);
}

async function getSpec(app: FastifyInstance, runId: string): Promise<{ artifactId: string; markdown: string }> {
  const resp = await app.inject({ method: 'GET', url: `/v1/runs/${runId}/spec`, headers: AUTH });
  expect(resp.statusCode).toBe(200);
  const body = resp.json() as { artifact: { id: string }; markdown: string };
  return { artifactId: body.artifact.id, markdown: body.markdown };
}

/** Count of Unicode code points before the first occurrence of `needle`. */
function codePointIndex(haystack: string, needle: string): number {
  const byteIndex = haystack.indexOf(needle);
  if (byteIndex < 0) {
    return -1;
  }
  return [...haystack.slice(0, byteIndex)].length;
}

/** Poll the spec until it reaches the deterministic second (revised) pass. */
async function waitForRevisedSpec(app: FastifyInstance, runId: string, timeoutMs = 45_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  let last = '';
  while (Date.now() < deadline) {
    const run = await getRun(app, runId);
    if (run.currentStep === 'spec.human_review') {
      const { markdown } = await getSpec(app, runId);
      last = markdown;
      if (markdown.includes(SPEC_REVISION_INSERT.trimEnd())) {
        return markdown;
      }
    } else if (run.currentStep === 'failed') {
      throw new Error(`Run ${runId} failed while waiting for the revised spec: ${run.failureReason ?? 'unknown'}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 120));
  }
  throw new Error(`Timed out waiting for run ${runId} to produce the revised spec. Last spec:\n${last}`);
}

it('delays the matched injected failure without recording a session prematurely', async () => {
  const { app, stateDir } = await startFakeServer();
  const projectId = await createSecretAndProject(app);
  const paths = resolveFakeStatePaths(stateDir);
  const issue = 7;
  const step = 'spec.author';
  const control = JSON.stringify({ step, ms: 1_400 });
  await writeFile(join(paths.delaysDir, `issue-${issue}.json`), control, 'utf8');
  await writeFile(join(paths.failuresDir, `issue-${issue}.json`), JSON.stringify({ step }), 'utf8');

  const runId = await startRunFromIssue(app, projectId, issue);
  const sessions = () => app.inject({ method: 'GET', url: `/v1/runs/${runId}/sessions`, headers: AUTH });
  await expect.poll(() => readFile(join(paths.delaysDir, `issue-${issue}.json.fired`), 'utf8').catch(() => ''),
    { timeout: 10_000 }).toBe(control);
  expect((await getRun(app, runId)).currentStep).toBe(step);
  expect((await sessions()).json().sessions).toEqual([]);
  await waitForStep(app, runId, 'failed');
  const [failedSession] = (await sessions()).json().sessions;
  expect(failedSession).toMatchObject({ step, outcome: 'failed' });
  expect(failedSession.durationMs).toBeGreaterThanOrEqual(1_400);
}, 30_000);

describe('fake mode end-to-end (in-process)', () => {

  it.each([undefined, 'darwin'] as const)('blocks an incompatible Ubuntu suite before build (%s)', async platform => {
    const deployment = createDeploymentVerification({ hostFallback: 'disabled', sandbox: 'local_ubuntu_vm' }, '/usr/bin:/bin', []);
    const execute = vi.fn(deployment.execute);
    const { app, stateDir } = await startFakeServer({ verificationExecutor: { ...deployment, execute } });
    const client = sdkFor(app);
    const project = await createSecretAndProject(app);
    await client.updateProject(project, { allowUnsandboxedHostVerification: true, verification: [
      { name: 'Linux entry', command: 'true', platform: 'linux' },
      { name: 'Mac-only check', command: '/usr/bin/hdiutil info', ...(platform ? { platform } : {}) },
      { name: 'Second incompatible entry', command: 'false' }
    ] });
    const runId = await startRunFromIssue(app, project, 1);
    await waitForStep(app, runId, 'spec.human_review');
    await approve(app, runId);
    await waitForStep(app, runId, 'failed');
    const { steps } = await client.listRunSteps(runId);
    expect(steps.find(step => step.step === 'implementation.integrate_before_build')?.systemActivity?.[0])
      .toMatchObject({ outcome: 'blocked', reason: 'verification_platform_mismatch', noLaunch: {
        code: platform ? 'guest_platform_incompatible' : 'guest_platform_not_explicit', commandIndex: 1, name: 'Mac-only check'
      }, phases: [{ status: 'not_run' }, { status: 'not_run' }, { status: 'not_run' }] });
    expect(steps.some(step => step.step === 'implementation.build')).toBe(false);
    expect(execute).not.toHaveBeenCalled();
    const db = createSqliteDatabase({ path: resolveFakeStatePaths(stateDir).databasePath });
    try {
      const stored = await createDrizzleDomainRepositories(db).runSteps.listByRun(runId);
      expect(stored.find(step => step.step === 'implementation.integrate_before_build')?.checkpointResult).not.toHaveProperty('repairHandoff');
    } finally { db.close(); }
  }, 45_000);

  it.each(['pass', 'failed setup', 'timeout', 'absent', 'revoked', 'platform', 'guest omission', 'guest darwin', 'dirty', 'held', 'unrelated', 'moved', 'corrupt', 'cancel', 'restart', 'waiting restart'] as const)(
    'settles build pause verification independently of guidance: %s', async scenario => {
      const original = [
        ...(scenario === 'guest omission' ? [{ name: 'Compatible Linux entry', command: 'must not launch', platform: 'linux' as const }] : []),
        { name: 'Pinned project check', command: 'pinned check', setup: { command: 'pinned setup' },
          ...(scenario === 'platform' ? { platform: 'linux' as const } : scenario === 'guest darwin' ? { platform: 'darwin' as const } : {}) }
      ];
      const logKey = 'be91874a-833b-458d-9bf0-e501f544cd20';
      let expired = false;
      let held = false;
      let tenant: string = FAKE_TENANT;
      let allowConvergence = false;
      let pauseCount = 0;
      let pauseBusy = scenario === 'waiting restart';
      let waitingBuildId: string | undefined;
      let runId = '';
      let workspace: Awaited<ReturnType<typeof docsWorkspace>>;
      const prompts: string[] = [];
      const execute = vi.fn<VerificationExecutionPort['execute']>(async input => {
        expect(await input.authorize()).toBe(true);
        expect(input.repoRoot).toBe(workspace.root);
        expect(input.candidateSha).toBe((await workspace.git('rev-parse', 'HEAD')).stdout.trim());
        expect(input.declaration).toMatchObject(original);
        pauseCount++;
        const phases = unstartedPhases(input.declaration);
        if (scenario === 'waiting restart') {
          if (pauseBusy) return { outcome: 'waiting', phases, waiting: { state: 'busy', runIds: [] } };
          await input.beginNative?.({ pid: process.pid, start: 'fixture', boot: 'fixture' });
          return { outcome: 'passed', phases: phases.map(phase => ({ ...phase, status: 'passed', exitCode: 0 })) };
        }
        if (scenario === 'cancel' || scenario === 'restart') {
          phases[0] = { ...phases[0]!, status: 'running' };
          await input.reportProgress?.(phases);
          if (!input.signal.aborted) await new Promise<void>(resolve => input.signal.addEventListener('abort', () => resolve(), { once: true }));
          if (scenario === 'cancel') return { outcome: 'passed', phases: phases.map(phase => ({ ...phase, status: 'passed' })) };
          return { outcome: 'canceled', phases };
        }
        if (scenario === 'moved' || scenario === 'pass') {
          if (scenario === 'moved') await workspace.git('-c', 'user.name=Test', '-c', 'user.email=test@localhost', 'commit', '--allow-empty', '-m', 'Unrelated movement');
          phases.forEach((phase, index) => { phases[index] = { ...phase, status: 'passed', exitCode: 0 }; });
          return { outcome: 'passed', phases };
        }
        phases[0] = { ...phases[0]!, status: 'failed', durationMs: 100, logKey,
          tail: 'actual compiler diagnostic\nTOKEN=fixture-secret',
          ...(scenario === 'timeout' ? { exitCode: null, signal: 'SIGTERM', termination: 'timeout' } : { exitCode: 17 }) };
        return { outcome: 'failed', phases };
      });
      const guestScenario = scenario === 'guest darwin' || scenario === 'guest omission';
      const guest = createDeploymentVerification({ hostFallback: 'disabled', sandbox: 'local_ubuntu_vm' }, '/usr/bin:/bin', []);
      let enrollGuestAtPause = false;
      const verificationExecutor: VerificationExecutionPort = {
        platform: 'darwin', execute, workspaceHeld: async () => held,
        ...(scenario === 'waiting restart' ? { probeNativePlaces: () => pauseBusy
          ? { kind: 'waiting' as const, state: 'busy' as const, runIds: [] }
          : { kind: 'available' as const } } : {}),
        ...(guestScenario ? { admit: (input: Parameters<NonNullable<VerificationExecutionPort['admit']>>[0]) => enrollGuestAtPause
          ? guest.admit!(input) : Promise.resolve(admitNativeVerification(scenario === 'guest omission' ? 'linux' : 'darwin', input)) } : {}),
        readLog: async (_root, key) => key === logKey && !expired ? Buffer.from('scoped retained diagnostic') : null
      };
      const extra = { verificationExecutor, resolvePrincipal: () => ({ kind: 'human', id: 'pause-operator', tenantId: tenant }) } as const;
      const { app, stateDir } = await startFakeServer(extra);
      const client = sdkFor(app);
      const project = await createSecretAndProject(app);
      if (scenario !== 'absent') await client.updateProject(project, { verification: original,
        allowUnsandboxedHostVerification: scenario !== 'platform' });
      // Platform admission is not part of this feature. Keep the declaration compatible until
      // the writer is dispatched, then simulate an executor change within this deployment.
      let platform = scenario === 'platform' ? 'linux' : 'darwin';
      Object.defineProperty(verificationExecutor, 'platform', { get: () => platform });
      if (scenario === 'platform') await client.updateProject(project, { allowUnsandboxedHostVerification: true });
      const events = scriptedResults.buildScriptedSessionEvents;
      const review = vi.spyOn(scriptedResults, 'buildScriptedSessionEvents').mockImplementation((selection, override) =>
        selection.step === 'implementation.build' && selection.role === 'reviewer' && !allowConvergence
          ? events(selection, () => ({ status: 'findings', findings: [{ title: 'Needs guidance', body: 'Operator decision needed.', severity: 'blocker' }] }))
          : events(selection, override));
      const launch = scriptedLaunch.launchScript;
      let configuredFirstBuild = false;
      let builds = 0;
      const capture = vi.spyOn(scriptedLaunch, 'launchScript').mockImplementation(input => {
        const scripted = launch(input);
        return async function* (options) {
          if (options.prompt.includes('You are the implementer for `implementation.build`')) {
            builds++;
            if (!configuredFirstBuild) {
              configuredFirstBuild = true;
              enrollGuestAtPause = true;
              platform = 'darwin';
              if (scenario === 'revoked') await client.updateProject(project, { allowUnsandboxedHostVerification: false });
              if (scenario === 'failed setup' || scenario === 'absent') {
                await client.updateProject(project, { verification: [{ name: 'Edited check', command: 'must not launch at pause' }] });
              }
            }
          }
          if (options.prompt.includes('Build pause verification (diagnostic data')) prompts.push(options.prompt);
          if (options.prompt.includes('You are the reviewer for `implementation.build`')) {
            if (scenario === 'dirty') await writeFile(join(workspace.root, 'uncommitted.txt'), 'leave this intact ' + builds);
            if (scenario === 'held') held = true;
            if (scenario === 'unrelated') {
              await workspace.git('-c', 'user.name=Test', '-c', 'user.email=test@localhost', 'commit', '--allow-empty', '-m', 'Unowned HEAD');
            }
            if (scenario === 'corrupt') {
              const db = createSqliteDatabase({ path: resolveFakeStatePaths(stateDir).databasePath });
              try {
                asInternalSqliteDatabase(db).client.prepare(`UPDATE run_steps
                  SET checkpoint_result_json = json_set(checkpoint_result_json, '$.pin.digest', ?)
                  WHERE run_id = ? AND step = 'implementation.integrate_before_build'`).run('f'.repeat(64), runId);
              } finally { db.close(); }
            }
          }
          yield* scripted(options);
        };
      });
      try {
        runId = await startRunFromIssue(app, project, 1);
        await waitForStep(app, runId, 'spec.human_review');
        workspace = await docsWorkspace(stateDir, runId);
        await approve(app, runId);
        let activeApp = app;
        let buildsBeforeRestart: number | undefined;
        if (scenario === 'waiting restart') {
          const waitingBuild = async (service: ReturnType<typeof sdkFor>) => {
            const build = (await service.listRunSteps(runId)).steps.find(row => row.step === 'implementation.build');
            expect(build).toMatchObject({ endedAt: null, systemActivity: [
              expect.objectContaining({ placement: 'build_pause', outcome: 'running', waiting: { state: 'busy', runIds: [], since: expect.any(String) } })
            ] });
            return build!.id;
          };
          waitingBuildId = await vi.waitFor(() => waitingBuild(client), { timeout: 20_000 });
          buildsBeforeRestart = builds;
          await app.close();
          activeApp = (await startFakeServer(extra, stateDir)).app;
          expect(await waitingBuild(sdkFor(activeApp))).toBe(waitingBuildId);
          expect(pauseCount).toBe(1);
          pauseBusy = false;
        }
        if (scenario === 'cancel' || scenario === 'restart') {
          await vi.waitFor(() => expect(pauseCount).toBe(1), { timeout: 20_000 });
          expect((await getRun(app, runId)).currentStep).toBe('implementation.build');
          if (scenario === 'cancel') {
            await client.cancelRun(runId);
            await waitForStep(app, runId, 'canceled');
            const rows = (await client.listRunSteps(runId)).steps;
            expect(rows.some(step => step.step === 'implementation.awaiting_input')).toBe(false);
            expect(rows.flatMap(step => step.systemActivity ?? [])).toContainEqual(expect.objectContaining({
              placement: 'build_pause', outcome: 'canceled'
            }));
            return;
          }
          await app.close();
          activeApp = (await startFakeServer(extra, stateDir)).app;
        }
        await waitForStep(activeApp, runId, 'implementation.awaiting_input');
        const activeClient = sdkFor(activeApp);
        const rows = (await activeClient.listRunSteps(runId)).steps;
        const pause = rows.find(step => step.step === 'implementation.awaiting_input' && step.endedAt === null)!;
        const source = rows.find(step => step.id === pause.buildPauseVerificationStepId)!;
        expect(source.step).toBe('implementation.build');
        const evidence = source.systemActivity?.find(item => item.kind === 'project_verification' && item.placement === 'build_pause');
        const reason = {
          pass: undefined, 'failed setup': 'verification_failed', timeout: 'verification_timeout', absent: 'verification_not_declared',
          revoked: 'verification_executor_unavailable', platform: 'verification_platform_mismatch',
          'guest omission': 'verification_platform_mismatch', 'guest darwin': 'verification_platform_mismatch',
          dirty: 'verification_workspace_unavailable', held: 'verification_workspace_held', unrelated: 'verification_candidate_changed', moved: 'verification_candidate_changed',
          corrupt: 'verification_declaration_pin_unavailable', cancel: '', restart: 'verification_interrupted', 'waiting restart': undefined
        }[scenario];
        const failed = scenario === 'failed setup' || scenario === 'timeout';
        expect(evidence).toMatchObject({ key: source.id, outcome: scenario === 'failed setup' ? 'failed' : scenario === 'absent' ? 'skipped' : scenario === 'pass' || scenario === 'waiting restart' ? 'passed' : 'blocked',
          ...(reason ? { reason } : {}) });
        if (guestScenario) expect(evidence).toMatchObject({ noLaunch: {
          code: scenario === 'guest omission' ? 'guest_platform_not_explicit' : 'guest_platform_incompatible',
          commandIndex: scenario === 'guest omission' ? 1 : 0, name: 'Pinned project check'
        } });
        expect(rows.some(step => step.step === 'implementation.verify')).toBe(false);
        if (scenario === 'waiting restart') {
          expect(source.id).toBe(waitingBuildId);
          expect(builds).toBe(buildsBeforeRestart);
          expect(execute).toHaveBeenCalledTimes(2);
        } else expect(execute).toHaveBeenCalledTimes(failed || ['moved', 'restart', 'pass'].includes(scenario) ? 1 : 0);
        if (scenario === 'dirty') expect(await readFile(join(workspace.root, 'uncommitted.txt'), 'utf8')).toMatch(/^leave this intact/);
        if (scenario === 'moved') expect(evidence).toMatchObject({ testedSha: execute.mock.calls[0]![0].candidateSha });
        if (scenario === 'pass') {
          await activeClient.replyToRun(runId, { kind: 'guidance', pauseStepId: pause.id, body: 'Try again without changing the candidate.' });
          await vi.waitFor(() => expect(execute).toHaveBeenCalledTimes(2), { timeout: 10_000 });
          await waitForStep(activeApp, runId, 'implementation.awaiting_input');
          const after = (await activeClient.listRunSteps(runId)).steps;
          const next = after.find(row => row.step === 'implementation.awaiting_input' && row.endedAt === null)!;
          expect(next.buildPauseVerificationStepId).not.toBe(source.id);
          expect(execute.mock.calls[1]![0].candidateSha).toBe(execute.mock.calls[0]![0].candidateSha);
          allowConvergence = true;
          await activeClient.replyToRun(runId, { kind: 'guidance', pauseStepId: next.id, body: 'Converge now.' });
          await waitForStep(activeApp, runId, 'implementation.human_review');
          const reviewed = (await activeClient.listRunSteps(runId)).steps;
          const gate = reviewed.find(row => row.step === 'implementation.human_review' && row.endedAt === null);
          expect(reviewed.find(row => row.id === gate?.verificationStepId)?.step).toBe('implementation.verify');
          expect(execute).toHaveBeenCalledTimes(3);
        }
        if (failed) {
          expect(evidence).toMatchObject({ testedSha: execute.mock.calls[0]![0].candidateSha,
            phases: [{ status: 'failed', tail: 'actual compiler diagnostic\n[redacted]', logKey }, { status: 'not_run' }] });
          const url = `/v1/runs/${runId}/steps/${source.id}/verification-logs/0?phase=setup`;
          expect((await activeApp.inject({ method: 'GET', url, headers: AUTH })).body).toBe('scoped retained diagnostic');
          tenant = 'other-tenant';
          expect((await activeApp.inject({ method: 'GET', url, headers: AUTH })).statusCode).toBe(403);
          tenant = FAKE_TENANT;
          expired = true;
          expect((await activeApp.inject({ method: 'GET', url, headers: AUTH })).statusCode).toBe(410);
          allowConvergence = true;
          const request = { kind: 'guidance' as const, pauseStepId: pause.id, body: 'Use the pinned setup diagnostic.' };
          const replies = await Promise.allSettled([activeClient.replyToRun(runId, request), activeClient.replyToRun(runId, request)]);
          expect(replies.map(reply => reply.status).sort()).toEqual(['fulfilled', 'rejected']);
          await vi.waitFor(() => expect(prompts.some(prompt => prompt.includes('You are the reviewer for'))).toBe(true), { timeout: 10_000 });
          expect(prompts.some(prompt => prompt.includes('You are the implementer for') && prompt.includes(request.body))).toBe(true);
          expect(prompts.every(prompt => prompt.includes('actual compiler diagnostic') && !prompt.includes('fixture-secret'))).toBe(true);
        }
      } finally { review.mockRestore(); capture.mockRestore(); }
    }, 75_000
  );

  it.runIf(process.platform === 'darwin' || process.platform === 'linux')(
    'keeps passing phase logs but does not open review, repair or publication after native cleanup fails', async () => {
      const native = createNativeVerification('/usr/bin:/bin', undefined, undefined, {
        boot: () => 'fixture-boot', start: pid => 'fixture-' + pid
      });
      const { app, stateDir } = await startFakeServer({ verificationExecutor: { ...native, execute: input => native.execute({
        ...input, reportProgress: async phases => {
          await input.reportProgress?.(phases);
          if (phases[1]?.status !== 'passed') return;
          const scratch = join(input.repoRoot, '..', 'scratch');
          const pack = join(scratch, (await readdir(scratch)).find(name => name.startsWith('verification-pack-'))!);
          await rename(pack, pack + '.moved');
        }
      }) } });
      const client = sdkFor(app);
      const project = await createSecretAndProject(app);
      await client.updateProject(project, { allowUnsandboxedHostVerification: true,
        verification: [{ name: 'Fixture', setup: { command: 'printf prepared' }, command: 'printf checked' }] });
      const runId = await startRunFromIssue(app, project, 1);
      await waitForStep(app, runId, 'spec.human_review');
      await approve(app, runId);
      await waitForStep(app, runId, 'failed');
      expect((await getRun(app, runId)).failureReason).toBe('verification_cleanup_failed');
      const { steps } = await client.listRunSteps(runId);
      const verify = steps.find(step => step.step === 'implementation.verify')!;
      expect(verify.systemActivity?.[0]).toMatchObject({ outcome: 'blocked', reason: 'verification_cleanup_failed',
        phases: [{ status: 'passed', tail: 'prepared' }, { status: 'passed', tail: 'checked' }] });
      expect(steps.some(step => step.step === 'implementation.human_review' || step.step.startsWith('pr.'))).toBe(false);
      for (const [phase, output] of [['setup', 'prepared'], ['check', 'checked']]) {
        const log = await app.inject({ method: 'GET', headers: AUTH,
          url: `/v1/runs/${runId}/steps/${verify.id}/verification-logs/0?phase=${phase}` });
        expect(log.statusCode).toBe(200);
        expect(log.body).toBe(output);
      }
      const db = createSqliteDatabase({ path: resolveFakeStatePaths(stateDir).databasePath });
      try {
        const stored = await createDrizzleDomainRepositories(db).runSteps.findById(verify.id);
        expect(stored?.checkpointResult).not.toHaveProperty('repairHandoff');
      } finally { db.close(); }
    }, 45_000
  );

  it('stops for a real failed command, passes diagnostics to both resumed build roles, and reuses the resulting pass for publication', async () => {
    let tenant: string = FAKE_TENANT;
    const { app, stateDir } = await startFakeServer({
      resolvePrincipal: () => ({ kind: 'human', id: 'verification-operator', tenantId: tenant })
    });
    const client = sdkFor(app);
    const project = await createSecretAndProject(app);
    await client.updateProject(project, {
      allowUnsandboxedHostVerification: true,
      verification: [{ name: 'Fixture check', command: 'test -f verification-fix.txt || { echo missing-fixture; exit 17; }' }]
    });
    const runId = await startRunFromIssue(app, project, 1);
    await waitForStep(app, runId, 'spec.human_review');
    await approve(app, runId);
    await waitForStep(app, runId, 'failed');
    const activity = async () => (await client.listRunSteps(runId)).steps;
    const failure = (await activity()).find(step => step.step === 'implementation.verify')!;
    expect(failure.systemActivity?.[0]).toMatchObject({ outcome: 'failed', phases: [{ exitCode: 17, tail: 'missing-fixture\n' }, { attempt: 2, exitCode: 17, tail: 'missing-fixture\n' }] });
    expect((await activity()).some(step => step.step === 'implementation.human_review')).toBe(false);
    const log = await app.inject({
      method: 'GET', url: '/v1/runs/' + runId + '/steps/' + failure.id + '/verification-logs/0', headers: AUTH
    });
    expect(log.statusCode).toBe(200);
    expect(log.headers).toMatchObject({ 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
    expect(log.body).toBe('missing-fixture\n');
    expect(await (await client.readVerificationLog(runId, failure.id, 0, 'check', 2)).text()).toBe('missing-fixture\n');
    await expect(client.readVerificationLog(runId, failure.id, 0, 'check', 3)).rejects.toMatchObject({ status: 404 });

    const raw = createSqliteDatabase({ path: resolveFakeStatePaths(stateDir).databasePath });
    try {
      const original = await createDrizzleDomainRepositories(raw).runSteps.findById(failure.id);
      expect(original?.checkpointResult).toMatchObject({ repairHandoff: { occurrenceId: failure.id, trigger: 'verification_failed' } });
    } finally { raw.close(); }

    const workspace = await docsWorkspace(stateDir, runId);
    const recorded = failure.systemActivity?.find(entry => entry.kind === 'project_verification');
    if (!recorded || !('phases' in recorded)) throw new Error('Missing recorded phases');
    const logKey = recorded.phases?.[0]?.logKey;
    expect(logKey).toBeDefined();
    tenant = 'other-tenant';
    await expect(client.readVerificationLog(runId, failure.id, 0)).rejects.toMatchObject({ status: 403 });
    tenant = FAKE_TENANT;
    await unlink(join(workspace.root, '..', 'scratch', 'verification-' + logKey + '.log'));
    await expect(client.readVerificationLog(runId, failure.id, 0)).rejects.toMatchObject({ status: 410 });

    const roles: string[] = [];
    const prompts: string[] = [];
    let scriptFailure: unknown;
    const launch = scriptedLaunch.launchScript;
    const spy = vi.spyOn(scriptedLaunch, 'launchScript').mockImplementation(input => {
      const scripted = launch(input);
      return async function* (options) {
        prompts.push(options.prompt);
        if (options.prompt.includes('Host-recorded failure diagnostics') && options.prompt.includes(failure.id)) {
          if (options.prompt.includes('You are the implementer for')) {
            roles.push('implementer');
            await writeFile(join(workspace.root, 'verification-fix.txt'), 'Recovered from verification evidence.').catch(error => { scriptFailure = error; throw error; });
          } else if (options.prompt.includes('You are the reviewer for')) roles.push('reviewer');
        }
        try { yield* scripted(options); } catch (error) { scriptFailure = error; throw error; }
      };
    });
    try {
      const resume = () => app.inject({ method: 'POST', url: '/v1/runs/' + runId + '/recover', headers: AUTH, payload: {} });
      const remote = resolveFakeStatePaths(stateDir).fixtureRemote;
      await rename(remote, remote + '.unavailable');
      try {
        expect((await resume()).statusCode).toBe(200);
        await waitForStep(app, runId, 'failed');
        expect((await getRun(app, runId)).failureReason).toBe('verification_target_unavailable');
      } finally { await rename(remote + '.unavailable', remote); }
      expect((await resume()).statusCode).toBe(200);
      await waitForStep(app, runId, 'implementation.human_review').catch(error => {
        throw scriptFailure ?? new Error(String(error) + JSON.stringify({ roles, prompts: prompts.map(prompt => [prompt.slice(0, 110), prompt.includes('Host-recorded'), prompt.includes(failure.id)]) }));
      });
      expect(prompts.filter(prompt => prompt.includes('Host-recorded'))).toEqual(expect.arrayContaining([
        expect.stringContaining('missing-fixture'), expect.stringContaining('Unavailable (expired or not retained)')
      ]));
      expect(roles).toEqual(expect.arrayContaining(['implementer', 'reviewer']));
      const reviewed = (await activity()).find(step => step.step === 'implementation.human_review' && step.endedAt === null)!;
      const pass = (await activity()).find(step => step.id === reviewed.verificationStepId);
      expect(pass?.systemActivity?.[0]).toMatchObject({ outcome: 'passed' });
      await approve(app, runId);
      await waitForStep(app, runId, 'pr.human_review');
      const prVerify = (await activity()).find(step => step.step === 'pr.verify');
      expect(prVerify?.systemActivity?.[0]).toMatchObject({ outcome: 'reused', reusedFromStepId: pass?.id });
      const sessions = await client.listRunSessions(runId);
      expect(sessions.sessions.every(session => !/\.(?:integrate|verify)/u.test(session.step))).toBe(true);
    } finally { spy.mockRestore(); }
  }, 45_000);

  it.each(['committed', 'dirty'] as const)('continues a stopped %s rework build with the original verification diagnostics', async variant => {
    const { app, stateDir } = await startFakeServer();
    const client = sdkFor(app);
    const project = await createSecretAndProject(app);
    await client.updateProject(project, { allowUnsandboxedHostVerification: true,
      verification: [{ name: 'Required fix', command: 'test -f recovery.txt || { echo original-diagnostic; exit 23; }' }] });
    const runId = await startRunFromIssue(app, project, 1);
    await waitForStep(app, runId, 'spec.human_review');
    await approve(app, runId);
    await waitForStep(app, runId, 'failed');
    const failure = (await client.listRunSteps(runId)).steps.find(step => step.step === 'implementation.verify')!;
    const workspace = await docsWorkspace(stateDir, runId);
    const base = (await workspace.git('rev-parse', 'HEAD')).stdout.trim();
    const prompts: string[] = [];
    let interrupt = true;
    const launch = scriptedLaunch.launchScript;
    const spy = vi.spyOn(scriptedLaunch, 'launchScript').mockImplementation(input => {
      const scripted = launch(input);
      return async function* (options) {
        if (options.prompt.includes('Host-recorded failure diagnostics')) {
          prompts.push(options.prompt);
          if (interrupt && options.prompt.includes('You are the implementer for')) {
            await writeFile(join(workspace.root, 'recovery.txt'), 'Retain this work.');
            if (variant === 'dirty') {
              interrupt = false;
              throw new Error('Interrupted implementer with uncommitted edits.');
            }
          }
          if (interrupt && options.prompt.includes('You are the reviewer for')) {
            interrupt = false;
            throw new Error('Interrupted reviewer after the implementer commit.');
          }
        }
        yield* scripted(options);
      };
    });
    try {
      expect((await client.recoverRun(runId)).run.currentStep).toBe('implementation.integrate_before_build');
      await waitForStep(app, runId, 'failed');
      const stopped = (await client.listRunSteps(runId)).steps.filter(step => step.step === 'implementation.build').at(-1);
      expect(stopped?.endedAt).not.toBeNull();
      expect(interrupt).toBe(false);
      const head = (await workspace.git('rev-parse', 'HEAD')).stdout.trim();
      if (variant === 'committed') {
        expect(head).not.toBe(base);
        expect((await workspace.git('show', 'HEAD:recovery.txt')).stdout).toBe('Retain this work.');
      } else {
        expect(head).toBe(base);
        expect((await workspace.git('status', '--porcelain')).stdout.trim()).toBe('?? recovery.txt');
      }
      await app.close();
      const restarted = await startFakeServer({}, stateDir);
      const resumed = sdkFor(restarted.app);
      if (variant === 'committed') {
        await workspace.git('commit', '--allow-empty', '-m', 'unrelated movement');
        await expect(resumed.recoverRun(runId)).rejects.toMatchObject({ status: 409 });
        await workspace.git('reset', '--keep', base);
        await expect(resumed.recoverRun(runId)).rejects.toMatchObject({ status: 409 });
        await workspace.git('reset', '--keep', head);
      }
      prompts.length = 0;
      expect((await resumed.recoverRun(runId)).run.currentStep).toBe('implementation.build');
      await waitForStep(restarted.app, runId, 'implementation.human_review');
      const steps = [...(await resumed.listRunSteps(runId)).steps].sort((a, b) => a.occurrence.index - b.occurrence.index);
      expect(steps.slice(steps.findIndex(step => step.id === stopped?.id) + 1).map(step => step.step)).toEqual([
        'failed', 'implementation.build', 'implementation.integrate', 'implementation.verify',
        'implementation.testing_guide', 'implementation.human_review'
      ]);
      expect(prompts).toEqual(expect.arrayContaining([
        expect.stringContaining('You are the implementer for'), expect.stringContaining('You are the reviewer for')
      ]));
      expect(prompts.every(prompt => prompt.includes(failure.id) && prompt.includes('original-diagnostic'))).toBe(true);
      expect((await workspace.git('show', 'HEAD:recovery.txt')).stdout).toBe('Retain this work.');
    } finally { spy.mockRestore(); }
  }, 45_000);

  it('executes again when the target moves after implementation review and stops before publishing on setup failure', async () => {
    const { app, stateDir } = await startFakeServer({
      resolvePrincipal: () => ({ kind: 'human', id: 'verification-operator', tenantId: FAKE_TENANT })
    });
    const client = sdkFor(app);
    const project = await createSecretAndProject(app);
    await client.updateProject(project, { allowUnsandboxedHostVerification: true,
      verification: [{ name: 'Integration fixture', setup: { command: 'test ! -f target-breaks-setup.txt' }, command: 'true' }] });
    const runId = await startRunFromIssue(app, project, 1);
    await waitForStep(app, runId, 'spec.human_review');
    await approve(app, runId);
    await waitForStep(app, runId, 'implementation.human_review');

    const host = resolveFakeStatePaths(stateDir).hostClone;
    const git = (...args: string[]) => promisify(execFile)('git', args, { cwd: host });
    await writeFile(join(host, 'target-breaks-setup.txt'), 'Target moved.\n');
    await git('add', 'target-breaks-setup.txt');
    await git('-c', 'user.name=Test', '-c', 'user.email=test@localhost', 'commit', '-m', 'test: break setup on new target');
    const target = (await git('rev-parse', 'HEAD')).stdout.trim();
    await git('push', 'origin', 'main');

    await approve(app, runId);
    await waitForStep(app, runId, 'failed');
    const { steps } = await client.listRunSteps(runId);
    expect(steps.find(step => step.step === 'pr.verify')?.systemActivity?.[0]).toMatchObject({
      outcome: 'failed', targetSha: target, phases: [{ phase: 'setup', status: 'failed' }, { phase: 'check', status: 'not_run' }]
    });
    expect(steps.some(step => ['pr.finalize', 'pr.open'].includes(step.step))).toBe(false);
    await expect(client.getRunPullRequest(runId)).rejects.toMatchObject({ status: 404 });
    const failure = steps.find(step => step.step === 'pr.verify')!;
    const workspace = await docsWorkspace(stateDir, runId);
    const launch = scriptedLaunch.launchScript;
    const repair = vi.spyOn(scriptedLaunch, 'launchScript').mockImplementation(input => {
      const scripted = launch(input);
      return async function* (options) {
        if (options.prompt.includes('You are the implementer for `implementation.build`') &&
            options.prompt.includes(failure.id)) await unlink(join(workspace.root, 'target-breaks-setup.txt'));
        yield* scripted(options);
      };
    });
    try {
      expect((await client.recoverRun(runId)).run.currentStep).toBe('implementation.integrate_before_build');
      await waitForStep(app, runId, 'implementation.human_review');
      const visits = (await client.listRunSteps(runId)).steps;
      expect(visits.filter(step => step.step === 'implementation.human_review').map(step => step.endedAt))
        .toEqual([expect.any(String), null]);
      expect(visits.filter(step => step.step === 'implementation.verify').at(-1)?.systemActivity?.[0])
        .toMatchObject({ outcome: 'passed', targetSha: target });
      await expect(client.getRunPullRequest(runId)).rejects.toMatchObject({ status: 404 });
    } finally { repair.mockRestore(); }
  }, 45_000);

  it.each(['before', 'after'] as const)('requires the exact two-parent resolution of the %s-build conflict before Resume', async placement => {
    const { app, stateDir } = await startFakeServer();
    const host = resolveFakeStatePaths(stateDir).hostClone;
    const targetGit = (...args: string[]) => promisify(execFile)('git', args, { cwd: host });
    const identity = ['-c', 'user.name=Operator', '-c', 'user.email=operator@example.test'];
    await writeFile(join(host, 'conflict.txt'), 'original\n');
    await targetGit('add', 'conflict.txt');
    await targetGit(...identity, 'commit', '-m', 'test: add shared fixture file');
    await targetGit('push', 'origin', 'main');

    const runId = await startRunFromIssue(app, await createSecretAndProject(app), 1);
    await waitForStep(app, runId, 'spec.human_review');
    const workspace = await docsWorkspace(stateDir, runId);
    const launch = scriptedLaunch.launchScript;
    let advanced = false;
    const createConflict = async () => {
      advanced = true;
      await writeFile(join(workspace.root, 'conflict.txt'), 'source\n');
      await writeFile(join(host, 'conflict.txt'), 'target\n');
      await targetGit('add', 'conflict.txt');
      await targetGit(...identity, 'commit', '-m', 'test: move target on shared path');
      await targetGit('push', 'origin', 'main');
    };
    if (placement === 'before') {
      await createConflict();
      await workspace.git('add', 'conflict.txt');
      await workspace.git(...identity, 'commit', '-m', 'test: diverge before build');
    }
    const spy = vi.spyOn(scriptedLaunch, 'launchScript').mockImplementation(input => {
      const scripted = launch(input);
      return async function* (options) {
        if (options.prompt.includes('You are the implementer for `implementation.build`') && !advanced) await createConflict();
        yield* scripted(options);
      };
    });
    try {
      await approve(app, runId);
      await waitForStep(app, runId, 'failed');
      const client = sdkFor(app);
      const steps = async () => (await client.listRunSteps(runId)).steps;
      const history = await steps();
      const stoppedAt = placement === 'before' ? 'implementation.integrate_before_build' : 'implementation.integrate';
      const conflict = history.find(step => step.step === stoppedAt)?.systemActivity?.[0];
      expect(conflict).toMatchObject({ outcome: 'conflict', cleanup: 'restored', paths: ['conflict.txt'] });
      if (!conflict || conflict.kind !== 'target_integration') throw new Error('Missing integration evidence');
      const resume = () => app.inject({ method: 'POST', url: '/v1/runs/' + runId + '/recover', headers: AUTH, payload: {} });
      expect((await resume()).statusCode).toBe(409);
      expect(await steps()).toEqual(history);
      expect((await workspace.git('rev-parse', 'HEAD')).stdout.trim()).toBe(conflict.sourceSha);
      await expect(workspace.git(...identity, 'merge', '--no-edit', conflict.targetSha!)).rejects.toBeDefined();
      await writeFile(join(workspace.root, 'conflict.txt'), 'resolved\n');
      await workspace.git('add', 'conflict.txt');
      await workspace.git(...identity, 'commit', '-m', 'test: resolve the pinned merge');
      const resolution = (await workspace.git('rev-parse', 'HEAD')).stdout.trim();
      const tree = (await workspace.git('rev-parse', 'HEAD^{tree}')).stdout.trim();
      const wrongParent = (await workspace.git('merge-base', conflict.sourceSha!, conflict.targetSha!)).stdout.trim();
      for (const parents of [[conflict.targetSha!, conflict.sourceSha!], [conflict.sourceSha!, wrongParent]]) {
        const invalid = (await workspace.git(...identity, 'commit-tree', tree, '-p', parents[0]!, '-p', parents[1]!, '-m', 'invalid resolution')).stdout.trim();
        await workspace.git('reset', '--keep', invalid);
        expect((await resume()).statusCode).toBe(409);
      }
      await workspace.git('reset', '--keep', resolution);
      await writeFile(join(workspace.root, 'unsafe-untracked.txt'), 'dirty');
      expect((await resume()).statusCode).toBe(409);
      await unlink(join(workspace.root, 'unsafe-untracked.txt'));

      const remote = resolveFakeStatePaths(stateDir).fixtureRemote;
      await rename(remote, remote + '.unavailable');
      try {
        expect((await resume()).statusCode).toBe(200);
        await waitForStep(app, runId, 'failed');
        expect((await getRun(app, runId)).failureReason).toBe('verification_target_unavailable');
      } finally { await rename(remote + '.unavailable', remote); }
      await workspace.git(...identity, 'commit', '--allow-empty', '-m', 'unexpected movement');
      expect((await resume()).statusCode).toBe(409);
      await workspace.git('reset', '--keep', resolution);
      expect((await resume()).statusCode).toBe(200);
      await waitForStep(app, runId, 'implementation.human_review');
      const recovered = (await steps()).filter(step => step.step === 'implementation.integrate_before_build').at(-1);
      expect(recovered?.systemActivity?.[0]).toMatchObject({ outcome: 'integrated', sourceSha: resolution });
      expect((await steps()).find(step => step.step === 'implementation.verify')?.systemActivity?.[0]).toMatchObject({ outcome: 'skipped' });
    } finally { spy.mockRestore(); }
  }, 45_000);

  it.each(['corrupt declaration', 'cancel', 'failed replay'] as const)('records only eligible verification handoffs: %s', async scenario => {
    const { app, stateDir } = await startFakeServer();
    const client = sdkFor(app);
    const project = await createSecretAndProject(app);
    const barrier = join(stateDir, 'check-started');
    await client.updateProject(project, { allowUnsandboxedHostVerification: true,
      verification: [{ name: 'Test check', command: scenario === 'cancel'
        ? 'touch ' + JSON.stringify(barrier) + '; exec /bin/sleep 60' : 'exit 23' }] });
    const runId = await startRunFromIssue(app, project, 1);
    await waitForStep(app, runId, 'spec.human_review');
    const database = createSqliteDatabase({ path: resolveFakeStatePaths(stateDir).databasePath });
    try {
      if (scenario === 'corrupt declaration') asInternalSqliteDatabase(database).client
        .prepare('UPDATE projects SET verification_json = ? WHERE id = ?').run('null', project);
      await approve(app, runId);
      if (scenario === 'cancel') {
        await vi.waitFor(() => access(barrier), { timeout: 15_000 });
        await client.cancelRun(runId);
        await waitForStep(app, runId, 'canceled');
      } else {
        await waitForStep(app, runId, 'failed');
        expect((await getRun(app, runId)).failureReason).toBe(scenario === 'failed replay'
          ? 'verification_failed' : 'verification_declaration_corrupt');
      }
      const repo = createDrizzleDomainRepositories(database).runSteps;
      const history = await repo.listByRun(runId);
      const handoffs = history.filter(step => Object.hasOwn(step.checkpointResult ?? {}, 'repairHandoff'));
      expect(history.some(step => step.step === 'implementation.human_review' || step.step === 'pr.open')).toBe(false);
      if (scenario === 'failed replay') {
        const verifier = history.find(step => step.step === 'implementation.verify');
        expect(handoffs.map(step => step.id)).toEqual([verifier?.id]);
        await app.close();
        const restarted = await startFakeServer({}, stateDir);
        await waitForStep(restarted.app, runId, 'failed');
        expect(await repo.listByRun(runId)).toEqual(history);
      } else {
        expect(handoffs).toEqual([]);
        const visible = (await client.listRunSteps(runId)).steps.flatMap(step => step.systemActivity ?? []);
        expect(visible).toContainEqual(expect.objectContaining({ outcome: scenario === 'cancel' ? 'canceled' : 'blocked' }));
      }
    } finally { database.close(); }
  }, 45_000);

  it.each(['restart', 'cancel', 'wakeup failure'])('parks a native wait outside the single dispatch slot (%s)', async action => {
    let busy = true;
    const execute = vi.fn<VerificationExecutionPort['execute']>(async input => {
      const phases = unstartedPhases(input.declaration);
      if (busy) return { outcome: 'waiting', phases, waiting: { state: 'inspection_required', runIds: ['inaccessible'] } };
      try { await input.beginNative?.({ pid: process.pid, start: 'fixture', boot: 'fixture' }); }
      catch { return { outcome: 'blocked', reason: 'verification_scratch_unavailable', phases }; }
      return { outcome: 'passed', phases: phases.map(phase => ({ ...phase, status: 'passed' })) };
    });
    const verificationExecutor: VerificationExecutionPort = {
      platform: 'linux', execute, readLog: async () => null,
      probeNativePlaces: () => busy
        ? { kind: 'waiting', state: 'inspection_required', runIds: ['inaccessible'] }
        : { kind: 'available' }
    };
    const options = { runConcurrency: 1, verificationExecutor };
    const { app, stateDir } = await startFakeServer(options);
    const client = sdkFor(app);
    const project = await createSecretAndProject(app);
    await client.updateProject(project, { allowUnsandboxedHostVerification: true,
      verification: [{ name: 'Check', command: 'true' }] });
    const runId = await startRunFromIssue(app, project, 1);
    await waitForStep(app, runId, 'spec.human_review');
    await approve(app, runId);
    const waiting = async (client: ReturnType<typeof sdkFor>) => {
      const row = (await client.listRunSteps(runId)).steps.find(step => step.step === 'implementation.verify');
      expect(row?.endedAt).toBeNull();
      expect(row?.checkpointResult).toBeNull();
      expect(row?.systemActivity?.[0]).toMatchObject({ outcome: 'running', waiting: {
        state: 'inspection_required', runIds: [], since: expect.any(String)
      } });
      return row!.id;
    };
    const occurrence = await vi.waitFor(() => waiting(client), { timeout: 12_000 });
    // Another run can finish dispatching all the way to its spec gate while
    // the only verification occurrence is still waiting.
    const other = await startRunFromIssue(app, project, 2);
    await waitForStep(app, other, 'spec.human_review');
    expect(execute).toHaveBeenCalledTimes(1);
    if (action === 'cancel') {
      expect((await app.inject({ method: 'POST', url: `/v1/runs/${runId}/cancel`, headers: AUTH })).statusCode).toBe(200);
      const canceled = (await client.listRunSteps(runId)).steps.find(row => row.id === occurrence);
      expect(canceled?.systemActivity?.[0]).toMatchObject({ outcome: 'canceled' });
      expect(canceled?.systemActivity?.[0]).not.toHaveProperty('waiting');
      expect((await getRun(app, other)).currentStep).toBe('spec.human_review');
      expect(execute).toHaveBeenCalledTimes(1);
      return;
    }
    if (action === 'wakeup failure') {
      const fault = vi.spyOn(DrizzleRunStepRepository.prototype, 'updateCheckpoint')
        .mockRejectedValueOnce(new Error('Injected beginNative checkpoint failure'));
      try {
        busy = false;
        await waitForStep(app, runId, 'implementation.human_review', 12_000);
        const visits = (await client.listRunSteps(runId)).steps.filter(row => row.step === 'implementation.verify');
        expect(visits.map(row => row.id)).toEqual([occurrence]);
        expect(visits[0]?.systemActivity?.[0]).toMatchObject({ outcome: 'passed' });
        expect(execute).toHaveBeenCalledTimes(3); // Initial wait, rejected wakeup, successful wakeup.
      } finally { fault.mockRestore(); }
      return;
    }
    await app.close();
    const restarted = await startFakeServer(options, stateDir);
    const restored = sdkFor(restarted.app);
    expect(await waiting(restored)).toBe(occurrence);
    busy = false;
    await waitForStep(restarted.app, runId, 'implementation.human_review');
    const visits = (await restored.listRunSteps(runId)).steps.filter(step => step.step === 'implementation.verify');
    expect(visits.map(row => row.id)).toEqual([occurrence]);
    expect(visits[0]?.systemActivity?.[0]).toMatchObject({ outcome: 'passed' });
    expect(visits[0]?.systemActivity?.[0]).not.toHaveProperty('waiting');
  }, 45_000);

  it.runIf(process.platform === 'darwin' || process.platform === 'linux').each([1, 2])(
    'blocks a gate without repair when attempt %s leaves a lingering child', async attempt => {
      const { app, stateDir } = await startFakeServer();
      const client = sdkFor(app);
      const project = await createSecretAndProject(app);
      const marker = JSON.stringify(join(stateDir, 'first-attempt'));
      const first = attempt === 2 ? 'if test ! -f ' + marker + '; then touch ' + marker + '; exit 17; fi; ' : '';
      await client.updateProject(project, { allowUnsandboxedHostVerification: true,
        verification: [{ name: 'Check', command: first + 'sleep 20 & printf "lingering child"; exit 1' }] });
      const runId = await startRunFromIssue(app, project, 1);
      await waitForStep(app, runId, 'spec.human_review');
      await approve(app, runId);
      await waitForStep(app, runId, 'failed');
      expect((await getRun(app, runId)).failureReason).toBe('verification_process_state_unknown');
      const { steps } = await client.listRunSteps(runId);
      const verify = steps.find(row => row.step === 'implementation.verify')!;
      const activity = verify.systemActivity?.[0];
      expect(activity).toMatchObject({ outcome: 'blocked', phases: [
        ...(attempt === 2 ? [{ status: 'failed', exitCode: 17 }] : []),
        { status: 'failed', termination: 'cleanup_unproved', tail: 'lingering child' }
      ] });
      if (process.platform === 'darwin') expect(activity).not.toHaveProperty('cleanup');
      expect(steps.some(row => row.step === 'repair')).toBe(false);
      const db = createSqliteDatabase({ path: resolveFakeStatePaths(stateDir).databasePath });
      try {
        expect((await createDrizzleDomainRepositories(db).runSteps.findById(verify.id))?.checkpointResult)
          .not.toHaveProperty('repairHandoff');
      } finally { db.close(); }
    }, 45_000
  );

  it.runIf(process.platform === 'darwin' || process.platform === 'linux')(
    'runs two real native verifications in turn at the default project limit', async () => {
      const { app, stateDir } = await startFakeServer({ runConcurrency: 2 });
      const client = sdkFor(app);
      const project = await createSecretAndProject(app);
      const firstStarted = join(stateDir, 'first-started');
      const release = join(stateDir, 'release');
      const secondStarted = join(stateDir, 'second-started');
      await client.updateProject(project, { allowUnsandboxedHostVerification: true, verification: [{
        name: 'Check', timeoutSeconds: 30,
        command: `if mkdir "${firstStarted}"; then while test ! -f "${release}"; do sleep 0.05; done; else touch "${secondStarted}"; fi`
      }] });
      const first = await startRunFromIssue(app, project, 1);
      const second = await startRunFromIssue(app, project, 2);
      await waitForStep(app, first, 'spec.human_review');
      await waitForStep(app, second, 'spec.human_review');
      try {
        await approve(app, first);
        await vi.waitFor(() => access(firstStarted), { timeout: 15_000 });
        await approve(app, second);
        const waiting = await vi.waitFor(async () => {
          const row = (await client.listRunSteps(second)).steps.find(step => step.step === 'implementation.verify');
          expect(row?.systemActivity?.[0]).toMatchObject({ outcome: 'running', waiting: { state: 'busy', runIds: [first] } });
          return row!.id;
        }, { timeout: 15_000 });
        await expect(access(secondStarted)).rejects.toMatchObject({ code: 'ENOENT' });
        await writeFile(release, '');
        await waitForStep(app, first, 'implementation.human_review');
        await waitForStep(app, second, 'implementation.human_review');
        await access(secondStarted);
        const checks = (await client.listRunSteps(second)).steps.filter(row => row.step === 'implementation.verify');
        expect(checks.map(row => row.id)).toEqual([waiting]);
        expect(checks[0]?.systemActivity?.[0]).toMatchObject({ outcome: 'passed', phases: [{ status: 'passed' }] });
      } finally { await writeFile(release, ''); }
    }, 45_000
  );

  it('stops a timeout with partial failure output and resumes without another build', async () => {
    const { app, stateDir } = await startFakeServer();
    const client = sdkFor(app);
    const project = await createSecretAndProject(app);
    const marker = JSON.stringify(join(stateDir, 'timeout-started'));
    await client.updateProject(project, { allowUnsandboxedHostVerification: true, verification: [{
      name: 'Timeout check', timeoutSeconds: 1, command:
        'if test -f ' + marker + '; then printf passed; else touch ' + marker +
        '; printf "failed test before timeout"; while :; do :; done; fi'
    }] });
    const runId = await startRunFromIssue(app, project, 1);
    await waitForStep(app, runId, 'spec.human_review');
    await approve(app, runId);
    await waitForStep(app, runId, 'failed');
    expect((await getRun(app, runId)).failureReason).toBe('verification_timeout');
    const before = (await client.listRunSteps(runId)).steps;
    const stop = before.find(step => step.step === 'implementation.verify')!;
    expect(stop.systemActivity?.[0]).toMatchObject({ outcome: 'blocked', reason: 'verification_timeout',
      phases: [{ status: 'failed', termination: 'timeout', partial: true, tail: 'failed test before timeout' }] });
    const db = createSqliteDatabase({ path: resolveFakeStatePaths(stateDir).databasePath });
    try {
      const checkpoint = await createDrizzleDomainRepositories(db).runSteps.findById(stop.id);
      expect(checkpoint?.checkpointResult).not.toHaveProperty('repairHandoff');
    } finally { db.close(); }
    expect((await app.inject({ method: 'POST', url: `/v1/runs/${runId}/recover`, headers: AUTH,
      payload: { mode: 'resume' } })).statusCode).toBe(200);
    await waitForStep(app, runId, 'implementation.human_review');
    const after = (await client.listRunSteps(runId)).steps;
    const checks = after.filter(step => step.step === 'implementation.verify');
    expect(checks).toHaveLength(2);
    expect(checks[1]?.systemActivity?.[0]).toMatchObject({ outcome: 'passed',
      candidateSha: (stop.systemActivity?.[0] as { candidateSha: string }).candidateSha });
    expect(after.filter(step => step.step === 'implementation.build').map(step => step.id))
      .toEqual(before.filter(step => step.step === 'implementation.build').map(step => step.id));
  }, 45_000);

  it.each(['first check', 'rerun'])('stops an interrupted %s and starts a fresh occurrence only on Resume', async interrupted => {
    const { app, stateDir } = await startFakeServer();
    const client = sdkFor(app);
    const project = await createSecretAndProject(app);
    const barrier = join(stateDir, 'check-started');
    const failed = JSON.stringify(join(stateDir, 'check-failed'));
    const firstAttempt = interrupted === 'rerun' ? 'if test ! -f ' + failed + '; then touch ' + failed +
      ' old-checkout; printf "first failure"; exit 3; fi; ' : '';
    await client.updateProject(project, { allowUnsandboxedHostVerification: true, verification: [{
      name: 'Restart check', command: 'if test -f ' + JSON.stringify(barrier) + '; then test ! -e old-checkout; else ' +
        firstAttempt + 'touch old-checkout ' + JSON.stringify(barrier) + '; exec /bin/sleep 60; fi'
    }] });
    const runId = await startRunFromIssue(app, project, 1);
    await waitForStep(app, runId, 'spec.human_review');
    await approve(app, runId);
    await vi.waitFor(() => access(barrier), { timeout: 12_000 });
    const before = (await client.listRunSteps(runId)).steps.find(step => step.step === 'implementation.verify');
    expect(before?.endedAt).toBeNull();
    await app.close();
    const restarted = await startFakeServer({}, stateDir);
    await waitForStep(restarted.app, runId, 'failed');
    expect((await getRun(restarted.app, runId)).failureReason).toBe('verification_interrupted');
    const restored = sdkFor(restarted.app);
    const interruptedVisit = (await restored.listRunSteps(runId)).steps.find(step => step.id === before?.id);
    expect(interruptedVisit?.systemActivity?.[0]).toMatchObject({ outcome: 'blocked', phases: interrupted === 'rerun' ? [
      { status: 'failed', exitCode: 3, tail: 'first failure' }, { status: 'interrupted', attempt: 2, partial: true }
    ] : [{ status: 'interrupted', partial: true }] });
    expect((await restarted.app.inject({ method: 'POST', url: `/v1/runs/${runId}/recover`, headers: AUTH,
      payload: { mode: 'resume' } })).statusCode).toBe(200);
    await waitForStep(restarted.app, runId, 'implementation.human_review');
    const visits = (await restored.listRunSteps(runId)).steps.filter(step => step.step === 'implementation.verify');
    expect(visits).toHaveLength(2);
    expect(visits[1]?.systemActivity?.[0]).toMatchObject({ outcome: 'passed' });
  }, 45_000);

  it.each(['stopped', 'unproved', 'publication', 'before grant', 'before intent'] as const)(
    'reconciles VM verification at automatic startup: %s', async scenario => {
      const deployment = createDeploymentVerification({ sandbox: 'local_ubuntu_vm', hostFallback: 'disabled' }, '/usr/bin:/bin', []);
      const logKey = randomUUID();
      let notifyEntered!: () => void;
      const entered = new Promise<void>(resolve => { notifyEntered = resolve; });
      let interrupt = scenario !== 'publication' && scenario !== 'before intent';
      const execute = vi.fn<VerificationExecutionPort['execute']>(async input => {
        const phases = unstartedPhases(input.declaration);
        if (!interrupt) return { outcome: 'passed', phases: phases.map(phase => ({ ...phase, status: 'passed' })) };
        if (scenario !== 'before grant') {
          const scratch = join(input.repoRoot, '..', 'scratch');
          await writeFile(join(scratch, 'verification-' + logKey + '.log'), 'retained output\n', { mode: 0o600 });
          phases[0] = { ...phases[0]!, status: 'passed', exitCode: 0 };
          phases[1] = { ...phases[1]!, status: 'running', logKey, tail: 'recorded tail' };
          await input.reportProgress?.(phases);
        }
        notifyEntered();
        if (!input.signal.aborted) await new Promise<void>(resolve => input.signal.addEventListener('abort', () => resolve(), { once: true }));
        return { outcome: 'canceled', phases };
      });
      const verificationExecutor: VerificationExecutionPort = { ...deployment, execute, admit: async () => ({
        kind: 'eligible', executor: { kind: 'local_ubuntu_vm', hostPlatform: 'darwin', platform: 'linux', architecture: 'arm64',
          qualificationId: 'restart-test', qualificationDigest: 'a'.repeat(64), imageDigest: 'b'.repeat(64),
          policyDigest: 'c'.repeat(64), stagedInputDigests: [] }
      }) };
      const options = { verificationExecutor, autoDispatch: { enabled: true } };
      const { app, stateDir } = await startFakeServer(options);
      const client = sdkFor(app);
      const project = await createSecretAndProject(app);
      await client.updateProject(project, { allowUnsandboxedHostVerification: false,
        verification: [{ name: 'Pinned VM check', platform: 'linux', command: 'check', setup: { command: 'setup' } }] });
      const runId = await startRunFromIssue(app, project, 1);
      await waitForStep(app, runId, 'spec.human_review');
      const slot = scenario === 'publication' ? 'pr.verify' : 'implementation.verify';
      const original = DrizzleRunRepository.prototype.recordRunStepTransition;
      const beforeIntent = scenario === 'before intent' ? vi.spyOn(DrizzleRunRepository.prototype, 'recordRunStepTransition')
        .mockImplementation(async function (this: DrizzleRunRepository, input) {
          const result = await original.call(this, input);
          if (input.runId === runId && input.currentStep === slot) throw new Error('fixture crash before dispatch');
          return result;
        }) : undefined;
      try {
        await approve(app, runId);
        if (scenario === 'publication') {
          await waitForStep(app, runId, 'implementation.human_review');
          await advanceFixtureTarget(stateDir, 'vm-publication-restart.txt');
          interrupt = true;
          await approve(app, runId);
        }
        await waitForStep(app, runId, slot);
        if (!beforeIntent) await entered;
        const workspace = await docsWorkspace(stateDir, runId);
        const prior = (await client.listRunSteps(runId)).steps.find(step => step.step === slot)!;
        const readCheckpoint = async () => {
          const db = createSqliteDatabase({ path: resolveFakeStatePaths(stateDir).databasePath });
          try { return (await createDrizzleDomainRepositories(db).runSteps.findById(prior.id))?.checkpointResult; }
          finally { db.close(); }
        };
        const beforeCheckpoint = await readCheckpoint();
        expect(prior.endedAt).toBeNull();
        await app.close();
        beforeIntent?.mockRestore();
        const beforeRestart = execute.mock.calls.length;
        const jobRoot = join(await realpath(stateDir), 'vm-jobs');
        await mkdir(jobRoot, { mode: 0o700 });
        const unrelated = join(jobRoot, 'verification-' + randomUUID());
        await mkdir(unrelated);
        await writeFile(join(unrelated, 'keep'), 'other job');
        const leasePath = join((await workspace.git('rev-parse', '--absolute-git-dir')).stdout.trim(), verificationLeaseName);
        let job: string | undefined;
        if (scenario !== 'before intent' && scenario !== 'before grant') {
          // Stand in for a dead control plane and launcher. Use the real job
          // binding and real disk/lease recovery, not a mocked hold result.
          const lease = VerificationLease.acquire(leasePath)!;
          job = lease.reserveVmJob(jobRoot, prior.id);
          await writeFile(join(job, 'system.raw'), 'disposable disk');
          const nonce = randomUUID();
          const dead = 2_000_000_000;
          const owner = join(leasePath, 'owner.json');
          await writeFile(owner, JSON.stringify({ ...JSON.parse(await readFile(owner, 'utf8')), ownerPid: dead, group: dead,
            vm: { nonce, occurrence: prior.id, launcherDigest: 'd'.repeat(64), startToken: 'fixture start' } }));
          if (scenario !== 'unproved') await writeFile(join(leasePath, 'vm-stopped-' + nonce), dead + ':' + nonce + '\n');
        }

        interrupt = false;
        const restarted = (await startFakeServer(options, stateDir)).app;
        const resumed = sdkFor(restarted);
        const visits = async () => (await resumed.listRunSteps(runId)).steps.filter(step => step.step === slot);
        if (scenario === 'before intent') {
          await waitForStep(restarted, runId, 'implementation.human_review');
          expect(execute.mock.calls.slice(beforeRestart).map(([input]) => input.occurrenceId)).toEqual([prior.id]);
          expect((await visits())[0]?.systemActivity?.[0]).toMatchObject({ outcome: 'passed' });
          return;
        }
        await waitForStep(restarted, runId, 'failed');
        expect((await getRun(restarted, runId)).failureReason).toBe('verification_interrupted');
        expect(execute).toHaveBeenCalledTimes(beforeRestart);
        const stopped = (await visits())[0]!;
        expect(stopped.id).toBe(prior.id);
        expect(stopped.endedAt).not.toBeNull();
        const evidence = stopped.systemActivity?.[0];
        expect(evidence).toMatchObject({ outcome: 'blocked', reason: 'verification_interrupted',
          candidateSha: execute.mock.calls.at(-1)?.[0].candidateSha, executor: { kind: 'local_ubuntu_vm' } });
        expect(evidence).not.toHaveProperty('testedSha');
        const checkpoint = await readCheckpoint();
        expect(checkpoint).not.toHaveProperty('repairHandoff');
        expect(checkpoint).toHaveProperty('pin', (beforeCheckpoint as { pin: unknown }).pin);
        expect(await readFile(join(unrelated, 'keep'), 'utf8')).toBe('other job');
        if (scenario !== 'before grant') {
          expect(evidence).toMatchObject({ phases: [{ status: 'passed', exitCode: 0 },
            { status: 'canceled', logKey, tail: 'recorded tail' }] });
          expect(await (await resumed.readVerificationLog(runId, prior.id, 0)).text()).toBe('retained output\n');
        } else expect(evidence).toMatchObject({ phases: [{ status: 'not_run' }, { status: 'not_run' }] });

        if (scenario === 'unproved') {
          expect(evidence).toHaveProperty('executorCleanup', 'inspection_required');
          expect(checkpoint).toHaveProperty('workspaceHold', true);
          expect(await readFile(join(job!, 'system.raw'), 'utf8')).toBe('disposable disk');
          await expect(resumed.recoverRun(runId)).rejects.toMatchObject({ status: 409 });
          expect(execute).toHaveBeenCalledTimes(beforeRestart);
          return;
        }
        if (job) await expect(access(job)).rejects.toMatchObject({ code: 'ENOENT' });
        await expect(access(leasePath)).rejects.toMatchObject({ code: 'ENOENT' });
        await resumed.recoverRun(runId);
        await waitForStep(restarted, runId, scenario === 'publication' ? 'pr.human_review' : 'implementation.human_review');
        const [originalVisit, freshVisit] = await visits();
        expect(originalVisit).toEqual(stopped);
        expect(freshVisit?.id).not.toBe(prior.id);
        expect(freshVisit?.systemActivity?.[0]).toMatchObject({ outcome: 'passed' });
        expect(execute.mock.calls.slice(beforeRestart).map(([input]) => input.occurrenceId)).toEqual([freshVisit?.id]);
      } finally { beforeIntent?.mockRestore(); }
    }, 45_000
  );

  it('lets a human Resume after inspecting a held process lease, without creating a handoff', async () => {
    const { app, stateDir } = await startFakeServer();
    const client = sdkFor(app);
    const project = await createSecretAndProject(app);
    await client.updateProject(project, { allowUnsandboxedHostVerification: true,
      verification: [{ name: 'Held check', command: 'true' }] });
    const runId = await startRunFromIssue(app, project, 1);
    await waitForStep(app, runId, 'spec.human_review');
    const workspace = await docsWorkspace(stateDir, runId);
    const admin = (await workspace.git('rev-parse', '--absolute-git-dir')).stdout.trim();
    const lease = join(admin, 'autocatalyst-verification-active');
    const original = DrizzleRunRepository.prototype.recordRunStepTransition;
    const intercept = vi.spyOn(DrizzleRunRepository.prototype, 'recordRunStepTransition').mockImplementation(async function (this: DrizzleRunRepository, input) {
      const result = await original.call(this, input);
      if (input.runId === runId && input.currentStep === 'implementation.verify') {
        await mkdir(lease);
        await writeFile(join(lease, 'owner.json'), JSON.stringify({
          ownerPid: 2_000_000_000, acquiredAt: new Date().toISOString(), inspectionRequired: true
        }));
      }
      return result;
    });
    try {
      await approve(app, runId);
      await waitForStep(app, runId, 'failed');
    } finally { intercept.mockRestore(); }
    const resume = () => app.inject({ method: 'POST', url: '/v1/runs/' + runId + '/recover', headers: AUTH, payload: {} });
    expect((await resume()).statusCode).toBe(409);
    const database = createSqliteDatabase({ path: resolveFakeStatePaths(stateDir).databasePath });
    try {
      const steps = await createDrizzleDomainRepositories(database).runSteps.listByRun(runId);
      const failed = steps.find(step => step.step === 'implementation.verify');
      expect(failed?.checkpointResult).toMatchObject({ workspaceHold: true });
      expect(failed?.checkpointResult).not.toHaveProperty('repairHandoff');
    } finally { database.close(); }
    await rm(lease, { recursive: true });
    const source = (await workspace.git('rev-parse', 'HEAD')).stdout.trim();
    await workspace.git('-c', 'user.name=Operator', '-c', 'user.email=operator@example.test', 'commit', '--allow-empty', '-m', 'Unexpected movement');
    expect((await resume()).statusCode).toBe(409);
    await workspace.git('reset', '--keep', source);
    expect((await resume()).statusCode).toBe(200);
    await waitForStep(app, runId, 'implementation.human_review');
  }, 45_000);

  it.each([false, true])('rechecks late writes before PR publication (persistent: %s)', async persistent => {
    const { app, stateDir } = await startFakeServer();
    const client = sdkFor(app);
    const project = await createSecretAndProject(app);
    await client.updateProject(project, { allowUnsandboxedHostVerification: true,
      verification: [{ name: 'PR check', command: 'mkdir generated-cache && printf verified' }] });
    const runId = await startRunFromIssue(app, project, 1);
    await waitForStep(app, runId, 'spec.human_review');
    await approve(app, runId);
    await waitForStep(app, runId, 'implementation.human_review');
    const target = await advanceFixtureTarget(stateDir, 'fresh-check.txt');
    const rmdir = fs.rmdir;
    let attempts = 0;
    const fault = vi.spyOn(fs, 'rmdir').mockImplementation(async path => {
      if (String(path).endsWith('/generated-cache') && (++attempts === 1 || persistent)) {
        await writeFile(join(String(path), 'late'), 'cache');
      }
      await rmdir(path);
    });
    try {
      await approve(app, runId);
      await waitForStep(app, runId, persistent ? 'failed' : 'pr.human_review');
    } finally { fault.mockRestore(); }
    const { steps } = await client.listRunSteps(runId);
    const check = steps.find(step => step.step === 'pr.verify')?.systemActivity?.[0];
    expect(attempts).toBe(persistent ? 4 : 2);
    expect(check).toMatchObject({ targetSha: target, phases: [{ status: 'passed', tail: 'verified' }] });
    if (check?.kind !== 'project_verification') throw new Error('Missing PR verification.');
    if (persistent) {
      expect(check).toMatchObject({ outcome: 'blocked', reason: 'verification_cleanup_failed' });
      expect(check.testedSha).toBeUndefined();
      expect(steps.some(step => step.step === 'pr.human_review')).toBe(false);
      await expect(client.getRunPullRequest(runId)).rejects.toMatchObject({ status: 404 });
    } else {
      expect(check).toMatchObject({ outcome: 'passed', testedSha: check.candidateSha });
      const { pullRequest } = await client.getRunPullRequest(runId);
      const git = promisify(execFile);
      const { stdout } = await git('git', ['--git-dir', resolveFakeStatePaths(stateDir).fixtureRemote,
        'rev-parse', 'refs/heads/' + pullRequest.branch]);
      // Finalization marks the approved spec complete after the tested commit.
      const remote = resolveFakeStatePaths(stateDir).fixtureRemote;
      const spec = 'context-human/specs/feature-fixture-issue-1.md';
      const delta = await git('git', ['--git-dir', remote, 'diff', '--name-only', check.testedSha!, stdout.trim()]);
      expect(delta.stdout.trim()).toBe(spec);
      const read = async (sha: string) => (await git('git', ['--git-dir', remote, 'show', sha + ':' + spec])).stdout;
      expect(await read(stdout.trim())).toBe((await read(check.testedSha!)).replace('status: approved', 'status: complete'));
      expect(steps.filter(step => step.step === 'pr.open')).toHaveLength(1);
      expect(steps.filter(step => step.step === 'pr.human_review')).toHaveLength(1);
    }
  }, 45_000);

  it('uses the integrated PR candidate after a blocked verifier on a moved target', async () => {
    const { app, stateDir } = await startFakeServer();
    const client = sdkFor(app);
    const project = await createSecretAndProject(app);
    await client.updateProject(project, { allowUnsandboxedHostVerification: true,
      verification: [{ name: 'PR check', command: 'printf verified' }] });
    const runId = await startRunFromIssue(app, project, 1);
    await waitForStep(app, runId, 'spec.human_review');
    await approve(app, runId);
    await waitForStep(app, runId, 'implementation.human_review');
    await client.updateProject(project, { allowUnsandboxedHostVerification: false });
    const target = await advanceFixtureTarget(stateDir, 'pr-blocked.txt');
    await approve(app, runId);
    await waitForStep(app, runId, 'failed');
    const history = () => client.listRunSteps(runId).then(value => value.steps);
    const stopped = (await history()).find(step => step.step === 'pr.verify')?.systemActivity?.[0];
    expect(stopped).toMatchObject({ outcome: 'blocked', targetSha: target, reason: 'verification_executor_unavailable' });
    if (stopped?.kind !== 'project_verification') throw new Error('Missing blocked check.');
    await expect(client.recoverRun(runId, { mode: 'start_over' })).rejects.toMatchObject({ status: 409 });
    const original = await docsWorkspace(stateDir, runId);
    expect((await original.git('rev-parse', 'HEAD')).stdout.trim()).toBe(stopped.candidateSha);
    await client.updateProject(project, { allowUnsandboxedHostVerification: true });
    expect((await client.recoverRun(runId)).run.currentStep).toBe('pr.integrate');
    await waitForStep(app, runId, 'pr.human_review');
    const integration = (await history()).filter(step => step.step === 'pr.integrate').at(-1);
    expect(integration?.systemActivity?.[0]).toMatchObject({ sourceSha: stopped.candidateSha, targetSha: target });
    expect((await history()).filter(step => step.step === 'pr.verify').at(-1)?.systemActivity?.[0])
      .toMatchObject({ outcome: 'passed', targetSha: target, executionMode: 'native_unsandboxed' });
  }, 45_000);

  it('starts an unpublished PR phase over only when the fresh default preserves approval', async () => {
    const { app, stateDir } = await startFakeServer();
    const client = sdkFor(app);
    const project = await createSecretAndProject(app);
    await client.updateProject(project, { allowUnsandboxedHostVerification: true,
      verification: [{ name: 'PR check', command: 'true' }] });
    const runId = await startRunFromIssue(app, project, 1);
    await waitForStep(app, runId, 'spec.human_review');
    await approve(app, runId);
    await waitForStep(app, runId, 'implementation.human_review');
    const workspace = await docsWorkspace(stateDir, runId);
    const approved = (await workspace.git('rev-parse', 'HEAD')).stdout.trim();
    await client.updateProject(project, { allowUnsandboxedHostVerification: false });
    await workspace.git('push', 'origin', approved + ':refs/heads/main');
    await approve(app, runId);
    await waitForStep(app, runId, 'failed');
    expect((await getRun(app, runId)).failureReason).toBe('verification_executor_unavailable');
    await client.updateProject(project, { allowUnsandboxedHostVerification: true });
    expect(await client.recoverRun(runId, { mode: 'start_over' })).toMatchObject({
      mode: 'start_over', run: { currentStep: 'pr.integrate' }
    });
    await waitForStep(app, runId, 'pr.human_review');
    expect((await client.listRunSteps(runId)).steps.filter(step => step.step === 'pr.integrate').at(-1)?.systemActivity?.[0])
      .toMatchObject({ sourceSha: approved, targetSha: approved, outcome: 'integrated' });
  }, 45_000);

  it.each(['freeze', 'cache', 'refresh'] as const)('recovers a stopped publication after %s without discarding the attested source', async scenario => {
    const { app, stateDir } = await startFakeServer();
    const client = sdkFor(app);
    const runId = await startRunFromIssue(app, await createSecretAndProject(app), 1);
    await waitForStep(app, runId, 'spec.human_review');
    await approve(app, runId);
    await waitForStep(app, runId, 'implementation.human_review');
    const paths = resolveFakeStatePaths(stateDir);
    const original = DrizzleRunRepository.prototype.recordRunStepTransition;
    let opens = 0;
    const spy = vi.spyOn(DrizzleRunRepository.prototype, 'recordRunStepTransition').mockImplementation(async function (this: DrizzleRunRepository, input) {
      const result = await original.call(this, input);
      if (input.runId === runId && input.currentStep === 'pr.open') {
        opens++;
        if (scenario === 'freeze' && opens === 1) await rename(paths.fixtureRemote, paths.fixtureRemote + '.unavailable');
        if (scenario === 'refresh' && opens <= 5) await advanceFixtureTarget(stateDir, 'refresh-' + opens + '.txt');
      }
      return result;
    });
    const cache = scenario === 'cache' ? vi.spyOn(DrizzleArtifactRepository.prototype, 'updateCachedStatus')
      .mockRejectedValueOnce(new Error('Injected status write failure after freeze')) : undefined;
    try {
      await approve(app, runId);
      await waitForStep(app, runId, 'failed');
      const failure = { freeze: 'pr_target_verification_failed', cache: 'spec_freeze_failed',
        refresh: 'pr_publication_refresh_exhausted' }[scenario];
      expect((await getRun(app, runId)).failureReason).toBe(failure);
      if (scenario === 'freeze') await rename(paths.fixtureRemote + '.unavailable', paths.fixtureRemote);
      const { steps } = await client.listRunSteps(runId);
      const publish = [...steps].reverse().find(step => step.step === 'pr.finalize')?.checkpointResult as
        { attestation?: { publishSha?: string }; frozenSourceSha?: string } | null;
      const source = publish?.attestation?.publishSha ?? publish?.frozenSourceSha;
      expect(source).toEqual(expect.any(String));
      expect((await client.recoverRun(runId)).run.currentStep).toBe('pr.integrate');
      await waitForStep(app, runId, 'pr.human_review');
      const history = (await client.listRunSteps(runId)).steps;
      const updated = history.filter(step => step.step === 'pr.integrate');
      expect(updated.some(step => step.systemActivity?.some(item =>
        item.kind === 'target_integration' && item.sourceSha === source))).toBe(true);
      expect(opens).toBe({ freeze: 2, cache: 1, refresh: 6 }[scenario]);
      if (scenario === 'refresh') {
        const refreshes = [...history].sort((a, b) => a.occurrence.index - b.occurrence.index)
          .filter(step => step.step === 'pr.open')
          .map(step => step.checkpointResult as { code?: string; refreshCount?: number } | null)
          .filter(checkpoint => checkpoint?.code === 'pr_publication_refreshed');
        expect(refreshes.map(checkpoint => checkpoint?.refreshCount)).toEqual([1, 2, 1, 2]);
        // API activity hides the private inputs. Replay the persisted trail with
        // just the new marker removed to rule out an incidental legacy reset.
        const db = createSqliteDatabase({ path: paths.databasePath });
        try {
          const raw = await createDrizzleDomainRepositories(db).runSteps.listByRun(runId);
          const withoutReset = structuredClone(raw);
          for (const step of withoutReset) {
            if (step.step === 'pr.integrate' || step.step === 'pr.verify') {
              const checkpoint = step.checkpointResult as { publicationInput?: { resetsPublicationEpoch?: boolean } } | null;
              if (checkpoint?.publicationInput) delete checkpoint.publicationInput.resetsPublicationEpoch;
            }
          }
          expect(publicationEpoch(raw).count).toBe(2);
          expect(publicationEpoch(withoutReset).count).toBe(4);
        } finally { db.close(); }
      }
    } finally { spy.mockRestore(); cache?.mockRestore(); }
  }, 60_000);

  it.each(['conflicting', 'clean'] as const)('keeps an open pull request through revision and a %s target advance', async scenario => {
    const { app, stateDir } = await startFakeServer();
    const client = sdkFor(app);
    const runId = await startRunFromIssue(app, await createSecretAndProject(app), 1);
    await waitForStep(app, runId, 'spec.human_review');
    await approve(app, runId);
    await waitForStep(app, runId, 'implementation.human_review');
    await approve(app, runId);
    await waitForStep(app, runId, 'pr.human_review');
    const original = await client.getRunPullRequest(runId);
    const path = scenario === 'conflicting' ? 'fake-implementer-round-1.txt' : 'clean-target-advance.txt';
    const movedTarget = await advanceFixtureTarget(stateDir, path);
    await app.close();
    const database = createSqliteDatabase({ path: resolveFakeStatePaths(stateDir).databasePath });
    try {
      const { runs, runSteps } = createDrizzleDomainRepositories(database);
      const orchestrator = new DefaultOrchestrator({ runs, runSteps, events: new InMemoryRunEventBus(),
        dispatchQueue: new RunDispatchQueue({ maxConcurrent: 1 }), autoDispatch: false });
      await orchestrator.applyDirective({ runId, tenant: FAKE_TENANT, directive: 'revise', origin: 'human' });
    } finally { database.close(); }
    const unavailableHead = scenario === 'clean' ? vi.spyOn(DrizzlePullRequestRepository.prototype, 'readPublishedHead')
      .mockResolvedValueOnce(null) : undefined;
    let restarted: Harness;
    try {
      restarted = await startFakeServer({}, stateDir);
      await waitForStep(restarted.app, runId, 'failed');
    } finally { unavailableHead?.mockRestore(); }
    const resumedClient = sdkFor(restarted.app);
    if (scenario === 'clean') {
      expect((await getRun(restarted.app, runId)).failureReason).toBe('verification_publication_custody_unavailable');
      expect((await resumedClient.recoverRun(runId)).run.currentStep).toBe('pr.integrate');
      await waitForStep(restarted.app, runId, 'pr.human_review');
      expect((await resumedClient.getRunPullRequest(runId)).pullRequest.id).toBe(original.pullRequest.id);
      expect((await resumedClient.listRunSteps(runId)).steps.filter(step => step.step === 'pr.integrate').at(-1)?.systemActivity?.[0])
        .toMatchObject({ outcome: 'integrated', targetSha: movedTarget });
      return;
    }
    const conflict = (await resumedClient.listRunSteps(runId)).steps.filter(step => step.step === 'pr.integrate').at(-1)?.systemActivity?.[0];
    expect(conflict).toMatchObject({ outcome: 'conflict', paths: [path], cleanup: 'restored' });
    if (conflict?.kind !== 'target_integration') throw new Error('Missing conflict.');
    await expect(resumedClient.recoverRun(runId)).rejects.toMatchObject({ status: 409 });
    const workspace = await docsWorkspace(stateDir, runId);
    const identity = ['-c', 'user.name=Operator', '-c', 'user.email=operator@example.test'];
    await expect(workspace.git(...identity, 'merge', '--no-edit', conflict.targetSha!)).rejects.toBeDefined();
    await writeFile(join(workspace.root, path), 'Resolved target and published change.\n');
    await workspace.git('add', '--', path);
    await workspace.git(...identity, 'commit', '-m', 'test: resolve published run conflict');
    expect((await resumedClient.recoverRun(runId)).run.currentStep).toBe('pr.integrate');
    await waitForStep(restarted.app, runId, 'pr.human_review');
    expect((await resumedClient.getRunPullRequest(runId)).pullRequest.id).toBe(original.pullRequest.id);
  }, 45_000);

  it('drives a feature run from issue intake to done with a deterministic spec', async () => {
    const { app, stateDir } = await startFakeServer();
    const projectId = await createSecretAndProject(app);
    const runId = await startRunFromIssue(app, projectId, 1);

    await waitForStep(app, runId, 'spec.human_review');

    const specResp = await app.inject({ method: 'GET', url: `/v1/runs/${runId}/spec`, headers: AUTH });
    expect(specResp.statusCode).toBe(200);
    const markdown = specResp.json().markdown as string;
    expect(markdown).toContain('A. Names must be unique within a tenant.');
    expect(markdown).toContain('| Field | Type |');
    expect(markdown).toContain(SPEC_EMOJI);

    await approve(app, runId);
    await waitForStep(app, runId, 'implementation.human_review');
    await approve(app, runId);
    await waitForStep(app, runId, 'pr.human_review');

    const prResp = await app.inject({ method: 'GET', url: `/v1/runs/${runId}/pull-request`, headers: AUTH });
    expect(prResp.statusCode).toBe(200);
    const prNumber = prResp.json().pullRequest.number as number;
    expect(prNumber).toBe(101);

    const paths = resolveFakeStatePaths(stateDir);
    await writeFile(pullRequestStateFile(paths, prNumber), 'merged\n', 'utf-8');

    const reconcileResp = await app.inject({ method: 'POST', url: '/v1/pull-requests/reconcile', headers: AUTH });
    expect(reconcileResp.statusCode).toBe(200);

    await waitForStep(app, runId, 'done');
  }, 90_000);

  it('revises the spec deterministically on anchored feedback and marks the comment addressed', async () => {
    const { app } = await startFakeServer();
    const projectId = await createSecretAndProject(app);
    const runId = await startRunFromIssue(app, projectId, 1);

    await waitForStep(app, runId, 'spec.human_review');

    // First pass: contains passage B and the Open questions heading; record passage offsets.
    const firstPass = await getSpec(app, runId);
    expect(firstPass.markdown).toContain(SPEC_PASSAGE_B);
    expect(firstPass.markdown).toContain(SPEC_OPEN_QUESTIONS_HEADING);
    const aBefore = codePointIndex(firstPass.markdown, SPEC_PASSAGE_A);
    const cBefore = codePointIndex(firstPass.markdown, SPEC_PASSAGE_C);
    const dBefore = codePointIndex(firstPass.markdown, SPEC_PASSAGE_D);
    expect(aBefore).toBeGreaterThanOrEqual(0);

    // Post anchored feedback that requests changes at the spec gate.
    const feedbackResp = await app.inject({
      method: 'POST',
      url: `/v1/runs/${runId}/replies`,
      headers: AUTH,
      payload: {
        kind: 'feedback',
        title: 'Clarify name trimming',
        body: 'Please state how surrounding whitespace in a name is handled.',
        anchor: {
          kind: 'artifact_range',
          artifactId: firstPass.artifactId,
          from: aBefore,
          to: aBefore + [...SPEC_PASSAGE_A].length,
          quotedText: SPEC_PASSAGE_A
        }
      }
    });
    expect(feedbackResp.statusCode).toBe(200);

    // The deterministic revision (second pass).
    const revised = await waitForRevisedSpec(app, runId);
    expect(revised).toContain(SPEC_REVISION_INSERT.trimEnd());
    expect(revised).not.toContain(SPEC_PASSAGE_B);
    expect(revised).not.toContain(SPEC_OPEN_QUESTIONS_HEADING);
    expect(revised).toContain(SPEC_PASSAGE_C);
    expect(revised).toContain(SPEC_PASSAGE_D);
    expect(revised).toContain(SPEC_PASSAGE_A);
    expect(revised.trimEnd().endsWith('Pass 2.')).toBe(true);

    // Passages C and D precede the insertion point and do not move; passage A shifts by
    // exactly the inserted source text length in Unicode code points.
    expect(codePointIndex(revised, SPEC_PASSAGE_C)).toBe(cBefore);
    expect(codePointIndex(revised, SPEC_PASSAGE_D)).toBe(dBefore);
    expect(codePointIndex(revised, SPEC_PASSAGE_A)).toBe(aBefore + [...SPEC_REVISION_INSERT].length);

    // Every open artifact comment is addressed with a thread response.
    const feedbackList = await app.inject({ method: 'GET', url: `/v1/runs/${runId}/feedback`, headers: AUTH });
    expect(feedbackList.statusCode).toBe(200);
    const { feedback } = feedbackList.json() as { feedback: Array<{ status: string; thread: unknown[] }> };
    expect(feedback.length).toBeGreaterThan(0);
    for (const entry of feedback) {
      expect(entry.status).toBe('addressed');
      expect(entry.thread.length).toBeGreaterThan(0);
    }
  }, 90_000);

  it('drives a bug run to pr.human_review, persists a bug_triage artifact, and returns 404 for its spec', async () => {
    const { app, stateDir } = await startFakeServer();
    const projectId = await createSecretAndProject(app);
    const runId = await startRunFromIssue(app, projectId, 3);

    // Bug workflow has no spec.human_review gate; it reaches implementation.human_review,
    // which the seed/operator approves to continue to pr.human_review.
    await waitForStep(app, runId, 'implementation.human_review');
    await approve(app, runId);
    await waitForStep(app, runId, 'pr.human_review');

    const specResp = await app.inject({ method: 'GET', url: `/v1/runs/${runId}/spec`, headers: AUTH });
    expect(specResp.statusCode).toBe(404);

    // The bug run passed spec.author and persisted an issue-canonical bug_triage artifact.
    const paths = resolveFakeStatePaths(stateDir);
    const database = createSqliteDatabase({ path: paths.databasePath });
    try {
      const repos = createDrizzleDomainRepositories(database);
      const artifact = await repos.artifacts.findByRunAndKind({ runId, kind: 'bug_triage' });
      expect(artifact).not.toBeNull();
      expect(artifact?.kind).toBe('bug_triage');
      expect(artifact?.canonicalRecord).toBe('issue');
    } finally {
      database.close();
    }
  }, 90_000);

  it('fails a run when a failure file targets spec.author', async () => {
    const { app, stateDir } = await startFakeServer();
    const projectId = await createSecretAndProject(app);
    const paths = resolveFakeStatePaths(stateDir);
    await writeFile(join(paths.failuresDir, 'issue-6.json'), JSON.stringify({ step: 'spec.author' }), 'utf-8');

    const runId = await startRunFromIssue(app, projectId, 6);
    await waitForStep(app, runId, 'failed');
    const run = await getRun(app, runId);
    expect(run.currentStep).toBe('failed');
    expect(typeof run.failureReason).toBe('string');
  }, 90_000);
});

function sdkFor(app: FastifyInstance) {
  return createControlPlaneClient({
    baseUrl: 'http://fake.test', bearerToken: 'fake-mode-token',
    fetch: async (url, init) => {
      const response = await app.inject({
        url: String(url), method: (init?.method ?? 'GET') as 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE',
        headers: Object.fromEntries(new Headers(init?.headers)),
        ...(typeof init?.body === 'string' ? { payload: init.body } : {})
      });
      return new Response(response.statusCode === 204 ? null : response.body, { status: response.statusCode });
    }
  });
}

describe('testing guide fake-mode wiring without a listening socket', () => {
  it('validates partial saves, rolls back a reply after linking the first failure, and dispatches separate testing notes', async () => {
    const prompts: string[] = [];
    const launch = scriptedLaunch.launchScript;
    const launchSpy = vi.spyOn(scriptedLaunch, 'launchScript').mockImplementation(input => {
      const session = launch(input);
      return options => {
        prompts.push(options.prompt);
        return session(options);
      };
    });
    let principal: Principal = { id: 'operator', kind: 'human', tenantId: FAKE_TENANT };
    const { app, stateDir } = await startFakeServer({ resolvePrincipal: () => principal });
    const client = sdkFor(app);
    const db = createSqliteDatabase({ path: resolveFakeStatePaths(stateDir).databasePath });
    const raw = asInternalSqliteDatabase(db).client;
    try {
      const id = await startRunFromIssue(app, await createSecretAndProject(app), 1);
      await waitForStep(app, id, 'spec.human_review');
      await expect(client.listRunTestResults(id)).resolves.toEqual({ testResults: [] });
      await expect(client.getTestingGuideResults(id)).rejects.toMatchObject({ status: 404 });
      await expect(client.saveTestingGuideResults(id, { guideRevision: 1, items: [] })).rejects.toMatchObject({ status: 409 });
      await expect(client.createRunFeedback(id, { target: 'implementation', title: 'Early', body: 'Not at implementation' }))
        .rejects.toMatchObject({ status: 409 });
      await client.replyToRun(id, { kind: 'approve' });
      await waitForStep(app, id, 'implementation.human_review');
      const guide = await client.getRunTestingGuide(id);
      const [a, b, c, d] = guide.items;
      const url = `/v1/runs/${id}/testing-guide/results`;
      const put = (payload: object) => app.inject({ url, method: 'PUT', headers: AUTH, payload });
      const operator = principal;
      principal = { ...operator, kind: 'model' };
      expect((await put({ guideRevision: 1, items: [] })).statusCode).toBe(403);
      principal = { ...operator, tenantId: 'other_tenant' };
      expect((await put({ guideRevision: 1, items: [] })).statusCode).toBe(404);
      await expect(client.getTestingGuideResults(id)).rejects.toMatchObject({ status: 404 });
      await expect(client.listRunTestResults(id)).rejects.toMatchObject({ status: 404 });
      principal = operator;
      const anchored = await app.inject({ url: `/v1/runs/${id}/feedback`, method: 'POST', headers: AUTH,
        payload: { target: 'implementation', title: 'No anchor', body: 'No anchor', anchor: { kind: 'artifact', artifactId: 'x' } } });
      expect(anchored.statusCode).toBe(400);
      await expect(client.replyToRun(id, { kind: 'request_changes' })).rejects.toMatchObject({
        status: 409, response: { error: { details: { code: 'request_changes_conflict' } } }
      });
      for (const patch of [
        { items: [], unexpected: true },
        { items: [{ id: a!.id, outcome: 'passed', note: null }, { id: a!.id, outcome: null, note: 'dupe' }] },
        { items: [{ id: a!.id, outcome: 'inconclusive', note: null }] },
        { items: [{ id: a!.id, outcome: 'passed', note: 'x'.repeat(2_001) }] }
      ]) {
        const rejected = await put({ guideRevision: 1, ...patch });
        expect(rejected.statusCode).toBe(400);
        expect(rejected.json().error.code).toBe('validation_error');
      }
      await expect(client.saveTestingGuideResults(id, { guideRevision: 2, items: [] })).rejects.toMatchObject({
        status: 409, response: { error: { code: 'conflict', details: { code: 'stale_guide_revision', latestGuideRevision: 1 } } }
      });
      await expect(client.saveTestingGuideResults(id, { guideRevision: 1, items: [
        { id: 'unknown', outcome: 'passed', note: 'Must not write' }
      ] })).rejects.toMatchObject({
        status: 422, response: { error: { code: 'unknown_test_items', details: { unknownItemIds: ['unknown'] } } }
      });
      expect(await client.listRunTestResults(id)).toEqual({ testResults: [] });

      const empty = await client.saveTestingGuideResults(id, { guideRevision: 1, items: [] });
      expect(empty.testResultId).toBeDefined();
      const patch = { guideRevision: 1, items: [
        { id: a!.id, outcome: 'passed' as const, note: 'Fast context only.' },
        { id: b!.id, outcome: 'failed' as const, note: ' ' },
        { id: c!.id, outcome: 'failed' as const, note: 'Actual failure.' },
        { id: d!.id, outcome: 'failed' as const, note: 'Remove me.' }
      ] };
      const saved = await client.saveTestingGuideResults(id, patch);
      expect(saved.testResultId).toBe(empty.testResultId);
      await client.saveTestingGuideResults(id, patch);
      const cleared = await client.saveTestingGuideResults(id, { guideRevision: 1, items: [{ id: d!.id, outcome: null, note: null }] });
      expect(cleared.items).toEqual([...saved.items.slice(0, 3), { id: d!.id }]);
      const [draft] = (await client.listRunTestResults(id)).testResults;
      const reply = { kind: 'feedback', title: 'Separate reply', body: 'Extra issue.' } as const;

      // This fires only once the first failed item has been linked (and the reply inserted).
      raw.exec(`CREATE TRIGGER fault_after_first_link BEFORE INSERT ON feedback
        WHEN EXISTS (SELECT 1 FROM test_results WHERE state = 'working' AND json_extract(items_json, '$[1].feedbackId') IS NOT NULL)
        BEGIN SELECT RAISE(ABORT, 'test fault after first link'); END;`);
      await expect(client.replyToRun(id, reply)).rejects.toMatchObject({ status: 500, response: { error: { code: 'internal_error' } } });
      expect(await client.getTestingGuideResults(id)).toEqual(cleared);
      expect((await client.listRunTestResults(id)).testResults).toEqual([draft]);
      expect((await client.listRunFeedback(id)).feedback).toEqual([]);
      expect((await client.getRun(id)).currentStep).toBe('implementation.human_review');
      raw.exec('DROP TRIGGER fault_after_first_link');

      const revised = await client.replyToRun(id, reply);
      await waitForStep(app, id, 'implementation.human_review');
      const feedback = (await client.listRunFeedback(id)).feedback;
      expect(feedback).toHaveLength(3);
      const first = feedback.find(item => item.title === b!.text);
      const second = feedback.find(item => item.title === c!.text);
      expect(first?.body).toBe(b!.expected === undefined ? b!.text : `${b!.text}\n\nExpected: ${b!.expected}`);
      expect(second?.body).toBe('Actual failure.');
      expect(feedback).toContainEqual(expect.objectContaining({ id: revised.classification.createdFeedbackId, title: reply.title }));
      const history = (await client.listRunTestResults(id)).testResults;
      expect(history).toHaveLength(1);
      expect(history[0]).toMatchObject({ id: draft!.id, outcome: 'failed', state: 'final',
        feedbackRefs: expect.arrayContaining([first!.id, second!.id, revised.classification.createdFeedbackId]),
        items: [cleared.items[0], { ...cleared.items[1], feedbackId: first!.id },
          { ...cleared.items[2], feedbackId: second!.id }, cleared.items[3]]
      });
      const revisedPrompt = prompts.find(prompt => prompt.includes('## Testing notes'));
      const [required, notes] = revisedPrompt?.split('## Testing notes') ?? [];
      expect(required).toContain(`${second!.id} [blocker] ${c!.text}: Actual failure.`);
      expect(required).not.toContain('Fast context only.');
      expect(notes).toContain(`"${a!.text}" (passed): "Fast context only."`);
      expect(notes).not.toContain('Actual failure.');
    } finally {
      launchSpy.mockRestore();
      db.close();
    }
  }, 30_000);

  it.each(['rewind', 'fail', 'cancel'] as const)('discards only the draft on a committed %s exit', async exit => {
    const { app, stateDir } = await startFakeServer();
    const client = sdkFor(app);
    const id = await startRunFromIssue(app, await createSecretAndProject(app), 4);
    await waitForStep(app, id, 'implementation.human_review');
    const { guideRevision, items } = await client.getTestingGuideResults(id);
    const check = items[0]!.id;
    await client.saveTestingGuideResults(id, { guideRevision, items: [{ id: check, outcome: 'passed', note: 'Carry me.' }] });
    // Make a preceding final via a general-feedback-only send-back.
    await client.createRunFeedback(id, { target: 'implementation', title: 'Retest', body: 'Please retest.' });
    await expect(client.replyToRun(id, { kind: 'approve' })).rejects.toMatchObject({
      status: 409, response: { error: { details: { code: 'feedback_gate_blocked' } } }
    });
    await client.replyToRun(id, { kind: 'request_changes' });
    await waitForStep(app, id, 'implementation.human_review');
    const seeded = await client.getTestingGuideResults(id);
    const draft = await client.saveTestingGuideResults(id, { guideRevision: seeded.guideRevision,
      items: [{ id: check, outcome: 'failed', note: 'Discard me.' }] });
    const finals = (await client.listRunTestResults(id)).testResults.filter(result => result.state === 'final');
    expect(finals).toHaveLength(1);
    const op = (suffix: string, payload?: object) => app.inject({
      url: `/v1/runs/${id}/${suffix}`, method: 'POST', headers: AUTH, ...(payload === undefined ? {} : { payload })
    });
    const rejected = await op('set-step', { step: 'implementation.human_review' });
    expect(rejected.statusCode).toBe(400);
    expect(await client.getTestingGuideResults(id)).toEqual(draft);

    if (exit === 'rewind') {
      await expect.poll(async () => (await op('set-step', { step: 'implementation.testing_guide' })).statusCode).toBe(200);
    } else if (exit === 'cancel') {
      expect((await op('cancel')).statusCode).toBe(200);
      expect((await op('recover', {})).statusCode).toBe(409);
    } else {
      const db = createSqliteDatabase({ path: resolveFakeStatePaths(stateDir).databasePath });
      try {
        const { runs, runSteps } = createDrizzleDomainRepositories(db);
        const orchestrator = new DefaultOrchestrator({
          runs, runSteps, events: new InMemoryRunEventBus(), dispatchQueue: new RunDispatchQueue({ maxConcurrent: 1 }),
          autoDispatch: false
        });
        await orchestrator.applyDirective({ tenant: FAKE_TENANT, runId: id, directive: 'fail', reason: 'Test failure' });
        expect(await client.getTestingGuideResults(id)).toMatchObject({ state: 'final', guideRevision });
        expect((await op('recover', { mode: 'resume' })).statusCode).toBe(200);
      } finally {
        db.close();
      }
    }
    expect((await client.listRunTestResults(id)).testResults).toEqual(finals);
    expect((await client.listRunFeedback(id)).feedback.map(item => item.title)).toEqual(['Retest']);
    if (exit !== 'cancel') {
      await waitForStep(app, id, 'implementation.human_review');
      const view = await client.getTestingGuideResults(id);
      expect(view.testResultId).toBeUndefined();
      expect(view.items[0]).toEqual({ id: check, note: 'Carry me.', outcome: 'passed' });
      const saved = await client.saveTestingGuideResults(id, { guideRevision: view.guideRevision, items: [] });
      expect(saved.testResultId).not.toBe(draft.testResultId);
    }
  }, 30_000);

  it('stores complete revisions after implementation feedback, then reads the latest without a worktree', async () => {
    const { app, stateDir } = await startFakeServer();
    const client = sdkFor(app);
    const id = await startRunFromIssue(app, await createSecretAndProject(app), 1);
    await waitForStep(app, id, 'spec.human_review');
    await expect(client.getRunTestingGuide(id)).rejects.toMatchObject({ status: 404 });
    await expect(client.getRunTestingGuide('missing')).rejects.toMatchObject({ status: 404 });
    await client.replyToRun(id, { kind: 'approve', body: 'Approved spec.' });
    await waitForStep(app, id, 'implementation.human_review');
    const first = await client.getRunTestingGuide(id);
    expect(first.revision).toBe(1);
    expect(first.items.map(item => item.text[0])).toEqual(['A', 'B', 'C', 'D']);
    const [a, , c, d] = first.items;
    const working = await client.saveTestingGuideResults(id, { guideRevision: 1, items: [
      { id: a!.id, outcome: 'passed', note: 'Fast.' },
      { id: c!.id, outcome: 'failed', note: 'Wrong output.' },
      { id: d!.id, outcome: 'passed', note: 'Old check passed.' }
    ] });
    const general = await client.createRunFeedback(id, { target: 'implementation', title: 'Help text', body: 'A typo.' });
    await expect(client.replyToRun(id, { kind: 'approve' })).rejects.toMatchObject({
      status: 409, response: { error: { code: 'conflict', details: { code: 'failed_test_items', failedItemIds: [c!.id] } } }
    });
    expect(await client.getTestingGuideResults(id)).toEqual(working);
    await client.replyToRun(id, { kind: 'request_changes' });
    await waitForStep(app, id, 'implementation.human_review');
    const next = await client.getRunTestingGuide(id);
    expect(next.revision).toBe(2);
    expect(next.items.slice(0, 3)).toEqual(first.items.slice(0, 3));
    expect(next.items.slice(3).map(item => item.text[0])).toEqual(['D', 'E']);
    expect(next.items.slice(3).every(item => !first.items.some(old => old.id === item.id))).toBe(true);
    const feedback = (await client.listRunFeedback(id)).feedback;
    expect(feedback).toHaveLength(2);
    const generated = feedback.find(item => item.title === c!.text);
    expect(generated).toMatchObject({ target: 'implementation', body: 'Wrong output.', status: 'addressed' });
    expect(feedback).toContainEqual(expect.objectContaining({ id: general.id, status: 'addressed', target: 'implementation' }));
    expect(await client.getTestingGuideResults(id)).toEqual({
      guideRevision: 2, state: 'working', outcome: 'passed',
      items: next.items.map(({ id }) => id === a!.id ? { id, outcome: 'passed', note: 'Fast.' } : { id })
    });
    const path = ['implementation.build', 'implementation.testing_guide', 'implementation.human_review'];
    const steps = (await client.listRunSteps(id)).steps;
    expect(steps.map(step => step.step).filter(step => path.includes(step))).toEqual([...path, ...path]);
    const sessions = (await client.listRunSessions(id)).sessions.filter(session => session.step === path[1]);
    expect(sessions).toHaveLength(2);
    expect(sessions.every(session => session.role === 'implementer' && session.outcome === 'succeeded' && session.usageAvailable)).toBe(true);
    expect(await readLaunchCounter(resolveFakeStatePaths(stateDir))).toBe(8);

    await client.replyToRun(id, { kind: 'approve' });
    await waitForStep(app, id, 'pr.human_review');
    const { testResults } = await client.listRunTestResults(id);
    expect(testResults).toHaveLength(2);
    const [failed, passed] = testResults;
    expect(failed).toMatchObject({ id: working.testResultId, state: 'final', guideRevision: 1, outcome: 'failed' });
    expect(failed!.feedbackRefs).toHaveLength(2);
    expect(failed!.feedbackRefs).toEqual(expect.arrayContaining([general.id, generated!.id]));
    expect(passed).toMatchObject({ state: 'final', guideRevision: 2, outcome: 'passed', feedbackRefs: [] });
    expect(await client.getTestingGuideResults(id)).toMatchObject({ state: 'final', testResultId: passed!.id });
    expect((await client.listRunFeedback(id)).feedback.every(item => item.status === 'resolved')).toBe(true);

    const paths = resolveFakeStatePaths(stateDir);
    const db = createSqliteDatabase({ path: paths.databasePath });
    const workspace = await createDrizzleDomainRepositories(db).runWorkspaceMetadata.findByRunId(id);
    db.close();
    expect(workspace).not.toBeNull();
    const git = promisify(execFile);
    const repo = workspace!.workspaceRepoRoot;
    expect((await git('git', ['ls-files'], { cwd: repo })).stdout).not.toMatch(/testing-guide/u);
    await git('git', ['worktree', 'remove', '--force', repo], { cwd: paths.hostClone });
    await expect(access(repo)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(client.getRunTestingGuide(id)).resolves.toEqual(next);
  }, 30_000);

  it('resumes a failed first attempt and stores pass one in a new occurrence', async () => {
    const { app, stateDir } = await startFakeServer();
    const client = sdkFor(app);
    const control = failureFile(resolveFakeStatePaths(stateDir), 4);
    await writeFile(control, JSON.stringify({ step: 'implementation.testing_guide' }), 'utf8');
    const id = await startRunFromIssue(app, await createSecretAndProject(app), 4);
    await waitForStep(app, id, 'failed');
    await expect(access(control + '.fired')).resolves.toBeUndefined();
    await expect(client.getRunTestingGuide(id)).rejects.toMatchObject({ status: 404 });
    expect((await client.recoverRun(id)).mode).toBe('resume');
    await waitForStep(app, id, 'implementation.human_review');
    const guide = await client.getRunTestingGuide(id);
    expect(guide.revision).toBe(1);
    expect(guide.items.map(item => item.text[0])).toEqual(['A', 'B', 'C', 'D']);
    const visits = (await client.listRunSteps(id)).steps.filter(step => step.step === 'implementation.testing_guide');
    expect(visits).toHaveLength(2);
    expect(visits[0]?.id).not.toBe(visits[1]?.id);
    expect(visits[1]?.checkpointResult).toMatchObject({ kind: 'testing_guide', revision: 1, itemCount: 4, sourceSha: expect.any(String) });
  }, 30_000);

  it('does not fall back past an active table; a role or step default route authorizes the guide', async () => {
    const { app } = await startFakeServer();
    const client = sdkFor(app);
    const profile = (await client.listConfigurationRecords()).records.find(record => record.kind === 'provider_profile');
    expect(profile).toBeDefined();
    const build = { id: 'build', profileId: profile!.id, route: { mode: 'agent', step: 'implementation.build', defaultForStep: true } } as const;
    const table = await client.createConfigurationRecord({ kind: 'model_routing_table', tenant: FAKE_TENANT,
      settings: { active: true, entries: [build] } });
    const projectId = await createSecretAndProject(app);
    const id = await startRunFromIssue(app, projectId, 4);
    await waitForStep(app, id, 'failed');
    expect((await client.getRun(id)).failureReason).toBe('route_not_found');
    expect((await client.listRunSteps(id)).steps.at(-2)?.step).toBe('implementation.testing_guide');
    await expect(client.getRunTestingGuide(id)).rejects.toMatchObject({ status: 404 });

    const guide = { id: 'guide', profileId: profile!.id };
    await client.updateConfigurationRecord(table.id, { kind: 'model_routing_table', settings: { entries: [
      build, { ...guide, route: { mode: 'agent', step: 'implementation.testing_guide', role: 'implementer' } }
    ] } });
    await client.recoverRun(id);
    await waitForStep(app, id, 'implementation.human_review');
    expect((await client.getRunTestingGuide(id)).revision).toBe(1);

    await client.updateConfigurationRecord(table.id, { kind: 'model_routing_table', settings: { entries: [
      build, { ...guide, route: { mode: 'agent', step: 'implementation.testing_guide', defaultForStep: true } }
    ] } });
    const second = await startRunFromIssue(app, projectId, 10);
    await waitForStep(app, second, 'implementation.human_review');
    expect((await client.getRunTestingGuide(second)).revision).toBe(1);
  }, 30_000);

  it('corrects a rejected structured result, and fails on persistent invalid output without storing a revision', async () => {
    const { app } = await startFakeServer();
    const client = sdkFor(app);
    const projectId = await createSecretAndProject(app);
    const original = scriptedResults.buildScriptedSessionEvents;
    let rejectedFirst = false;
    const scripted = vi.spyOn(scriptedResults, 'buildScriptedSessionEvents').mockImplementation(selection => {
      const events = original(selection);
      if (selection.step !== 'implementation.testing_guide' || (selection.issueNumber !== 10 && rejectedFirst)) return events;
      rejectedFirst = true;
      return events.map(event => event.type === 'result' ? { ...event, structuredOutput: {
        instructions: 'Invalid output', items: [{ text: 'A', id: 'model-supplied-id' }]
      } } : event);
    });
    try {
      const corrected = await startRunFromIssue(app, projectId, 4);
      await waitForStep(app, corrected, 'implementation.human_review');
      expect((await client.getRunTestingGuide(corrected)).revision).toBe(1);
      expect((await client.listRunSessions(corrected)).sessions.filter(session => session.step === 'implementation.testing_guide')
        .map(session => session.outcome)).toEqual(['failed', 'succeeded']);
      const failed = await startRunFromIssue(app, projectId, 10);
      await waitForStep(app, failed, 'failed');
      expect((await client.getRun(failed)).failureReason).toBe('testing_guide_failed');
      await expect(client.getRunTestingGuide(failed)).rejects.toMatchObject({ status: 404 });
      expect((await client.listRunSessions(failed)).sessions.filter(session => session.step === 'implementation.testing_guide')
        .map(session => session.outcome)).toEqual(['failed', 'failed', 'failed']);
    } finally {
      scripted.mockRestore();
    }
  }, 30_000);

  it('redispatches a stored, still-open guide without a new launch, session, or revision', async () => {
    let service!: ControlPlaneService;
    const { app, stateDir } = await startFakeServer({ onControlPlaneReady: value => { service = value; } });
    const client = sdkFor(app);
    const original = DrizzleRunRepository.prototype.recordRunStepTransition;
    let interrupted = false;
    const transition = vi.spyOn(DrizzleRunRepository.prototype, 'recordRunStepTransition').mockImplementation(async function (this: DrizzleRunRepository, input) {
      if (!interrupted && input.expectedStep === 'implementation.testing_guide') {
        interrupted = true;
        throw new Error('Injected post-store transition interruption');
      }
      return original.call(this, input);
    });
    try {
      const id = await startRunFromIssue(app, await createSecretAndProject(app), 4);
      await expect.poll(() => interrupted, { timeout: 10_000 }).toBe(true);
      expect((await client.getRun(id)).currentStep).toBe('implementation.testing_guide');
      const stored = await client.getRunTestingGuide(id);
      expect(stored.revision).toBe(1);
      const sessions = await client.listRunSessions(id);
      expect(sessions.sessions.filter(session => session.step === 'implementation.testing_guide')).toHaveLength(1);
      const launches = await readLaunchCounter(resolveFakeStatePaths(stateDir));
      await service.tick({ runId: id, tenant: FAKE_TENANT, principal: { id: 'tick', kind: 'system', tenantId: FAKE_TENANT } });
      await waitForStep(app, id, 'implementation.human_review');
      expect(await client.getRunTestingGuide(id)).toEqual(stored);
      expect(await client.listRunSessions(id)).toEqual(sessions);
      expect(await readLaunchCounter(resolveFakeStatePaths(stateDir))).toBe(launches);
      expect(transition.mock.calls.filter(([input]) => input.expectedStep === 'implementation.testing_guide')).toHaveLength(2);
    } finally {
      transition.mockRestore();
    }
  }, 30_000);
});

async function advanceFixtureTarget(stateDir: string, relativePath: string): Promise<string> {
  const host = resolveFakeStatePaths(stateDir).hostClone;
  const git = (...args: string[]) => promisify(execFile)('git', args, { cwd: host });
  await writeFile(join(host, relativePath), 'Target changed: ' + relativePath + '\n');
  await git('add', '--', relativePath);
  await git('-c', 'user.name=Test', '-c', 'user.email=test@localhost', 'commit', '-m', 'test: advance fixture target');
  await git('push', 'origin', 'main');
  return (await git('rev-parse', 'HEAD')).stdout.trim();
}

async function docsWorkspace(stateDir: string, runId: string) {
  const db = createSqliteDatabase({ path: resolveFakeStatePaths(stateDir).databasePath });
  try {
    const repo = await createDrizzleDomainRepositories(db).runWorkspaceMetadata.findByRunId(runId);
    if (!repo) throw new Error('Missing fixture workspace');
    const runGit = promisify(execFile);
    const git = (...args: string[]) => runGit('git', args, { cwd: repo.workspaceRepoRoot });
    return { git, root: repo.workspaceRepoRoot };
  } finally { db.close(); }
}

async function startDocsImplementation(app: FastifyInstance) {
  const id = await startRunFromIssue(app, await createSecretAndProject(app), 1);
  await waitForStep(app, id, 'spec.human_review');
  await approve(app, id);
  await waitForStep(app, id, 'implementation.human_review');
  await approve(app, id);
  return id;
}

async function createDocsRoutingTable(app: FastifyInstance) {
  const client = sdkFor(app);
  const { records } = await client.listConfigurationRecords();
  const profile = records.find(record => record.kind === 'provider_profile');
  if (!profile) throw new Error('Missing fake provider profile.');
  const entries = ['spec.author', 'implementation.build', 'implementation.testing_guide', 'pr.finalize']
    .map(step => ({ id: step, route: { mode: 'agent' as const, step, defaultForStep: true as const }, profileId: profile.id }));
  const table = await client.createConfigurationRecord({ tenant: FAKE_TENANT, kind: 'model_routing_table', settings: { active: true, entries } });
  const repair = (target = app) => sdkFor(target).updateConfigurationRecord(table.id, {
    kind: 'model_routing_table', settings: { active: true, entries: [...entries, {
      id: 'docs-implementer', route: { mode: 'agent', step: 'docs.update', role: 'implementer' }, profileId: profile.id
    }] }
  });
  return { repair, id: table.id };
}

const routeRefusal = { status: 409, response: { error: { code: 'docs_not_ready', details: { category: 'route' } } } };

describe('opt-in documentation review', () => {
  it('refuses real enrollment when the canonical skill is not available', async () => {
    const stateDir = await mkdtemp(join(tmpdir(), 'ac-no-skill-'));
    const { fakeMode: _fake, ...config } = readControlPlaneAppConfig(['--fake-mode', '--fake-state-dir', stateDir], {});
    const resolveSkills = vi.spyOn(execution, 'resolveSkills').mockResolvedValue({ requested: [], resolved: [] });
    const app = await createControlPlaneServer({ ...config, enrollDocs: true, realRunnerDispatch: { enabled: true } });
    harnesses.push({ app, stateDir });
    try {
      const projectId = await createSecretAndProject(app);
      const client = sdkFor(app);
      await expect(client.createConversationWithFirstRun({
        projectId, identity: 'no-skill', topic: { title: 'Missing skill' },
        submission: { kind: 'free_form', workKind: 'chore', body: 'Update the fixture.' }
      })).rejects.toMatchObject({ status: 409, response: { error: { code: 'docs_not_ready', details: { category: 'skill' } } } });
    } finally {
      resolveSkills.mockRestore();
    }
  });

  it('refuses enrollment atomically and keeps the approval readiness check after enrollment is turned off', async () => {
    const { app, stateDir } = await startFakeServer({ enrollDocs: true });
    const client = sdkFor(app);
    const projectId = await createSecretAndProject(app);
    const routing = await createDocsRoutingTable(app);
    const response = await app.inject({ method: 'POST', url: '/v1/conversations', headers: AUTH, payload: {
      projectId, identity: 'route-refusal', topic: { title: 'Route refusal' },
      submission: { kind: 'issue_reference', body: 'Work on issue 1', issue: { number: 1 } }
    } });
    expect(response.statusCode).toBe(409);
    expect(response.json()).toMatchObject(routeRefusal.response);
    const db = createSqliteDatabase({ path: resolveFakeStatePaths(stateDir).databasePath });
    const sqlite = asInternalSqliteDatabase(db).client;
    try {
      for (const table of ['conversations', 'topics', 'runs', 'run_steps']) {
        expect(sqlite.prepare(`SELECT count(*) AS total FROM ${table}`).get()).toEqual({ total: 0 });
      }
    } finally { db.close(); }

    await routing.repair();
    // A matching route is not readiness: the dispatch connection must resolve
    // the credential. Change the stored fixture profile after table validation.
    const profile = (await client.listConfigurationRecords()).records.find(record => record.kind === 'provider_profile')!;
    const credentialDb = createSqliteDatabase({ path: resolveFakeStatePaths(stateDir).databasePath });
    try {
      const raw = asInternalSqliteDatabase(credentialDb).client;
      const update = raw.prepare('UPDATE configuration_records SET settings_json = ? WHERE id = ?');
      update.run(JSON.stringify({ ...profile.settings, credentialSecretHandle: 'missing-fixture-credential' }), profile.id);
      const refused = app.inject({ method: 'POST', url: '/v1/conversations', headers: AUTH, payload: {
        projectId, identity: 'credential-refusal', topic: { title: 'Credential refusal' },
        submission: { kind: 'issue_reference', body: 'Work on issue 1', issue: { number: 1 } }
      } });
      expect((await refused).json()).toEqual({ error: {
        code: 'docs_not_ready', message: 'Documentation review is not ready.', details: { category: 'provider' }
      } });
      expect(raw.prepare('SELECT count(*) AS total FROM runs').get()).toEqual({ total: 0 });
      update.run(JSON.stringify(profile.settings), profile.id);
    } finally { credentialDb.close(); }
    const id = await startRunFromIssue(app, projectId, 1);
    await waitForStep(app, id, 'spec.human_review');
    await approve(app, id);
    await waitForStep(app, id, 'implementation.human_review');
    const before = await client.listRunSteps(id);
    await client.deleteConfigurationRecord(routing.id);
    const broken = await createDocsRoutingTable(app);
    await app.close();
    const restarted = await startFakeServer({}, stateDir);
    const after = sdkFor(restarted.app);
    expect((await after.getRunWorkflow(id)).phases.map(phase => phase.id)).toContain('docs');
    await expect(after.replyToRun(id, { kind: 'approve' })).rejects.toMatchObject(routeRefusal);
    expect(await after.listRunSteps(id)).toEqual(before);
    await broken.repair(restarted.app);
    expect((await after.replyToRun(id, { kind: 'approve' })).run.currentStep).toBe('docs.update');
    await waitForStep(restarted.app, id, 'pr.human_review');
    expect((await after.listRunSteps(id)).steps.flatMap(step => step.systemActivity ?? [])).toContainEqual(
      expect.objectContaining({ kind: 'docs', code: 'docs_skipped_empty' })
    );
  }, 35_000);

  it('applies agent edits, reconciles stale review bases, and publishes a second approved pass to the same PR', async () => {
    const used = new Map<string, number>();
    const agentPath = 'context-agent/docs-fixture.md';
    const humanPath = 'context-human/concepts/docs-fixture.md';
    const { app, stateDir } = await startFakeServer({
      enrollDocs: true,
      fakeDocsResult({ stepId }) {
        if (!used.has(stepId)) used.set(stepId, used.size + 1);
        const pass = used.get(stepId);
        return {
          agentEdits: pass === 1 ? [{ path: agentPath, operation: 'add', text: 'Agent context\n' }] : [],
          humanEdits: [{ path: humanPath, operation: pass === 1 ? 'add' : 'replace', text: `Reviewed docs ${pass}\n` }],
          dispositions: []
        };
      }
    });
    const client = sdkFor(app);
    const id = await startDocsImplementation(app);
    await waitForStep(app, id, 'docs.human_review');
    const first = await client.getRunDocDiffProposal(id);
    const { git, root } = await docsWorkspace(stateDir, id);
    expect(await readFile(join(root, agentPath), 'utf8')).toBe('Agent context\n');
    await expect(access(join(root, humanPath))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(first.files).toEqual([{ path: humanPath, operation: 'add' }]);
    expect(first.diff).toContain('+Reviewed docs 1');
    expect(first.diff).not.toContain(agentPath);

    // Drift is unrelated to the manifest. The exact branch head still matters.
    await git('commit', '--allow-empty', '-m', 'Operator drift fixture');
    await expect(client.replyToRun(id, { kind: 'approve', docsReview: first.docsReview })).rejects.toMatchObject({ status: 409 });
    await expect(client.getRunDocDiffProposal(id)).rejects.toMatchObject({ status: 409, response: { error: { code: 'stale_docs_base' } } });
    expect((await client.listRunSteps(id)).steps.find(step => step.id === first.docsReview.gateStepId)?.systemActivity)
      .toEqual(expect.arrayContaining([expect.objectContaining({ code: 'docs_review_stale_base', proposalId: first.docsReview.proposalId })]));
    await git('reset', '--keep', first.reviewBaseRevision);
    const outcomes = await Promise.allSettled([
      client.replyToRun(id, { kind: 'approve', docsReview: first.docsReview }),
      client.replyToRun(id, { kind: 'approve', docsReview: first.docsReview })
    ]);
    expect(outcomes.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    await waitForStep(app, id, 'pr.human_review');
    const firstPr = await client.getRunPullRequest(id);
    const firstHead = (await git('rev-parse', 'HEAD')).stdout.trim();
    expect(await readFile(join(root, humanPath), 'utf8')).toBe('Reviewed docs 1\n');
    const published = (branch: string, path: string) => promisify(execFile)('git',
      ['--git-dir', resolveFakeStatePaths(stateDir).fixtureRemote, 'show', `refs/heads/${branch}:${path}`]);
    expect((await published(firstPr.pullRequest.branch, humanPath)).stdout).toBe('Reviewed docs 1\n');

    const launch = scriptedLaunch.launchScript;
    const change = vi.spyOn(scriptedLaunch, 'launchScript').mockImplementation(input => {
      const scripted = launch(input);
      return async function* (options) {
        if (options.prompt.includes('You are the implementer for `implementation.build`')) {
          await writeFile(join(root, 'second-pass-code.txt'), 'New implementation for review.\n');
        }
        yield* scripted(options);
      };
    });
    try {
      expect((await client.replyToRun(id, { kind: 'feedback', title: 'Follow up', body: 'Revise the implementation.' })).run.currentStep)
        .toBe('implementation.integrate_before_build');
      await waitForStep(app, id, 'implementation.human_review');
    } finally { change.mockRestore(); }
    const routing = await createDocsRoutingTable(app);
    const implementationGate = await client.listRunSteps(id);
    await expect(client.replyToRun(id, { kind: 'approve' })).rejects.toMatchObject(routeRefusal);
    expect(await client.listRunSteps(id)).toEqual(implementationGate);
    await routing.repair();
    await approve(app, id);
    await waitForStep(app, id, 'docs.human_review');
    const second = await client.getRunDocDiffProposal(id);
    expect(second.producerStepId).not.toBe(first.producerStepId);
    expect(second.implementationRevision).not.toBe(first.implementationRevision);
    expect((await git('show', `${second.implementationRevision}:second-pass-code.txt`)).stdout).toBe('New implementation for review.\n');
    const history = (await client.listRunSteps(id)).steps;
    const secondGate = history.find(step => step.id === second.docsReview.gateStepId);
    expect(secondGate?.checkpointResult).toMatchObject({ basis: { comparisonSha: firstHead } });
    expect(history.filter(step => step.step === 'pr.finalize')).toHaveLength(1);
    await expect(client.replyToRun(id, { kind: 'approve', docsReview: first.docsReview })).rejects.toMatchObject({ status: 409 });
    await client.replyToRun(id, { kind: 'approve', docsReview: second.docsReview });
    await waitForStep(app, id, 'pr.human_review');
    expect((await client.getRunPullRequest(id)).pullRequest.id).toBe(firstPr.pullRequest.id);
    expect(await readFile(join(root, humanPath), 'utf8')).toBe('Reviewed docs 2\n');
    expect((await git('show', 'HEAD:second-pass-code.txt')).stdout).toBe('New implementation for review.\n');
    expect((await published(firstPr.pullRequest.branch, humanPath)).stdout).toBe('Reviewed docs 2\n');
    expect((await published(firstPr.pullRequest.branch, 'second-pass-code.txt')).stdout).toBe('New implementation for review.\n');
  }, 45_000);

  it.each([false, true])('repairs failed CI on the same PR without a docs binding (guidance pause: %s)', async needsGuidance => {
    const stateDir = await mkdtemp(join(tmpdir(), 'ac-fake-'));
    const paths = resolveFakeStatePaths(stateDir);
    const scriptedGh = createScriptedCodeHostExecuteGh(paths);
    const humanPath = 'context-human/concepts/reviewed.md';
    const compact = vi.fn(() => ({
      agentEdits: [],
      humanEdits: [{ path: humanPath, operation: 'add', text: 'Approved docs.\n' }],
      dispositions: []
    }));
    const checkState: { failedHead?: string } = {};
    const { app } = await startFakeServer({
      enrollDocs: true,
      fakeDocsResult: compact,
      fakeCiRepair: true,
      codeHost: {
        async executeGh(input) {
          if (input.args[0] !== 'api' || input.args[1] !== 'graphql') return scriptedGh(input);
          const oid = input.args.find(arg => arg.startsWith('oid='))?.slice(4);
          const nodes = checkState.failedHead !== undefined && oid === checkState.failedHead ? [{
            __typename: 'StatusContext', id: 'required_tests', context: 'Tests', state: 'FAILURE',
            createdAt: '2026-11-25T00:00:00Z', isRequired: true
          }] : [];
          return { truncated: false, stdout: JSON.stringify({
            data: { repository: { object: { oid, statusCheckRollup: { contexts: {
              nodes, totalCount: nodes.length, pageInfo: { hasNextPage: false, endCursor: null }
            } } } } }
          }) };
        }
      }
    }, stateDir);
    const client = sdkFor(app);
    const id = await startDocsImplementation(app);
    await waitForStep(app, id, 'docs.human_review');
    const proposal = await client.getRunDocDiffProposal(id);
    await client.replyToRun(id, { kind: 'approve', docsReview: proposal.docsReview });
    await waitForStep(app, id, 'pr.human_review');
    const { pullRequest: firstPr } = await client.getRunPullRequest(id);
    const { git } = await docsWorkspace(stateDir, id);
    const failedHead = (await git('rev-parse', 'HEAD')).stdout.trim();
    checkState.failedHead = failedHead;
    const { steps: before } = await client.listRunSteps(id);
    expect(before.find(step => step.id === proposal.docsReview.gateStepId)?.checkpointResult).toMatchObject({
      kind: 'docs_publication', ...proposal.docsReview
    });
    const firstGate = before.at(-1)!;
    expect(firstGate.step).toBe('pr.human_review');

    // The scripted implementation need not change the tree: the fix landed on main.
    const runGit = promisify(execFile);
    const targetGit = (...args: string[]) => runGit('git', args, { cwd: paths.hostClone });
    await writeFile(join(paths.hostClone, 'ci-fix.txt'), 'Required fix on main.\n');
    await targetGit('add', 'ci-fix.txt');
    await targetGit('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.com', 'commit', '-m', 'fix: repair CI');
    await targetGit('push', 'origin', 'main');
    const events = scriptedResults.buildScriptedSessionEvents;
    const review = needsGuidance ? vi.spyOn(scriptedResults, 'buildScriptedSessionEvents').mockImplementation((selection, override) =>
      selection.step === 'implementation.build' && selection.role === 'reviewer'
        ? events(selection, () => ({ status: 'findings', findings: [{ title: 'Repair decision', body: 'Coordinate the fix.', severity: 'blocker' }] }))
        : events(selection, override)) : undefined;
    try {
      await client.reconcilePullRequests();
      if (needsGuidance) {
        await waitForStep(app, id, 'implementation.awaiting_input');
        const { steps } = await client.listRunSteps(id);
        const pause = steps.at(-1)!;
        const build = steps.at(-2)!;
        expect(pause.buildPauseVerificationStepId).toBe(build.id);
        expect(build.systemActivity).toContainEqual(expect.objectContaining({
          key: build.id, placement: 'build_pause', outcome: 'skipped', reason: 'verification_not_declared'
        }));
        review?.mockRestore();
        await client.replyToRun(id, { kind: 'guidance', pauseStepId: pause.id, body: 'Apply the fix already on main.' });
      }
    } finally { review?.mockRestore(); }
    await vi.waitFor(async () => {
      const latest = (await client.listRunSteps(id)).steps.at(-1);
      expect(latest?.step).toBe('pr.human_review');
      expect(latest?.id).not.toBe(firstGate.id);
    }, { timeout: 10_000 });

    const { steps } = await client.listRunSteps(id);
    const repairSteps = steps.filter(step => step.occurrence.index > firstGate.occurrence.index);
    expect(repairSteps.map(step => step.step)).toEqual([
      'implementation.build', ...(needsGuidance ? ['implementation.awaiting_input', 'implementation.build'] : []), 'pr.finalize', 'pr.human_review'
    ]);
    const finalizer = repairSteps.find(step => step.step === 'pr.finalize')!;
    expect(await client.getRun(id)).toMatchObject({ currentStep: 'pr.human_review', waitingOn: 'human' });
    expect(compact).toHaveBeenCalledTimes(1);
    const { pullRequest: repairedPr } = await client.getRunPullRequest(id);
    expect(repairedPr).toMatchObject({ id: firstPr.id, number: firstPr.number, branch: firstPr.branch, state: 'open' });
    const repairedHead = (await git('--git-dir', paths.fixtureRemote, 'rev-parse', `refs/heads/${firstPr.branch}`)).stdout.trim();
    expect(repairedHead).not.toBe(failedHead);
    expect(finalizer.checkpointResult).toMatchObject({
      kind: 'pull_request_finalize', directive: 'advance',
      attestation: { reviewOccurrenceId: finalizer.id, publishSha: repairedHead }
    });
    expect(finalizer.checkpointResult).not.toHaveProperty('docsPublication');
    expect(repairSteps.flatMap(step => step.systemActivity ?? []).some(activity =>
      'code' in activity && activity.code === 'repair_pushed')).toBe(true);
    expect((await git('show', `${repairedHead}:ci-fix.txt`)).stdout).toBe('Required fix on main.\n');
    expect((await git('show', `${repairedHead}:${humanPath}`)).stdout).toBe('Approved docs.\n');
  }, 45_000);

  it.each([
    ['empty', { agentEdits: [], humanEdits: [], dispositions: [] }, 'pr.human_review', 'docs_skipped_empty'],
    ['missing', undefined, 'failed', 'docs_result_missing'],
    ['invalid', { agentEdits: [], humanEdits: [] }, 'failed', 'docs_result_invalid']
  ] as const)('distinguishes a %s result in durable run history', async (_kind, result, step, code) => {
    const { app, stateDir } = await startFakeServer({ enrollDocs: true, fakeDocsResult: () => result });
    const client = sdkFor(app);
    const id = await startDocsImplementation(app);
    await waitForStep(app, id, step);
    const history = (await client.listRunSteps(id)).steps;
    const activity = history.flatMap(entry => entry.systemActivity ?? []);
    expect(activity).toContainEqual(expect.objectContaining({ kind: 'docs', code }));
    if (step === 'failed') {
      expect((await client.getRun(id)).failureReason).toBe(code);
      expect(activity.some(entry => entry.code === 'docs_skipped_empty')).toBe(false);
    }
    await expect(client.getRunDocDiffProposal(id)).rejects.toMatchObject({ status: 404 });
    if (step === 'pr.human_review') {
      await app.close();
      const restarted = await startFakeServer({}, stateDir);
      const after = await sdkFor(restarted.app).listRunSteps(id);
      expect(after.steps.flatMap(entry => entry.systemActivity ?? [])).toContainEqual(activity.find(entry => entry.code === code));
    }
  }, 45_000);
});

describe('docs review recovery and feedback', () => {
  it.each(['pr.integrate', 'pr.verify'] as const)('reopens the pending pre-upgrade Docs proposal after Resume from %s', async blockedAt => {
    const { app, stateDir } = await startFakeServer({ enrollDocs: true, fakeDocsResult: () => ({
      agentEdits: [], humanEdits: [{ path: 'context-human/spec.md', operation: 'add', text: 'Pending overview\n' }], dispositions: []
    }) });
    const client = sdkFor(app);
    const project = await createSecretAndProject(app);
    await client.updateProject(project, { allowUnsandboxedHostVerification: true,
      verification: [{ name: 'Upgrade verification', command: 'true' }] });
    const id = await startRunFromIssue(app, project, 1);
    await waitForStep(app, id, 'spec.human_review');
    await approve(app, id);
    await waitForStep(app, id, 'implementation.human_review');
    await approve(app, id);
    await waitForStep(app, id, 'docs.human_review');
    const proposal = await client.getRunDocDiffProposal(id);
    const history = (await client.listRunSteps(id)).steps;
    const oldGate = history.find(step => step.step === 'docs.human_review')!;
    const approval = history.find(step => step.step === 'implementation.human_review')!;
    const preUpgradeVerify = history.find(step => step.step === 'implementation.verify')!;
    if (blockedAt === 'pr.verify') await client.updateProject(project, { allowUnsandboxedHostVerification: false });
    await app.close();

    const database = createSqliteDatabase({ path: resolveFakeStatePaths(stateDir).databasePath });
    try {
      // Model history before the upgrade: no accepted verification receipt or gate reference.
      const { runSteps } = createDrizzleDomainRepositories(database);
      for (const legacyStep of [approval, preUpgradeVerify]) {
        await runSteps.updateCheckpoint({
          tenant: FAKE_TENANT, runId: id, runStepId: legacyStep.id, checkpointResult: null
        });
      }
    } finally { database.close(); }

    const remote = resolveFakeStatePaths(stateDir).fixtureRemote;
    let unavailable = false;
    const original = DrizzleRunRepository.prototype.recordRunStepTransition;
    const spy = vi.spyOn(DrizzleRunRepository.prototype, 'recordRunStepTransition').mockImplementation(async function (this: DrizzleRunRepository, input) {
      const result = await original.call(this, input);
      if (blockedAt === 'pr.integrate' && input.runId === id && input.expectedStep === 'docs.human_review' && input.currentStep === 'pr.integrate') {
        await rename(remote, remote + '.unavailable');
        unavailable = true;
      }
      return result;
    });
    let restarted: Harness;
    try {
      restarted = await startFakeServer({}, stateDir);
      await waitForStep(restarted.app, id, 'failed', 12_000);
    } finally {
      spy.mockRestore();
      if (unavailable) await rename(remote + '.unavailable', remote);
    }
    const after = sdkFor(restarted.app);
    const stopped = (await after.listRunSteps(id)).steps.find(step => step.step === blockedAt);
    expect(stopped?.systemActivity?.[0]).toMatchObject({ outcome: 'blocked',
      reason: blockedAt === 'pr.integrate' ? 'verification_target_unavailable' : 'verification_executor_unavailable' });
    await after.updateProject(project, { allowUnsandboxedHostVerification: true });
    expect((await after.recoverRun(id)).run.currentStep).toBe('pr.integrate');
    await waitForStep(restarted.app, id, 'docs.human_review');
    const reopened = (await after.listRunSteps(id)).steps;
    const gate = reopened.find(step => step.step === 'docs.human_review' && step.endedAt === null);
    expect(gate?.id).not.toBe(oldGate.id);
    const verify = reopened.find(step => step.id === gate?.verificationStepId);
    expect(verify?.systemActivity?.[0]).toMatchObject({ outcome: 'passed' });
    expect(await after.getRunDocDiffProposal(id)).toMatchObject({
      docsReview: { proposalId: proposal.docsReview.proposalId, gateStepId: gate?.id }, diff: proposal.diff, digest: proposal.digest
    });
    expect(reopened.some(step => step.step === 'pr.finalize' || step.step === 'pr.open')).toBe(false);
  }, 45_000);
  it.each(['restore', 'keep'])('parks a drifting host-only empty skip across restart (%s)', async remediation => {
    const { app, stateDir } = await startFakeServer({ enrollDocs: true, fakeDocsResult: () => ({
      agentEdits: [{ path: 'context-agent/new.md', operation: 'add', text: 'Maintainer context\n' }],
      humanEdits: [], dispositions: []
    }) });
    const record = DrizzleRunRepository.prototype.recordRunStepTransition;
    const spy = vi.spyOn(DrizzleRunRepository.prototype, 'recordRunStepTransition').mockImplementation(async function (
      this: DrizzleRunRepository, input
    ) {
      const result = await record.call(this, input);
      if (input.expectedStep === 'docs.update' && input.currentStep === 'docs.human_review') {
        const { git } = await docsWorkspace(stateDir, input.runId);
        await git('commit', '--allow-empty', '-m', 'Drift before host-only skip');
      }
      return result;
    });
    try {
      const id = await startDocsImplementation(app);
      const client = sdkFor(app);
      await vi.waitFor(async () => {
        const history = await client.listRunSteps(id);
        expect(history.steps.flatMap(step => step.systemActivity ?? [])).toContainEqual(expect.objectContaining({ code: 'docs_review_stale_base' }));
      }, { timeout: 10_000 });
      await expect(client.getRunDocDiffProposal(id)).rejects.toMatchObject({ status: 409, response: { error: { code: 'stale_docs_base' } } });
      const gate = (await client.listRunSteps(id)).steps.find(step => step.step === 'docs.human_review')!;
      const checkpoint = gate.checkpointResult as { proposalId: string; basis: { baseline: string } };
      const reference = { proposalId: checkpoint.proposalId, gateStepId: gate.id };
      const { git, root } = await docsWorkspace(stateDir, id);
      const drift = (await git('rev-parse', 'HEAD')).stdout.trim();
      expect(drift).not.toBe(checkpoint.basis.baseline);
      await app.close();
      const restarted = await startFakeServer({}, stateDir);
      const after = sdkFor(restarted.app);
      await expect(after.getRunDocDiffProposal(id)).rejects.toMatchObject({ status: 409, response: { error: { code: 'stale_docs_base' } } });
      expect(await readFile(join(root, 'context-agent/new.md'), 'utf8')).toBe('Maintainer context\n');
      const history = await after.listRunSteps(id);
      expect(history.steps.some(step => step.step === 'pr.finalize' || step.step === 'failed')).toBe(false);
      expect(history.steps.flatMap(step => step.systemActivity ?? []).some(entry => entry.code === 'docs_skipped_empty')).toBe(false);

      if (remediation === 'restore') {
        await git('reset', '--keep', checkpoint.basis.baseline);
        expect((await after.getRunDocDiffProposal(id)).diff).toBe('');
        await new Promise(resolve => setTimeout(resolve, 150));
        expect((await after.getRun(id)).currentStep).toBe('docs.human_review');
        await after.replyToRun(id, { kind: 'approve', docsReview: reference });
        await waitForStep(restarted.app, id, 'pr.human_review');
        expect((await after.listRunSteps(id)).steps.flatMap(entry => entry.systemActivity ?? []))
          .not.toContainEqual(expect.objectContaining({ code: 'docs_skipped_empty' }));
        return;
      }
      const comment = await after.createRunFeedback(id, { target: 'docs', docsReview: reference,
        title: 'Review comments', body: 'Keep this proposal active.' });
      await expect(after.replyToRun(id, { kind: 'request_changes', docsReview: reference })).rejects.toMatchObject({ status: 409, response: { error: { code: 'stale_docs_base' } } });
      expect((await after.listRunFeedback(id)).feedback.find(item => item.id === comment.id)?.status).toBe('open');
      expect((await git('rev-parse', 'HEAD')).stdout.trim()).toBe(drift);

      // Preserve the different clean head by returning through implementation approval.
      spy.mockRestore();
      expect((await after.setRunStep(id, { step: 'implementation.human_review' })).run.currentStep).toBe('implementation.integrate');
      await expect(after.getRunDocDiffProposal(id)).rejects.toMatchObject({ status: 404 });
      await expect(after.replyToRun(id, { kind: 'approve', docsReview: reference })).rejects.toMatchObject({ status: 409, response: { error: { code: 'stale_docs_review' } } });
      expect((await git('rev-parse', 'HEAD')).stdout.trim()).toBe(drift);
    } finally { spy.mockRestore(); }
  }, 35_000);

  it('pauses on a new decline even with no human edits and sends an originator reopen to a fresh producer', async () => {
    const fixture: { feedbackId?: string } = {};
    let reopened = false;
    const { app } = await startFakeServer({ enrollDocs: true, fakeDocsResult: () => ({
      agentEdits: [],
      humanEdits: fixture.feedbackId ? [] : [{ path: 'context-human/spec.md', operation: 'add', text: 'Proposed overview\n' }],
      dispositions: fixture.feedbackId ? [{
        feedbackId: fixture.feedbackId, ...(reopened ? { status: 'fixed', summary: 'Updated the planned wording.' }
          : { status: 'declined', reason: 'The wording does not describe this change.' })
      }] : []
    }) });
    const id = await startDocsImplementation(app);
    const client = sdkFor(app);
    await waitForStep(app, id, 'docs.human_review');
    const first = await client.getRunDocDiffProposal(id);
    await expect(client.replyToRun(id, { kind: 'request_changes', docsReview: first.docsReview })).rejects.toMatchObject({ status: 409 });
    const item = await client.createRunFeedback(id, {
      target: 'docs', docsReview: first.docsReview, title: 'Review overview', body: 'Adjust the wording.'
    });
    fixture.feedbackId = item.id;
    expect(await client.getRunDocDiffProposal(id)).toEqual(first);
    const revised = await client.replyToRun(id, { kind: 'request_changes', docsReview: first.docsReview });
    expect(revised.classification).toEqual({ directive: 'revise', target: 'docs' });
    await waitForStep(app, id, 'docs.human_review');
    const empty = await client.getRunDocDiffProposal(id);
    expect(empty.docsReview).not.toEqual(first.docsReview);
    expect(empty.implementationRevision).toBe(first.implementationRevision);
    expect(empty.files).toEqual([]);
    const declined = (await client.listRunFeedback(id)).feedback.find(entry => entry.id === item.id);
    expect(declined?.status).toBe('wont_fix');
    expect(declined?.thread.at(-1)?.body).toBe('The wording does not describe this change.');
    reopened = true;
    expect((await client.updateRunFeedback(id, item.id, {
      status: 'open', body: 'Still needed.', docsReview: empty.docsReview
    })).status).toBe('open');
    await waitForStep(app, id, 'docs.human_review');
    const current = await client.getRunDocDiffProposal(id);
    expect(current.docsReview).not.toEqual(empty.docsReview);
    expect((await client.listRunFeedback(id)).feedback.find(entry => entry.id === item.id)?.status).toBe('addressed');
    await client.replyToRun(id, { kind: 'approve', docsReview: current.docsReview });
    await waitForStep(app, id, 'pr.human_review');
    expect((await client.listRunFeedback(id)).feedback.find(entry => entry.id === item.id)?.status).toBe('resolved');
  }, 35_000);

  it('settles a human apply interrupted after Git updated without authorizing a second writer', async () => {
    const { app, stateDir } = await startFakeServer({ enrollDocs: true, fakeDocsResult: () => ({
      agentEdits: [], humanEdits: [{ path: 'context-human/spec.md', operation: 'add', text: 'Approved overview\n' }],
      dispositions: []
    }) });
    const id = await startDocsImplementation(app);
    await waitForStep(app, id, 'docs.human_review');
    const client = sdkFor(app);
    const proposal = await client.getRunDocDiffProposal(id);
    const record = DrizzleRunRepository.prototype.recordRunStepTransition;
    const spy = vi.spyOn(DrizzleRunRepository.prototype, 'recordRunStepTransition').mockImplementation(async function (
      this: DrizzleRunRepository, input
    ) {
      if (input.expectedStep === 'docs.human_review' && input.currentStep === 'pr.integrate') throw new Error('Test interruption.');
      return record.call(this, input);
    });
    try {
      await expect(client.replyToRun(id, { kind: 'approve', docsReview: proposal.docsReview })).rejects.toMatchObject({ status: 500 });
      const { git } = await docsWorkspace(stateDir, id);
      const applied = (await git('rev-parse', 'HEAD')).stdout.trim();
      expect(applied).not.toBe(proposal.reviewBaseRevision);
      await expect(client.getRunDocDiffProposal(id)).rejects.toMatchObject({ status: 409, response: { error: { code: 'docs_apply_pending' } } });
      await expect(client.cancelRun(id)).rejects.toMatchObject({ status: 409, response: { error: { code: 'docs_apply_pending' } } });
      await expect(client.replyToRun(id, { kind: 'approve', docsReview: proposal.docsReview })).rejects.toMatchObject({ status: 409, response: { error: { code: 'docs_apply_pending' } } });
      spy.mockRestore();
      await app.close();
      const restarted = await startFakeServer({}, stateDir);
      await waitForStep(restarted.app, id, 'pr.human_review');
      const after = sdkFor(restarted.app);
      expect((await git('log', '--format=%s')).stdout.match(/docs: Apply approved documentation/gu)).toHaveLength(1);
      expect((await after.listRunSteps(id)).steps.filter(step => step.step === 'pr.finalize')).toHaveLength(1);
      await expect(after.getRunDocDiffProposal(id)).rejects.toMatchObject({ status: 404 });
    } finally { spy.mockRestore(); }
  }, 35_000);
});
