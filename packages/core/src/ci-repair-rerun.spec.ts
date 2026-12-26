import { describe, expect, it } from 'vitest';
import { CI_JOB_EXCERPT_BYTES } from './ci-job-diagnostics.js';
import { repairEvidenceSchema } from './repair-lane.js';
import { ciRerunActivity, latestCiReruns, ciRerunDeadline, ciRerunRepairCause, resolveCiRerun, type CiRerunRecord } from './ci-repair-rerun.js';
import { withoutCiSettleMetadata } from './ci-repair-settle.js';
import type { JsonValue, RunStep } from '@autocatalyst/api-contract';
import type { CiRerunInspection } from './code-host.js';

const original = { id: 'old', kind: 'check_run', name: 'Summary', conclusion: 'failure' } as const;
const head = 'a'.repeat(40);
const now = '2026-12-24T00:00:00.000Z';
const settleDeadline = '2026-12-24T00:30:00.000Z';
const deadline = '2026-12-24T01:00:00.000Z';
const before = '2026-12-24T00:59:59.999Z';
const record: CiRerunRecord = {
  pullRequestId: 'pr', headSha: head, originId: 'gate', binding: 'selection', generation: 1, timestamp: now,
  settleDeadline, deadline, state: 'waiting_for_start', firstFailures: [original],
  execution: { id: '41', attempt: 1 }, request: 'request_started'
};
const inspect = (successor: NonNullable<CiRerunRecord['correspondence']>[number]['successor'],
  attempt = 2, completed = false): CiRerunInspection => ({
  status: 'verified', execution: { id: '41', attempt }, baseline: 1, completed,
  checks: [{ original, successor, ...(['success', 'failure', 'pending'].includes(successor) ? { successorId: 'latest' } : {}) }]
});

