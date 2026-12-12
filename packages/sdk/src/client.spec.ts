import Fastify from 'fastify';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  createProbeResourceSuccessStatusCode,
  degradedHealthStatusCode,
  probeResourceCollectionPath,
  runCollectionPath,
  type ProbeResource,
  type SaveTestingGuideResultsRequest
} from '@autocatalyst/api-contract';
import { registerControlPlaneRoutes } from '@autocatalyst/core';

import { ControlPlaneClientError, createControlPlaneClient, type ControlPlaneClient } from './client.js';

describe('bearer token auth', () => {
  it('sends authorization header on protected calls when bearerToken is configured', async () => {
    const mockFetch = vi.fn(async (_url: string, _init?: RequestInit) => {
      return new Response(JSON.stringify({ id: 'probe_1', value: 'x', createdAt: '2026-01-01T00:00:00.000Z' }), {
        status: 201,
        headers: { 'content-type': 'application/json' }
      });
    });

    const client = createControlPlaneClient({ baseUrl: 'http://localhost:3000', fetch: mockFetch, bearerToken: 'sdk-token' });
    await client.createProbeResource({ value: 'x' });

    const [, init] = mockFetch.mock.calls[0];
    expect((init?.headers as Record<string, string>)?.authorization).toBe('Bearer sdk-token');
  });

  it('does not send authorization header on getHealth', async () => {
    const mockFetch = vi.fn(async () =>
      new Response(JSON.stringify({ status: 'ok', database: { status: 'reachable' } }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      })
    );

    const client = createControlPlaneClient({ baseUrl: 'http://localhost:3000', fetch: mockFetch, bearerToken: 'sdk-token' });
    await client.getHealth();

    const [, init] = mockFetch.mock.calls[0];
    expect((init?.headers as Record<string, string>)?.authorization).toBeUndefined();
  });
});

