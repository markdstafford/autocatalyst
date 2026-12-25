import { describe, expect, it, vi } from 'vitest';
import { createGitHubCodeHostAdapter } from './github-code-host.js';
import { readGitHubRequiredChecks } from './github-required-checks.js';
import { GhExecError, type GhExecInput, type GhExecResult } from '@autocatalyst/github-issue-tracker-adapter';

const oid = 'a'.repeat(40);
const then = '2026-11-25T00:01:00Z';
const now = '2026-11-25T00:02:00Z';
const check = (id: string, app: string, status: string, date: string | null, required = true) => ({
  __typename: 'CheckRun', id, name: 'Tests', status, conclusion: status === 'COMPLETED' ? 'FAILURE' : null,
  startedAt: date, checkSuite: { id: `suite_${app}`, app: { id: app } }, isRequired: required
});

describe('exact draft checks', () => {
  it('requires explicit success for every name and every distinct effective result', async () => {
    const status = (context: string, state: string, id: string) => ({
      __typename: 'StatusContext', id, context, state, createdAt: now
    });
    const read = (nodes: unknown[]) => readGitHubRequiredChecks({
      owner: 'test', name: 'repo', oid, number: 7, allChecks: true, draftCheckNames: ['Tests', 'lint'],
      read: async args => {
        expect(args).toContain(`oid=${oid}`);
        expect(args.join(' ')).not.toContain('isRequired(');
        return page(nodes, nodes.length);
      }
    });
    const success = { ...check('pass', 'app', 'COMPLETED', now), conclusion: 'SUCCESS' };
    expect((await read([])).draftChecks).toEqual([
      { name: 'Tests', state: 'missing', outcomes: [] }, { name: 'lint', state: 'missing', outcomes: [] }
    ]);
    expect((await read([success, status('lint', 'SUCCESS', 'lint')])).draftChecks?.map(check => check.state)).toEqual(['success', 'success']);
    for (const conclusion of ['NEUTRAL', 'SKIPPED', 'FAILURE']) {
      const concurrent = { ...check('other', 'other_app', 'COMPLETED', now), conclusion };
      expect((await read([success, concurrent, status('lint', 'PENDING', 'lint')])).draftChecks?.map(check => check.state))
        .toEqual(['non_success', 'pending']);
    }
    await expect(readGitHubRequiredChecks({ owner: 'test', name: 'repo', oid, number: 7, draftCheckNames: ['Tests'],
      read: async () => page([success], 2) })).rejects.toThrow('ci_response_partial');
  });

  it('does not certify checks if the draft is promoted during the read', async () => {
    let views = 0;
    const adapter = createGitHubCodeHostAdapter({ git: { pushBranch: vi.fn() }, executeGh: async ({ args }) => {
      if (args[0] === 'api') return { stdout: page([{ ...check('pass', 'app', 'COMPLETED', now), conclusion: 'SUCCESS' }], 1), truncated: false };
      return { truncated: false, stdout: JSON.stringify({
        number: 7, url: 'https://github.com/test/repo/pull/7', state: 'OPEN', isDraft: ++views === 1,
        headRefName: 'feature/run', headRefOid: oid, baseRefName: 'main',
        headRepository: { name: 'repo' }, headRepositoryOwner: { login: 'test' }
      }) };
    } });
    const read = await adapter.observeCi!({ target: { provider: 'github', owner: 'test', name: 'repo' },
      credential: { token: 'fixture' }, number: 7, deadlineMs: Date.now() + 10000, draftCheckNames: ['Tests'], allChecks: true });
    expect(read.facts.draft).toBe(false);
    expect(read.draftChecks).toBeUndefined();
    expect(read.failures).toBeNull();
  });
});

