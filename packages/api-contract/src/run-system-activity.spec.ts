import { expect, it } from 'vitest';
import { runSystemActivitySchema } from './run-system-activity.js';

const headSha = 'a'.repeat(40);
const timestamp = '2026-12-24T00:00:00.000Z';
const deadlineAt = '2026-12-24T00:30:00.000Z';
const first = { kind: 'check_run', id: 'check', name: 'Tests', conclusion: 'failure',
  output: { status: 'unavailable', reason: 'no_verified_match' } };
const base = { kind: 'repair_ci_rerun', key: 'ci-rerun:pr:' + headSha, headSha, timestamp, firstFailures: [first] };

it('requires state-specific CI rerun reason and deadline and rejects private fields', () => {
  for (const value of [
    { ...base, state: 'running' },
    { ...base, state: 'timed_out', reason: 'not_finished' },
    { ...base, state: 'timed_out', deadlineAt, reason: 'access_denied' },
    { ...base, state: 'passed', reason: 'access_denied' },
    { ...base, state: 'bypassed' },
    { ...base, state: 'superseded', reason: 'resource_unavailable' },
    { ...base, state: 'passed', execution: 'private' }
  ]) expect(runSystemActivitySchema.safeParse(value).success).toBe(false);
  for (const value of [
    { ...base, state: 'running', deadlineAt, source: 'host_observed' },
    { ...base, state: 'passed', source: 'service_confirmed' },
    { ...base, state: 'timed_out', deadlineAt, reason: 'verification_unavailable' },
    { ...base, state: 'bypassed', reason: 'rate_limited' },
    { ...base, state: 'superseded', reason: 'binding_changed' }
  ]) expect(runSystemActivitySchema.parse(value)).toEqual(value);
});

it('checks both the per-excerpt and entry UTF-8 budgets', () => {
  const available = (s: string, id = 'check') => ({ ...first, id, output: { status: 'available', text: s, truncated: false } });
  const status = { ...base, state: 'passed' };
  expect(runSystemActivitySchema.safeParse({ ...status, firstFailures: [available('é'.repeat(1025))] }).success).toBe(false);
  const excerpts = Array.from({ length: 5 }, (_, i) => available('é'.repeat(1024), String(i)));
  expect(runSystemActivitySchema.safeParse({ ...status, firstFailures: excerpts }).success).toBe(false);
  expect(runSystemActivitySchema.safeParse({ ...status, firstFailures: excerpts.slice(0, 4) }).success).toBe(true);
});

it('does not combine timeout markers or add markers to exhausted decisions', () => {
  const value = { kind: 'repair_trigger', key: 'trigger', cause: 'ci_failure', code: 'repair_queued', timestamp, headSha,
    ciRerunTimeout: { deadlineAt, reason: 'not_finished' } };
  expect(runSystemActivitySchema.parse(value)).toEqual(value);
  expect(runSystemActivitySchema.safeParse({ ...value, code: 'repair_budget_exhausted' }).success).toBe(false);
  expect(runSystemActivitySchema.safeParse({
    ...value, ciSettleTimeout: { deadlineAt, checksStillPending: true }
  }).success).toBe(false);
});