describe('project methods', () => {
  const now = '2026-06-08T00:00:00.000Z';
  const project = {
    id: 'proj_1',
    owner: { id: 'user_1', kind: 'human', tenantId: 'tenant_1', displayName: 'Ada' },
    tenant: 'tenant_1',
    displayName: 'Autocatalyst',
    repoUrl: 'https://github.com/example/repo',
    hostRepository: { provider: 'github', owner: 'example', name: 'repo' },
    workspaceRootOverride: null,
    issueTrackerSetting: null,
    codeHostSetting: null,
    credentialRefs: [],
    createdAt: now,
    updatedAt: now
  };

  it('creates, lists, gets, and updates projects on the expected paths', async () => {
    const calls: Array<{ method: string; path: string }> = [];
    const mockFetch = vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      const urlStr = url.toString();
      calls.push({ method, path: new URL(urlStr).pathname });

      if (method === 'POST' && urlStr.endsWith('/v1/projects')) {
        return new Response(JSON.stringify(project), { status: 201, headers: { 'content-type': 'application/json' } });
      }
      if (method === 'GET' && urlStr.endsWith('/v1/projects')) {
        return new Response(JSON.stringify({ projects: [project] }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (method === 'GET' && urlStr.includes('/v1/projects/')) {
        return new Response(JSON.stringify(project), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (method === 'PATCH') {
        return new Response(JSON.stringify({ ...project, displayName: 'Renamed' }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      throw new Error(`Unexpected: ${method} ${urlStr}`);
    });

    const client = createControlPlaneClient({ baseUrl: 'http://localhost:3000', fetch: mockFetch, bearerToken: 'sdk-token' });

    const created = await client.createProject({
      displayName: 'Autocatalyst',
      repoUrl: 'https://github.com/example/repo',
      hostRepository: { provider: 'github', owner: 'example', name: 'repo' }
    });
    expect(created.id).toBe('proj_1');

    const listed = await client.listProjects();
    expect(listed.projects).toHaveLength(1);

    const fetched = await client.getProject('proj_1');
    expect(fetched.id).toBe('proj_1');

    const updated = await client.updateProject('proj_1', { displayName: 'Renamed' });
    expect(updated.displayName).toBe('Renamed');

    expect(calls).toEqual([
      { method: 'POST', path: '/v1/projects' },
      { method: 'GET', path: '/v1/projects' },
      { method: 'GET', path: '/v1/projects/proj_1' },
      { method: 'PATCH', path: '/v1/projects/proj_1' }
    ]);
  });

  it('validates request bodies before sending (rejects non-https repo url)', async () => {
    const mockFetch = vi.fn(async () => new Response(null, { status: 500 }));
    const client = createControlPlaneClient({ baseUrl: 'http://localhost:3000', fetch: mockFetch, bearerToken: 'sdk-token' });
    await expect(client.createProject({
      displayName: 'Bad',
      repoUrl: 'http://github.com/example/repo',
      hostRepository: { provider: 'github', owner: 'example', name: 'repo' }
    })).rejects.toBeTruthy();
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('round-trips a configured sandbox and a sandbox-only patch through the shared schemas', async () => {
    const agentSandbox = { network: 'registries', allowLocalBinding: true } as const;
    const reset = { network: 'off', allowLocalBinding: false } as const;
    const configured = { ...project, agentSandbox };
    const mockFetch = vi.fn(async (url: string, init?: RequestInit) => {
      switch (init?.method) {
        case 'POST': return Response.json(configured, { status: 201 });
        case 'PATCH': return Response.json({ ...project, agentSandbox: reset });
        default: return Response.json(String(url).endsWith('/v1/projects') ? { projects: [configured] } : configured);
      }
    });
    const client = createControlPlaneClient({ baseUrl: 'http://localhost:3000', fetch: mockFetch });
    const request = { displayName: project.displayName, repoUrl: project.repoUrl, hostRepository: project.hostRepository, agentSandbox };
    expect((await client.createProject(request)).agentSandbox).toEqual(agentSandbox);
    expect((await client.getProject(project.id)).agentSandbox).toEqual(agentSandbox);
    expect((await client.listProjects()).projects[0]?.agentSandbox).toEqual(agentSandbox);
    expect((await client.updateProject(project.id, { agentSandbox: reset })).agentSandbox).toEqual(reset);
    expect(JSON.parse(mockFetch.mock.calls[0]?.[1]?.body as string)).toEqual(request);
    expect(JSON.parse(mockFetch.mock.calls[3]?.[1]?.body as string)).toEqual({ agentSandbox: reset });
  });

  it('surfaces a 422 unknown_credential_reference through the existing ControlPlaneClientError', async () => {
    const handle = 'sec_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef';
    const mockFetch = vi.fn(async () =>
      new Response(
        JSON.stringify({
          error: {
            code: 'unknown_credential_reference',
            message: 'Project credential references must point at existing secrets.',
            details: { fields: ['credentialRefs[0]'] }
          }
        }),
        { status: 422, headers: { 'content-type': 'application/json' } }
      )
    );
    const client = createControlPlaneClient({ baseUrl: 'http://localhost:3000', fetch: mockFetch, bearerToken: 'sdk-token' });
    await expect(client.createProject({
      displayName: 'Autocatalyst',
      repoUrl: 'https://github.com/example/repo',
      hostRepository: { provider: 'github', owner: 'example', name: 'repo' },
      credentialRefs: [{ id: handle, purpose: 'repo' }]
    })).rejects.toMatchObject({
      name: 'ControlPlaneClientError',
      status: 422,
      response: { error: { code: 'unknown_credential_reference', details: { fields: ['credentialRefs[0]'] } } }
    });
  });

  it('surfaces a 422 unknown_credential_reference for updateProject', async () => {
    const handle = 'sec_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef';
    const mockFetch = vi.fn(async () =>
      new Response(
        JSON.stringify({
          error: {
            code: 'unknown_credential_reference',
            message: 'Project credential references must point at existing secrets.',
            details: { fields: ['credentialRefs[0]'] }
          }
        }),
        { status: 422, headers: { 'content-type': 'application/json' } }
      )
    );
    const client = createControlPlaneClient({ baseUrl: 'http://localhost:3000', fetch: mockFetch, bearerToken: 'sdk-token' });
    await expect(client.updateProject('proj_1', { credentialRefs: [{ id: handle, purpose: 'repo' }] }))
      .rejects.toBeInstanceOf(ControlPlaneClientError);
  });
});

describe('configuration record methods', () => {
  it('creates, lists, gets, updates, and deletes configuration records', async () => {
    const record = {
      id: 'cfg_123', kind: 'provider_profile', providerKind: 'model_runner',
      adapterId: 'openai', settings: { profileName: 'default' }, tenant: 'test-tenant',
      createdAt: '2026-06-08T00:00:00.000Z', updatedAt: '2026-06-08T00:00:00.000Z'
    };

    const mockFetch = vi.fn(async (url: string, init?: RequestInit) => {
      const method = init?.method ?? 'GET';
      const urlStr = url.toString();

      if (method === 'POST' && urlStr.endsWith('/v1/configuration-records')) {
        return new Response(JSON.stringify(record), { status: 201, headers: { 'content-type': 'application/json' } });
      }
      if (method === 'GET' && urlStr.endsWith('/v1/configuration-records')) {
        return new Response(JSON.stringify({ records: [record] }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (method === 'GET' && urlStr.includes('/v1/configuration-records/')) {
        return new Response(JSON.stringify(record), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (method === 'PATCH') {
        return new Response(JSON.stringify({ ...record, providerKind: 'updated' }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (method === 'DELETE') {
        return new Response(null, { status: 204 });
      }
      throw new Error(`Unexpected: ${method} ${urlStr}`);
    });

    const client = createControlPlaneClient({ baseUrl: 'http://localhost:3000', fetch: mockFetch, bearerToken: 'sdk-token' });

    const created = await client.createConfigurationRecord({ tenant: 'test-tenant', kind: 'provider_profile', providerKind: 'model_runner', adapterId: 'openai', settings: { profileName: 'default' } });
    expect(created.id).toBe('cfg_123');

    const listed = await client.listConfigurationRecords();
    expect(listed.records).toHaveLength(1);

    const fetched = await client.getConfigurationRecord('cfg_123');
    expect(fetched.id).toBe('cfg_123');

    const updated = await client.updateConfigurationRecord('cfg_123', { kind: 'provider_profile', providerKind: 'updated' });
    expect(updated.providerKind).toBe('updated');

    const deleteResult = await client.deleteConfigurationRecord('cfg_123');
    expect(deleteResult).toBeUndefined();

    // Verify auth header on all calls
    for (const [, init] of mockFetch.mock.calls) {
      expect((init?.headers as Record<string, string>)?.authorization).toBe('Bearer sdk-token');
    }
  });

  it('throws ControlPlaneClientError for error responses', async () => {
    const mockFetch = vi.fn(async () =>
      new Response(JSON.stringify({ error: { code: 'not_found', message: 'Not found.' } }), {
        status: 404, headers: { 'content-type': 'application/json' }
      })
    );
    const client = createControlPlaneClient({ baseUrl: 'http://localhost:3000', fetch: mockFetch, bearerToken: 'sdk-token' });
    await expect(client.getConfigurationRecord('cfg_missing')).rejects.toThrow(ControlPlaneClientError);
  });
});

describe('createSecret method', () => {
  it('creates a secret and returns only a handle', async () => {
    const mockFetch = vi.fn(async () =>
      new Response(JSON.stringify({ handle: 'sec_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef' }), {
        status: 201, headers: { 'content-type': 'application/json' }
      })
    );
    const client = createControlPlaneClient({ baseUrl: 'http://localhost:3000', fetch: mockFetch, bearerToken: 'sdk-token' });
    const result = await client.createSecret({ value: 'sk-test' });
    expect(result.handle).toBe('sec_ABCDEFGHIJKLMNOPQRSTUVWXYZabcdef');
    const [, init] = mockFetch.mock.calls[0];
    expect((init?.headers as Record<string, string>)?.authorization).toBe('Bearer sdk-token');
  });

  it('throws ControlPlaneClientError for locked store', async () => {
    const mockFetch = vi.fn(async () =>
      new Response(JSON.stringify({ error: { code: 'secret_store_locked', message: 'Locked.' } }), {
        status: 400, headers: { 'content-type': 'application/json' }
      })
    );
    const client = createControlPlaneClient({ baseUrl: 'http://localhost:3000', fetch: mockFetch, bearerToken: 'sdk-token' });
    await expect(client.createSecret({ value: 'sk-test' })).rejects.toThrow(ControlPlaneClientError);
  });
});

describe('control-plane SDK client', () => {
  it('calls health and parses the contract response', async () => {
    const fetch = vi.fn(async () =>
      new Response(JSON.stringify({ status: 'ok', database: { status: 'reachable' } }), { status: 200 })
    );
    const client = createControlPlaneClient({ baseUrl: 'http://example.test', fetch });

    await expect(client.getHealth()).resolves.toEqual({
      status: 'ok',
      database: { status: 'reachable' }
    });
    expect(String(fetch.mock.calls[0]?.[0])).toBe('http://example.test/health');
  });

  it('creates and reads probe resources using contract paths and shapes', async () => {
    const resource = {
      id: 'probe_sdk',
      value: 'from sdk',
      createdAt: '2026-06-08T12:00:00.000Z'
    };
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify(resource), { status: createProbeResourceSuccessStatusCode })
      )
      .mockResolvedValueOnce(new Response(JSON.stringify(resource), { status: 200 }));
    const client = createControlPlaneClient({ baseUrl: 'http://example.test/base/', fetch });

    await expect(client.createProbeResource({ value: 'from sdk' })).resolves.toEqual(resource);
    await expect(client.getProbeResource(resource.id)).resolves.toEqual(resource);
    expect(String(fetch.mock.calls[0]?.[0])).toBe(`http://example.test${probeResourceCollectionPath}`);
  });

  it('resolves with degraded health when the server returns 503 with a valid HealthResponse', async () => {
    const degradedBody = { status: 'degraded', database: { status: 'unreachable' } };
    const fetch = vi.fn(async () =>
      new Response(JSON.stringify(degradedBody), { status: degradedHealthStatusCode })
    );
    const client = createControlPlaneClient({ baseUrl: 'http://example.test', fetch });

    await expect(client.getHealth()).resolves.toEqual(degradedBody);
  });

  it('throws ControlPlaneClientError for non-2xx error envelopes', async () => {
    const error = { error: { code: 'not_found', message: 'Probe resource not found.' } };
    const fetch = vi.fn(async () => new Response(JSON.stringify(error), { status: 404 }));
    const client = createControlPlaneClient({ baseUrl: 'http://example.test', fetch });

    await expect(client.getProbeResource('missing')).rejects.toMatchObject({
      status: 404,
      response: error
    });
    await expect(client.getProbeResource('missing')).rejects.toBeInstanceOf(ControlPlaneClientError);
  });
});

describe('orchestrator ingress methods', () => {
  const owner = { kind: 'human' as const, id: 'user_1', tenantId: 'org_1' };
  const baseConversation = {
    id: 'conv_1', projectId: 'proj_1', owner, tenant: 'org_1', identity: 'user_1',
    activeTopicId: null,
    createdAt: '2026-06-08T00:00:00.000Z', updatedAt: '2026-06-08T00:00:00.000Z'
  };
  const baseRun = {
    id: 'run_1', topicId: 'topic_1', owner,
    tenant: 'org_1', workKind: 'feature', currentStep: 'start',
    terminal: false,
    createdAt: '2026-06-08T00:00:00.000Z', updatedAt: '2026-06-08T00:00:00.000Z'
  };
  const baseTopic = {
    id: 'topic_1', conversationId: 'conv_1', owner, tenant: 'org_1',
    title: 'Do work', kind: 'main' as const,
    createdAt: '2026-06-08T00:00:00.000Z', updatedAt: '2026-06-08T00:00:00.000Z'
  };
  const baseRunStep = {
    id: 'step_1', runId: 'run_1', phase: null, step: 'start', role: 'orchestrator' as const,
    startedAt: '2026-06-08T00:00:00.000Z', endedAt: null, durationMs: null,
    occurrence: { index: 0, attempt: 1 },
    checkpointResult: null
  };

  it('createConversationWithFirstRun sends POST to /v1/conversations with bearer token and returns validated response', async () => {
    const responseBody = { conversation: baseConversation, topic: baseTopic, run: baseRun, runStep: baseRunStep };
    const mockFetch = vi.fn(async () =>
      new Response(JSON.stringify(responseBody), { status: 201, headers: { 'content-type': 'application/json' } })
    );
    const client = createControlPlaneClient({ baseUrl: 'http://localhost:3000', fetch: mockFetch, bearerToken: 'sdk-token' });
    const result = await client.createConversationWithFirstRun({
      projectId: 'proj_1', identity: 'user_1',
      topic: { title: 'Do work' },
      submission: { kind: 'free_form', body: 'Build something', workKind: 'feature' }
    });
    expect(result.run.id).toBe('run_1');
    const [url, init] = mockFetch.mock.calls[0];
    expect(String(url)).toContain('/v1/conversations');
    expect(init?.method).toBe('POST');
    expect((init?.headers as Record<string, string>)?.authorization).toBe('Bearer sdk-token');
  });

  it('getRun sends GET to /v1/runs/:id with bearer token', async () => {
    const mockFetch = vi.fn(async () =>
      new Response(JSON.stringify(baseRun), { status: 200, headers: { 'content-type': 'application/json' } })
    );
    const client = createControlPlaneClient({ baseUrl: 'http://localhost:3000', fetch: mockFetch, bearerToken: 'sdk-token' });
    const result = await client.getRun('run_1');
    expect(result.id).toBe('run_1');
    const [url, init] = mockFetch.mock.calls[0];
    expect(String(url)).toContain('/v1/runs/run_1');
    expect(init?.method).toBe('GET');
    expect((init?.headers as Record<string, string>)?.authorization).toBe('Bearer sdk-token');
  });

  it('listRuns sends GET to /v1/runs with bearer token and parses the response', async () => {
    const mockFetch = vi.fn(async () =>
      new Response(JSON.stringify({ runs: [baseRun] }), { status: 200, headers: { 'content-type': 'application/json' } })
    );
    const client = createControlPlaneClient({ baseUrl: 'http://localhost:3000', fetch: mockFetch, bearerToken: 'sdk-token' });

    const result = await client.listRuns();

    expect(result).toEqual({ runs: [baseRun] });
    const [url, init] = mockFetch.mock.calls[0];
    expect(String(url)).toBe(`http://localhost:3000${runCollectionPath}`);
    expect(init?.method).toBe('GET');
    expect((init?.headers as Record<string, string>)?.authorization).toBe('Bearer sdk-token');
  });

  it('listRuns rejects invalid successful response bodies', async () => {
    const mockFetch = vi.fn(async () =>
      new Response(JSON.stringify({ runs: [{ ...baseRun, unknownField: 'extra' }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      })
    );
    const client = createControlPlaneClient({ baseUrl: 'http://localhost:3000', fetch: mockFetch, bearerToken: 'sdk-token' });

    await expect(client.listRuns()).rejects.toThrow();
  });

  it('listRuns throws ControlPlaneClientError on non-ok response', async () => {
    const mockFetch = vi.fn(async () =>
      new Response(JSON.stringify({ error: { code: 'forbidden', message: 'Forbidden.' } }), {
        status: 403,
        headers: { 'content-type': 'application/json' }
      })
    );
    const client = createControlPlaneClient({ baseUrl: 'http://localhost:3000', fetch: mockFetch, bearerToken: 'sdk-token' });

    await expect(client.listRuns()).rejects.toBeInstanceOf(ControlPlaneClientError);
  });

  it('listRuns serializes filter arrays as one comma-separated parameter per field', async () => {
    const mockFetch = vi.fn(async () =>
      new Response(JSON.stringify({ runs: [] }), { status: 200, headers: { 'content-type': 'application/json' } })
    );
    const client = createControlPlaneClient({ baseUrl: 'http://localhost:3000', fetch: mockFetch, bearerToken: 'sdk-token' });

    await client.listRuns({ status: ['failed', 'in_progress'], waitingOn: 'human', projectId: ['proj_1', 'proj_2'] });

    const url = new URL(String(mockFetch.mock.calls[0]?.[0]));
    expect(url.searchParams.getAll('status')).toEqual(['failed,in_progress']);
    expect(url.searchParams.get('status')).toBe('failed,in_progress');
    expect(url.searchParams.get('waitingOn')).toBe('human');
    expect(url.searchParams.get('projectId')).toBe('proj_1,proj_2');
  });

  it('listRuns serializes limit and cursor into the request URL', async () => {
    const mockFetch = vi.fn(async () =>
      new Response(JSON.stringify({ runs: [] }), { status: 200, headers: { 'content-type': 'application/json' } })
    );
    const client = createControlPlaneClient({ baseUrl: 'http://localhost:3000', fetch: mockFetch, bearerToken: 'sdk-token' });

    await client.listRuns({ limit: 25, cursor: 'opaque-cursor' });

    const url = new URL(String(mockFetch.mock.calls[0]?.[0]));
    expect(url.searchParams.get('limit')).toBe('25');
    expect(url.searchParams.get('cursor')).toBe('opaque-cursor');
  });

  it('listRuns parses and returns nextCursor', async () => {
    const mockFetch = vi.fn(async () =>
      new Response(JSON.stringify({ runs: [baseRun], nextCursor: 'opaque' }), {
        status: 200,
        headers: { 'content-type': 'application/json' }
      })
    );
    const client = createControlPlaneClient({ baseUrl: 'http://localhost:3000', fetch: mockFetch, bearerToken: 'sdk-token' });

    const result = await client.listRuns({ status: 'failed' });

    expect(result.nextCursor).toBe('opaque');
    expect(result.runs).toHaveLength(1);
  });

  it('downloads the selected verification phase as a bearer-authorized attachment', async () => {
    const fetchImplementation = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
      new Response('check output', { headers: { 'content-type': 'text/plain' } }));
    const client = createControlPlaneClient({ baseUrl: 'http://example.test', bearerToken: 'test-token', fetch: fetchImplementation });
    expect(await (await client.readVerificationLog('run', 'step', 1, 'setup')).text()).toBe('check output');
    expect(String(fetchImplementation.mock.calls[0]?.[0])).toBe('http://example.test/v1/runs/run/steps/step/verification-logs/1?phase=setup');
    expect(new Headers(fetchImplementation.mock.calls[0]?.[1]?.headers).get('authorization')).toBe('Bearer test-token');
  });

  it('listRunSteps sends GET to /v1/runs/:id/steps with bearer token', async () => {
    const mockFetch = vi.fn(async () =>
      new Response(JSON.stringify({ steps: [baseRunStep] }), { status: 200, headers: { 'content-type': 'application/json' } })
    );
    const client = createControlPlaneClient({ baseUrl: 'http://localhost:3000', fetch: mockFetch, bearerToken: 'sdk-token' });
    const result = await client.listRunSteps('run_1');
    expect(result.steps).toHaveLength(1);
    const [url, init] = mockFetch.mock.calls[0];
    expect(String(url)).toContain('/v1/runs/run_1/steps');
    expect(init?.method).toBe('GET');
    expect((init?.headers as Record<string, string>)?.authorization).toBe('Bearer sdk-token');
  });

  it('subscribeRunEvents sends GET to /v1/runs/:id/events and forwards last-event-id header', async () => {
    const mockFetch = vi.fn(async () =>
      new Response('', { status: 200, headers: { 'content-type': 'text/event-stream' } })
    );
    const client = createControlPlaneClient({ baseUrl: 'http://localhost:3000', fetch: mockFetch, bearerToken: 'sdk-token' });
    const result = await client.subscribeRunEvents('run_1', { lastEventId: 'evt_42' });
    expect(result.kind).toBe('response');
    expect(result.response.ok).toBe(true);
    const [url, init] = mockFetch.mock.calls[0];
    expect(String(url)).toContain('/v1/runs/run_1/events');
    expect(init?.method).toBe('GET');
    expect((init?.headers as Record<string, string>)?.['last-event-id']).toBe('evt_42');
    expect((init?.headers as Record<string, string>)?.authorization).toBe('Bearer sdk-token');
  });

  it('subscribeRunEvents appends ?replay=retained to the URL when replay option is set', async () => {
    const mockFetch = vi.fn(async () =>
      new Response('', { status: 200, headers: { 'content-type': 'text/event-stream' } })
    );
    const client = createControlPlaneClient({ baseUrl: 'http://localhost:3000', fetch: mockFetch, bearerToken: 'sdk-token' });
    await client.subscribeRunEvents('run_1', { replay: 'retained' });
    const [url] = mockFetch.mock.calls[0];
    expect(String(url)).toContain('?replay=retained');
    expect(String(url)).toContain('/v1/runs/run_1/events');
  });

  it('subscribeRunEvents throws ControlPlaneClientError on non-ok response', async () => {
    const mockFetch = vi.fn(async () =>
      new Response(JSON.stringify({ error: { code: 'not_found', message: 'Run not found.' } }), {
        status: 404, headers: { 'content-type': 'application/json' }
      })
    );
    const client = createControlPlaneClient({ baseUrl: 'http://localhost:3000', fetch: mockFetch, bearerToken: 'sdk-token' });
    await expect(client.subscribeRunEvents('run_missing')).rejects.toBeInstanceOf(ControlPlaneClientError);
  });

  it('createConversationWithFirstRun throws ControlPlaneClientError for error response', async () => {
    const mockFetch = vi.fn(async () =>
      new Response(JSON.stringify({ error: { code: 'bad_request', message: 'Invalid.' } }), {
        status: 400, headers: { 'content-type': 'application/json' }
      })
    );
    const client = createControlPlaneClient({ baseUrl: 'http://localhost:3000', fetch: mockFetch, bearerToken: 'sdk-token' });
    await expect(client.createConversationWithFirstRun({
      projectId: 'proj_1', identity: 'user_1',
      topic: { title: 'Do work' },
      submission: { kind: 'free_form', body: 'Build something', workKind: 'feature' }
    })).rejects.toBeInstanceOf(ControlPlaneClientError);
  });
});

describe('ControlPlaneClient.getRunTestingGuide', () => {
  it('parses a successful guide and returns normal typed not-found errors', async () => {
    const guide = { id: 'guide_1', runId: 'run_1', revision: 2, instructions: 'Inspect the build.',
      items: [{ id: 'item_1', text: 'Inspect it.' }], createdAt: '2026-06-12T00:00:00.000Z' };
    const fetch = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify(guide), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ error: { code: 'not_found', message: 'No guide.' } }), { status: 404 }));
    const client = createControlPlaneClient({ baseUrl: 'http://localhost:3000', bearerToken: 'test-token', fetch });
    await expect(client.getRunTestingGuide('run_1')).resolves.toEqual(guide);
    expect(fetch.mock.calls[0]?.[0]).toMatchObject({ pathname: '/v1/runs/run_1/testing-guide' });
    await expect(client.getRunTestingGuide('missing')).rejects.toMatchObject({ name: 'ControlPlaneClientError', status: 404 });
  });
});

describe('ControlPlaneClient testing guide results', () => {
  const runId = 'run/1 ?#';
  const runUrl = 'http://localhost:3000/v1/runs/run%2F1%20%3F%23';
  const seeded = {
    guideRevision: 2, state: 'working', outcome: 'inconclusive',
    items: [{ id: 'a' }, { id: 'b', note: 'Retest later.' }, { id: 'c', note: 'Check logs.' }]
  };
  const saveRequest: SaveTestingGuideResultsRequest = {
    guideRevision: 2,
    items: [{ id: 'a', outcome: 'passed', note: 'Works.' }, { id: 'b', outcome: null, note: null }]
  };
  const saved = {
    guideRevision: 2, state: 'working', outcome: 'passed', testResultId: 'test_2',
    items: [{ id: 'a', outcome: 'passed', note: 'Works.' }, { id: 'b' }, { id: 'c', note: 'Check logs.' }]
  };
  const legacy = {
    id: 'test_1', runId, tester: { kind: 'human', id: 'user_1', tenantId: 'tenant_1' },
    outcome: 'blocked', feedbackRefs: ['fb_1'],
    createdAt: '2026-06-12T00:00:00.000Z', updatedAt: '2026-06-12T00:00:00.000Z'
  };
  const history = { testResults: [legacy] };

  function setup() {
    const fetch = vi.fn<typeof globalThis.fetch>();
    const client = createControlPlaneClient({ baseUrl: 'http://localhost:3000', bearerToken: 'test-token', fetch });
    return { client, fetch };
  }

  it('gets and parses the seeded pass on the encoded run URL without a result ID', async () => {
    const { client, fetch } = setup();
    fetch.mockResolvedValueOnce(Response.json(seeded, { status: 200 }));

    await expect(client.getTestingGuideResults(runId)).resolves.toEqual(seeded);
    expect(fetch).toHaveBeenCalledExactlyOnceWith(new URL(`${runUrl}/testing-guide/results`), {
      method: 'GET', headers: { authorization: 'Bearer test-token' }
    });
  });

  it('puts a partial update with explicit nulls and parses the stored pass', async () => {
    const { client, fetch } = setup();
    fetch.mockResolvedValueOnce(Response.json(saved, { status: 200 }));

    await expect(client.saveTestingGuideResults(runId, saveRequest)).resolves.toEqual(saved);
    expect(fetch).toHaveBeenCalledExactlyOnceWith(new URL(`${runUrl}/testing-guide/results`), {
      method: 'PUT',
      headers: { authorization: 'Bearer test-token', 'content-type': 'application/json' },
      body: JSON.stringify(saveRequest)
    });
  });

  it('lists history on the encoded run URL and applies legacy result defaults', async () => {
    const { client, fetch } = setup();
    fetch.mockResolvedValueOnce(Response.json(history, { status: 200 }));

    await expect(client.listRunTestResults(runId)).resolves.toEqual({
      testResults: [{ ...legacy, state: 'final', items: [] }]
    });
    expect(fetch).toHaveBeenCalledExactlyOnceWith(new URL(`${runUrl}/test-results`), {
      method: 'GET', headers: { authorization: 'Bearer test-token' }
    });
  });

  it.each([
    {
      method: 'getTestingGuideResults',
      call: (client: ControlPlaneClient) => client.getTestingGuideResults(runId),
      valid: seeded,
      invalid: { ...seeded, guideRevision: 0 }
    },
    {
      method: 'saveTestingGuideResults',
      call: (client: ControlPlaneClient) => client.saveTestingGuideResults(runId, saveRequest),
      valid: saved,
      invalid: { ...saved, items: [{ id: 'a', outcome: null }] }
    },
    {
      method: 'listRunTestResults',
      call: (client: ControlPlaneClient) => client.listRunTestResults(runId),
      valid: history,
      invalid: { testResults: [{ ...legacy, state: 'unknown' }] }
    }
  ])('$method requires HTTP 200 and a valid response body', async ({ call, valid, invalid }) => {
    const { client, fetch } = setup();
    fetch.mockResolvedValueOnce(Response.json(valid, { status: 201 }))
      .mockResolvedValueOnce(Response.json(invalid, { status: 200 }));

    await expect(call(client)).rejects.toThrow('Expected 200');
    await expect(call(client)).rejects.toMatchObject({ name: 'ZodError' });
  });

  it.each([
    { name: 'server-owned fields', items: [{ ...saveRequest.items[0], feedbackId: 'fb_1' }] },
    { name: 'duplicate IDs', items: [saveRequest.items[0], saveRequest.items[0]] }
  ])('rejects saves with $name before sending', async ({ items }) => {
    const { client, fetch } = setup();

    await expect(client.saveTestingGuideResults(runId, { ...saveRequest, items }))
      .rejects.toMatchObject({ name: 'ZodError' });
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('ControlPlaneClient.getRunSpec', () => {
  it('calls GET /v1/runs/:id/spec with bearer header and parses response', async () => {
    const specResponse = {
      artifact: {
        id: 'art_1', runId: 'run_1',
        owner: { kind: 'human', id: 'user_1', tenantId: 'tenant_1', displayName: 'Phoebe' },
        tenant: 'tenant_1', kind: 'enhancement_spec', canonicalRecord: 'file',
        location: 'context-human/specs/enhancement-spec.md',
        cachedStatus: 'draft', publicationRefs: [],
        createdAt: '2026-06-12T00:00:00.000Z', updatedAt: '2026-06-12T00:00:00.000Z'
      },
      markdown: '---\ncreated: 2026-06-12\nlast_updated: 2026-06-12\nstatus: implementing\nspecced_by: autocatalyst\n---\n# Title\n',
      frontmatter: {
        created: '2026-06-12', last_updated: '2026-06-12',
        status: 'implementing', specced_by: 'autocatalyst'
      }
    };
    const mockFetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => specResponse
    });
    const client = createControlPlaneClient({
      baseUrl: 'http://localhost:3000',
      bearerToken: 'test-token',
      fetch: mockFetch
    });
    const result = await client.getRunSpec('run_1');
    expect(mockFetch).toHaveBeenCalledWith(
      expect.objectContaining({ href: expect.stringContaining('/v1/runs/run_1/spec') }),
      expect.objectContaining({ method: 'GET', headers: expect.objectContaining({ authorization: 'Bearer test-token' }) })
    );
    expect(result.artifact.id).toBe('art_1');
  });

  it('throws ControlPlaneClientError on error response', async () => {
    const mockFetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 404,
      json: async () => ({ error: { code: 'not_found', message: 'Spec not found.' } })
    });
    const client = createControlPlaneClient({
      baseUrl: 'http://localhost:3000',
      bearerToken: 'test-token',
      fetch: mockFetch
    });
    await expect(client.getRunSpec('run_1')).rejects.toBeInstanceOf(ControlPlaneClientError);
  });
});

describe('ControlPlaneClient.createRunFeedback', () => {
  const feedbackItem = {
    id: 'fb_1', runId: 'run_1',
    owner: { kind: 'human', id: 'user_1', tenantId: 'tenant_1', displayName: 'Phoebe' },
    tenant: 'tenant_1', target: 'artifact', status: 'open',
    title: 'Scope unclear', body: 'Please clarify.',
    thread: [{ id: 'th_1', author: { kind: 'human', id: 'user_1', tenantId: 'tenant_1', displayName: 'Phoebe' }, body: 'Please clarify.', createdAt: '2026-06-12T00:00:00.000Z' }],
    createdAt: '2026-06-12T00:00:00.000Z', updatedAt: '2026-06-12T00:00:00.000Z'
  };

  it('calls POST /v1/runs/:id/feedback and parses created feedback', async () => {
    const mockFetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 201,
      json: async () => feedbackItem
    });
    const client = createControlPlaneClient({
      baseUrl: 'http://localhost:3000',
      bearerToken: 'test-token',
      fetch: mockFetch
    });
    const result = await client.createRunFeedback('run_1', {
      target: 'artifact',
      title: 'Scope unclear',
      body: 'Please clarify.'
    });
    expect(mockFetch).toHaveBeenCalledWith(
      expect.objectContaining({ href: expect.stringContaining('/v1/runs/run_1/feedback') }),
      expect.objectContaining({ method: 'POST' })
    );
    expect(result.id).toBe('fb_1');
    expect(result.status).toBe('open');
  });

  const implementationRequest = { target: 'implementation' as const, title: 'Help text', body: 'Fix the typo.' };
  const implementationFeedback = {
    ...feedbackItem,
    runId: 'run/1',
    ...implementationRequest,
    thread: [{ ...feedbackItem.thread[0], body: implementationRequest.body }]
  };

  it('posts unanchored implementation feedback on the encoded run URL and parses the 201 response', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json(implementationFeedback, { status: 201 }));
    const client = createControlPlaneClient({ baseUrl: 'http://localhost:3000', bearerToken: 'test-token', fetch });

    await expect(client.createRunFeedback('run/1', implementationRequest)).resolves.toEqual(implementationFeedback);
    expect(fetch).toHaveBeenCalledExactlyOnceWith(new URL('http://localhost:3000/v1/runs/run%2F1/feedback'), {
      method: 'POST',
      headers: { authorization: 'Bearer test-token', 'content-type': 'application/json' },
      body: JSON.stringify(implementationRequest)
    });
  });

  it('requires HTTP 201 and valid feedback on implementation creation', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json(implementationFeedback, { status: 200 }))
      .mockResolvedValueOnce(Response.json({ ...implementationFeedback, tenant: 'wrong_tenant' }, { status: 201 }));
    const client = createControlPlaneClient({ baseUrl: 'http://localhost:3000', bearerToken: 'test-token', fetch });

    await expect(client.createRunFeedback('run/1', implementationRequest)).rejects.toThrow('Expected 201');
    await expect(client.createRunFeedback('run/1', implementationRequest)).rejects.toMatchObject({ name: 'ZodError' });
  });

  it('rejects an anchor on implementation feedback before sending', async () => {
    const mockFetch = vi.fn();
    const client = createControlPlaneClient({
      baseUrl: 'http://localhost:3000',
      bearerToken: 'test-token',
      fetch: mockFetch
    });
    const anchoredRequest = { ...implementationRequest, anchor: { kind: 'artifact', artifactId: 'art_1' } };
    await expect(client.createRunFeedback('run_1', anchoredRequest)).rejects.toMatchObject({ name: 'ZodError' });
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('throws ControlPlaneClientError on error response', async () => {
    const mockFetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 404,
      json: async () => ({ error: { code: 'not_found', message: 'Run not found.' } })
    });
    const client = createControlPlaneClient({
      baseUrl: 'http://localhost:3000',
      bearerToken: 'test-token',
      fetch: mockFetch
    });
    await expect(client.createRunFeedback('run_1', {
      target: 'artifact',
      title: 'Title',
      body: 'Body'
    })).rejects.toBeInstanceOf(ControlPlaneClientError);
  });
});

describe('ControlPlaneClient.listRunFeedback', () => {
  it('calls GET /v1/runs/:id/feedback and parses feedback list', async () => {
    const listResponse = { feedback: [] };
    const mockFetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => listResponse
    });
    const client = createControlPlaneClient({
      baseUrl: 'http://localhost:3000',
      bearerToken: 'test-token',
      fetch: mockFetch
    });
    const result = await client.listRunFeedback('run_1');
    expect(mockFetch).toHaveBeenCalledWith(
      expect.objectContaining({ href: expect.stringContaining('/v1/runs/run_1/feedback') }),
      expect.objectContaining({ method: 'GET' })
    );
    expect(result.feedback).toHaveLength(0);
  });

  it('throws ControlPlaneClientError on error response', async () => {
    const mockFetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 404,
      json: async () => ({ error: { code: 'not_found', message: 'Run not found.' } })
    });
    const client = createControlPlaneClient({
      baseUrl: 'http://localhost:3000',
      bearerToken: 'test-token',
      fetch: mockFetch
    });
    await expect(client.listRunFeedback('run_1')).rejects.toBeInstanceOf(ControlPlaneClientError);
  });
});

describe('ControlPlaneClient.replyToRun', () => {
  const replyRun = {
    id: 'run_1', topicId: 'topic_1',
    owner: { kind: 'human' as const, id: 'user_1', tenantId: 'org_1' },
    tenant: 'org_1', workKind: 'feature', currentStep: 'implementation.plan',
    waitingOn: 'system' as const,
    terminal: false,
    createdAt: '2026-06-08T00:00:00.000Z', updatedAt: '2026-06-08T00:00:00.000Z'
  };

  it('sends and parses run replies', async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify({
      run: replyRun,
      classification: { directive: 'advance', target: 'artifact' }
    }), { status: 200, headers: { 'content-type': 'application/json' } }));
    const client = createControlPlaneClient({ baseUrl: 'https://api.test', bearerToken: 'token', fetch });

    const response = await client.replyToRun('run_1', { kind: 'approve', body: 'Looks good.' });

    expect(fetch).toHaveBeenCalledWith(new URL('https://api.test/v1/runs/run_1/replies'), expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({ kind: 'approve', body: 'Looks good.' })
    }));
    expect(response.classification).toEqual({ directive: 'advance', target: 'artifact' });
    expect(response).not.toHaveProperty('nextBuildConversation');
  });

  it('validates reply requests before sending', async () => {
    const fetch = vi.fn();
    const client = createControlPlaneClient({ baseUrl: 'https://api.test', bearerToken: 'token', fetch });

    await expect(client.replyToRun('run_1', { kind: 'answer', body: 'No movement.' } as never)).rejects.toThrow();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('propagates non-2xx reply errors', async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify({ error: { code: 'invalid_transition', message: 'Unsupported reply kind.' } }), {
      status: 400,
      headers: { 'content-type': 'application/json' }
    }));
    const client = createControlPlaneClient({ baseUrl: 'https://api.test', bearerToken: 'token', fetch });

    await expect(client.replyToRun('run_1', { kind: 'guidance', body: 'Use option A.' })).rejects.toMatchObject({ status: 400 });
  });

  it('parses guidance reply responses', async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify({
      run: replyRun,
      classification: { directive: 'advance', pauseKind: 'convergence_escalation' },
      nextBuildConversation: 'fresh'
    }), { status: 200, headers: { 'content-type': 'application/json' } }));
    const client = createControlPlaneClient({ baseUrl: 'https://api.test', bearerToken: 'token', fetch });

    const response = await client.replyToRun('run_1', { kind: 'guidance', body: 'Use A.' });

    expect(response.classification).toMatchObject({ directive: 'advance', pauseKind: 'convergence_escalation' });
    expect(response.nextBuildConversation).toBe('fresh');
  });

  it('rejects invalid reply responses', async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify({
      run: replyRun,
      classification: { directive: 'jump' }
    }), { status: 200, headers: { 'content-type': 'application/json' } }));
    const client = createControlPlaneClient({ baseUrl: 'https://api.test', bearerToken: 'token', fetch });

    await expect(client.replyToRun('run_1', { kind: 'approve' })).rejects.toThrow();
  });
});

