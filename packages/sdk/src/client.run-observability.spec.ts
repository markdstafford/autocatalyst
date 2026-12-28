import { describe, expect, it, vi } from 'vitest';
import { ControlPlaneClientError, createControlPlaneClient } from './client.js';

const pullRequestResponse = { pullRequest: {
  id: 'pr_1', runId: 'run_1', owner: { kind: 'human', id: 'user_1', tenantId: 'tenant_1', displayName: 'Opal Operator' }, tenant: 'tenant_1',
  provider: 'github', number: 123, url: 'https://github.com/acme/widgets/pull/123', state: 'open', branch: 'enhancement/widgets-run_1',
  createdAt: '2026-06-22T00:02:00.000Z', updatedAt: '2026-06-22T00:02:00.000Z'
} };

const sessionResponse = { sessions: [{
  id: 'sess_1', runId: 'run_1', sequence: 1, phase: 'implementation', step: 'implementation.build', role: 'implementer', round: 1,
  model: { provider: 'anthropic', model: 'claude-sonnet-4' }, inferenceSettings: {},
  startedAt: '2026-06-22T00:03:00.000Z', endedAt: '2026-06-22T00:04:00.000Z', durationMs: 60000,
  tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, usageAvailable: false,
  assistantTurnCount: 0, toolCallCount: 0, outcome: 'succeeded',
  cost: { model: { provider: 'anthropic', model: 'claude-sonnet-4' }, usd: 0, tokens: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } }
}] };

describe('ControlPlaneClient run observability methods', () => {
  it('selects the exact verification attempt without changing legacy log URLs', async () => {
    const fetch = vi.fn(async (_url: URL | RequestInfo) => new Response('log'));
    const client = createControlPlaneClient({ baseUrl: 'https://api.test', fetch });
    await expect(client.readVerificationLog('run', 'step', 0, 'setup')).resolves.toBeInstanceOf(Blob);
    await expect(client.readVerificationLog('run', 'step', 0, 'setup', 2)).resolves.toBeInstanceOf(Blob);
    await expect(client.readVerificationLog('run', 'step', 0, 'setup', 2.5)).rejects.toThrow();
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(String(fetch.mock.calls[0]?.[0])).toBe('https://api.test/v1/runs/run/steps/step/verification-logs/0?phase=setup');
    expect(String(fetch.mock.calls[1]?.[0])).toBe('https://api.test/v1/runs/run/steps/step/verification-logs/0?phase=setup&attempt=2');
  });

  it('gets a run pull request with bearer auth', async () => {
    const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify(pullRequestResponse), { status: 200 }));
    const client = createControlPlaneClient({ baseUrl: 'https://api.test', bearerToken: 'token_1', fetch });
    await expect(client.getRunPullRequest('run_1')).resolves.toEqual(pullRequestResponse);
    expect(String(fetch.mock.calls[0]?.[0])).toBe('https://api.test/v1/runs/run_1/pull-request');
    expect(fetch.mock.calls[0]?.[1]).toMatchObject({ method: 'GET', headers: { authorization: 'Bearer token_1' } });
  });

  it('lists run sessions with bearer auth', async () => {
    const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify(sessionResponse), { status: 200 }));
    const client = createControlPlaneClient({ baseUrl: 'https://api.test', bearerToken: 'token_1', fetch });
    await expect(client.listRunSessions('run_1')).resolves.toEqual(sessionResponse);
    expect(String(fetch.mock.calls[0]?.[0])).toBe('https://api.test/v1/runs/run_1/sessions');
    expect(fetch.mock.calls[0]?.[1]).toMatchObject({ method: 'GET', headers: { authorization: 'Bearer token_1' } });
  });

  it('throws ControlPlaneClientError for non-2xx listRunSessions responses', async () => {
    const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ error: { code: 'not_found', message: 'Not found.' } }), { status: 404 }));
    const client = createControlPlaneClient({ baseUrl: 'https://api.test', fetch });
    await expect(client.listRunSessions('run_missing')).rejects.toBeInstanceOf(ControlPlaneClientError);
  });

  it('rejects listRunSessions responses with unknown top-level fields', async () => {
    const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ ...sessionResponse, extra: true }), { status: 200 }));
    const client = createControlPlaneClient({ baseUrl: 'https://api.test', fetch });
    await expect(client.listRunSessions('run_1')).rejects.toThrow();
  });

  it('throws ControlPlaneClientError for non-2xx responses', async () => {
    const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ error: { code: 'not_found', message: 'Not found.' } }), { status: 404 }));
    const client = createControlPlaneClient({ baseUrl: 'https://api.test', fetch });
    await expect(client.getRunPullRequest('run_missing')).rejects.toBeInstanceOf(ControlPlaneClientError);
  });

  it('rejects successful responses with unknown top-level fields', async () => {
    const fetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ ...pullRequestResponse, extra: true }), { status: 200 }));
    const client = createControlPlaneClient({ baseUrl: 'https://api.test', fetch });
    await expect(client.getRunPullRequest('run_1')).rejects.toThrow();
  });
});

