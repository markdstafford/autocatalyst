import { describe, expect, it, vi } from 'vitest';
import { normalizeFailureReasonForPublicSurface } from '@autocatalyst/execution';
import type { ProjectVerification, Run, RunStep, VerificationActivity } from '@autocatalyst/api-contract';
import {
  buildPauseDiagnostics, linkedBuildPause, readBuildPausePin, verifyBuildPause, type BuildPauseJournal
} from './build-pause-verification.js';
import { pinDeclaration, unstartedPhases, verificationSatisfied } from './run-verification.js';

const sha = 'a'.repeat(40);
const stamp = '2026-12-12T20:00:00.000Z';
const binding = 'a'.repeat(64);
const declaration = [{ name: 'Unit tests', command: 'pnpm test', timeoutSeconds: 60 }] satisfies ProjectVerification;
const base: VerificationActivity = {
  kind: 'project_verification', key: 'producer', placement: 'build_pause', timestamp: stamp,
  outcome: 'running', candidateSha: sha
};
const run = { id: 'run', tenant: 'tenant' } as Run;
function step(id: string, step: string, index: number, checkpointResult: RunStep['checkpointResult']): RunStep {
  return { id, runId: run.id, step, role: 'none', phase: 'implementation', startedAt: stamp, endedAt: stamp,
    durationMs: 0, occurrence: { index, attempt: 1 }, checkpointResult };
}

