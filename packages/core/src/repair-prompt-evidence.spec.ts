import { describe, expect, it, vi } from 'vitest';
import type { Artifact, JsonValue, Run, RunStep } from '@autocatalyst/api-contract';
import { loadRepairPromptEvidence } from './repair-prompt-evidence.js';
import { pinDeclaration, type VerificationRepairHandoff } from './run-verification.js';

const now = '2026-12-12T12:00:00Z';
const run = { id: 'run-1', tenant: 'tenant-1' } as Run;
const step = (id: string, name: string, index: number, checkpointResult: JsonValue | null = null) => ({
  id, runId: run.id, step: name, occurrence: { index }, endedAt: now, checkpointResult
}) as RunStep;
const edit = step('edit', 'repair', 6);
const baseline = 'a'.repeat(40);
const workspace = { workspaceRepoRoot: '/fixture/repo', repository: 'test/repo', branch: 'repair',
  base: 'main', remote: '/fixture/remote', token: '' };
const pin = pinDeclaration([{ name: 'Tests', command: 'false', timeoutSeconds: 10, setup: { command: 'prepare', timeoutSeconds: 10 } }]);

function failed(id: string, phase: 'setup' | 'check', logKey: string, index: number, candidateSha = baseline) {
  const failedPhase = { name: 'Tests', phase, commandIndex: 0, status: 'failed' as const, logKey, exitCode: 1, tail: 'fallback' };
  const binding = { repository: workspace.repository, base: workspace.base, branch: workspace.branch,
    placement: 'after_build' as const, sourceSha: baseline, targetSha: 'b'.repeat(40), candidateSha };
  const handoff: VerificationRepairHandoff = { ...binding, runId: run.id, occurrenceId: id,
    trigger: 'verification_failed', returnSlot: 'implementation.integrate', failedPhase };
  return { handoff, step: step(id, 'implementation.verify', index, {
    kind: 'verification_slot', activity: { ...binding, kind: 'project_verification', key: id, timestamp: now, outcome: 'failed',
      testedSha: candidateSha, phases: [failedPhase], declarationDigest: pin.digest },
    repairHandoff: handoff, pin
  } as JsonValue) };
}
const first = failed('verify-first', 'setup', '269cf0ea-fd43-4245-941e-dcc5956fe34c', 3);
const last = failed('verify-last', 'check', '94e6fcd5-d98c-4288-ad95-edcef3b69f01', 5, 'c'.repeat(40));