describe('one rerun window', () => {
  it('caps a late request at the original settle deadline and prefers verified success on expiry', () => {
    expect(ciRerunDeadline('2026-12-24T00:59:00.000Z', settleDeadline)).toBe(deadline);
    expect(resolveCiRerun(record, inspect('success'), false, false, deadline)).toMatchObject({ state: 'passed', successor: 2 });
    expect(resolveCiRerun(record, inspect('unrefreshed'), false, true, before)).toMatchObject({ state: 'running' });
    expect(resolveCiRerun(record, inspect('unrefreshed'), false, true, deadline)).toMatchObject({ state: 'timed_out', reason: 'not_finished' });
  });

  it('does not treat a partial read as success or a timeout exception', () => {
    expect(resolveCiRerun(record, { status: 'unavailable' }, false, false, before)).toBe(record);
    expect(resolveCiRerun(record, { status: 'unavailable' }, false, false, deadline)).toMatchObject({
      state: 'timed_out', reason: 'verification_unavailable', fallback: []
    });
    expect(resolveCiRerun(record, inspect('other', 2, true), false, false, deadline)).toMatchObject({
      state: 'not_cleared', fallback: []
    });
  });

  it('uses only linked, pending or not-yet-reported successors as timeout proof', () => {
    expect(resolveCiRerun(record, inspect('not_reported'), true, false, deadline)).toMatchObject({
      state: 'timed_out', reason: 'not_finished', fallback: [{ original, successor: 'not_reported' }]
    });
    expect(resolveCiRerun(record, inspect('pending'), true, false, deadline)).toMatchObject({
      state: 'timed_out', reason: 'not_finished', fallback: [{ original, successor: 'pending' }]
    });
    expect(resolveCiRerun(record, inspect('unrefreshed', 1), false, true, deadline)).toMatchObject({
      state: 'timed_out', reason: 'not_started', fallback: []
    });
  });

  it('adopts advanced attempts despite a refusal without changing the deadline', () => {
    const refused = { ...record, request: 'refused' as const, refusal: 'rate_limited' as const };
    expect(resolveCiRerun(refused, inspect('pending'), true, false, before)).toMatchObject({ state: 'running', deadline, successor: 2 });
    expect(resolveCiRerun(refused, inspect('unrefreshed', 1), false, true, before)).toMatchObject({ state: 'bypassed', reason: 'rate_limited' });
  });

  it.each([
    ['bypassed', { state: 'bypassed', reason: 'ineligible_check' }],
    ['refused', { state: 'bypassed', request: 'refused', refusal: 'access_denied', reason: 'access_denied' }],
    ['not started', { state: 'timed_out', reason: 'not_started' }]
  ] as const)('keeps four full current excerpts when the rerun was %s', (_label, resolution) => {
    const current = Array.from({ length: 4 }, (_, i) => ({ ...original, id: 'check-' + i }));
    const diagnostics = current.map((check, i) => ({
      status: 'available', checkId: check.id, runAttempt: 1, jobId: String(i + 1), workflowRunId: '41',
      text: ('failure ' + i).padEnd(CI_JOB_EXCERPT_BYTES, '!'), source: 'failure_block', truncated: false
    } as const));
    const correspondence = current.map(check => ({ original: check, successor: 'unrefreshed' as const }));
    const cause = ciRerunRepairCause(current, diagnostics, {
      ...record, ...resolution, firstFailures: current, diagnostics, correspondence
    });
    expect(cause.diagnostics).toEqual(ciRerunRepairCause(current, diagnostics, undefined).diagnostics);
    expect(cause.rerun?.originals).toEqual(correspondence);
    expect(cause.rerun?.outcome).toBe(resolution.state);
  });

  it('keeps the original excerpt for a failure retained on timeout', () => {
    const diagnostic = {
      status: 'available', checkId: original.id, runAttempt: 1, jobId: '12', workflowRunId: '41',
      text: 'original failure', source: 'failure_block', truncated: false
    } as const;
    const resolved = resolveCiRerun({ ...record, diagnostics: [diagnostic] }, inspect('pending'), true, false, deadline);
    expect(ciRerunRepairCause([], undefined, resolved)).toMatchObject({
      checks: [original], diagnostics: [], rerun: {
        timeout: { reason: 'not_finished' }, originals: [{ original, successor: 'pending', diagnostic }]
      }
    });
  });

  it('pairs twenty original checks with their current results within the shared bytes and strips private checkpoint data', () => {
    const originals = Array.from({ length: 20 }, (_, i) => ({ ...original, id: 'old-' + i }));
    const current = originals.map((item, i) => ({ ...item, id: 'new-' + i }));
    const diagnostic = (checkId: string, runAttempt: number) => ({
      status: 'available', checkId, runAttempt, jobId: '12', workflowRunId: '41',
      text: 'é'.repeat(1024), source: 'failure_block', truncated: false
    } as const);
    const previous: CiRerunRecord = {
      ...record, state: 'failed_again', firstFailures: originals, diagnostics: originals.slice(0, 4).map(item => diagnostic(item.id, 1)),
      correspondence: originals.map((old, index) => ({ original: old, successor: 'failure', successorId: current[index]!.id }))
    };
    const cause = ciRerunRepairCause(current, current.slice(0, 4).map(item => diagnostic(item.id, 2)), previous);
    expect(repairEvidenceSchema.parse({ cause, pr: { id: 'pr', headSha: head, base: 'main', branch: 'run', repository: 'org/repo' } }).cause)
      .toMatchObject({ checks: current, rerun: { omittedOriginals: 0, originals: originals.map(old => expect.objectContaining({ original: old })) } });
    expect(cause.diagnostics?.filter(item => item.status === 'available')).toHaveLength(2);
    expect(cause.rerun?.originals.filter(item => item.diagnostic?.status === 'available')).toHaveLength(2);
    expect(withoutCiSettleMetadata({ keep: true, ciRepairReruns: [{ excerpt: 'private' }] })).toEqual({ keep: true });
    expect(JSON.stringify(ciRerunActivity(previous))).not.toMatch(/workflowRunId|jobId|execution|binding/);
  });
});

it('reads a closed recovery-owned claim in the same PR/head journal and rejects mismatched records', () => {
  const bound = { id: 'pr', headSha: head, branch: 'run', base: 'main', repository: 'org/repo' };
  const ci = { kind: 'ci', stepId: 'gate', candidateSha: head, targetSha: head, selection: 'selection' };
  const accepted = { ...record, originId: 'pending', generation: 3 };
  const step = (id: string, name: string, checkpointResult: JsonValue): RunStep => ({
    id, step: name, checkpointResult, runId: 'run-1', phase: 'pr', role: 'none',
    startedAt: now, endedAt: now, durationMs: 0, occurrence: { index: 1, attempt: 1 }
  });
  const pending = step('pending', 'implementation.awaiting_input', {
    repairRecovery: { version: 1, runId: 'run-1', phase: 'ci_check_pending', reason: 'repair_no_change',
      originStepId: 'verify', candidateSha: head, targetSha: head, declarationDigest: 'digest', workspaceBinding: 'workspace',
      repository: 'org/repo', branch: 'run', base: 'main', placement: 'pr_finalization', returnStep: 'pr.finalize',
      pr: bound, ci, basis: ci, consumed: { stepId: 'decision', kind: 'verify_current_branch', sourceSha: head, targetSha: head },
      pending: { key: 'pr:' + head, generation: 3, rerunSpent: true, deadlineAt: deadline }
    },
    ciRepairReruns: [accepted, { ...accepted, originId: 'foreign', generation: 4 }]
  });
  const earlier = step('gate', 'pr.human_review', { ciRepairReruns: [record] });
  expect(latestCiReruns([pending, earlier]).get('pr:' + head)).toEqual(accepted);
});
