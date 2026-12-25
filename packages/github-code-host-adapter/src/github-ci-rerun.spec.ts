import { describe, expect, it, vi } from 'vitest';
import { GhExecError } from '@autocatalyst/github-issue-tracker-adapter';
import { githubCiRerun } from './github-ci-rerun.js';
import type { ActionsRollupCheck } from './github-required-checks.js';

const repo = 'org/project';
const head = 'a'.repeat(40);
const fast: ActionsRollupCheck = {
  id: 'original', name: 'test', kind: 'check_run', required: true, key: 'app/workflow/job', time: 1,
  value: 'FAILURE', lookup: { checkRunId: '81', workflowRunId: '40' }
};
const first = { id: fast.id, name: fast.name, kind: 'check_run', conclusion: 'failure' } as const;
const next = { ...fast, id: 'replacement', value: 'SUCCESS', lookup: { checkRunId: '82', workflowRunId: '40' } };
function setup(selected = [fast], history = selected, replacementAttempt = 2) {
  let attempt = 1;
  let status = 'completed';
  let refused: GhExecError | undefined;
  const stillOpen = vi.fn(async () => true);
  const read = vi.fn(async (args: readonly string[], _deadline: number, post?: true) => {
    if (post) {
      if (refused) throw refused;
      return { stdout: 'HTTP/2.0 201 Created', truncated: false };
    }
    if (args[1]?.includes('/jobs?')) {
      const n = args[1].includes('/attempts/1/') ? 1 : 2;
      const carriedPass = { id: 50, run_id: 40, run_attempt: 1, head_sha: head, name: 'lint',
        check_run_url: 'https://api.github.com/repos/org/project/check-runs/80', status: 'completed', conclusion: 'success' };
      const jobs = n === 2 && status !== 'completed' ? [carriedPass] : [carriedPass, {
        id: 50 + n, run_id: 40, run_attempt: n === 1 ? 1 : replacementAttempt, head_sha: head, name: 'test',
        check_run_url: 'https://api.github.com/repos/org/project/check-runs/' + (80 + n),
        status: 'completed', conclusion: n === 1 ? 'failure' : 'success'
      }];
      return { stdout: JSON.stringify({ total_count: jobs.length, jobs }), truncated: false };
    }
    return { stdout: JSON.stringify({ id: 40, head_sha: head, run_attempt: attempt, status, repository: { full_name: repo } }), truncated: false };
  });
  return { capability: githubCiRerun({ repo, head, selected, history, read, stillOpen, collect: async () => [] }),
    read, stillOpen, advance: (state = 'completed') => { attempt++; status = state; },
    refuse: (error: GhExecError) => { refused = error; } };
}
const inspectArgs = () => ({ deadlineMs: Date.now() + 10_000, firstFailures: [first] });
const requestArgs = () => ({ deadlineMs: Date.now() + 10_000, execution: { id: '40', attempt: 1 }, stillAuthorized: async () => true });

describe('GitHub failed-jobs rerun', () => {
  it('rechecks the open PR and expected attempt before the only POST', async () => {
    const host = setup();
    expect(await host.capability.inspect(inspectArgs())).toMatchObject({ status: 'verified', completed: true });
    expect(await host.capability.request(requestArgs())).toEqual({ status: 'accepted' });
    expect(await host.capability.request(requestArgs())).toEqual({ status: 'stale' });
    expect(host.stillOpen).toHaveBeenCalledTimes(1);
    expect(host.read.mock.calls.filter(call => call[2])).toEqual([[[
      'api', '/repos/org/project/actions/runs/40/rerun-failed-jobs', '--hostname', 'github.com', '--method', 'POST', '--include'
    ], expect.any(Number), true]]);
  });

  it('never posts for a workflow that advanced between inspection and the write', async () => {
    const host = setup();
    await host.capability.inspect(inspectArgs());
    host.advance();
    expect(await host.capability.request(requestArgs())).toEqual({ status: 'stale', advanced: { id: '40', attempt: 2 } });
    expect(host.read.mock.calls.some(call => call[2])).toBe(false);
  });

  it('classifies every failure before the first 20 evidence records', async () => {
    const failures = Array.from({ length: 20 }, (_, i) => ({ ...fast, id: String(i) }));
    const other = { ...fast, id: 'outside-cap', lookup: { checkRunId: '99', workflowRunId: '41' } };
    const host = setup([...failures, other]);
    expect(await host.capability.inspect(inspectArgs())).toEqual({ status: 'unsupported', reason: 'multiple_workflows' });
    expect(host.read).not.toHaveBeenCalled();
  });

  it('correlates a refreshed success and does not mistake a changed ID for a pass', async () => {
    const host = setup([next], [fast, next]);
    host.advance();
    expect(await host.capability.inspect(inspectArgs())).toMatchObject({ status: 'verified', execution: { attempt: 2 },
      checks: [{ original: first, successor: 'success', successorId: 'replacement' }] });
    const unverified = { ...next, lookup: { ...next.lookup, checkRunId: '83' } };
    const other = setup([unverified], [fast, unverified]);
    other.advance();
    expect(await other.capability.inspect(inspectArgs())).toMatchObject({ status: 'verified', checks: [{ successor: 'other' }] });
  });

  it('does not let an older-attempt row prove a successor result', async () => {
    const host = setup([next], [fast, next], 1);
    host.advance();
    expect(await host.capability.inspect(inspectArgs())).toMatchObject({ status: 'verified', checks: [{ successor: 'other' }] });
  });

  it('proves a missing result only with the saved binding and a complete incomplete-attempt listing', async () => {
    const host = setup([], []);
    host.advance('in_progress');
    expect(await host.capability.inspect({ ...inspectArgs(), execution: {
      id: '40', attempt: 1, references: [{ checkId: first.id, value: JSON.stringify([fast.key, '81']) }]
    } })).toMatchObject({ status: 'verified', completed: false, checks: [{ original: first, successor: 'not_reported' }] });
  });

  it.each([
    ['gh_rate_limited', { status: 'refused', reason: 'rate_limited' }],
    ['gh_access_denied', { status: 'refused', reason: 'access_denied' }],
    ['gh_request_refused', { status: 'refused', reason: 'request_refused' }],
    ['gh_resource_not_found', { status: 'refused', reason: 'resource_unavailable' }],
    ['gh_timeout', { status: 'delivery_unknown' }]
  ] as const)('returns a classified %s without provider output', async (code, result) => {
    const host = setup();
    await host.capability.inspect(inspectArgs());
    host.refuse(new GhExecError(code, 'private response sentinel'));
    expect(await host.capability.request(requestArgs())).toEqual(result);
  });
});