describe('observation-bound Actions job logs', () => {
  const repo = 'test/repo';
  const facts = { url: `https://github.com/${repo}/pull/7`, number: 7, state: 'OPEN', headRefName: 'feature/run',
    headRepository: { name: 'repo' }, headRepositoryOwner: { login: 'test' }, headRefOid: oid, baseRefName: 'main' };
  const token = 'literal-credential-sentinel';
  const response = (stdout: string): GhExecResult => ({ stdout, truncated: false });
  const json = (value: unknown) => response(JSON.stringify(value));
  const node = (id: string, databaseId: unknown, runId: unknown = 300, date = now) => ({
    ...check(id, 'actions_app', 'COMPLETED', date), databaseId,
    checkSuite: { app: { id: 'actions_app' }, workflowRun: { id: 'run_' + String(runId), databaseId: runId } }
  });
  const run = (attempt = 1, head = oid, id = 300) => json({ id, run_attempt: attempt, repository: { full_name: repo }, head_sha: head });
  const job = (id: number, checkRunId: number, run_attempt = 1, head_sha = oid, run_id = 300) => ({
    name: 'Tests', id, run_id, run_attempt, head_sha, status: 'completed', conclusion: 'failure',
    check_run_url: `https://api.github.com/repos/${repo}/check-runs/${checkRunId}`
  });
  const jobs = (...rows: unknown[]) => json({ total_count: rows.length, jobs: rows });
  async function observe(nodes: unknown[], extra: (input: GhExecInput) => GhExecResult | Promise<GhExecResult>) {
    const executeGh = vi.fn(async (input: GhExecInput) => {
      if (input.args[0] === 'pr') return json(facts);
      if (input.args[1] === 'graphql') {
        expect(input.args.some(arg => arg.includes('workflowRun { id databaseId }'))).toBe(true);
        return response(page(nodes, nodes.length));
      }
      return extra(input);
    });
    const measureJobLogRead = vi.fn();
    const adapter = createGitHubCodeHostAdapter({ executeGh, measureJobLogRead, git: { pushBranch: vi.fn() } });
    const observation = await adapter.observeCi!({ target: { provider: 'github', owner: 'test', name: 'repo' },
      number: 7, credential: { token }, deadlineMs: Date.now() + 30_000, allChecks: true });
    expect(executeGh).toHaveBeenCalledTimes(3);
    return { observation, executeGh, measureJobLogRead };
  }

  it('uses three calls and one shrinking deadline for a >2 second, <6 second common path', async () => {
    let time = 1000;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => time);
    try {
      const { observation, executeGh, measureJobLogRead } = await observe([node('check', 21)], ({ args }) => {
        time += 1_300;
        if (args[1]?.endsWith('/runs/300')) return run();
        if (args[1]?.includes('/attempts/1/jobs')) return jobs(job(55, 21));
        expect(args[1]).toBe('/repos/test/repo/actions/jobs/55/logs');
        return response('2026-11-25T00:02:00.000Z service listening\r\n\x1b[31m FAIL  lifecycle > waits for a second PR review gate\x1b[0m\n' +
          `AssertionError: expected gate to be open; ${token} ghp_secretfixture\nAuthorization: Basic not-a-token\n  folded-secret\n` +
          Array.from({ length: 20 }, (_, index) => `noise ${index}`).join('\n'));
      });
      const diagnostics = await observation.collectJobDiagnostics!(time + 6000);
      expect(diagnostics).toEqual([expect.objectContaining({
        status: 'available', checkId: 'check', workflowRunId: '300', jobId: '55', runAttempt: 1,
        source: 'failure_block', truncated: false,
        text: expect.stringContaining('service listening\n FAIL  lifecycle > waits for a second PR review gate\nAssertionError: expected gate to be open')
      })]);
      expect(JSON.stringify(diagnostics)).not.toMatch(/secretfixture|literal-credential-sentinel|not-a-token|folded-secret|noise 19|\\u001b/);
      const calls = executeGh.mock.calls.slice(3).map(([input]) => input);
      expect(calls.map(call => call.timeoutMs)).toEqual([6000, 4700, 3400]);
      expect(calls.map(call => call.args.includes('--allow-escape-sequences'))).toEqual([false, false, true]);
      expect(calls.every(call => call.token === token)).toBe(true);
      expect(measureJobLogRead.mock.calls.map(([field]) => [field.stage, field.elapsedMs])).toEqual([
        ['workflow_metadata', 1300], ['attempt_listing', 1300], ['job_download', 1300]
      ]);
    } finally { clock.mockRestore(); }
  });

  it('preserves a Vitest summary and assertion after a long diagnostic object', async () => {
    const assertion = 'expected [ { …(11) } ] to have a length of 2 but got 1';
    const title = 'production reviewed Codex reuse > waits for the second PR gate';
    const context = JSON.stringify({ recentSteps: 'fixture-state '.repeat(500) });
    const { observation } = await observe([node('check', 21)], ({ args }) => {
      if (args[1]?.endsWith('/runs/300')) return run();
      if (args[1]?.includes('/attempts/1/jobs')) return jobs(job(55, 21));
      return response(`2026-12-12T20:12:32.0262653Z prior service message\n` +
        `2026-12-12T20:12:32.0262653Z \x1b[31m   × ${title}\x1b[0m\n` +
        `2026-12-12T20:12:32.0262653Z      → ${context}: ${assertion}\n` +
        Array.from({ length: 30 }, (_, index) => `unrelated output ${index}`).join('\n'));
    });
    const [diagnostic] = await observation.collectJobDiagnostics!(Date.now() + 6000);
    expect(diagnostic).toMatchObject({ status: 'available', source: 'failure_block' });
    if (diagnostic?.status !== 'available') throw new Error('Expected an available diagnostic.');
    expect(diagnostic.text).toContain(title);
    expect(diagnostic.text).toContain(assertion);
    expect(diagnostic.text).toContain('prior service message');
    expect(diagnostic.text).not.toContain('fixture-state');
    expect(Buffer.byteLength(diagnostic.text)).toBeLessThanOrEqual(2048);
  });

  it('matches historical attempts by check-run ID, not by name, and reuses run and attempt reads', async () => {
    const { observation, executeGh } = await observe([
      node('old', 20, 300, then), node('effective', 21), { ...node('sibling', 22), name: 'Tests / shard 2' },
      node('other_run', 31, 301), legacy('legacy', 'FAILURE', then), node('unsafe', Number.MAX_SAFE_INTEGER + 1, 400),
      node('no_run_id', 41, null)
    ], ({ args }) => {
      if (args[1]?.endsWith('/runs/300')) return run(2);
      if (args[1]?.endsWith('/runs/301')) return run(1, 'b'.repeat(40), 301);
      if (args[1]?.includes('/attempts/2/jobs')) return jobs(job(99, 23, 2));
      if (args[1]?.includes('/attempts/1/jobs')) return jobs(job(55, 21), job(56, 22), job(49, 20));
      if (args[1]?.endsWith('/jobs/55/logs')) return response('##[group]Run tests\nservice up\n##[error]failed\ncleanup');
      if (args[1]?.endsWith('/jobs/56/logs')) return response('job output');
      throw new Error('Unexpected Actions lookup.');
    });
    expect(await observation.collectJobDiagnostics!(Date.now() + 6000)).toEqual([
      expect.objectContaining({ checkId: 'effective', jobId: '55', runAttempt: 1, source: 'failed_step_tail', text: 'service up\n##[error]failed' }),
      { checkId: 'legacy', status: 'unavailable', reason: 'unsupported_source' },
      { checkId: 'no_run_id', status: 'unavailable', reason: 'unsupported_source' },
      { checkId: 'other_run', status: 'unavailable', reason: 'no_verified_match' },
      expect.objectContaining({ checkId: 'sibling', jobId: '56', runAttempt: 1, source: 'job_tail' }),
      { checkId: 'unsafe', status: 'unavailable', reason: 'unsupported_source' }
    ]);
    expect(executeGh.mock.calls.slice(3).map(([input]) => input.args[1])).toEqual([
      '/repos/test/repo/actions/runs/300', '/repos/test/repo/actions/runs/300/attempts/2/jobs?per_page=100&page=1',
      '/repos/test/repo/actions/runs/300/attempts/1/jobs?per_page=100&page=1', '/repos/test/repo/actions/jobs/55/logs',
      '/repos/test/repo/actions/runs/301', '/repos/test/repo/actions/jobs/56/logs'
    ]);
  });

  it.each([
    ['ambiguous', jobs(job(55, 21), job(56, 21))],
    ['wrong attempt', jobs(job(55, 21, 2))],
    ['wrong head', jobs(job(55, 21, 1, 'b'.repeat(40)))],
    ['wrong run', jobs(job(55, 21, 1, oid, 999))],
    ['wrong repository', jobs({ ...job(55, 21), check_run_url: 'https://api.github.com/repos/test/other/check-runs/21' })],
    ['incomplete', json({ total_count: 2, jobs: [job(55, 21)] })],
    ['over page bound', json({ total_count: 201, jobs: [job(55, 21)] })]
  ])('does not download an unverified job (%s)', async (_case, listing) => {
    const { observation, executeGh } = await observe([node('check', 21)], ({ args }) =>
      args[1]?.endsWith('/runs/300') ? run() : listing);
    expect(await observation.collectJobDiagnostics!(Date.now() + 6000)).toEqual([
      { checkId: 'check', status: 'unavailable', reason: 'no_verified_match' }
    ]);
    expect(executeGh).toHaveBeenCalledTimes(5);
  });

  it.each([
    ['access_denied', new GhExecError('gh_access_denied', 'raw provider message')],
    ['download_unavailable', new GhExecError('gh_error', 'unsupported flag')],
    ['download_unavailable', new GhExecError('gh_resource_not_found', 'expired redirect')],
    ['empty_log', response('\r\n\x1b[0m   ')],
    ['input_too_large', { stdout: 'partial', truncated: true }],
    ['input_too_large', new GhExecError('gh_output_too_large', 'oversize')],
    ['collection_timeout', new GhExecError('gh_timeout', 'killed')]
  ])('preserves baseline check evidence on %s', async (reason, download) => {
    const { observation } = await observe([node('check', 21)], ({ args }) => {
      if (args[1]?.includes('/attempts/')) return jobs(job(55, 21));
      if (args[1]?.endsWith('/runs/300')) return run();
      if (download instanceof Error) throw download;
      return download;
    });
    expect(await observation.collectJobDiagnostics!(Date.now() + 6000)).toEqual([{ checkId: 'check', status: 'unavailable', reason }]);
    expect(observation.failures).toMatchObject([{ id: 'check', name: 'Tests', conclusion: 'failure' }]);
  });

  it('keeps completed excerpts and stops new calls at the candidate cutoff', async () => {
    let time = 1000;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => time);
    try {
      const { observation, executeGh } = await observe([
        node('a', 21), { ...node('b', 22), name: 'Shard 2' }, { ...node('c', 23), name: 'Shard 3' }
      ], ({ args, timeoutMs }) => {
        if (args[1]?.includes('/attempts/')) return jobs(job(55, 21), job(56, 22), job(57, 23));
        if (args[1]?.endsWith('/runs/300')) return run();
        if (args[1]?.endsWith('/jobs/55/logs')) { time += 5000; return response('usable excerpt'); }
        expect(timeoutMs).toBe(1000);
        time += timeoutMs!;
        throw new GhExecError('gh_timeout', 'killed');
      });
      expect(await observation.collectJobDiagnostics!(time + 6000)).toEqual([
        expect.objectContaining({ checkId: 'a', status: 'available', text: 'usable excerpt' }),
        { checkId: 'b', status: 'unavailable', reason: 'collection_timeout' },
        { checkId: 'c', status: 'unavailable', reason: 'collection_timeout' }
      ]);
      expect(executeGh).toHaveBeenCalledTimes(7);
    } finally { clock.mockRestore(); }
  });

  it('validates both pages before matching a job, and searches at most five attempts', async () => {
    const fillers = Array.from({ length: 99 }, (_, index) => job(1000 + index, 2000 + index));
    const { observation, executeGh } = await observe([node('check', 21)], ({ args }) => {
      if (args[1]?.endsWith('/runs/300')) return run(9);
      if (args[1]?.includes('/attempts/9/jobs')) return args[1]?.endsWith('&page=1')
        ? json({ total_count: 101, jobs: [job(55, 21, 9), ...fillers] })
        : json({ total_count: 102, jobs: [job(56, 21, 9)] });
      throw new Error('A changing attempt is not a verified listing.');
    });
    expect(await observation.collectJobDiagnostics!(Date.now() + 6000)).toMatchObject([{ reason: 'no_verified_match' }]);
    expect(executeGh.mock.calls.slice(3).map(([input]) => input.args[1])).toEqual([
      '/repos/test/repo/actions/runs/300',
      '/repos/test/repo/actions/runs/300/attempts/9/jobs?per_page=100&page=1',
      '/repos/test/repo/actions/runs/300/attempts/9/jobs?per_page=100&page=2'
    ]);
    const absent = await observe([node('check', 21)], ({ args }) => args[1]?.endsWith('/runs/300') ? run(9) : jobs());
    expect(await absent.observation.collectJobDiagnostics!(Date.now() + 6000)).toMatchObject([{ reason: 'no_verified_match' }]);
    expect(absent.executeGh.mock.calls.slice(4).map(([input]) => input.args[1]?.match(/attempts\/(\d+)/)?.[1]))
      .toEqual(['9', '8', '7', '6', '5']);
  });

  it('preserves a failure title and assertion within per-check and aggregate UTF-8 limits', async () => {
    const records = Array.from({ length: 6 }, (_, index) => ({ ...node(`check_${index}`, index + 1), name: `Tests ${index}` }));
    const { observation } = await observe(records, ({ args }) => {
      if (args[1]?.endsWith('/runs/300')) return run();
      if (args[1]?.includes('/attempts/1/jobs')) return jobs(...records.map((_, index) => job(100 + index, 1 + index)));
      return response(`FAIL waits for a second PR review gate ${'🚨'.repeat(1000)}\n` +
        `AssertionError: expected gate to open ${'界'.repeat(1000)}\n`);
    });
    const diagnostics = await observation.collectJobDiagnostics!(Date.now() + 6000);
    const excerpts = diagnostics.filter(record => record.status === 'available');
    expect(excerpts).toHaveLength(4);
    let total = 0;
    for (const item of excerpts) {
      expect(item.truncated).toBe(true);
      expect(item.text).toContain('waits for a second PR review gate');
      expect(item.text).toContain('AssertionError: expected gate to open');
      expect(item.text.endsWith('[truncated]')).toBe(true);
      expect(item.text).not.toMatch(/\p{Cs}|\ufffd/u);
      expect(Buffer.byteLength(item.text, 'utf8')).toBeLessThanOrEqual(2048);
      total += Buffer.byteLength(item.text, 'utf8');
    }
    expect(total).toBeLessThanOrEqual(8192);
    expect(diagnostics.slice(4)).toMatchObject([{ reason: 'excerpt_budget_exhausted' }, { reason: 'excerpt_budget_exhausted' }]);
  });

  it('retries only optional field validation errors with the original query and no lookup', async () => {
    const read = vi.fn().mockResolvedValueOnce(JSON.stringify({ errors: [{
      extensions: { code: 'undefinedField', typeName: 'WorkflowRun', fieldName: 'databaseId' }
    }] })).mockResolvedValueOnce(page([node('check', 21)], 1));
    await expect(readGitHubRequiredChecks({ owner: 'test', name: 'repo', oid, number: 7, read, jobLookup: true }))
      .resolves.toEqual({ failures: [{ kind: 'check_run', id: 'check', name: 'Tests', conclusion: 'failure' }], requiredPending: false });
    expect(read.mock.calls.map(([args]) => args.some((arg: string) => arg.includes('databaseId')))).toEqual([true, false]);
    read.mockReset().mockResolvedValue(JSON.stringify({ errors: [{ extensions: { code: 'FORBIDDEN' } }] }));
    await expect(readGitHubRequiredChecks({ owner: 'test', name: 'repo', oid, number: 7, read, jobLookup: true }))
      .rejects.toThrow('ci_response_partial');
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('does not expose a log read for legacy, missing, or non-Actions lookup IDs', async () => {
    const { observation, executeGh } = await observe([
      legacy('legacy', 'FAILURE', then), node('unsafe', -1),
      check('other_app', 'external_app', 'COMPLETED', now)
    ], () => { throw new Error('Unexpected Actions invocation.'); });
    expect(observation.failures).toHaveLength(3);
    expect(observation.collectJobDiagnostics).toBeUndefined();
    expect(executeGh).toHaveBeenCalledTimes(3);
  });
});
const legacy = (id: string, state: string, date: string) => ({
  __typename: 'StatusContext', id, context: 'Tests', state, createdAt: date, isRequired: true
});
const page = (nodes: unknown[], totalCount: number, hasNextPage = false) => JSON.stringify({
  data: { repository: { object: { oid, statusCheckRollup: { contexts: {
    totalCount, nodes, pageInfo: { hasNextPage, endCursor: hasNextPage ? 'cursor_1' : null }
  } } } } }
});