describe('ControlPlaneClient.recoverRun', () => {
  const recoveredRun = {
    id: 'run_1', topicId: 'topic_1',
    owner: { kind: 'human' as const, id: 'user_1', tenantId: 'org_1' },
    tenant: 'org_1', workKind: 'feature', currentStep: 'implementation.build',
    waitingOn: 'ai' as const, terminal: false,
    createdAt: '2026-10-28T00:00:00.000Z', updatedAt: '2026-10-28T00:00:00.000Z'
  };

  it('sends resume and parses the response', async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify({ run: recoveredRun, mode: 'resume' }), { status: 200, headers: { 'content-type': 'application/json' } }));
    const client = createControlPlaneClient({ baseUrl: 'https://api.test', bearerToken: 'token', fetch });

    const response = await client.recoverRun('run_1', { mode: 'resume' });

    expect(fetch).toHaveBeenCalledWith(new URL('https://api.test/v1/runs/run_1/recover'), expect.objectContaining({
      method: 'POST',
      body: JSON.stringify({ mode: 'resume' })
    }));
    expect(response).toEqual({ run: recoveredRun, mode: 'resume' });
  });

  it('sends start_over and parses the response', async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify({ run: { ...recoveredRun, currentStep: 'spec.author' }, mode: 'start_over' }), { status: 200, headers: { 'content-type': 'application/json' } }));
    const client = createControlPlaneClient({ baseUrl: 'https://api.test', bearerToken: 'token', fetch });

    const response = await client.recoverRun('run_1', { mode: 'start_over' });

    expect(response.mode).toBe('start_over');
  });

  it('sends an empty body when the request is omitted', async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify({ run: recoveredRun, mode: 'resume' }), { status: 200, headers: { 'content-type': 'application/json' } }));
    const client = createControlPlaneClient({ baseUrl: 'https://api.test', bearerToken: 'token', fetch });

    await client.recoverRun('run_1');

    expect(fetch).toHaveBeenCalledWith(new URL('https://api.test/v1/runs/run_1/recover'), expect.objectContaining({
      body: JSON.stringify({})
    }));
  });

  it('propagates conflict errors', async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify({ error: { code: 'conflict', message: 'run_branch_missing' } }), { status: 409, headers: { 'content-type': 'application/json' } }));
    const client = createControlPlaneClient({ baseUrl: 'https://api.test', bearerToken: 'token', fetch });

    await expect(client.recoverRun('run_1', { mode: 'resume' })).rejects.toMatchObject({ status: 409 });
  });

  it('rejects invalid recovery requests before sending', async () => {
    const fetch = vi.fn();
    const client = createControlPlaneClient({ baseUrl: 'https://api.test', bearerToken: 'token', fetch });

    await expect(client.recoverRun('run_1', { mode: 'retry' } as never)).rejects.toThrow();
    expect(fetch).not.toHaveBeenCalled();
  });
});