describe('build pause verification custody', () => {
  it('treats a prior pinned absence as authoritative and rejects a corrupt earliest pin', () => {
    const build = step('build', 'implementation.build', 2, null);
    const prior = step('integration', 'implementation.integrate_before_build', 0, { kind: 'verification_slot', pin: pinDeclaration(null) });
    const later = step('later', 'implementation.integrate_before_build', 1, { kind: 'verification_slot', pin: pinDeclaration(declaration) });
    expect(readBuildPausePin([later, build, prior], build)).toEqual(pinDeclaration(null));
    expect(readBuildPausePin([{ ...prior, checkpointResult: { kind: 'verification_slot', pin: {
      ...pinDeclaration(null), digest: 'f'.repeat(64)
    } } }, later], build)).toBeUndefined();
  });

  it('uses only the explicit same-run, same-tenant ordered journal and labels older evidence historical', () => {
    const journal: BuildPauseJournal = { phase: 'settled', tenant: run.tenant, runId: run.id,
      binding, question: 'What next?', activity: { ...base, outcome: 'failed', testedSha: sha,
        phases: [{ phase: 'check', commandIndex: 0, name: 'Unit tests', status: 'failed', tail: 'test failed\nTOKEN=private' }] } };
    const producer = step(base.key, 'implementation.build', 1, { buildPauseVerification: journal });
    const pause = step('pause', 'implementation.awaiting_input', 2, { pause: { kind: 'convergence_escalation',
      producingStep: 'implementation.build', question: 'What next?', humanGuidance: 'Retry', buildPauseVerificationStepId: producer.id } });
    const build = step('build', 'implementation.build', 3, { resumedFromAwaitingInputStepId: pause.id });
    expect(linkedBuildPause(run, build, [pause, producer])).toEqual(journal);
    expect(linkedBuildPause({ ...run, tenant: 'elsewhere' }, build, [pause, producer])).toBeUndefined();
    expect(linkedBuildPause(run, build, [pause, { ...producer, runId: 'elsewhere' }])).toBeUndefined();
    expect(linkedBuildPause(run, { ...build, occurrence: { index: 4, attempt: 1 } }, [pause, producer])).toBeUndefined();
    expect(linkedBuildPause(run, build, [pause])).toBeUndefined();
    const prompt = buildPauseDiagnostics(journal, binding, 'b'.repeat(40));
    expect(prompt).toContain('Historical evidence');
    expect(prompt).toContain('test failed');
    expect(prompt).toContain('[redacted]');
    expect(prompt).not.toContain('TOKEN=private');
    expect(buildPauseDiagnostics(journal, 'other binding', sha)).not.toContain('test failed');
  });

  it('keeps an advisory pass separate from acceptance and never reuses it for another pause', async () => {
    const report = vi.fn(async () => undefined);
    const execute = vi.fn(async () => ({ outcome: 'passed' as const, phases: unstartedPhases(declaration)
      .map(phase => ({ ...phase, status: 'passed' as const, exitCode: 0 })) }));
    const input = { pin: pinDeclaration(declaration), executor: { platform: 'linux', execute, readLog: async () => null },
      signal: new AbortController().signal, interrupted: false,
      inspect: async () => ({ repoRoot: '/owned/repo' }), authorize: async () => true, report };
    const first = await verifyBuildPause({ ...input, activity: { ...base } });
    const second = await verifyBuildPause({ ...input, activity: { ...base, key: 'another-build' } });
    expect(first).toMatchObject({ outcome: 'passed', testedSha: sha });
    expect(verificationSatisfied(first)).toBe(false);
    expect(second).toMatchObject({ outcome: 'passed', testedSha: sha, key: 'another-build' });
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it.each([false, true])('preserves an advisory native cleanup failure (hold: %s)', async hold => {
    const execute = async () => ({ outcome: 'blocked' as const, reason: 'verification_cleanup_failed', hold,
      phases: unstartedPhases(declaration).map(phase => ({ ...phase, status: 'passed' as const, exitCode: 0 })) });
    const outcome = await verifyBuildPause({
      activity: { ...base }, interrupted: false, pin: pinDeclaration(declaration),
      executor: { platform: 'linux', execute, readLog: async () => null },
      signal: new AbortController().signal, inspect: async () => ({ repoRoot: '/owned/repo' }),
      authorize: async () => true, report: async () => undefined
    });
    expect(outcome).toMatchObject({ outcome: 'blocked', reason: 'verification_cleanup_failed', testedSha: sha,
      phases: [{ status: 'passed' }] });
    expect(outcome.cleanup).toBe(hold ? 'inspection_required' : undefined);
    expect(verificationSatisfied(outcome)).toBe(false);
  });

  it('keeps rerun setup exhaustion distinct from a failed check', async () => {
    const entries = [{ ...declaration[0]!, setup: { command: 'pnpm install', timeoutSeconds: 60 } }];
    const reason = 'verification_rerun_setup_failed';
    const outcome = await verifyBuildPause({
      activity: { ...base }, interrupted: false, pin: pinDeclaration(entries),
      executor: { platform: 'linux', readLog: async () => null, execute: async () => ({
        outcome: 'blocked', reason,
        phases: [
          ...unstartedPhases(entries).map(phase => ({ ...phase, status: phase.phase === 'check' ? 'failed' as const : 'passed' as const })),
          ...unstartedPhases(entries).map(phase => ({ ...phase, attempt: 2, status: phase.phase === 'setup' ? 'failed' as const : 'not_run' as const }))
        ]
      }) },
      signal: new AbortController().signal, inspect: async () => ({ repoRoot: '/owned/repo' }),
      authorize: async () => true, report: async () => undefined
    });
    expect(normalizeFailureReasonForPublicSurface(reason)).toBe(reason);
    expect(outcome).toMatchObject({ outcome: 'blocked', reason });
    expect(verificationSatisfied(outcome)).toBe(false);
    const prompt = buildPauseDiagnostics({ phase: 'settled', tenant: run.tenant, runId: run.id,
      binding, question: 'What next?', activity: outcome }, binding, sha);
    expect(prompt).toContain(reason);
    expect(prompt).toContain('"phase":"check","attempt":2,"status":"not_run"');
  });

  it.each(['guest_platform_not_explicit', 'guest_platform_incompatible'] as const)(
    'keeps an enrolled platform block advisory (%s)', async code => {
      const execute = vi.fn();
      const entries: ProjectVerification = [{ ...declaration[0]!, platform: 'linux', name: 'Linux' },
        { ...declaration[0]!, name: 'Mac-only check', ...(code === 'guest_platform_incompatible' ? { platform: 'darwin' } : {}) }];
      const outcome = await verifyBuildPause({
        pin: pinDeclaration(entries), activity: { ...base }, interrupted: false,
        executor: { platform: 'linux', execute, readLog: async () => null, admit: async input => {
          expect(input.declaration).toEqual(entries);
          return { kind: 'blocked', reason: 'verification_platform_mismatch',
            noLaunch: { code, commandIndex: 1, name: 'Mac-only check' } };
        } },
        signal: new AbortController().signal, inspect: async () => ({ repoRoot: '/owned/repo', projectId: 'project' }),
        authorize: async () => true, allowHostExecution: async () => false, report: async () => undefined
      });
      expect(outcome).toMatchObject({ outcome: 'blocked', reason: 'verification_platform_mismatch', noLaunch: { code },
        phases: unstartedPhases(entries) });
      expect(verificationSatisfied(outcome)).toBe(false);
      expect(execute).not.toHaveBeenCalled();
    });

  it('distinguishes an absent declaration from an unavailable executor and never replays an interrupted check', async () => {
    const report = vi.fn(async () => undefined);
    const input = { activity: { ...base }, signal: new AbortController().signal, interrupted: false,
      inspect: async () => ({ repoRoot: '/owned/repo' }), authorize: async () => true, report };
    expect(await verifyBuildPause({ ...input, pin: pinDeclaration(declaration) })).toMatchObject({
      outcome: 'blocked', reason: 'verification_executor_unavailable'
    });
    expect(await verifyBuildPause({ ...input, pin: pinDeclaration(null) })).toMatchObject({
      outcome: 'skipped', reason: 'verification_not_declared'
    });
    expect(await verifyBuildPause({ ...input, interrupted: true, pin: pinDeclaration(declaration),
      inspect: async () => ({ hold: true, reason: 'verification_workspace_held' }) })).toMatchObject({
      outcome: 'blocked', reason: 'verification_interrupted', cleanup: 'inspection_required'
    });
    expect(report).not.toHaveBeenCalled();
  });
});