describe('repair-scoped pending observations', () => {
  const read = (nodes: unknown[], options: { checkNames?: string[]; draftCheckNames?: string[] } = {}) =>
    readGitHubRequiredChecks({ owner: 'test', name: 'repo', oid, number: 7, allChecks: true,
      ...options, read: async () => page(nodes, nodes.length) });
  const failed = check('failure', 'shard1', 'COMPLETED', now, false);
  const pending = check('running', 'shard2', 'IN_PROGRESS', now, false);

  it('selects optional pending results without changing requiredPending', async () => {
    expect(await read([failed, { ...pending, name: 'Lint' }])).toMatchObject({ repairPending: true, requiredPending: false });
    expect(await read([failed, { ...pending, name: 'Lint', isRequired: true }], { checkNames: ['Tests', 'lint', 'Unreported'] }))
      .toMatchObject({ repairPending: false, requiredPending: true, failures: [expect.objectContaining({ id: 'failure' })] });
    for (const state of ['PENDING', 'EXPECTED']) {
      expect(await read([failed, { ...legacy('status', state, now), isRequired: false }]))
        .toMatchObject({ repairPending: true, requiredPending: false });
    }
  });

  it('counts only selected missing draft names, and checks all shards under each name', async () => {
    const draftCheckNames = ['Tests', 'Lint'];
    expect(await read([failed], { draftCheckNames })).toMatchObject({ repairPending: true });
    expect(await read([failed, { ...pending, name: 'Other' }], { draftCheckNames, checkNames: ['Tests'] }))
      .toMatchObject({ repairPending: false });
    expect(await read([failed, { ...pending, name: 'Lint' }], { draftCheckNames, checkNames: ['Tests'] }))
      .toMatchObject({ repairPending: false });
    expect(await read([failed, pending], { draftCheckNames, checkNames: ['Tests'] }))
      .toMatchObject({ repairPending: true, draftChecks: [expect.objectContaining({ state: 'non_success' }), expect.objectContaining({ state: 'missing' })] });
  });

  it('uses effective reruns before applying the failure cap', async () => {
    const failures = Array.from({ length: 23 }, (_, i) => check(`check_${i}`, `app_${i}`, 'COMPLETED', now));
    const old = legacy('old', 'EXPECTED', then);
    const newer = legacy('newer', 'SUCCESS', now);
    expect(await read([...failures, old, newer])).toMatchObject({ repairPending: false });
    const result = await read([...failures, old, newer, pending]);
    expect(result.repairPending).toBe(true);
    expect(result.failures).toHaveLength(20);
  });

  it('distinguishes a valid empty rollup from incomplete data at the port', async () => {
    let rollup = JSON.stringify({ data: { repository: { object: { oid, statusCheckRollup: null } } } });
    const adapter = createGitHubCodeHostAdapter({ git: { pushBranch: vi.fn() }, executeGh: async ({ args }) => ({
      truncated: false, stdout: args[0] === 'api' ? rollup : JSON.stringify({
        number: 7, url: 'https://github.com/test/repo/pull/7', state: 'OPEN', isDraft: true,
        headRefName: 'feature/run', headRefOid: oid, baseRefName: 'main',
        headRepository: { name: 'repo' }, headRepositoryOwner: { login: 'test' }
      })
    }) });
    const input = { target: { provider: 'github', owner: 'test', name: 'repo' },
      credential: { token: 'fixture' }, number: 7, deadlineMs: Date.now() + 10000, allChecks: true as const };
    expect(await adapter.observeCi!(input)).toMatchObject({ repairPending: false, failures: [] });
    expect(await adapter.observeCi!({ ...input, draftCheckNames: ['Tests'] })).toMatchObject({ repairPending: true, failures: [] });
    rollup = page([failed], 2);
    const partial = await adapter.observeCi!(input);
    expect(partial.failures).toBeNull();
    expect(partial).not.toHaveProperty('repairPending');
  });
});