describe('ControlPlaneClient.appendRunFeedbackThreadReply', () => {
  const feedbackItem = {
    id: 'fb_1', runId: 'run_1',
    owner: { kind: 'human', id: 'user_1', tenantId: 'tenant_1', displayName: 'Phoebe' },
    tenant: 'tenant_1', target: 'artifact', status: 'open',
    title: 'Scope unclear', body: 'Please clarify.',
    thread: [
      { id: 'th_1', author: { kind: 'human', id: 'user_1', tenantId: 'tenant_1', displayName: 'Phoebe' }, body: 'Please clarify.', createdAt: '2026-06-12T00:00:00.000Z' },
      { id: 'th_2', author: { kind: 'human', id: 'user_1', tenantId: 'tenant_1', displayName: 'Phoebe' }, body: 'Reply', createdAt: '2026-06-14T00:00:00.000Z' }
    ],
    createdAt: '2026-06-12T00:00:00.000Z', updatedAt: '2026-06-14T00:00:00.000Z'
  };

  it('appendRunFeedbackThreadReply sends POST to the correct URL', async () => {
    const mockFetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => feedbackItem
    });
    const client = createControlPlaneClient({
      baseUrl: 'http://localhost:3000',
      bearerToken: 'test-token',
      fetch: mockFetch
    });
    const result = await client.appendRunFeedbackThreadReply('run_1', 'fb_1', { body: 'Reply' });
    expect(mockFetch).toHaveBeenCalledWith(
      expect.objectContaining({ href: expect.stringContaining('/v1/runs/run_1/feedback/fb_1/thread') }),
      expect.objectContaining({ method: 'POST', headers: expect.objectContaining({ authorization: 'Bearer test-token' }) })
    );
    expect(result.thread).toHaveLength(2);
  });

  it('throws ControlPlaneClientError on error response', async () => {
    const mockFetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 404,
      json: async () => ({ error: { code: 'not_found', message: 'Feedback not found.' } })
    });
    const client = createControlPlaneClient({
      baseUrl: 'http://localhost:3000',
      bearerToken: 'test-token',
      fetch: mockFetch
    });
    await expect(client.appendRunFeedbackThreadReply('run_1', 'fb_missing', { body: 'Reply' })).rejects.toBeInstanceOf(ControlPlaneClientError);
  });
});