describe('repair prompt evidence custody', () => {
  it('loads different phases of same-name checks only through exact closed receipts and deduplicates the same failure', async () => {
    const readLog = vi.fn(async (key: string) => key === first.handoff.failedPhase.logKey ? Buffer.from('setup output') : null);
    const input = { run, step: edit, history: [first.step, last.step, edit], legacyRepairs: [], workspace, baseline, readLog,
      original: first.handoff, latest: last.handoff };
    const result = await loadRepairPromptEvidence(input);
    expect(result.localLogs).toEqual([
      expect.objectContaining({ source: 'original', occurrenceId: first.step.id, phase: expect.objectContaining({ phase: 'setup' }),
        command: 'prepare', output: 'setup output' }),
      expect.objectContaining({ source: 'latest', occurrenceId: last.step.id, phase: expect.objectContaining({ phase: 'check' }),
        command: 'false', tail: 'fallback' })
    ]);
    readLog.mockClear();
    const dedup = await loadRepairPromptEvidence({ ...input, latest: first.handoff });
    expect(dedup.localLogs[0]?.source).toBe('original and latest');
    expect(readLog).toHaveBeenCalledExactlyOnceWith(first.handoff.failedPhase.logKey);
  });

  it('includes both attempts of the terminal command and ignores an earlier recovered command', async () => {
    const key = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
    const declaration = pinDeclaration([
      { name: 'Earlier', command: 'earlier', timeoutSeconds: 10 },
      { name: 'Tests', command: 'test', timeoutSeconds: 10 }
    ]);
    const earlier = { commandIndex: 0, name: 'Earlier', phase: 'check' as const, status: 'failed' as const, logKey: key(1) };
    const initial = { commandIndex: 1, name: 'Tests', phase: 'check' as const, status: 'failed' as const, exitCode: 2, logKey: key(3) };
    const primary = { ...initial, attempt: 2, exitCode: 3, logKey: key(4) };
    const firstStep = first.step.checkpointResult as { activity: object };
    const handoff: VerificationRepairHandoff = { ...first.handoff, failedPhase: primary, initialFailedCheck: initial };
    const source = { ...first.step, checkpointResult: {
      kind: 'verification_slot', activity: { ...firstStep.activity, declarationDigest: declaration.digest,
        phases: [earlier, { ...earlier, attempt: 2, status: 'passed', logKey: key(2) }, initial, primary] },
      pin: declaration, repairHandoff: handoff
    } };
    const readLog = vi.fn(async (id: string) => Buffer.from(id));
    const result = await loadRepairPromptEvidence({ run, step: edit, history: [source, edit], legacyRepairs: [],
      workspace, baseline, original: handoff, latest: handoff, readLog });
    expect(result.localLogs.map(log => [log.phase.commandIndex, log.phase.attempt ?? 1, log.phase.exitCode]))
      .toEqual([[1, 1, 2], [1, 2, 3]]);
    expect(readLog.mock.calls).toEqual([[key(3)], [key(4)]]);
  });

  it('rejects forged run, candidate, phase and scratch-key references', async () => {
    const readLog = vi.fn();
    for (const original of [
      { ...first.handoff, runId: 'foreign-run' }, { ...first.handoff, candidateSha: 'd'.repeat(40) },
      { ...first.handoff, failedPhase: { ...first.handoff.failedPhase, phase: 'check' as const } },
      { ...first.handoff, failedPhase: { ...first.handoff.failedPhase, logKey: last.handoff.failedPhase.logKey } }
    ]) {
      expect(await loadRepairPromptEvidence({
        run, step: edit, history: [first.step, last.step], legacyRepairs: [], workspace, baseline, readLog, original
      })).toEqual({ localLogs: [], localLogRejected: true });
    }
    expect(readLog).not.toHaveBeenCalled();
  });

  it('reads the committed approved spec and the successful normal build, never a draft or superseded build', async () => {
    const round = { round: 1, implementerCommitSha: baseline, changedFileCount: 0, changedFilePaths: [], findings: [],
      dispositions: [], outcome: 'converged', altitude: 'build' };
    const summary = (cumulativeSummary: string) => ({ kind: 'cumulative_implementation_summary', cumulativeSummary,
      changedFiles: [], validationSummary: [], followUps: [], nonGoals: [], sourceRoundCount: 1, completedAt: now });
    const older = step('superseded', 'implementation.build', 0,
      { rounds: [round], outcome: 'converged', cumulativeSummary: summary('old build') });
    const planned = step('plan', 'implementation.plan', 1);
    const build = step('normal', 'implementation.build', 2,
      { rounds: [round], outcome: 'converged', cumulativeSummary: summary('normal build summary') });
    const failedBuild = step('failed', 'implementation.build', 4,
      { rounds: [round], outcome: 'max_rounds', cumulativeSummary: summary('failed build') });
    const markdown = [
      '---', 'created: 2026-12-12', 'last_updated: 2026-12-12', 'status: approved', 'issue: 246', 'specced_by: autocatalyst',
      '---', '# Approved spec', '## Acceptance criteria', '- Explicit criterion', '## Task list', '- [ ] **Story**',
      '  - [ ] **Task**', '    - **Description**: never pass this through',
      '    - **Acceptance criteria**:', '      - [ ] Nested criterion', '    - **Dependencies**: none'
    ].join('\n');
    const readSpec = vi.fn(async () => markdown);
    const artifact = { runId: run.id, tenant: run.tenant, location: 'specs/approved.md', canonicalRecord: 'file',
      cachedStatus: 'approved' } as Artifact;
    const input = { run, step: edit, history: [older, planned, build, failedBuild], legacyRepairs: [], workspace, baseline,
      artifact, readSpec };
    const result = await loadRepairPromptEvidence(input);
    expect(readSpec).toHaveBeenCalledExactlyOnceWith(artifact.location, baseline);
    expect(result.buildSummary).toBe('normal build summary');
    expect(result.spec?.criteria).toContain('Explicit criterion');
    expect(result.spec?.criteria).toContain('Nested criterion');
    expect(result.spec?.criteria).not.toContain('never pass this through');
    expect((await loadRepairPromptEvidence({ ...input, readSpec: async () => markdown.replace('status: approved', 'status: draft') }))
      .spec).toEqual({ path: artifact.location, sha: baseline });
    expect((await loadRepairPromptEvidence({ ...input, artifact: { ...artifact, tenant: 'other' } })).spec).toBeUndefined();
  });
});