describe('exact-head required check observations', () => {
  it('paginates both result kinds and distinguishes shared names, optional results, and reruns', async () => {
    const read = vi.fn().mockResolvedValueOnce(page([
      check('old_failure', 'app_a', 'COMPLETED', then), check('optional', 'app_b', 'COMPLETED', then, false),
      legacy('legacy_old', 'FAILURE', then)
    ], 6, true)).mockResolvedValueOnce(page([
      check('pending_rerun', 'app_a', 'QUEUED', null), check('required_other_app', 'app_c', 'COMPLETED', now),
      legacy('legacy_new', 'ERROR', now)
    ], 6));
    expect(await readGitHubRequiredChecks({ owner: 'test', name: 'repo', oid, number: 7, read })).toEqual({ requiredPending: true, failures: [
      { kind: 'legacy_status', id: 'legacy_new', name: 'Tests', conclusion: 'error' },
      { kind: 'check_run', id: 'required_other_app', name: 'Tests', conclusion: 'failure' }
    ] });
    expect(read.mock.calls[1]?.[0]).toContain('after=cursor_1');
    expect(read.mock.calls[0]?.[0]).toContain(`oid=${oid}`);
  });

  it('rejects partial or changing pages', async () => {
    const read = vi.fn().mockResolvedValueOnce(page([legacy('one', 'ERROR', then)], 2, true))
      .mockResolvedValueOnce(page([legacy('one', 'ERROR', then)], 2));
    await expect(readGitHubRequiredChecks({ owner: 'test', name: 'repo', oid, number: 7, read }))
      .rejects.toThrow('ci_page_changed');
  });

  it('supersedes a workflow rerun without hiding a distinct run from the same app', async () => {
    const workflowCheck = (id: string, workflowRunId: string, status: string, date: string | null) => {
      const node = check(id, 'github_actions', status, date);
      return { ...node, checkSuite: { ...node.checkSuite, id: `suite_${id}`, workflowRun: { id: workflowRunId } } };
    };
    const read = vi.fn().mockResolvedValue(page([
      workflowCheck('old_failure', 'run_one', 'COMPLETED', then),
      workflowCheck('pending_rerun', 'run_one', 'QUEUED', null),
      workflowCheck('current_failure', 'run_two', 'COMPLETED', now)
    ], 3));
    await expect(readGitHubRequiredChecks({ owner: 'test', name: 'repo', oid, number: 7, read })).resolves.toEqual({
      requiredPending: true,
      failures: [{ kind: 'check_run', id: 'current_failure', name: 'Tests', conclusion: 'failure' }]
    });
  });

  it('keeps terminal evidence when the check rollup is unreadable', async () => {
    const facts = { url: 'https://github.com/test/repo/pull/7', number: 7, state: 'OPEN', headRefName: 'feature/run',
      headRepository: { name: 'repo' }, headRepositoryOwner: { login: 'test' }, headRefOid: oid, baseRefName: 'main' };
    const executeGh = vi.fn().mockResolvedValueOnce({ stdout: JSON.stringify(facts), truncated: false })
      .mockRejectedValueOnce(new Error('checks not permitted'))
      .mockResolvedValueOnce({ stdout: JSON.stringify({ ...facts, state: 'MERGED' }), truncated: false });
    const adapter = createGitHubCodeHostAdapter({ executeGh, git: { pushBranch: vi.fn() } });
    const observation = await adapter.observeCi?.({
      target: { provider: 'github', owner: 'test', name: 'repo' }, number: 7, credential: { token: 'test' },
      deadlineMs: Date.now() + 1000
    });
    expect(observation).toMatchObject({ facts: { state: 'merged' }, failures: null });
    expect(executeGh.mock.calls.every(([input]) => input.timeoutMs > 0 && input.timeoutMs <= 1000)).toBe(true);
  });
});