describe('ControlPlaneClient.updateRunFeedback', () => {
  const resolvedItem = {
    id: 'fb_1', runId: 'run_1',
    owner: { kind: 'human', id: 'user_1', tenantId: 'tenant_1', displayName: 'Phoebe' },
    tenant: 'tenant_1', target: 'artifact', status: 'resolved',
    title: 'Scope unclear', body: 'Please clarify.',
    anchor: { kind: 'artifact_range', artifactId: 'art_1', from: 0, to: 5, quotedText: 'Scope', stale: true },
    thread: [
      { id: 'th_1', author: { kind: 'human', id: 'user_1', tenantId: 'tenant_1', displayName: 'Phoebe' }, body: 'Please clarify.', createdAt: '2026-06-12T00:00:00.000Z' },
      { id: 'th_2', author: { kind: 'human', id: 'user_1', tenantId: 'tenant_1', displayName: 'Phoebe' }, body: 'Confirmed.', createdAt: '2026-06-14T00:00:00.000Z' }
    ],
    createdAt: '2026-06-12T00:00:00.000Z', updatedAt: '2026-06-14T00:00:00.000Z'
  };

  it('sends PATCH to /v1/runs/:id/feedback/:feedbackId and parses a response anchor with stale', async () => {
    const mockFetch = vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => resolvedItem });
    const client = createControlPlaneClient({ baseUrl: 'http://localhost:3000', bearerToken: 'test-token', fetch: mockFetch });
    const result = await client.updateRunFeedback('run_1', 'fb_1', { status: 'resolved' });
    expect(mockFetch).toHaveBeenCalledWith(
      expect.objectContaining({ href: expect.stringContaining('/v1/runs/run_1/feedback/fb_1') }),
      expect.objectContaining({ method: 'PATCH', headers: expect.objectContaining({ authorization: 'Bearer test-token' }) })
    );
    expect(result.status).toBe('resolved');
    expect(result.anchor).toMatchObject({ stale: true });
  });

  it('validates the request body before sending (rejects an unknown status)', async () => {
    const mockFetch = vi.fn().mockResolvedValue({ ok: true, status: 200, json: async () => resolvedItem });
    const client = createControlPlaneClient({ baseUrl: 'http://localhost:3000', bearerToken: 'test-token', fetch: mockFetch });
    await expect(client.updateRunFeedback('run_1', 'fb_1', { status: 'addressed' } as never)).rejects.toThrow();
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('throws ControlPlaneClientError on a 409 conflict', async () => {
    const mockFetch = vi.fn().mockResolvedValue({ ok: false, status: 409, json: async () => ({ error: { code: 'conflict', message: 'Not applicable.' } }) });
    const client = createControlPlaneClient({ baseUrl: 'http://localhost:3000', bearerToken: 'test-token', fetch: mockFetch });
    await expect(client.updateRunFeedback('run_1', 'fb_1', { status: 'open', body: 'Reopen.' })).rejects.toBeInstanceOf(ControlPlaneClientError);
  });

  it('accepts the request_changes reply kind through replyToRun typing', async () => {
    const mockFetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({
        run: {
          id: 'run_1', topicId: 'topic_1', owner: { kind: 'human', id: 'user_1', tenantId: 'tenant_1' }, tenant: 'tenant_1',
          workKind: 'feature', currentStep: 'spec.author', waitingOn: 'ai', terminal: false,
          createdAt: '2026-06-12T00:00:00.000Z', updatedAt: '2026-06-12T00:00:00.000Z'
        },
        classification: { directive: 'revise', target: 'artifact' }
      })
    });
    const client = createControlPlaneClient({ baseUrl: 'http://localhost:3000', bearerToken: 'test-token', fetch: mockFetch });
    const response = await client.replyToRun('run_1', { kind: 'request_changes' });
    expect(response.classification.directive).toBe('revise');
    expect(response.classification.createdFeedbackId).toBeUndefined();
  });
});