describe('ControlPlaneClient.refreshRunPullRequest', () => {
  const { owner, tenant, createdAt, updatedAt } = pullRequestResponse.pullRequest;
  const success = {
    ...pullRequestResponse,
    run: {
      id: 'run_1', owner, tenant, createdAt, updatedAt, projectId: 'project_1', topicId: 'topic_1',
      workKind: 'feature', currentStep: 'pr.human_review', terminal: false, waitingOn: 'human', status: 'in_progress'
    }
  };

  it('posts authenticated JSON {} and parses the persisted pair', async () => {
    const fetch = vi.fn().mockResolvedValue(Response.json(success));
    const client = createControlPlaneClient({ baseUrl: 'https://api.test', bearerToken: 'token_1', fetch });
    await expect(client.refreshRunPullRequest('run_1')).resolves.toEqual(success);
    expect(String(fetch.mock.calls[0]?.[0])).toBe('https://api.test/v1/runs/run_1/pull-request/refresh');
    expect(fetch.mock.calls[0]?.[1]).toEqual({
      method: 'POST', headers: { authorization: 'Bearer token_1', 'content-type': 'application/json' }, body: '{}'
    });
  });

  it('rejects a success envelope with an unknown field or an invalid run', async () => {
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({ ...success, extra: true }))
      .mockResolvedValueOnce(Response.json({ ...success, run: { ...success.run, terminal: 0 } }));
    const client = createControlPlaneClient({ baseUrl: 'https://api.test', fetch });
    await expect(client.refreshRunPullRequest('run_1')).rejects.toThrow();
    await expect(client.refreshRunPullRequest('run_1')).rejects.toThrow();
  });

  it('retains check-failure reason on the SDK error response', async () => {
    const error = {
      code: 'pull_request_check_failed', message: 'Could not check the pull request.', details: { reason: 'not_found' }
    };
    const fetch = vi.fn().mockResolvedValue(Response.json({ error }, { status: 502 }));
    const client = createControlPlaneClient({ baseUrl: 'https://api.test', fetch });
    await expect(client.refreshRunPullRequest('run_1')).rejects.toMatchObject({
      name: 'ControlPlaneClientError', status: 502, response: { error }
    });
  });
});

describe('ControlPlaneClient.linkRunPullRequest', () => {
  const { owner, tenant, createdAt, updatedAt, url } = pullRequestResponse.pullRequest;
  const input = { url };

  it('posts a strict URL body and decodes the completed pair', async () => {
    const success = { pullRequest: { ...pullRequestResponse.pullRequest, state: 'merged' }, run: {
      id: 'run_1', owner, tenant, topicId: 'topic_1', workKind: 'feature', createdAt, updatedAt,
      currentStep: 'done', terminal: true, status: 'done', failureReason: 'runner_failed'
    } };
    const fetch = vi.fn().mockResolvedValue(Response.json(success));
    const client = createControlPlaneClient({ baseUrl: 'https://api.test', bearerToken: 'token', fetch });
    await expect(client.linkRunPullRequest('run_1', input)).resolves.toEqual(success);
    expect(String(fetch.mock.calls[0]?.[0])).toBe('https://api.test/v1/runs/run_1/pull-request/link');
    expect(fetch.mock.calls[0]?.[1]).toEqual({
      method: 'POST', headers: { authorization: 'Bearer token', 'content-type': 'application/json' }, body: JSON.stringify(input)
    });
    await expect(client.linkRunPullRequest('run_1', { url: url + '?redirect=1' })).rejects.toThrow();
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it('preserves a retryable conflict on the SDK error', async () => {
    const error = { code: 'conflict', message: 'Run is busy.', details: { reason: 'run_busy' } };
    const fetch = vi.fn().mockResolvedValue(Response.json({ error }, { status: 409 }));
    const client = createControlPlaneClient({ baseUrl: 'https://api.test', fetch });
    await expect(client.linkRunPullRequest('run_1', input)).rejects.toMatchObject({ status: 409, response: { error } });
  });
});