describe('repair check observations', () => {
  it('qualifies non-required startup failures and applies trimmed case-sensitive names', async () => {
    const result = (id: string, name: string, conclusion: string) => ({
      ...check(id, id, 'COMPLETED', now, false), name, conclusion
    });
    const read = vi.fn().mockResolvedValue(page([
      result('startup', ' Tests ', 'STARTUP_FAILURE'), result('wrong_case', 'tests', 'FAILURE'),
      result('skip', 'Tests', 'SKIPPED'), result('cancel', 'Tests', 'CANCELLED'), result('neutral', 'Tests', 'NEUTRAL')
    ], 5));
    await expect(readGitHubRequiredChecks({ owner: 'test', name: 'repo', oid, number: 7, read, allChecks: true, checkNames: ['Tests'] }))
      .resolves.toMatchObject({ repairPending: false, requiredPending: false, failures: [{ kind: 'check_run', id: 'startup', name: 'Tests', conclusion: 'startup_failure' }] });
  });
  it.each(['CONFLICTING', 'UNKNOWN', 'MERGEABLE'])('pins a target only for affirmative conflicts (%s)', async mergeable => {
    const target = 'b'.repeat(40);
    const raw = { url: 'https://github.com/test/repo/pull/7', number: 7, state: 'OPEN', headRefName: 'feature/run',
      headRepository: { name: 'repo' }, headRepositoryOwner: { login: 'test' }, headRefOid: oid, baseRefName: 'main',
      baseRefOid: target, mergeable, mergeStateStatus: 'BLOCKED' };
    const response = { stdout: JSON.stringify(raw), truncated: false };
    const executeGh = vi.fn().mockResolvedValueOnce(response).mockRejectedValueOnce(new Error('checks unavailable')).mockResolvedValueOnce(response);
    const adapter = createGitHubCodeHostAdapter({ executeGh, git: { pushBranch: vi.fn() } });
    const observation = await adapter.observeCi?.({ target: { provider: 'github', owner: 'test', name: 'repo' },
      number: 7, credential: { token: 'test' }, deadlineMs: Date.now() + 1000, allChecks: true });
    expect(observation?.facts.conflictingTargetSha).toBe(mergeable === 'CONFLICTING' ? target : undefined);
    expect(observation?.failures).toBeNull();
  });
});