describe('ControlPlaneClient.reconcilePullRequests', () => {
  it('sends POST to /v1/pull-requests/reconcile with bearer token and returns parsed response', async () => {
    const reconciliationResponse = { checked: 5, merged: 2, closed: 1, failed: 0, timedOut: false };
    const mockFetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => reconciliationResponse
    });
    const client = createControlPlaneClient({
      baseUrl: 'http://localhost:3000',
      bearerToken: 'test-token',
      fetch: mockFetch
    });
    const result = await client.reconcilePullRequests();
    expect(mockFetch).toHaveBeenCalledWith(
      expect.objectContaining({ href: expect.stringContaining('/v1/pull-requests/reconcile') }),
      expect.objectContaining({ method: 'POST', headers: expect.objectContaining({ authorization: 'Bearer test-token' }) })
    );
    expect(result).toEqual(reconciliationResponse);
  });

  it('throws ControlPlaneClientError on non-ok response', async () => {
    const mockFetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 403,
      json: async () => ({ error: { code: 'forbidden', message: 'Forbidden.' } })
    });
    const client = createControlPlaneClient({
      baseUrl: 'http://localhost:3000',
      bearerToken: 'test-token',
      fetch: mockFetch
    });
    await expect(client.reconcilePullRequests()).rejects.toBeInstanceOf(ControlPlaneClientError);
  });
});

describe('control-plane SDK client against a test server', () => {
  let testApp: ReturnType<typeof Fastify> | undefined;

  afterEach(async () => {
    await testApp?.close();
    testApp = undefined;
  });

  const testBearerToken = 'sdk-server-test-token';

  function baseTestDeps() {
    return {
      auth: { bearerToken: testBearerToken },
      policy: { authorize: async () => ({ allowed: true as const }) },
      configurationRecords: {
        create: async () => { throw new Error('not used'); },
        list: async () => [],
        findById: async () => null,
        update: async () => null,
        delete: async () => false
      },
      secrets: { createSecret: async () => { throw new Error('not used'); }, hasSecret: async () => true }
    };
  }

  it('returns degraded health when the health checker reports the database is unreachable', async () => {
    testApp = Fastify({ logger: false });
    await registerControlPlaneRoutes(testApp, {
      ...baseTestDeps(),
      health: { isDatabaseReachable: async () => false },
      probeResources: {
        create: async () => { throw new Error('not used'); },
        findById: async () => null
      }
    });
    await testApp.listen({ port: 0, host: '127.0.0.1' });
    const address = testApp.server.address();
    if (typeof address !== 'object' || address === null) {
      throw new Error('Expected Fastify to listen on a TCP port.');
    }

    const client = createControlPlaneClient({ baseUrl: `http://127.0.0.1:${address.port}` });

    await expect(client.getHealth()).resolves.toEqual({
      status: 'degraded',
      database: { status: 'unreachable' }
    });
  });

  it('calls health, create, read, and 404 paths over HTTP', async () => {
    const stored = new Map<string, ProbeResource>();
    testApp = Fastify({ logger: false });
    await registerControlPlaneRoutes(testApp, {
      ...baseTestDeps(),
      health: { isDatabaseReachable: async () => true },
      probeResources: {
        create: async (input) => {
          const resource = {
            id: 'probe_sdk_server',
            value: input.value,
            createdAt: '2026-06-08T12:00:00.000Z'
          } satisfies ProbeResource;
          stored.set(resource.id, resource);
          return resource;
        },
        findById: async (id) => stored.get(id) ?? null
      }
    });
    await testApp.listen({ port: 0, host: '127.0.0.1' });
    const address = testApp.server.address();
    if (typeof address !== 'object' || address === null) {
      throw new Error('Expected Fastify to listen on a TCP port.');
    }

    const client = createControlPlaneClient({
      baseUrl: `http://127.0.0.1:${address.port}`,
      bearerToken: testBearerToken
    });

    await expect(client.getHealth()).resolves.toEqual({
      status: 'ok',
      database: { status: 'reachable' }
    });
    const created = await client.createProbeResource({ value: 'server-backed' });
    expect(created.value).toBe('server-backed');
    await expect(client.getProbeResource(created.id)).resolves.toEqual(created);
    await expect(client.getProbeResource('missing')).rejects.toBeInstanceOf(ControlPlaneClientError);
  });
});

describe('ControlPlaneClient.getPrincipal', () => {
  it('calls GET /v1/principal with bearer header and parses the principal', async () => {
    const principal = { id: 'user-1', kind: 'human', tenantId: 'tenant-1', displayName: 'Phoebe' };
    const mockFetch = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ principal })
    });
    const client = createControlPlaneClient({
      baseUrl: 'http://localhost:3000',
      bearerToken: 'test-token',
      fetch: mockFetch
    });
    const result = await client.getPrincipal();
    expect(result).toEqual({ principal });
    expect(mockFetch).toHaveBeenCalledWith(
      expect.objectContaining({ href: expect.stringContaining('/v1/principal') }),
      expect.objectContaining({ method: 'GET', headers: expect.objectContaining({ authorization: 'Bearer test-token' }) })
    );
  });

  it('throws ControlPlaneClientError with the right status on an error envelope', async () => {
    const mockFetch = vi.fn().mockResolvedValue({
      ok: false,
      status: 401,
      json: async () => ({ error: { code: 'unauthorized', message: 'Unauthorized.' } })
    });
    const client = createControlPlaneClient({
      baseUrl: 'http://localhost:3000',
      bearerToken: 'test-token',
      fetch: mockFetch
    });
    await expect(client.getPrincipal()).rejects.toMatchObject({
      name: 'ControlPlaneClientError',
      status: 401
    });
  });
});

describe('getRunWorkflow', () => {
  const question = {
    workflowId: 'question', workKind: 'question', phases: [],
    steps: [
      { id: 'intake', phase: null, kind: 'work', waitingOn: 'system', roles: [], onPath: true },
      { id: 'question.answer', phase: null, kind: 'work', waitingOn: 'ai', roles: ['implementer'], onPath: true },
      { id: 'done', phase: null, kind: 'terminal', waitingOn: 'none', roles: [], onPath: true },
      { id: 'canceled', phase: null, kind: 'terminal', waitingOn: 'none', roles: [], onPath: false },
      { id: 'failed', phase: null, kind: 'terminal', waitingOn: 'none', roles: [], onPath: false }
    ],
    transitions: [
      { from: 'intake', directive: 'advance', to: 'question.answer' },
      { from: 'question.answer', directive: 'advance', to: 'done' }
    ]
  };

  function setup(body: unknown) {
    const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json(body));
    const client = createControlPlaneClient({ baseUrl: 'http://localhost:3000', bearerToken: 'sdk-token', fetch });
    return { client, fetch };
  }

  it('reads and parses an authenticated workflow response', async () => {
    const { client, fetch } = setup(question);
    await expect(client.getRunWorkflow('run/1')).resolves.toEqual(question);
    expect(fetch).toHaveBeenCalledExactlyOnceWith(new URL('http://localhost:3000/v1/runs/run%2F1/workflow'), {
      method: 'GET', headers: { authorization: 'Bearer sdk-token' }
    });
  });

  it.each([
    { ...question, workflowId: '' },
    { ...question, phases: [{ id: 'spec', label: '   ', steps: [] }] },
    { ...question, history: [] },
    { ...question, steps: [{ ...question.steps[0], unexpected: true }] },
    { ...question, transitions: [{ from: 'intake', directive: 'cancel', to: 'canceled' }] }
  ])('rejects malformed workflow success bodies', async (body) => {
    const { client } = setup(body);
    await expect(client.getRunWorkflow('run_1')).rejects.toMatchObject({ name: 'ZodError' });
  });
});
