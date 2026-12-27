import * as apiContract from '@autocatalyst/api-contract';
import { reviewedSpecCompletionStub } from './spec-completion.test-helper.js';
import { ReviewedLiveConversations } from './reviewed-live-conversations.js';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { appendFile, chmod, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

import { describe, expect, it, vi } from 'vitest';

import {
  configurationRecordListResponseSchema,
  configurationRecordResponseSchema,
  convergenceCheckpointSchema,
  createProbeResourceSuccessStatusCode,
  createConversationWithFirstRunResponseSchema,
  createSecretResponseSchema,
  degradedHealthStatusCode,
  errorResponseSchema,
  feedbackSchema,
  healthResponseSchema,
  principalDiagnosticResponseSchema,
  probeResourceCollectionPath,
  probeResourceSchema,
  runFeedbackListResponseSchema,
  runListResponseSchema,
  runReplyResponseSchema,
  runSchema,
  type Principal,
  runSpecResponseSchema,
  runSessionListResponseSchema,
  runStepListResponseSchema,
  type JsonValue,
  type RunnerEvent
} from '@autocatalyst/api-contract';
import {
  addressFeedback,
  buildImplementationBuildTaskInputs,
  buildProviderAdapterKey,
  createExtensionRegistryCatalog,
  createLayeredConvergenceEngine,
  defaultReviewerWorkspacePolicy,
  hardcodedDevelopmentPrincipal,
  type ControlPlaneService,
  type ConvergenceEngine,
  type ConvergenceEngineInput,
  type FeedbackLifecycleDependencies,
  type ModelRoutingResolution,
  type PolicyDecisionInput,
  type ProviderCompositionResult,
  type RunUnitOfWork
} from '@autocatalyst/core';
import {
  claudeAgentAdapterId,
  claudeProviderKind,
  createClaudeAgentAdapter,
  type ClaudeNativeEvent
} from '@autocatalyst/claude-agent-adapter';
import {
  createOpenAIAgentAdapter
} from '@autocatalyst/openai-agent-adapter';
import {
  asInternalSqliteDatabase,
  createDrizzleDomainRepositories,
  createSqliteDatabase,
  DrizzleConfigurationRecordRepository,
  DrizzleConversationIngressRepository,
  DrizzleRepairLaneRepository,
  migrateSqliteDatabase,
  SqliteSecretStore
} from '@autocatalyst/persistence';
import { provisionWorkspace } from '@autocatalyst/execution';

import { createFakeLaunchHarness } from './fake/launch-harness.js';
import { createRunWorkspaceGitPort } from './run-workspace-git-port.js';
import { createControlPlaneServer, startControlPlaneServer } from './server.js';

const BEARER_TOKEN = 'integration-token';
const MASTER_SECRET = 'integration-master-secret';

async function withTempDatabasePath(run: (databasePath: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(join(tmpdir(), 'autocatalyst-integration-'));
  try {
    await run(join(directory, 'control-plane.sqlite'));
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

describe('control-plane integration', () => {
  it('checks health, creates and reads a probe resource, and survives restart', async () => {
    await withTempDatabasePath(async (databasePath) => {
      const first = await startControlPlaneServer({ autoDispatch: { enabled: false },
        port: 0,
        databasePath,
        bearerToken: BEARER_TOKEN,
        masterSecret: MASTER_SECRET
      });
      const baseUrl = `http://127.0.0.1:${first.port}`;

      const health = await fetch(`${baseUrl}/health`);
      expect(health.status).toBe(200);
      expect(healthResponseSchema.parse(await health.json())).toEqual({
        status: 'ok',
        database: { status: 'reachable' }
      });

      const create = await fetch(`${baseUrl}${probeResourceCollectionPath}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${BEARER_TOKEN}`
        },
        body: JSON.stringify({ value: 'restart durable' })
      });
      expect(create.status).toBe(createProbeResourceSuccessStatusCode);
      const created = probeResourceSchema.parse(await create.json());

      const read = await fetch(`${baseUrl}${probeResourceCollectionPath}/${created.id}`, {
        headers: { authorization: `Bearer ${BEARER_TOKEN}` }
      });
      expect(read.status).toBe(200);
      expect(probeResourceSchema.parse(await read.json())).toEqual(created);

      await first.close();

      const second = await startControlPlaneServer({ autoDispatch: { enabled: false },
        port: 0,
        databasePath,
        bearerToken: BEARER_TOKEN,
        masterSecret: MASTER_SECRET
      });
      const restartedRead = await fetch(
        `http://127.0.0.1:${second.port}${probeResourceCollectionPath}/${created.id}`,
        { headers: { authorization: `Bearer ${BEARER_TOKEN}` } }
      );
      expect(restartedRead.status).toBe(200);
      expect(probeResourceSchema.parse(await restartedRead.json())).toEqual(created);
      await second.close();
    });
  });

  it('exposes a real SSE stream that remains open until the test closes it', async () => {
    await withTempDatabasePath(async (databasePath) => {
      const handle = await startControlPlaneServer({ autoDispatch: { enabled: false },
        port: 0,
        databasePath,
        bearerToken: BEARER_TOKEN,
        masterSecret: MASTER_SECRET
      });
      const controller = new AbortController();

      try {
        const response = await fetch(`http://127.0.0.1:${handle.port}/v1/events`, {
          signal: controller.signal,
          headers: { authorization: `Bearer ${BEARER_TOKEN}` }
        });

        expect(response.status).toBe(200);
        expect(response.headers.get('content-type')).toMatch(/^text\/event-stream/u);
        expect(response.headers.get('cache-control')).toContain('no-cache');
        expect(response.body).not.toBeNull();
        controller.abort();
      } finally {
        await handle.close();
      }
    });
  });

  it('returns degraded health when injected health checker reports unreachable', async () => {
    await withTempDatabasePath(async (databasePath) => {
      const app = await createControlPlaneServer({ autoDispatch: { enabled: false },
        databasePath,
        bearerToken: BEARER_TOKEN,
        masterSecret: MASTER_SECRET,
        health: { isDatabaseReachable: async () => false }
      });

      const response = await app.inject({ method: 'GET', url: '/health' });
      expect(response.statusCode).toBe(degradedHealthStatusCode);
      expect(healthResponseSchema.parse(response.json())).toEqual({
        status: 'degraded',
        database: { status: 'unreachable' }
      });

      await app.close();
    });
  });
});

describe('principal and policy integration', () => {
  it('resolves the hardcoded principal and consults policy on authenticated requests', async () => {
    await withTempDatabasePath(async (databasePath) => {
      const policyCalls: PolicyDecisionInput[] = [];
      const app = await createControlPlaneServer({ autoDispatch: { enabled: false },
        databasePath,
        bearerToken: 'integration-token',
        masterSecret: 'integration-master-secret',
        policy: { authorize: async (input) => { policyCalls.push(input); return { allowed: true }; } }
      });

      const response = await app.inject({
        method: 'GET',
        url: '/v1/principal',
        headers: { authorization: 'Bearer integration-token' }
      });
      expect(response.statusCode).toBe(200);
      expect(principalDiagnosticResponseSchema.parse(response.json())).toEqual({
        principal: hardcodedDevelopmentPrincipal
      });
      expect(policyCalls).toHaveLength(1);
      expect(policyCalls[0].action).toBe('principal.diagnostic.read');
      expect(policyCalls[0].principal).toEqual(hardcodedDevelopmentPrincipal);

      await app.close();
    });
  });

  it('rejects unauthenticated requests to /v1/principal with 401', async () => {
    await withTempDatabasePath(async (databasePath) => {
      const app = await createControlPlaneServer({ autoDispatch: { enabled: false },
        databasePath,
        bearerToken: 'integration-token',
        masterSecret: 'integration-master-secret'
      });

      const missingAuth = await app.inject({ method: 'GET', url: '/v1/principal' });
      expect(missingAuth.statusCode).toBe(401);

      const wrongToken = await app.inject({
        method: 'GET',
        url: '/v1/principal',
        headers: { authorization: 'Bearer wrong-token' }
      });
      expect(wrongToken.statusCode).toBe(401);

      await app.close();
    });
  });
});

describe('configuration record CRUD integration', () => {
  it('creates, reads, lists, updates, and deletes configuration records', async () => {
    await withTempDatabasePath(async (databasePath) => {
      const app = await createControlPlaneServer({ autoDispatch: { enabled: false },
        databasePath,
        bearerToken: 'integration-token',
        masterSecret: 'integration-master-secret'
      });
      const authHeaders = { authorization: 'Bearer integration-token' };

      // Create
      const createResp = await app.inject({
        method: 'POST',
        url: '/v1/configuration-records',
        headers: authHeaders,
        payload: {
          kind: 'provider_profile',
          providerKind: 'model_runner',
          adapterId: 'openai',
          settings: { profileName: 'default' }
        }
      });
      expect(createResp.statusCode).toBe(201);
      const created = configurationRecordResponseSchema.parse(createResp.json());
      expect(created.id).toMatch(/^cfg_/u);

      // Read
      const readResp = await app.inject({
        method: 'GET',
        url: `/v1/configuration-records/${created.id}`,
        headers: authHeaders
      });
      expect(readResp.statusCode).toBe(200);
      expect(configurationRecordResponseSchema.parse(readResp.json())).toEqual(created);

      // List
      const listResp = await app.inject({ method: 'GET', url: '/v1/configuration-records', headers: authHeaders });
      expect(listResp.statusCode).toBe(200);
      expect(configurationRecordListResponseSchema.parse(listResp.json()).records).toHaveLength(1);

      // Update
      const patchResp = await app.inject({
        method: 'PATCH',
        url: `/v1/configuration-records/${created.id}`,
        headers: authHeaders,
        payload: { kind: 'provider_profile', providerKind: 'updated_runner' }
      });
      expect(patchResp.statusCode).toBe(200);
      const updated = configurationRecordResponseSchema.parse(patchResp.json());
      expect(updated.providerKind).toBe('updated_runner');

      // Invalid create
      const badCreate = await app.inject({
        method: 'POST',
        url: '/v1/configuration-records',
        headers: authHeaders,
        payload: { kind: 'provider_profile', providerKind: 'x', adapterId: 'y', settings: { profileName: '' } }
      });
      expect(badCreate.statusCode).toBe(400);
      expect(errorResponseSchema.parse(badCreate.json()).error.code).toBe('validation_error');

      // Delete
      const deleteResp = await app.inject({
        method: 'DELETE',
        url: `/v1/configuration-records/${created.id}`,
        headers: authHeaders
      });
      expect(deleteResp.statusCode).toBe(204);

      // Read after delete
      const afterDelete = await app.inject({
        method: 'GET',
        url: `/v1/configuration-records/${created.id}`,
        headers: authHeaders
      });
      expect(afterDelete.statusCode).toBe(404);

      await app.close();
    });
  });
});

describe('secret handle separation integration', () => {
  it('stores a secret and references it from a config record without exposing the value', async () => {
    await withTempDatabasePath(async (databasePath) => {
      const app = await createControlPlaneServer({ autoDispatch: { enabled: false },
        databasePath,
        bearerToken: 'integration-token',
        masterSecret: 'integration-master-secret'
      });
      const authHeaders = { authorization: 'Bearer integration-token' };
      const secretValue = 'sk-integration-secret';

      // Create secret
      const secretResp = await app.inject({
        method: 'POST',
        url: '/v1/secrets',
        headers: authHeaders,
        payload: { value: secretValue }
      });
      expect(secretResp.statusCode).toBe(201);
      const { handle } = createSecretResponseSchema.parse(secretResp.json());
      expect(handle).toMatch(/^sec_[A-Za-z0-9_-]{32}$/u);
      expect(secretResp.body).not.toContain(secretValue);

      // Create config record referencing the handle
      const configResp = await app.inject({
        method: 'POST',
        url: '/v1/configuration-records',
        headers: authHeaders,
        payload: {
          kind: 'provider_profile',
          providerKind: 'model_runner',
          adapterId: 'openai',
          settings: { profileName: 'default', credentialSecretHandle: handle }
        }
      });
      expect(configResp.statusCode).toBe(201);
      const configRecord = configurationRecordResponseSchema.parse(configResp.json());

      // Read config record - should include handle but NOT secret value
      const readResp = await app.inject({
        method: 'GET',
        url: `/v1/configuration-records/${configRecord.id}`,
        headers: authHeaders
      });
      expect(readResp.statusCode).toBe(200);
      expect(readResp.body).toContain(handle);
      expect(readResp.body).not.toContain(secretValue);

      await app.close();

      // Verify secret value is NOT stored plaintext in the database
      const db = createSqliteDatabase({ path: databasePath });
      const internal = asInternalSqliteDatabase(db);

      const configRows = internal.client
        .prepare('SELECT settings_json FROM configuration_records')
        .all() as Array<{ settings_json: string }>;
      for (const row of configRows) {
        expect(row.settings_json).not.toContain(secretValue);
      }

      const secretRows = internal.client
        .prepare('SELECT ciphertext FROM secrets WHERE handle = ?')
        .all(handle) as Array<{ ciphertext: string }>;
      expect(secretRows).toHaveLength(1);
      expect(secretRows[0].ciphertext).not.toContain(secretValue);

      db.close();
    });
  });
});

describe('provider startup composition integration', () => {
  it('composes registered-and-resolvable providers from persisted configuration records', async () => {
    await withTempDatabasePath(async (databasePath) => {
      const first = await createControlPlaneServer({ autoDispatch: { enabled: false }, databasePath, bearerToken: BEARER_TOKEN, masterSecret: MASTER_SECRET });
      await first.inject({
        method: 'POST',
        url: '/v1/configuration-records',
        headers: { authorization: `Bearer ${BEARER_TOKEN}` },
        payload: { kind: 'provider_profile', providerKind: 'model_runner', adapterId: 'fake-registered-model', settings: { profileName: 'default' } }
      });
      await first.close();

      let result: ProviderCompositionResult | undefined;
      const second = await createControlPlaneServer({ autoDispatch: { enabled: false },
        databasePath,
        bearerToken: BEARER_TOKEN,
        masterSecret: MASTER_SECRET,
        extensionRegistry: createExtensionRegistryCatalog([
          { providerKind: 'model_runner', adapterId: 'fake-registered-model', displayName: 'Fake registered model', capabilities: ['agent_session'] }
        ]),
        providerAdapters: new Map([
          [buildProviderAdapterKey('model_runner', 'fake-registered-model'), () => ({ kind: 'fake-adapter' })]
        ]),
        onProviderComposition: (compositionResult) => { result = compositionResult; }
      });

      expect(result?.warnings).toEqual([]);
      expect(result?.unresolved).toEqual([]);
      expect(result?.composed).toEqual([
        expect.objectContaining({ providerKind: 'model_runner', adapterId: 'fake-registered-model' })
      ]);
      await second.close();
    });
  });

  it('composes unregistered-but-resolvable providers while reporting advisory warnings', async () => {
    await withTempDatabasePath(async (databasePath) => {
      const first = await createControlPlaneServer({ autoDispatch: { enabled: false }, databasePath, bearerToken: BEARER_TOKEN, masterSecret: MASTER_SECRET });
      await first.inject({
        method: 'POST',
        url: '/v1/configuration-records',
        headers: { authorization: `Bearer ${BEARER_TOKEN}` },
        payload: { kind: 'provider_profile', providerKind: 'model_runner', adapterId: 'fake-unregistered-model', settings: { profileName: 'default' } }
      });
      await first.close();

      let result: ProviderCompositionResult | undefined;
      const second = await createControlPlaneServer({ autoDispatch: { enabled: false },
        databasePath,
        bearerToken: BEARER_TOKEN,
        masterSecret: MASTER_SECRET,
        extensionRegistry: createExtensionRegistryCatalog(),
        providerAdapters: new Map([
          [buildProviderAdapterKey('model_runner', 'fake-unregistered-model'), () => ({ kind: 'fake-adapter' })]
        ]),
        onProviderComposition: (compositionResult) => { result = compositionResult; }
      });

      expect(result?.composed).toHaveLength(1);
      expect(result?.warnings).toEqual([
        expect.objectContaining({ code: 'adapter_not_registered', providerKind: 'model_runner', adapterId: 'fake-unregistered-model' })
      ]);
      expect(result?.unresolved).toEqual([]);
      await second.close();
    });
  });

  it('reports registry-listed-but-unresolved providers without runnable bindings', async () => {
    await withTempDatabasePath(async (databasePath) => {
      const first = await createControlPlaneServer({ autoDispatch: { enabled: false }, databasePath, bearerToken: BEARER_TOKEN, masterSecret: MASTER_SECRET });
      await first.inject({
        method: 'POST',
        url: '/v1/configuration-records',
        headers: { authorization: `Bearer ${BEARER_TOKEN}` },
        payload: { kind: 'provider_profile', providerKind: 'model_runner', adapterId: 'fake-unresolved-model', settings: { profileName: 'default' } }
      });
      await first.close();

      let result: ProviderCompositionResult | undefined;
      const second = await createControlPlaneServer({ autoDispatch: { enabled: false },
        databasePath,
        bearerToken: BEARER_TOKEN,
        masterSecret: MASTER_SECRET,
        extensionRegistry: createExtensionRegistryCatalog([
          { providerKind: 'model_runner', adapterId: 'fake-unresolved-model', displayName: 'Fake unresolved', capabilities: [] }
        ]),
        onProviderComposition: (compositionResult) => { result = compositionResult; }
      });

      expect(result?.composed).toEqual([]);
      expect(result?.warnings).toEqual([]);
      expect(result?.unresolved).toEqual([
        expect.objectContaining({ providerKind: 'model_runner', adapterId: 'fake-unresolved-model', reason: 'adapter_not_found' })
      ]);
      await second.close();
    });
  });

  it('returns empty composition arrays when no provider records exist', async () => {
    await withTempDatabasePath(async (databasePath) => {
      let result: ProviderCompositionResult | undefined;
      const app = await createControlPlaneServer({ autoDispatch: { enabled: false },
        databasePath,
        bearerToken: BEARER_TOKEN,
        masterSecret: MASTER_SECRET,
        onProviderComposition: (compositionResult) => { result = compositionResult; }
      });

      expect(result).toEqual({ composed: [], warnings: [], unresolved: [] });
      await app.close();
    });
  });

  it('proves orchestrator ingress end-to-end over the network: POST conversation, GET run, GET steps, SSE event after tick', { timeout: 60000 }, async () => {
    await withTempDatabasePath(async (databasePath) => {
      // Seed a project directly in the SQLite file before starting the server.
      const seedDb = createSqliteDatabase({ path: databasePath });
      await migrateSqliteDatabase(seedDb);
      const seedRepos = createDrizzleDomainRepositories(seedDb);
      const project = await seedRepos.projects.create({
        owner: hardcodedDevelopmentPrincipal,
        tenant: hardcodedDevelopmentPrincipal.tenantId,
        displayName: 'P',
        repoUrl: 'https://example.test',
        hostRepository: { provider: 'github', owner: 'test', name: 'repo' },
        workspaceRootOverride: null,
        issueTrackerSetting: null,
        codeHostSetting: null,
        credentialRefs: []
      });
      seedDb.close();

      const unitOfWork: RunUnitOfWork = { run: async () => ({ directive: 'advance' }) };
      let controlPlane: ControlPlaneService | undefined;

      const handle = await startControlPlaneServer({ autoDispatch: { enabled: false },
        port: 0,
        databasePath,
        bearerToken: BEARER_TOKEN,
        masterSecret: MASTER_SECRET,
        runConcurrency: 2,
        unitOfWork,
        onControlPlaneReady: (service) => {
          controlPlane = service;
        }
      });

      try {
        if (controlPlane === undefined) {
          throw new Error('control-plane service was not exposed via onControlPlaneReady');
        }
        const captured = controlPlane;
        const baseUrl = `http://127.0.0.1:${handle.port}`;
        const authHeaders = { authorization: `Bearer ${BEARER_TOKEN}` };

        // POST /v1/conversations
        const createResp = await fetch(`${baseUrl}/v1/conversations`, {
          method: 'POST',
          headers: { ...authHeaders, 'content-type': 'application/json' },
          body: JSON.stringify({
            projectId: project.id,
            identity: 'test',
            topic: { title: 'T' },
            submission: { kind: 'free_form', body: 'hello', workKind: 'feature' }
          })
        });
        expect(createResp.status).toBe(201);
        const createBody = (await createResp.json()) as { run: { id: string } };
        const runId = createBody.run.id;
        expect(runId).toMatch(/^run_/u);

        // GET /v1/runs/:id
        const getRunResp = await fetch(`${baseUrl}/v1/runs/${runId}`, { headers: authHeaders });
        const getRunBody = (await getRunResp.json()) as { id: string };
        expect(getRunResp.status).toBe(200);
        expect(getRunBody.id).toBe(runId);

        // GET /v1/runs/:id/steps
        const stepsResp = await fetch(`${baseUrl}/v1/runs/${runId}/steps`, { headers: authHeaders });
        const stepsBody = (await stepsResp.json()) as { steps: Array<{ runId: string }> };
        expect(stepsResp.status).toBe(200);
        expect(stepsBody.steps).toBeInstanceOf(Array);
        expect(stepsBody.steps.length).toBeGreaterThanOrEqual(1);
        expect(stepsBody.steps[0].runId).toBe(runId);

        // Open SSE stream BEFORE triggering tick (live bus does not replay).
        const controller = new AbortController();
        const sseResp = await fetch(`${baseUrl}/v1/runs/${runId}/events`, {
          headers: authHeaders,
          signal: controller.signal
        });
        expect(sseResp.status).toBe(200);
        expect(sseResp.headers.get('content-type')).toMatch(/^text\/event-stream/u);

        // Trigger tick AFTER subscribing.
        const tickPromise = captured.tick({
          principal: hardcodedDevelopmentPrincipal,
          tenant: hardcodedDevelopmentPrincipal.tenantId,
          runId
        });

        // Read SSE frames until we find a `run_state_transition` event.
        const reader = sseResp.body?.getReader();
        if (reader === undefined) {
          throw new Error('SSE response has no body reader');
        }
        const decoder = new TextDecoder();
        let buffer = '';
        let payload: { type: string; runId: string; tenant: string } | undefined;

        const findRunStateTransitionFrame = (): boolean => {
          let frameEnd = buffer.indexOf('\n\n');
          while (frameEnd !== -1) {
            const frame = buffer.slice(0, frameEnd);
            buffer = buffer.slice(frameEnd + 2);
            const lines = frame.split('\n');
            const eventLine = lines.find((line) => line.startsWith('event:'));
            const dataLine = lines.find((line) => line.startsWith('data:'));
            if (
              eventLine !== undefined &&
              dataLine !== undefined &&
              /^event:\s*run_state_transition/u.test(eventLine)
            ) {
              payload = JSON.parse(dataLine.slice('data:'.length).trim()) as {
                type: string;
                runId: string;
                tenant: string;
              };
              return true;
            }
            frameEnd = buffer.indexOf('\n\n');
          }
          return false;
        };

        while (payload === undefined) {
          const result = await reader.read();
          if (result.done) break;
          buffer += decoder.decode(result.value, { stream: true });
          if (findRunStateTransitionFrame()) break;
        }
        await tickPromise;

        expect(payload).toBeDefined();
        expect(payload!.type).toBe('run_state_transition');
        expect(payload!.runId).toBe(runId);
        expect(payload!.tenant).toBe(hardcodedDevelopmentPrincipal.tenantId);

        controller.abort();
        await reader.cancel().catch(() => undefined);
      } finally {
        await handle.close();
      }
    });
  });

  it('auto-dispatches a created run through its steps to a human gate, streaming live transitions over SSE without tick', { timeout: 60000 }, async () => {
    await withTempDatabasePath(async (databasePath) => {
      // Seed a project directly in the SQLite file before starting the server.
      const seedDb = createSqliteDatabase({ path: databasePath });
      await migrateSqliteDatabase(seedDb);
      const seedRepos = createDrizzleDomainRepositories(seedDb);
      const project = await seedRepos.projects.create({
        owner: hardcodedDevelopmentPrincipal,
        tenant: hardcodedDevelopmentPrincipal.tenantId,
        displayName: 'P',
        repoUrl: 'https://example.test',
        hostRepository: { provider: 'github', owner: 'test', name: 'repo' },
        workspaceRootOverride: null,
        issueTrackerSetting: null,
        codeHostSetting: null,
        credentialRefs: []
      });
      seedDb.close();

      // Controlled runner: park the first (intake) dispatch behind a barrier so the test can
      // open the SSE stream before any post-intake transition is published, then advance each
      // step. This drives the REAL push-primary auto-dispatch path — no tick, no injected
      // dispatch. The chore crosses the build and testing-guide steps before reaching the
      // human gate, without the spec-authoring completion that feature/enhancement add.
      let releaseFirstDispatch!: () => void;
      const firstDispatchGate = new Promise<void>((resolve) => { releaseFirstDispatch = resolve; });
      let dispatchCount = 0;
      const unitOfWork: RunUnitOfWork = {
        run: async ({ run }) => {
          dispatchCount += 1;
          if (dispatchCount === 1) {
            await firstDispatchGate;
          }
          if (run.currentStep === 'implementation.testing_guide') {
            return { directive: 'advance', result: { instructions: 'Inspect the build.', items: [{ text: 'Check it manually.' }] } };
          }
          return { directive: 'advance' };
        }
      };

      const handle = await startControlPlaneServer({
        autoDispatch: { enabled: true },
        port: 0,
        databasePath,
        bearerToken: BEARER_TOKEN,
        masterSecret: MASTER_SECRET,
        runConcurrency: 2,
        unitOfWork
      });

      try {
        const baseUrl = `http://127.0.0.1:${handle.port}`;
        const authHeaders = { authorization: `Bearer ${BEARER_TOKEN}` };

        // POST /v1/conversations — create returns immediately (fire-and-return) even though the
        // intake step is parked behind the barrier inside the detached auto-dispatch.
        const createResp = await fetch(`${baseUrl}/v1/conversations`, {
          method: 'POST',
          headers: { ...authHeaders, 'content-type': 'application/json' },
          body: JSON.stringify({
            projectId: project.id,
            identity: 'test',
            topic: { title: 'T' },
            submission: { kind: 'free_form', body: 'hello', workKind: 'chore' }
          })
        });
        expect(createResp.status).toBe(201);
        const runId = ((await createResp.json()) as { run: { id: string } }).run.id;
        expect(runId).toMatch(/^run_/u);

        // Subscribe to the run event stream BEFORE releasing the run, so the post-intake
        // transitions are observed live rather than via replay.
        const controller = new AbortController();
        const sseResp = await fetch(`${baseUrl}/v1/runs/${runId}/events?replay=retained`, {
          headers: authHeaders,
          signal: controller.signal
        });
        expect(sseResp.status).toBe(200);
        expect(sseResp.headers.get('content-type')).toMatch(/^text\/event-stream/u);

        // Let the run advance on its own.
        releaseFirstDispatch();

        const reader = sseResp.body?.getReader();
        if (reader === undefined) {
          throw new Error('SSE response has no body reader');
        }
        const decoder = new TextDecoder();
        let buffer = '';
        const transitionToSteps: string[] = [];

        const drainFrames = (): void => {
          let frameEnd = buffer.indexOf('\n\n');
          while (frameEnd !== -1) {
            const frame = buffer.slice(0, frameEnd);
            buffer = buffer.slice(frameEnd + 2);
            const dataLine = frame.split('\n').find((line) => line.startsWith('data:'));
            if (dataLine !== undefined) {
              const event = JSON.parse(dataLine.slice('data:'.length).trim()) as {
                type: string;
                transition?: { toStep?: string };
              };
              if (event.type === 'run_state_transition' && event.transition?.toStep !== undefined) {
                transitionToSteps.push(event.transition.toStep);
              }
            }
            frameEnd = buffer.indexOf('\n\n');
          }
        };

        // A failed run cannot reach the gate; stop reading and let the assertion report the path.
        while (!transitionToSteps.some(step => step === 'implementation.human_review' || step === 'failed')) {
          const result = await reader.read();
          if (result.done) break;
          buffer += decoder.decode(result.value, { stream: true });
          drainFrames();
        }

        controller.abort();
        await reader.cancel().catch(() => undefined);

        // The run auto-advanced across its system/ai steps and paused at the human gate — all
        // observed live over SSE, with no tick and no injected dispatch.
        expect(transitionToSteps.slice(-7)).toEqual([
          'implementation.plan', 'implementation.integrate_before_build', 'implementation.build',
          'implementation.integrate', 'implementation.verify', 'implementation.testing_guide', 'implementation.human_review'
        ]);

        // The run rests at the gate reporting waiting_on: human.
        const runResp = await fetch(`${baseUrl}/v1/runs/${runId}`, { headers: authHeaders });
        const runBody = (await runResp.json()) as { currentStep: string; waitingOn?: string };
        expect(runResp.status).toBe(200);
        expect(runBody.currentStep).toBe('implementation.human_review');
        expect(runBody.waitingOn).toBe('human');
      } finally {
        await handle.close();
      }
    });
  });

  it('keeps health public and v1 routes protected after composition is wired', async () => {
    await withTempDatabasePath(async (databasePath) => {
      const app = await createControlPlaneServer({ autoDispatch: { enabled: false }, databasePath, bearerToken: BEARER_TOKEN, masterSecret: MASTER_SECRET });

      const health = await app.inject({ method: 'GET', url: '/health' });
      expect(health.statusCode).toBe(200);

      const protectedRoute = await app.inject({ method: 'GET', url: '/v1/principal' });
      expect(protectedRoute.statusCode).toBe(401);
      expect(errorResponseSchema.parse(protectedRoute.json()).error.code).toBe('unauthorized');

      await app.close();
    });
  });
});

// ---------------------------------------------------------------------------
// Real Claude-agent dispatch integration: proves the production composition
// (realRunnerDispatch + delegating execution entry point + Claude adapter)
// drives a run end-to-end while never leaking the resolved secret value.
// ---------------------------------------------------------------------------

const CREDENTIAL_VALUE = 'cred-value-that-must-not-leak';
const ENDPOINT_BASE_URL = 'https://gateway.example.test';

const SUCCESS_EVENTS: readonly ClaudeNativeEvent[] = [
  { type: 'assistant', content: 'I will answer the question.' },
  { type: 'tool_use', tool: { name: 'read_file', input: { path: 'README.md' } } },
  {
    type: 'result',
    result: {
      output: JSON.stringify({ status: 'done', answer: 'Integration test result' }),
      total_tokens: 100,
      input_tokens: 50,
      output_tokens: 50
    }
  }
];

interface CapturedLogEntry {
  readonly stream: 'log' | 'info' | 'warn' | 'error';
  readonly text: string;
}

function captureConsole(): { entries: CapturedLogEntry[]; restore: () => void } {
  const entries: CapturedLogEntry[] = [];
  const originals = {
    log: console.log.bind(console),
    info: console.info.bind(console),
    warn: console.warn.bind(console),
    error: console.error.bind(console)
  };
  const push = (stream: CapturedLogEntry['stream']) => (...args: unknown[]) => {
    entries.push({
      stream,
      text: args
        .map((arg) => (typeof arg === 'string' ? arg : (() => { try { return JSON.stringify(arg); } catch { return String(arg); } })()))
        .join(' ')
    });
  };
  console.log = push('log');
  console.info = push('info');
  console.warn = push('warn');
  console.error = push('error');
  return {
    entries,
    restore() {
      console.log = originals.log;
      console.info = originals.info;
      console.warn = originals.warn;
      console.error = originals.error;
    }
  };
}

async function seedQuestionProject(databasePath: string): Promise<{ projectId: string }> {
  const seedDb = createSqliteDatabase({ path: databasePath });
  await migrateSqliteDatabase(seedDb);
  const seedRepos = createDrizzleDomainRepositories(seedDb);
  const project = await seedRepos.projects.create({
    owner: hardcodedDevelopmentPrincipal,
    tenant: hardcodedDevelopmentPrincipal.tenantId,
    displayName: 'Real Dispatch Project',
    repoUrl: 'https://example.test',
    hostRepository: { provider: 'github', owner: 'test', name: 'repo' },
    workspaceRootOverride: null,
    issueTrackerSetting: null,
    codeHostSetting: null,
    credentialRefs: []
  });
  seedDb.close();
  return { projectId: project.id };
}

async function createLocalGitRepository(root: string): Promise<string> {
  const repoPath = join(root, 'host-repo');
  await mkdir(repoPath, { recursive: true });
  await execFileAsync('git', ['init', '--initial-branch=main'], { cwd: repoPath });
  await execFileAsync('git', ['config', 'user.email', 'integration@example.test'], { cwd: repoPath });
  await execFileAsync('git', ['config', 'user.name', 'Autocatalyst Integration'], { cwd: repoPath });
  await writeFile(join(repoPath, 'README.md'), '# Local host repository\n');
  await execFileAsync('git', ['add', 'README.md'], { cwd: repoPath });
  await execFileAsync('git', ['commit', '-m', 'initial commit'], { cwd: repoPath });
  return repoPath;
}

async function seedFeatureProject(input: {
  readonly databasePath: string;
  readonly repoUrl: string;
  readonly codeHostSetting?: Parameters<ReturnType<typeof createDrizzleDomainRepositories>['projects']['create']>[0]['codeHostSetting'];
}): Promise<{ projectId: string }> {
  const seedDb = createSqliteDatabase({ path: input.databasePath });
  await migrateSqliteDatabase(seedDb);
  const seedRepos = createDrizzleDomainRepositories(seedDb);
  const project = await seedRepos.projects.create({
    owner: hardcodedDevelopmentPrincipal,
    tenant: hardcodedDevelopmentPrincipal.tenantId,
    displayName: 'Real Feature Dispatch Project',
    repoUrl: input.repoUrl,
    hostRepository: { provider: 'github', owner: 'integration', name: 'host-repo' },
    workspaceRootOverride: null,
    issueTrackerSetting: null,
    codeHostSetting: input.codeHostSetting ?? null,
    credentialRefs: []
  });
  seedDb.close();
  return { projectId: project.id };
}

async function createFeatureRun(
  baseUrl: string,
  authHeaders: Record<string, string>,
  projectId: string
): Promise<string> {
  const createResp = await fetch(`${baseUrl}/v1/conversations`, {
    method: 'POST',
    headers: { ...authHeaders, 'content-type': 'application/json' },
    body: JSON.stringify({
      projectId,
      identity: 'real-feature-dispatch-test',
      topic: { title: 'Fix: Load Project Into Dispatch Context' },
      submission: { kind: 'free_form', body: 'please implement this fix', workKind: 'feature' }
    })
  });
  expect(createResp.status).toBe(201);
  const body = (await createResp.json()) as { run: { id: string } };
  return body.run.id;
}

/**
 * Seeds a feature run directly at the `spec.author` step in the database.
 * Bypasses the HTTP run-creation flow (which always starts at `intake`) so
 * the integration test can dispatch `spec.author` with a single tick and
 * avoid the workspace-exists conflict that occurs when the same run is
 * dispatched twice through the real workspace provisioner.
 */
async function seedSpecAuthorRun(input: {
  readonly databasePath: string;
  readonly projectId: string;
}): Promise<{ runId: string }> {
  const seedDb = createSqliteDatabase({ path: input.databasePath });
  await migrateSqliteDatabase(seedDb);
  const ingress = new DrizzleConversationIngressRepository(seedDb);
  const now = new Date().toISOString();
  const result = await ingress.createConversationTopicMessageAndRun({
    conversation: {
      projectId: input.projectId,
      owner: hardcodedDevelopmentPrincipal,
      tenant: hardcodedDevelopmentPrincipal.tenantId,
      identity: 'spec-author-dispatch-test',
      activeTopicId: null
    },
    topic: {
      owner: hardcodedDevelopmentPrincipal,
      tenant: hardcodedDevelopmentPrincipal.tenantId,
      title: 'Fix: Load Project Into Dispatch Context',
      kind: 'main'
    },
    message: {
      owner: hardcodedDevelopmentPrincipal,
      tenant: hardcodedDevelopmentPrincipal.tenantId,
      author: hardcodedDevelopmentPrincipal,
      direction: 'inbound',
      body: 'please implement this fix'
    },
    run: {
      owner: hardcodedDevelopmentPrincipal,
      tenant: hardcodedDevelopmentPrincipal.tenantId,
      workKind: 'feature',
      currentStep: 'spec.author',
      terminal: false
    },
    runStep: {
      phase: 'spec',
      step: 'spec.author',
      role: 'none',
      startedAt: now,
      endedAt: null,
      durationMs: null
    }
  });
  seedDb.close();
  return { runId: result.run.id };
}

async function createQuestionRun(
  baseUrl: string,
  authHeaders: Record<string, string>,
  projectId: string
): Promise<string> {
  const createResp = await fetch(`${baseUrl}/v1/conversations`, {
    method: 'POST',
    headers: { ...authHeaders, 'content-type': 'application/json' },
    body: JSON.stringify({
      projectId,
      identity: 'real-dispatch-test',
      topic: { title: 'Real dispatch topic' },
      submission: { kind: 'free_form', body: 'what is the answer?', workKind: 'question' }
    })
  });
  expect(createResp.status).toBe(201);
  const body = (await createResp.json()) as { run: { id: string } };
  return body.run.id;
}

describe('real Claude agent dispatch', () => {
  it(
    'dispatches a run through the production composition, records the launch env, persists events, and never leaks the credential',
    { timeout: 60000 },
    async () => {
      await withTempDatabasePath(async (databasePath) => {
        const { projectId } = await seedQuestionProject(databasePath);
        const harness = createFakeLaunchHarness();
        const logCapture = captureConsole();

        // Pre-create a placeholder server to mint a profile id we'll inject as
        // the defaultProviderProfileId on the real-dispatch server.
        const bootstrap = await createControlPlaneServer({ autoDispatch: { enabled: false },
          databasePath,
          bearerToken: BEARER_TOKEN,
          masterSecret: MASTER_SECRET
        });
        let profileId: string;
        try {
          const inj = await bootstrap.inject({
            method: 'POST',
            url: '/v1/secrets',
            headers: { authorization: `Bearer ${BEARER_TOKEN}` },
            payload: { value: CREDENTIAL_VALUE }
          });
          expect(inj.statusCode).toBe(201);
          const { handle } = createSecretResponseSchema.parse(inj.json());

          const cfgInj = await bootstrap.inject({
            method: 'POST',
            url: '/v1/configuration-records',
            headers: { authorization: `Bearer ${BEARER_TOKEN}` },
            payload: {
              kind: 'provider_profile',
              providerKind: claudeProviderKind,
              adapterId: claudeAgentAdapterId,
              settings: {
                profileName: 'integration-default',
                credentialSecretHandle: handle,
                endpoint: {
                  baseUrl: ENDPOINT_BASE_URL,
                  authEnvironmentVariable: 'ANTHROPIC_AUTH_TOKEN',
                  requestTimeoutMs: 30000,
                  maxRetries: 2,
                  headersToRewrite: { 'x-gateway': 'enabled' }
                }
              }
            }
          });
          expect(cfgInj.statusCode).toBe(201);
          profileId = configurationRecordResponseSchema.parse(cfgInj.json()).id;
        } finally {
          await bootstrap.close();
        }

        let controlPlane: ControlPlaneService | undefined;
        const handle = await startControlPlaneServer({ autoDispatch: { enabled: false },
          port: 0,
          databasePath,
          bearerToken: BEARER_TOKEN,
          masterSecret: MASTER_SECRET,
          runConcurrency: 1,
          realRunnerDispatch: { enabled: true, defaultProviderProfileId: profileId },
          providerAdapters: new Map([
            [
              buildProviderAdapterKey(claudeProviderKind, claudeAgentAdapterId),
              () =>
                createClaudeAgentAdapter({
                  launchClaudeSession: harness.createLaunch(SUCCESS_EVENTS)
                })
            ]
          ]),
          onControlPlaneReady: (service) => { controlPlane = service; }
        });

        try {
          if (controlPlane === undefined) {
            throw new Error('control-plane service was not exposed via onControlPlaneReady');
          }
          const captured = controlPlane;
          const baseUrl = `http://127.0.0.1:${handle.port}`;
          const authHeaders = { authorization: `Bearer ${BEARER_TOKEN}` };

          // Create a run via the public conversations API.
          const runId = await createQuestionRun(baseUrl, authHeaders, projectId);
          const runResp0 = await fetch(`${baseUrl}/v1/runs/${runId}`, { headers: authHeaders });
          const runBody0 = (await runResp0.json()) as { id: string; currentStep: string };
          const initialStep = runBody0.currentStep;

          // Open SSE BEFORE the tick: the retained event store's replay only
          // returns events strictly after a known cursor, so replay with no
          // cursor returns no events. The live subscription is what surfaces
          // events emitted after we open the stream.
          const sseController = new AbortController();
          const eventsResp = await fetch(`${baseUrl}/v1/runs/${runId}/events`, {
            headers: authHeaders,
            signal: sseController.signal
          });
          expect(eventsResp.status).toBe(200);
          expect(eventsResp.headers.get('content-type')).toMatch(/^text\/event-stream/u);

          // Drive the run through tick() AFTER subscribing.
          const tickPromise = captured.tick({
            principal: hardcodedDevelopmentPrincipal,
            tenant: hardcodedDevelopmentPrincipal.tenantId,
            runId
          });

          const reader = eventsResp.body?.getReader();
          if (reader === undefined) throw new Error('SSE body had no reader');
          const decoder = new TextDecoder();
          let buffer = '';
          let sawStateTransition = false;
          let sawRunnerEvent = false;
          const sseDeadline = setTimeout(() => sseController.abort(), 10000);
          try {
            while (!sawStateTransition || !sawRunnerEvent) {
              const result = await reader.read();
              if (result.done) break;
              buffer += decoder.decode(result.value, { stream: true });
              if (/event:\s*run_state_transition/u.test(buffer)) sawStateTransition = true;
              if (/event:\s*runner_assistant_turn|event:\s*runner_tool_activity/u.test(buffer)) sawRunnerEvent = true;
            }
          } catch {
            // aborted via deadline
          } finally {
            clearTimeout(sseDeadline);
            sseController.abort();
            await reader.cancel().catch(() => undefined);
          }
          await tickPromise;
          expect(sawStateTransition).toBe(true);
          expect(sawRunnerEvent).toBe(true);

          // The fake launch must have been invoked exactly once with the
          // configured endpoint and credential surfaced as env vars.
          expect(harness.records).toHaveLength(1);
          const launch = harness.lastRecord();
          expect(launch.env['ANTHROPIC_BASE_URL']).toBe(ENDPOINT_BASE_URL);
          expect(launch.env['ANTHROPIC_AUTH_TOKEN']).toBe(CREDENTIAL_VALUE);
          // No accidental dual-binding of the credential.
          expect(launch.env['ANTHROPIC_API_KEY']).toBeUndefined();
          expect(launch.prompt.length).toBeGreaterThan(0);
          // Req 6: timeout, retry, and custom header rewrite are forwarded as env vars.
          expect(launch.env['API_TIMEOUT_MS']).toBe('30000');
          expect(launch.env['CLAUDE_CODE_MAX_RETRIES']).toBe('2');
          expect(launch.env['ANTHROPIC_CUSTOM_HEADERS']).toBeDefined();
          expect(launch.env['ANTHROPIC_CUSTOM_HEADERS']).toContain('x-gateway');

          // RunStep must be persisted for the executed step.
          const stepsResp = await fetch(`${baseUrl}/v1/runs/${runId}/steps`, { headers: authHeaders });
          expect(stepsResp.status).toBe(200);
          const stepsBody = (await stepsResp.json()) as {
            steps: Array<{ runId: string; step: string; startedAt: string; endedAt: string | null; checkpointResult: unknown }>;
          };
          expect(stepsBody.steps.length).toBeGreaterThanOrEqual(1);
          expect(stepsBody.steps[0].runId).toBe(runId);
          // Req 11: at least one step must carry a non-empty step identifier and startedAt timestamp,
          // demonstrating the step was executed and persisted with meaningful result data.
          expect(stepsBody.steps[0].step.length).toBeGreaterThan(0);
          expect(stepsBody.steps[0].startedAt).toBeTruthy();
          // checkpointResult is populated on the executed AI step (question.answer) because
          // the delegating entry point uses scratch_file validation mode: the Claude adapter
          // writes step-result.json to the scratch root, and the entry point reads and
          // validates it, storing the result on the RunStep. The intake system step does
          // not have a checkpoint result; find the executed step explicitly.
          const executedStep = stepsBody.steps.find((s) => s.step === 'question.answer');
          expect(executedStep).toBeDefined();
          expect(executedStep!).toHaveProperty('checkpointResult');
          expect(executedStep!.checkpointResult).not.toBeNull();

          // RunStep bounds must close on the real production path: the step the run
          // transitioned out of (e.g. intake) carries a non-null endedAt. No post-hoc backfill.
          const closedStep = stepsBody.steps.find((s) => s.endedAt !== null);
          expect(closedStep).toBeDefined();

          // Durable Session rows must be written by the production recorder path — not injected —
          // and read back through DrizzleSessionRepository.listByRun (via the sessions route)
          // deterministically ordered by the per-run sequence.
          const sessionsResp = await fetch(`${baseUrl}/v1/runs/${runId}/sessions`, { headers: authHeaders });
          expect(sessionsResp.status).toBe(200);
          const sessionsBody = (await sessionsResp.json()) as {
            sessions: Array<{
              runId: string;
              sequence: number;
              model: { provider: string; model: string };
              inferenceSettings: unknown;
              tokens: { input: number; output: number; cacheRead: number; cacheWrite: number };
              usageAvailable: boolean;
              assistantTurnCount: number;
              toolCallCount: number;
              durationMs: number | null;
              outcome: string;
              cost: { usd: number | null; tokens: unknown };
            }>;
          };
          // The executed model go must have produced exactly one durable session row.
          expect(sessionsBody.sessions.length).toBeGreaterThanOrEqual(1);
          const sequences = sessionsBody.sessions.map((s) => s.sequence);
          // Sequence allocation starts at 1, strictly increases, and is unique per run.
          expect(sequences[0]).toBe(1);
          expect(sequences).toEqual([...sequences].sort((a, b) => a - b));
          expect(new Set(sequences).size).toBe(sequences.length);
          const firstSession = sessionsBody.sessions[0];
          expect(firstSession.runId).toBe(runId);
          expect(firstSession.model.model.length).toBeGreaterThan(0);
          expect(typeof firstSession.usageAvailable).toBe('boolean');
          expect(typeof firstSession.assistantTurnCount).toBe('number');
          expect(typeof firstSession.toolCallCount).toBe('number');
          // Raw tokens are embedded in cost.tokens; pricing is intentionally left unset.
          expect(firstSession.cost.usd).toBeNull();
          expect(firstSession.cost.tokens).toEqual(firstSession.tokens);
          expect(['succeeded', 'failed', 'cancelled', 'timeout']).toContain(firstSession.outcome);

          // Run must have transitioned to either the next step or terminal.
          const runResp = await fetch(`${baseUrl}/v1/runs/${runId}`, { headers: authHeaders });
          expect(runResp.status).toBe(200);
          const runBody = (await runResp.json()) as {
            id: string;
            terminal: boolean;
            currentStep: string;
          };
          expect(runBody.terminal === true || runBody.currentStep !== initialStep).toBe(true);

          // The credential value must NEVER appear in captured stdout/stderr.
          const offendingLogs = logCapture.entries.filter((entry) =>
            entry.text.includes(CREDENTIAL_VALUE)
          );
          expect(offendingLogs).toEqual([]);
        } finally {
          logCapture.restore();
          await handle.close();
        }
      });
    }
  );
});

describe('real Claude agent dispatch - failure paths', () => {
  it('fails the run cleanly when the configured defaultProviderProfileId does not exist', async () => {
    await withTempDatabasePath(async (databasePath) => {
      const { projectId } = await seedQuestionProject(databasePath);
      const harness = createFakeLaunchHarness();

      let controlPlane: ControlPlaneService | undefined;
      const handle = await startControlPlaneServer({ autoDispatch: { enabled: false },
        port: 0,
        databasePath,
        bearerToken: BEARER_TOKEN,
        masterSecret: MASTER_SECRET,
        runConcurrency: 1,
        realRunnerDispatch: {
          enabled: true,
          defaultProviderProfileId: 'cfg_does_not_exist_anywhere'
        },
        providerAdapters: new Map([
          [
            buildProviderAdapterKey(claudeProviderKind, claudeAgentAdapterId),
            () =>
              createClaudeAgentAdapter({
                launchClaudeSession: harness.createLaunch(SUCCESS_EVENTS)
              })
          ]
        ]),
        onControlPlaneReady: (service) => { controlPlane = service; }
      });

      try {
        if (controlPlane === undefined) throw new Error('control-plane service not exposed');
        const captured = controlPlane;
        const baseUrl = `http://127.0.0.1:${handle.port}`;
        const authHeaders = { authorization: `Bearer ${BEARER_TOKEN}` };

        const runId = await createQuestionRun(baseUrl, authHeaders, projectId);

        // Tick must NOT crash — the unit of work converts thrown configuration
        // errors into a 'fail' directive that transitions the run.
        await captured.tick({
          principal: hardcodedDevelopmentPrincipal,
          tenant: hardcodedDevelopmentPrincipal.tenantId,
          runId
        });

        // The adapter must never have been launched: profile resolution failed
        // before the runner could call it.
        expect(harness.records).toEqual([]);

        // Run must be terminal (failed).
        const runResp = await fetch(`${baseUrl}/v1/runs/${runId}`, { headers: authHeaders });
        expect(runResp.status).toBe(200);
        const runBody = (await runResp.json()) as { id: string; terminal: boolean };
        expect(runBody.terminal).toBe(true);
      } finally {
        await handle.close();
      }
    });
  });

  it('fails the run cleanly when the profile references a credentialSecretHandle that does not exist', async () => {
    await withTempDatabasePath(async (databasePath) => {
      const { projectId } = await seedQuestionProject(databasePath);

      // Bootstrap server to create a profile whose credentialSecretHandle
      // references a non-existent secret.
      const bootstrap = await createControlPlaneServer({ autoDispatch: { enabled: false },
        databasePath,
        bearerToken: BEARER_TOKEN,
        masterSecret: MASTER_SECRET
      });
      let profileId: string;
      try {
        // Use a syntactically-valid handle that nothing was stored under.
        // Must match the secretHandleSchema regex: ^sec_[A-Za-z0-9_-]{32}$
        const danglingHandle = 'sec_DanglingHandleThatDoesNotExistAA';
        const cfgInj = await bootstrap.inject({
          method: 'POST',
          url: '/v1/configuration-records',
          headers: { authorization: `Bearer ${BEARER_TOKEN}` },
          payload: {
            kind: 'provider_profile',
            providerKind: claudeProviderKind,
            adapterId: claudeAgentAdapterId,
            settings: {
              profileName: 'broken-credential',
              credentialSecretHandle: danglingHandle,
              endpoint: {
                baseUrl: ENDPOINT_BASE_URL,
                authEnvironmentVariable: 'ANTHROPIC_AUTH_TOKEN'
              }
            }
          }
        });
        expect(cfgInj.statusCode).toBe(201);
        profileId = configurationRecordResponseSchema.parse(cfgInj.json()).id;
      } finally {
        await bootstrap.close();
      }

      const harness = createFakeLaunchHarness();
      let controlPlane: ControlPlaneService | undefined;
      const handle = await startControlPlaneServer({ autoDispatch: { enabled: false },
        port: 0,
        databasePath,
        bearerToken: BEARER_TOKEN,
        masterSecret: MASTER_SECRET,
        runConcurrency: 1,
        realRunnerDispatch: { enabled: true, defaultProviderProfileId: profileId },
        providerAdapters: new Map([
          [
            buildProviderAdapterKey(claudeProviderKind, claudeAgentAdapterId),
            () =>
              createClaudeAgentAdapter({
                launchClaudeSession: harness.createLaunch(SUCCESS_EVENTS)
              })
          ]
        ]),
        onControlPlaneReady: (service) => { controlPlane = service; }
      });

      try {
        if (controlPlane === undefined) throw new Error('control-plane service not exposed');
        const captured = controlPlane;
        const baseUrl = `http://127.0.0.1:${handle.port}`;
        const authHeaders = { authorization: `Bearer ${BEARER_TOKEN}` };

        const runId = await createQuestionRun(baseUrl, authHeaders, projectId);

        await captured.tick({
          principal: hardcodedDevelopmentPrincipal,
          tenant: hardcodedDevelopmentPrincipal.tenantId,
          runId
        });

        // Adapter must never have been launched because credential resolution
        // failed inside connection creation.
        expect(harness.records).toEqual([]);

        const runResp = await fetch(`${baseUrl}/v1/runs/${runId}`, { headers: authHeaders });
        expect(runResp.status).toBe(200);
        const runBody = (await runResp.json()) as { id: string; terminal: boolean };
        expect(runBody.terminal).toBe(true);
      } finally {
        await handle.close();
      }
    });
  });

  // Req 7: configuring headersToStrip (without requiredAlterations) degrades but does not fail the run.
  it('run succeeds with degraded capabilities when headersToStrip is set without requiredAlterations', { timeout: 60000 }, async () => {
    await withTempDatabasePath(async (databasePath) => {
      const { projectId } = await seedQuestionProject(databasePath);
      const harness = createFakeLaunchHarness();

      const bootstrap = await createControlPlaneServer({ autoDispatch: { enabled: false },
        databasePath,
        bearerToken: BEARER_TOKEN,
        masterSecret: MASTER_SECRET
      });
      let profileId: string;
      try {
        const inj = await bootstrap.inject({
          method: 'POST',
          url: '/v1/secrets',
          headers: { authorization: `Bearer ${BEARER_TOKEN}` },
          payload: { value: CREDENTIAL_VALUE }
        });
        expect(inj.statusCode).toBe(201);
        const { handle: secretHandle } = createSecretResponseSchema.parse(inj.json());

        const cfgInj = await bootstrap.inject({
          method: 'POST',
          url: '/v1/configuration-records',
          headers: { authorization: `Bearer ${BEARER_TOKEN}` },
          payload: {
            kind: 'provider_profile',
            providerKind: claudeProviderKind,
            adapterId: claudeAgentAdapterId,
            settings: {
              profileName: 'strip-degraded',
              credentialSecretHandle: secretHandle,
              endpoint: {
                baseUrl: ENDPOINT_BASE_URL,
                authEnvironmentVariable: 'ANTHROPIC_AUTH_TOKEN',
                // headersToStrip without requiredAlterations.headerStrip — should degrade, not fail
                headersToStrip: ['x-remove-me']
              }
            }
          }
        });
        expect(cfgInj.statusCode).toBe(201);
        profileId = configurationRecordResponseSchema.parse(cfgInj.json()).id;
      } finally {
        await bootstrap.close();
      }

      let controlPlane: ControlPlaneService | undefined;
      const handle = await startControlPlaneServer({ autoDispatch: { enabled: false },
        port: 0,
        databasePath,
        bearerToken: BEARER_TOKEN,
        masterSecret: MASTER_SECRET,
        runConcurrency: 1,
        realRunnerDispatch: { enabled: true, defaultProviderProfileId: profileId },
        providerAdapters: new Map([
          [
            buildProviderAdapterKey(claudeProviderKind, claudeAgentAdapterId),
            () =>
              createClaudeAgentAdapter({
                launchClaudeSession: harness.createLaunch(SUCCESS_EVENTS)
              })
          ]
        ]),
        onControlPlaneReady: (service) => { controlPlane = service; }
      });

      try {
        if (controlPlane === undefined) throw new Error('control-plane service not exposed');
        const captured = controlPlane;
        const baseUrl = `http://127.0.0.1:${handle.port}`;
        const authHeaders = { authorization: `Bearer ${BEARER_TOKEN}` };

        const runId = await createQuestionRun(baseUrl, authHeaders, projectId);

        await captured.tick({
          principal: hardcodedDevelopmentPrincipal,
          tenant: hardcodedDevelopmentPrincipal.tenantId,
          runId
        });

        // The adapter MUST have been launched (strip degradation does not block launch).
        expect(harness.records.length).toBeGreaterThanOrEqual(1);

        // Run must have advanced (succeeded despite degradation): either terminal or moved to the next step.
        const runResp = await fetch(`${baseUrl}/v1/runs/${runId}`, { headers: authHeaders });
        expect(runResp.status).toBe(200);
        const runBody = (await runResp.json()) as { id: string; terminal: boolean; currentStep: string };
        expect(runBody.terminal === true || runBody.currentStep !== 'intake').toBe(true);
      } finally {
        await handle.close();
      }
    });
  });

  // Req 13: configuring requiredAlterations.headerStrip fails the run without launching the adapter.
  it('fails the run before launch when requiredAlterations.headerStrip is true (unsupported capability)', { timeout: 60000 }, async () => {
    await withTempDatabasePath(async (databasePath) => {
      const { projectId } = await seedQuestionProject(databasePath);
      const harness = createFakeLaunchHarness();

      const bootstrap = await createControlPlaneServer({ autoDispatch: { enabled: false },
        databasePath,
        bearerToken: BEARER_TOKEN,
        masterSecret: MASTER_SECRET
      });
      let profileId: string;
      try {
        const inj = await bootstrap.inject({
          method: 'POST',
          url: '/v1/secrets',
          headers: { authorization: `Bearer ${BEARER_TOKEN}` },
          payload: { value: CREDENTIAL_VALUE }
        });
        expect(inj.statusCode).toBe(201);
        const { handle: secretHandle } = createSecretResponseSchema.parse(inj.json());

        const cfgInj = await bootstrap.inject({
          method: 'POST',
          url: '/v1/configuration-records',
          headers: { authorization: `Bearer ${BEARER_TOKEN}` },
          payload: {
            kind: 'provider_profile',
            providerKind: claudeProviderKind,
            adapterId: claudeAgentAdapterId,
            settings: {
              profileName: 'required-strip-unsupported',
              credentialSecretHandle: secretHandle,
              endpoint: {
                baseUrl: ENDPOINT_BASE_URL,
                authEnvironmentVariable: 'ANTHROPIC_AUTH_TOKEN',
                headersToStrip: ['x-remove-me'],
                requiredAlterations: { headerStrip: true }
              }
            }
          }
        });
        expect(cfgInj.statusCode).toBe(201);
        profileId = configurationRecordResponseSchema.parse(cfgInj.json()).id;
      } finally {
        await bootstrap.close();
      }

      let controlPlane: ControlPlaneService | undefined;
      const handle = await startControlPlaneServer({ autoDispatch: { enabled: false },
        port: 0,
        databasePath,
        bearerToken: BEARER_TOKEN,
        masterSecret: MASTER_SECRET,
        runConcurrency: 1,
        realRunnerDispatch: { enabled: true, defaultProviderProfileId: profileId },
        providerAdapters: new Map([
          [
            buildProviderAdapterKey(claudeProviderKind, claudeAgentAdapterId),
            () =>
              createClaudeAgentAdapter({
                launchClaudeSession: harness.createLaunch(SUCCESS_EVENTS)
              })
          ]
        ]),
        onControlPlaneReady: (service) => { controlPlane = service; }
      });

      try {
        if (controlPlane === undefined) throw new Error('control-plane service not exposed');
        const captured = controlPlane;
        const baseUrl = `http://127.0.0.1:${handle.port}`;
        const authHeaders = { authorization: `Bearer ${BEARER_TOKEN}` };

        const runId = await createQuestionRun(baseUrl, authHeaders, projectId);

        // Tick must NOT crash — the configuration error propagates as a terminal failure.
        await captured.tick({
          principal: hardcodedDevelopmentPrincipal,
          tenant: hardcodedDevelopmentPrincipal.tenantId,
          runId
        });

        // The adapter must never have been launched: the unsupported required capability
        // throws before the launch seam is reached.
        expect(harness.records).toHaveLength(0);

        // Run must be terminal (failed).
        const runResp = await fetch(`${baseUrl}/v1/runs/${runId}`, { headers: authHeaders });
        expect(runResp.status).toBe(200);
        const runBody = (await runResp.json()) as { id: string; terminal: boolean };
        expect(runBody.terminal).toBe(true);
      } finally {
        await handle.close();
      }
    });
  });

  // Req 14: SDK launch failure (retry exhaustion) terminates the run cleanly without crashing.
  it('terminates the run when the SDK launch throws a retry-exhausted error', { timeout: 60000 }, async () => {
    await withTempDatabasePath(async (databasePath) => {
      const { projectId } = await seedQuestionProject(databasePath);
      const harness = createFakeLaunchHarness();
      const logCapture = captureConsole();

      const bootstrap = await createControlPlaneServer({ autoDispatch: { enabled: false },
        databasePath,
        bearerToken: BEARER_TOKEN,
        masterSecret: MASTER_SECRET
      });
      let profileId: string;
      try {
        const inj = await bootstrap.inject({
          method: 'POST',
          url: '/v1/secrets',
          headers: { authorization: `Bearer ${BEARER_TOKEN}` },
          payload: { value: CREDENTIAL_VALUE }
        });
        expect(inj.statusCode).toBe(201);
        const { handle: secretHandle } = createSecretResponseSchema.parse(inj.json());

        const cfgInj = await bootstrap.inject({
          method: 'POST',
          url: '/v1/configuration-records',
          headers: { authorization: `Bearer ${BEARER_TOKEN}` },
          payload: {
            kind: 'provider_profile',
            providerKind: claudeProviderKind,
            adapterId: claudeAgentAdapterId,
            settings: {
              profileName: 'retry-exhausted',
              credentialSecretHandle: secretHandle,
              endpoint: {
                baseUrl: ENDPOINT_BASE_URL,
                authEnvironmentVariable: 'ANTHROPIC_AUTH_TOKEN'
              }
            }
          }
        });
        expect(cfgInj.statusCode).toBe(201);
        profileId = configurationRecordResponseSchema.parse(cfgInj.json()).id;
      } finally {
        await bootstrap.close();
      }

      let controlPlane: ControlPlaneService | undefined;
      const handle = await startControlPlaneServer({ autoDispatch: { enabled: false },
        port: 0,
        databasePath,
        bearerToken: BEARER_TOKEN,
        masterSecret: MASTER_SECRET,
        runConcurrency: 1,
        realRunnerDispatch: { enabled: true, defaultProviderProfileId: profileId },
        providerAdapters: new Map([
          [
            buildProviderAdapterKey(claudeProviderKind, claudeAgentAdapterId),
            () =>
              createClaudeAgentAdapter({
                launchClaudeSession: harness.createRetryExhaustedLaunch()
              })
          ]
        ]),
        onControlPlaneReady: (service) => { controlPlane = service; }
      });

      try {
        if (controlPlane === undefined) throw new Error('control-plane service not exposed');
        const captured = controlPlane;
        const baseUrl = `http://127.0.0.1:${handle.port}`;
        const authHeaders = { authorization: `Bearer ${BEARER_TOKEN}` };

        const runId = await createQuestionRun(baseUrl, authHeaders, projectId);

        // Tick must NOT crash despite the SDK failing.
        await captured.tick({
          principal: hardcodedDevelopmentPrincipal,
          tenant: hardcodedDevelopmentPrincipal.tenantId,
          runId
        });

        // The run must be terminal (failed cleanly).
        const runResp = await fetch(`${baseUrl}/v1/runs/${runId}`, { headers: authHeaders });
        expect(runResp.status).toBe(200);
        const runBody = (await runResp.json()) as { id: string; terminal: boolean };
        expect(runBody.terminal).toBe(true);

        // The credential must not appear in captured logs.
        const offendingLogs = logCapture.entries.filter((entry) =>
          entry.text.includes(CREDENTIAL_VALUE)
        );
        expect(offendingLogs).toEqual([]);
      } finally {
        logCapture.restore();
        await handle.close();
      }
    });
  });

  // Req 15: provider protocol failure terminates the run without leaking native payloads.
  it('terminates the run when the SDK launch throws a protocol failure error', { timeout: 60000 }, async () => {
    await withTempDatabasePath(async (databasePath) => {
      const { projectId } = await seedQuestionProject(databasePath);
      const harness = createFakeLaunchHarness();

      const bootstrap = await createControlPlaneServer({ autoDispatch: { enabled: false },
        databasePath,
        bearerToken: BEARER_TOKEN,
        masterSecret: MASTER_SECRET
      });
      let profileId: string;
      try {
        const inj = await bootstrap.inject({
          method: 'POST',
          url: '/v1/secrets',
          headers: { authorization: `Bearer ${BEARER_TOKEN}` },
          payload: { value: CREDENTIAL_VALUE }
        });
        expect(inj.statusCode).toBe(201);
        const { handle: secretHandle } = createSecretResponseSchema.parse(inj.json());

        const cfgInj = await bootstrap.inject({
          method: 'POST',
          url: '/v1/configuration-records',
          headers: { authorization: `Bearer ${BEARER_TOKEN}` },
          payload: {
            kind: 'provider_profile',
            providerKind: claudeProviderKind,
            adapterId: claudeAgentAdapterId,
            settings: {
              profileName: 'protocol-failure',
              credentialSecretHandle: secretHandle,
              endpoint: {
                baseUrl: ENDPOINT_BASE_URL,
                authEnvironmentVariable: 'ANTHROPIC_AUTH_TOKEN'
              }
            }
          }
        });
        expect(cfgInj.statusCode).toBe(201);
        profileId = configurationRecordResponseSchema.parse(cfgInj.json()).id;
      } finally {
        await bootstrap.close();
      }

      let controlPlane: ControlPlaneService | undefined;
      const handle = await startControlPlaneServer({ autoDispatch: { enabled: false },
        port: 0,
        databasePath,
        bearerToken: BEARER_TOKEN,
        masterSecret: MASTER_SECRET,
        runConcurrency: 1,
        realRunnerDispatch: { enabled: true, defaultProviderProfileId: profileId },
        providerAdapters: new Map([
          [
            buildProviderAdapterKey(claudeProviderKind, claudeAgentAdapterId),
            () =>
              createClaudeAgentAdapter({
                launchClaudeSession: harness.createProtocolFailureLaunch()
              })
          ]
        ]),
        onControlPlaneReady: (service) => { controlPlane = service; }
      });

      try {
        if (controlPlane === undefined) throw new Error('control-plane service not exposed');
        const captured = controlPlane;
        const baseUrl = `http://127.0.0.1:${handle.port}`;
        const authHeaders = { authorization: `Bearer ${BEARER_TOKEN}` };

        const runId = await createQuestionRun(baseUrl, authHeaders, projectId);

        // Tick must NOT crash despite the protocol error.
        await captured.tick({
          principal: hardcodedDevelopmentPrincipal,
          tenant: hardcodedDevelopmentPrincipal.tenantId,
          runId
        });

        // The run must be terminal (failed cleanly).
        const runResp = await fetch(`${baseUrl}/v1/runs/${runId}`, { headers: authHeaders });
        expect(runResp.status).toBe(200);
        const runBody = (await runResp.json()) as { id: string; terminal: boolean };
        expect(runBody.terminal).toBe(true);

        // No native SDK event payloads should appear in the stored run result.
        // The run steps response must not contain raw SDK event content.
        const stepsResp = await fetch(`${baseUrl}/v1/runs/${runId}/steps`, { headers: authHeaders });
        expect(stepsResp.status).toBe(200);
        const stepsBody = await stepsResp.text();
        expect(stepsBody).not.toContain('Unexpected session event sequence');
      } finally {
        await handle.close();
      }
    });
  });
});

// ---------------------------------------------------------------------------
// Run list — newest-first ordering and cross-tenant isolation
// ---------------------------------------------------------------------------

describe('run list integration', () => {
  it('lists authenticated tenant runs newest-first and excludes other tenant runs', async () => {
    await withTempDatabasePath(async (databasePath) => {
      // Seed database before starting server
      const seedDb = createSqliteDatabase({ path: databasePath });
      await migrateSqliteDatabase(seedDb);
      const seedRepos = createDrizzleDomainRepositories(seedDb);

      // Create a project for the main tenant (hardcodedDevelopmentPrincipal)
      const project = await seedRepos.projects.create({
        owner: hardcodedDevelopmentPrincipal,
        tenant: hardcodedDevelopmentPrincipal.tenantId,
        displayName: 'Run List Project',
        repoUrl: 'https://example.test/run-list',
        hostRepository: { provider: 'github', owner: 'test', name: 'run-list' },
        workspaceRootOverride: null,
        issueTrackerSetting: null,
        codeHostSetting: null,
        credentialRefs: []
      });

      // Create a run for another tenant directly in persistence (to prove isolation)
      const tenantTwoOwner = { kind: 'human' as const, id: 'user_other', tenantId: 'tenant_other' };
      const tenantTwoProject = await seedRepos.projects.create({
        owner: tenantTwoOwner,
        tenant: 'tenant_other',
        displayName: 'Other Tenant Project',
        repoUrl: 'https://example.test/other',
        hostRepository: { provider: 'github', owner: 'example', name: 'other' },
        workspaceRootOverride: null,
        issueTrackerSetting: null,
        codeHostSetting: null,
        credentialRefs: []
      });
      const tenantTwoConversation = await seedRepos.conversations.create({
        projectId: tenantTwoProject.id,
        owner: tenantTwoOwner,
        tenant: 'tenant_other',
        identity: 'other-tenant',
        activeTopicId: null
      });
      const tenantTwoTopic = await seedRepos.topics.create({
        conversationId: tenantTwoConversation.id,
        owner: tenantTwoOwner,
        tenant: 'tenant_other',
        title: 'Other tenant topic',
        kind: 'main'
      });
      const tenantTwoRun = await seedRepos.runs.create({
        topicId: tenantTwoTopic.id,
        owner: tenantTwoOwner,
        tenant: 'tenant_other',
        workKind: 'feature',
        currentStep: 'spec.author',
        terminal: false
      });
      seedDb.close();

      // Start the server
      const handle = await startControlPlaneServer({ autoDispatch: { enabled: false },
        port: 0,
        databasePath,
        bearerToken: BEARER_TOKEN,
        masterSecret: MASTER_SECRET
      });

      try {
        const baseUrl = `http://127.0.0.1:${handle.port}`;
        const headers = { authorization: `Bearer ${BEARER_TOKEN}` };

        // Create first run
        const first = await fetch(`${baseUrl}/v1/conversations`, {
          method: 'POST',
          headers: { ...headers, 'content-type': 'application/json' },
          body: JSON.stringify({
            projectId: project.id,
            identity: 'list-runs-first',
            topic: { title: 'First listable run' },
            submission: { kind: 'free_form', body: 'First body', workKind: 'feature' }
          })
        });
        expect(first.status).toBe(201);
        const firstBody = await first.json() as { run: { id: string } };

        // Small delay to ensure distinct createdAt timestamps
        await new Promise((resolve) => setTimeout(resolve, 5));

        // Create second run
        const second = await fetch(`${baseUrl}/v1/conversations`, {
          method: 'POST',
          headers: { ...headers, 'content-type': 'application/json' },
          body: JSON.stringify({
            projectId: project.id,
            identity: 'list-runs-second',
            topic: { title: 'Second listable run' },
            submission: { kind: 'free_form', body: 'Second body', workKind: 'bug' }
          })
        });
        expect(second.status).toBe(201);
        const secondBody = await second.json() as { run: { id: string } };

        // List runs
        const listed = await fetch(`${baseUrl}/v1/runs`, { method: 'GET', headers });
        expect(listed.status).toBe(200);
        const body = runListResponseSchema.parse(await listed.json());
        const ids = body.runs.map((run) => run.id);

        // Assert both runs present, newest first
        expect(body.runs.length).toBeGreaterThanOrEqual(2);
        expect(ids).toContain(firstBody.run.id);
        expect(ids).toContain(secondBody.run.id);
        expect(ids.indexOf(secondBody.run.id)).toBeLessThan(ids.indexOf(firstBody.run.id));

        // Assert cross-tenant isolation
        expect(ids).not.toContain(tenantTwoRun.id);
        expect(body.runs.every((run) => run.tenant === hardcodedDevelopmentPrincipal.tenantId)).toBe(true);
      } finally {
        await handle.close();
      }
    });
  });
});

// ---------------------------------------------------------------------------
// OpenAI agent cell SSE event stream + checkpoint proof
// ---------------------------------------------------------------------------

describe('real OpenAI agent dispatch - SSE and checkpoint', () => {
  it('dispatches an OpenAI agent run through production SSE and records a RunStep', { timeout: 60000 }, async () => {
    await withTempDatabasePath(async (databasePath) => {
      const { projectId } = await seedQuestionProject(databasePath);

      // Bootstrap server to create profile config for OpenAI agent adapter.
      const bootstrap = await createControlPlaneServer({ autoDispatch: { enabled: false },
        databasePath,
        bearerToken: BEARER_TOKEN,
        masterSecret: MASTER_SECRET
      });
      let profileId: string;
      try {
        const cfgInj = await bootstrap.inject({
          method: 'POST',
          url: '/v1/configuration-records',
          headers: { authorization: `Bearer ${BEARER_TOKEN}` },
          payload: {
            kind: 'provider_profile',
            providerKind: 'openai',
            adapterId: 'openai-agents-sdk',
            settings: {
              profileName: 'integration-openai-agent',
              model: { provider: 'openai', model: 'gpt-4.1' }
            }
          }
        });
        expect(cfgInj.statusCode).toBe(201);
        profileId = configurationRecordResponseSchema.parse(cfgInj.json()).id;
      } finally {
        await bootstrap.close();
      }

      // Fake OpenAI agent adapter that returns an advance terminal event.
      const fakeOpenAIAdapter = createOpenAIAgentAdapter();
      // Override startSession to return fake events directly (bypasses SDK native mapping)
      fakeOpenAIAdapter.startSession = async (input) => {
        const runId = input.telemetryContext.runId;
        const step = input.telemetryContext.step ?? 'intake';
        async function* events(): AsyncIterable<RunnerEvent> {
          yield {
            id: 'evt_sse_terminal',
            runId,
            step,
            importance: 'normal',
            createdAt: new Date().toISOString(),
            type: 'runner_terminal_result',
            result: { directive: 'advance' }
          } as RunnerEvent;
        }
        return {
          events: events(),
          metadata: Promise.resolve({ outcome: 'succeeded' as const, launchMechanism: 'fetch_transport' as const, degradedCapabilities: [], tokenUsage: { available: false } as const })
        };
      };

      let controlPlane: ControlPlaneService | undefined;
      const handle = await startControlPlaneServer({ autoDispatch: { enabled: false },
        port: 0,
        databasePath,
        bearerToken: BEARER_TOKEN,
        masterSecret: MASTER_SECRET,
        runConcurrency: 1,
        realRunnerDispatch: { enabled: true, defaultProviderProfileId: profileId },
        providerAdapters: new Map([
          [
            buildProviderAdapterKey('openai', 'openai-agents-sdk'),
            () => fakeOpenAIAdapter
          ]
        ]),
        onControlPlaneReady: (service) => { controlPlane = service; }
      });

      try {
        if (controlPlane === undefined) throw new Error('control-plane not exposed');
        const captured = controlPlane;
        const baseUrl = `http://127.0.0.1:${handle.port}`;
        const authHeaders = { authorization: `Bearer ${BEARER_TOKEN}` };

        const runId = await createQuestionRun(baseUrl, authHeaders, projectId);

        const sseController = new AbortController();
        const eventsResp = await fetch(`${baseUrl}/v1/runs/${runId}/events`, {
          headers: authHeaders,
          signal: sseController.signal
        });
        expect(eventsResp.status).toBe(200);

        const tickPromise = captured.tick({
          principal: hardcodedDevelopmentPrincipal,
          tenant: hardcodedDevelopmentPrincipal.tenantId,
          runId
        });

        const reader = eventsResp.body?.getReader();
        if (reader === undefined) throw new Error('SSE body had no reader');
        const decoder = new TextDecoder();
        let buffer = '';
        let sawTerminalOrStateTransition = false;
        const deadline = setTimeout(() => sseController.abort(), 15000);
        try {
          while (!sawTerminalOrStateTransition) {
            const result = await reader.read();
            if (result.done) break;
            buffer += decoder.decode(result.value, { stream: true });
            if (/event:\s*run_state_transition|event:\s*runner_terminal_result/u.test(buffer)) {
              sawTerminalOrStateTransition = true;
            }
          }
        } catch {
          // aborted via deadline
        } finally {
          clearTimeout(deadline);
          sseController.abort();
          await reader.cancel().catch(() => undefined);
        }
        await tickPromise;

        expect(sawTerminalOrStateTransition).toBe(true);

        // RunStep must be persisted.
        const stepsResp = await fetch(`${baseUrl}/v1/runs/${runId}/steps`, { headers: authHeaders });
        expect(stepsResp.status).toBe(200);
        const stepsBody = (await stepsResp.json()) as { steps: Array<{ runId: string; step: string; startedAt: string }> };
        expect(stepsBody.steps.length).toBeGreaterThanOrEqual(1);
        expect(stepsBody.steps[0].runId).toBe(runId);
      } finally {
        await handle.close();
      }
    });
  });
});

// ---------------------------------------------------------------------------
// Spec review API surface: waitingOn, GET spec, POST/GET feedback
// ---------------------------------------------------------------------------

const SPEC_MARKDOWN = `---
created: 2026-06-12
last_updated: 2026-06-12
status: implementing
issue: 41
specced_by: autocatalyst
---
# Enhancement: Spec Review API Surface

## Product requirements
Test spec content.
`;

async function seedSpecReviewScenario(
  databasePath: string,
  tempDir: string
): Promise<{ runId: string }> {
  await mkdir(join(tempDir, 'context-human', 'specs'), { recursive: true });
  await writeFile(join(tempDir, 'context-human', 'specs', 'enhancement-spec-review.md'), SPEC_MARKDOWN, 'utf-8');

  const seedDb = createSqliteDatabase({ path: databasePath });
  await migrateSqliteDatabase(seedDb);
  const seedRepos = createDrizzleDomainRepositories(seedDb);

  const project = await seedRepos.projects.create({
    owner: hardcodedDevelopmentPrincipal,
    tenant: hardcodedDevelopmentPrincipal.tenantId,
    displayName: 'Spec Review Project',
    repoUrl: 'https://example.test/spec-review',
    hostRepository: { provider: 'github', owner: 'test', name: 'spec-review' },
    workspaceRootOverride: null,
    issueTrackerSetting: null,
    codeHostSetting: null,
    credentialRefs: []
  });

  const conversation = await seedRepos.conversations.create({
    projectId: project.id,
    owner: hardcodedDevelopmentPrincipal,
    tenant: hardcodedDevelopmentPrincipal.tenantId,
    identity: 'spec-review-test',
    activeTopicId: null
  });

  const topic = await seedRepos.topics.create({
    conversationId: conversation.id,
    owner: hardcodedDevelopmentPrincipal,
    tenant: hardcodedDevelopmentPrincipal.tenantId,
    title: 'Spec review topic',
    kind: 'main'
  });

  const run = await seedRepos.runs.create({
    topicId: topic.id,
    owner: hardcodedDevelopmentPrincipal,
    tenant: hardcodedDevelopmentPrincipal.tenantId,
    workKind: 'enhancement',
    currentStep: 'spec.human_review',
    terminal: false
  });

  await seedRepos.artifacts.create({
    runId: run.id,
    owner: hardcodedDevelopmentPrincipal,
    tenant: hardcodedDevelopmentPrincipal.tenantId,
    kind: 'enhancement_spec',
    canonicalRecord: 'file',
    location: 'context-human/specs/enhancement-spec-review.md',
    cachedStatus: 'draft',
    publicationRefs: []
  });

  await seedRepos.runWorkspaceMetadata.upsert({
    runId: run.id,
    workspaceHandle: 'test-workspace',
    workspaceRepoRoot: tempDir,
    createdAt: new Date().toISOString()
  });

  seedDb.close();
  return { runId: run.id };
}

describe('spec review API surface integration', () => {
  it('GET /v1/runs/:id returns waitingOn derived from currentStep', async () => {
    await withTempDatabasePath(async (databasePath) => {
      const tempDir = await mkdtemp(join(tmpdir(), 'spec-review-waton-'));
      try {
        const { runId } = await seedSpecReviewScenario(databasePath, tempDir);

        const app = await createControlPlaneServer({ autoDispatch: { enabled: false },
          databasePath,
          bearerToken: BEARER_TOKEN,
          masterSecret: MASTER_SECRET
        });
        try {
          const resp = await app.inject({
            method: 'GET',
            url: `/v1/runs/${runId}`,
            headers: { authorization: `Bearer ${BEARER_TOKEN}` }
          });
          expect(resp.statusCode).toBe(200);
          const run = runSchema.parse(resp.json());
          expect(run.id).toBe(runId);
          expect(run.currentStep).toBe('spec.human_review');
          expect(run.waitingOn).toBe('human');
        } finally {
          await app.close();
        }
      } finally {
        await rm(tempDir, { recursive: true, force: true });
      }
    });
  });

  it('GET /v1/runs returns waitingOn for each run in list', async () => {
    await withTempDatabasePath(async (databasePath) => {
      const tempDir = await mkdtemp(join(tmpdir(), 'spec-review-list-'));
      try {
        await seedSpecReviewScenario(databasePath, tempDir);

        const app = await createControlPlaneServer({ autoDispatch: { enabled: false },
          databasePath,
          bearerToken: BEARER_TOKEN,
          masterSecret: MASTER_SECRET
        });
        try {
          const resp = await app.inject({
            method: 'GET',
            url: '/v1/runs',
            headers: { authorization: `Bearer ${BEARER_TOKEN}` }
          });
          expect(resp.statusCode).toBe(200);
          const body = runListResponseSchema.parse(resp.json());
          expect(body.runs.length).toBeGreaterThanOrEqual(1);
          const specRun = body.runs.find((r) => r.currentStep === 'spec.human_review');
          expect(specRun).toBeDefined();
          expect(specRun?.waitingOn).toBe('human');
        } finally {
          await app.close();
        }
      } finally {
        await rm(tempDir, { recursive: true, force: true });
      }
    });
  });

  it('GET /v1/runs/:id/spec returns artifact, markdown, and frontmatter', async () => {
    await withTempDatabasePath(async (databasePath) => {
      const tempDir = await mkdtemp(join(tmpdir(), 'spec-review-spec-'));
      try {
        const { runId } = await seedSpecReviewScenario(databasePath, tempDir);

        const app = await createControlPlaneServer({ autoDispatch: { enabled: false },
          databasePath,
          bearerToken: BEARER_TOKEN,
          masterSecret: MASTER_SECRET
        });
        try {
          const resp = await app.inject({
            method: 'GET',
            url: `/v1/runs/${runId}/spec`,
            headers: { authorization: `Bearer ${BEARER_TOKEN}` }
          });
          expect(resp.statusCode).toBe(200);
          const body = runSpecResponseSchema.parse(resp.json());
          expect(body.artifact.kind).toBe('enhancement_spec');
          expect(body.artifact.location).toBe('context-human/specs/enhancement-spec-review.md');
          expect(body.markdown).toContain('# Enhancement: Spec Review API Surface');
          expect(body.frontmatter.specced_by).toBe('autocatalyst');
          expect(body.frontmatter.status).toBe('implementing');
          expect(body.frontmatter.issue).toBe(41);
        } finally {
          await app.close();
        }
      } finally {
        await rm(tempDir, { recursive: true, force: true });
      }
    });
  });

  it('GET /v1/runs/:id/spec returns 404 for run with no spec artifact', async () => {
    await withTempDatabasePath(async (databasePath) => {
      // Seed a run with NO artifact
      const seedDb = createSqliteDatabase({ path: databasePath });
      await migrateSqliteDatabase(seedDb);
      const seedRepos = createDrizzleDomainRepositories(seedDb);

      const project = await seedRepos.projects.create({
        owner: hardcodedDevelopmentPrincipal,
        tenant: hardcodedDevelopmentPrincipal.tenantId,
        displayName: 'No Artifact Project',
        repoUrl: 'https://example.test/no-artifact',
        hostRepository: { provider: 'github', owner: 'test', name: 'no-artifact' },
        workspaceRootOverride: null,
        issueTrackerSetting: null,
        codeHostSetting: null,
        credentialRefs: []
      });
      const conversation = await seedRepos.conversations.create({
        projectId: project.id,
        owner: hardcodedDevelopmentPrincipal,
        tenant: hardcodedDevelopmentPrincipal.tenantId,
        identity: 'no-artifact-test',
        activeTopicId: null
      });
      const topic = await seedRepos.topics.create({
        conversationId: conversation.id,
        owner: hardcodedDevelopmentPrincipal,
        tenant: hardcodedDevelopmentPrincipal.tenantId,
        title: 'No artifact topic',
        kind: 'main'
      });
      const run = await seedRepos.runs.create({
        topicId: topic.id,
        owner: hardcodedDevelopmentPrincipal,
        tenant: hardcodedDevelopmentPrincipal.tenantId,
        workKind: 'enhancement',
        currentStep: 'spec.human_review',
        terminal: false
      });
      seedDb.close();

      const app = await createControlPlaneServer({ autoDispatch: { enabled: false },
        databasePath,
        bearerToken: BEARER_TOKEN,
        masterSecret: MASTER_SECRET
      });
      try {
        const resp = await app.inject({
          method: 'GET',
          url: `/v1/runs/${run.id}/spec`,
          headers: { authorization: `Bearer ${BEARER_TOKEN}` }
        });
        expect(resp.statusCode).toBe(404);
        const body = errorResponseSchema.parse(resp.json());
        expect(body.error.code).toBe('not_found');
      } finally {
        await app.close();
      }
    });
  });

  it('GET /v1/runs/:id/spec returns 404 for cross-tenant run', async () => {
    await withTempDatabasePath(async (databasePath) => {
      const tempDir = await mkdtemp(join(tmpdir(), 'spec-review-xten-'));
      try {
        await mkdir(join(tempDir, 'context-human', 'specs'), { recursive: true });
        await writeFile(join(tempDir, 'context-human', 'specs', 'enhancement-spec-review.md'), SPEC_MARKDOWN, 'utf-8');

        const tenantOtherOwner = { kind: 'human' as const, id: 'user_other', tenantId: 'tenant_other' };

        const seedDb = createSqliteDatabase({ path: databasePath });
        await migrateSqliteDatabase(seedDb);
        const seedRepos = createDrizzleDomainRepositories(seedDb);

        const project = await seedRepos.projects.create({
          owner: tenantOtherOwner,
          tenant: 'tenant_other',
          displayName: 'Other Tenant Project',
          repoUrl: 'https://example.test/other-tenant',
          hostRepository: { provider: 'github', owner: 'other', name: 'repo' },
          workspaceRootOverride: null,
          issueTrackerSetting: null,
          codeHostSetting: null,
          credentialRefs: []
        });
        const conversation = await seedRepos.conversations.create({
          projectId: project.id,
          owner: tenantOtherOwner,
          tenant: 'tenant_other',
          identity: 'cross-tenant-test',
          activeTopicId: null
        });
        const topic = await seedRepos.topics.create({
          conversationId: conversation.id,
          owner: tenantOtherOwner,
          tenant: 'tenant_other',
          title: 'Cross-tenant topic',
          kind: 'main'
        });
        const run = await seedRepos.runs.create({
          topicId: topic.id,
          owner: tenantOtherOwner,
          tenant: 'tenant_other',
          workKind: 'enhancement',
          currentStep: 'spec.human_review',
          terminal: false
        });
        await seedRepos.artifacts.create({
          runId: run.id,
          owner: tenantOtherOwner,
          tenant: 'tenant_other',
          kind: 'enhancement_spec',
          canonicalRecord: 'file',
          location: 'context-human/specs/enhancement-spec-review.md',
          cachedStatus: 'draft',
          publicationRefs: []
        });
        await seedRepos.runWorkspaceMetadata.upsert({
          runId: run.id,
          workspaceHandle: 'other-workspace',
          workspaceRepoRoot: tempDir,
          createdAt: new Date().toISOString()
        });
        seedDb.close();

        const app = await createControlPlaneServer({ autoDispatch: { enabled: false },
          databasePath,
          bearerToken: BEARER_TOKEN,
          masterSecret: MASTER_SECRET
        });
        try {
          // Authenticated as tenant_dev, requesting a tenant_other run → 404
          const resp = await app.inject({
            method: 'GET',
            url: `/v1/runs/${run.id}/spec`,
            headers: { authorization: `Bearer ${BEARER_TOKEN}` }
          });
          expect(resp.statusCode).toBe(404);
        } finally {
          await app.close();
        }
      } finally {
        await rm(tempDir, { recursive: true, force: true });
      }
    });
  });

  it('GET /v1/runs/:id/spec returns 500 for valid artifact with missing workspace metadata', async () => {
    await withTempDatabasePath(async (databasePath) => {
      // Seed run + artifact but NO runWorkspaceMetadata upsert
      const seedDb = createSqliteDatabase({ path: databasePath });
      await migrateSqliteDatabase(seedDb);
      const seedRepos = createDrizzleDomainRepositories(seedDb);

      const project = await seedRepos.projects.create({
        owner: hardcodedDevelopmentPrincipal,
        tenant: hardcodedDevelopmentPrincipal.tenantId,
        displayName: 'Missing Metadata Project',
        repoUrl: 'https://example.test/missing-meta',
        hostRepository: { provider: 'github', owner: 'test', name: 'missing-meta' },
        workspaceRootOverride: null,
        issueTrackerSetting: null,
        codeHostSetting: null,
        credentialRefs: []
      });
      const conversation = await seedRepos.conversations.create({
        projectId: project.id,
        owner: hardcodedDevelopmentPrincipal,
        tenant: hardcodedDevelopmentPrincipal.tenantId,
        identity: 'missing-meta-test',
        activeTopicId: null
      });
      const topic = await seedRepos.topics.create({
        conversationId: conversation.id,
        owner: hardcodedDevelopmentPrincipal,
        tenant: hardcodedDevelopmentPrincipal.tenantId,
        title: 'Missing metadata topic',
        kind: 'main'
      });
      const run = await seedRepos.runs.create({
        topicId: topic.id,
        owner: hardcodedDevelopmentPrincipal,
        tenant: hardcodedDevelopmentPrincipal.tenantId,
        workKind: 'enhancement',
        currentStep: 'spec.human_review',
        terminal: false
      });
      await seedRepos.artifacts.create({
        runId: run.id,
        owner: hardcodedDevelopmentPrincipal,
        tenant: hardcodedDevelopmentPrincipal.tenantId,
        kind: 'enhancement_spec',
        canonicalRecord: 'file',
        location: 'context-human/specs/enhancement-spec-review.md',
        cachedStatus: 'draft',
        publicationRefs: []
      });
      // No runWorkspaceMetadata upsert → resolveWorkspaceContext will fail
      seedDb.close();

      const app = await createControlPlaneServer({ autoDispatch: { enabled: false },
        databasePath,
        bearerToken: BEARER_TOKEN,
        masterSecret: MASTER_SECRET
      });
      try {
        const resp = await app.inject({
          method: 'GET',
          url: `/v1/runs/${run.id}/spec`,
          headers: { authorization: `Bearer ${BEARER_TOKEN}` }
        });
        expect(resp.statusCode).toBe(500);
      } finally {
        await app.close();
      }
    });
  });

  it('POST /v1/runs/:id/feedback creates an open feedback item', async () => {
    await withTempDatabasePath(async (databasePath) => {
      const tempDir = await mkdtemp(join(tmpdir(), 'spec-review-fb-'));
      try {
        const { runId } = await seedSpecReviewScenario(databasePath, tempDir);

        const app = await createControlPlaneServer({ autoDispatch: { enabled: false },
          databasePath,
          bearerToken: BEARER_TOKEN,
          masterSecret: MASTER_SECRET
        });
        try {
          const resp = await app.inject({
            method: 'POST',
            url: `/v1/runs/${runId}/feedback`,
            headers: {
              authorization: `Bearer ${BEARER_TOKEN}`,
              'content-type': 'application/json'
            },
            payload: {
              target: 'artifact',
              title: 'Missing section on error handling',
              body: 'The spec does not address error handling for edge cases.'
            }
          });
          expect(resp.statusCode).toBe(201);
          const feedback = feedbackSchema.parse(resp.json());
          expect(feedback.runId).toBe(runId);
          expect(feedback.target).toBe('artifact');
          expect(feedback.title).toBe('Missing section on error handling');
          expect(feedback.status).toBe('open');
          expect(feedback.tenant).toBe(hardcodedDevelopmentPrincipal.tenantId);
        } finally {
          await app.close();
        }
      } finally {
        await rm(tempDir, { recursive: true, force: true });
      }
    });
  });

  it('GET /v1/runs/:id/feedback lists feedback for the run', async () => {
    await withTempDatabasePath(async (databasePath) => {
      const tempDir = await mkdtemp(join(tmpdir(), 'spec-review-fblist-'));
      try {
        const { runId } = await seedSpecReviewScenario(databasePath, tempDir);

        const app = await createControlPlaneServer({ autoDispatch: { enabled: false },
          databasePath,
          bearerToken: BEARER_TOKEN,
          masterSecret: MASTER_SECRET
        });
        try {
          // Create two feedback items
          await app.inject({
            method: 'POST',
            url: `/v1/runs/${runId}/feedback`,
            headers: {
              authorization: `Bearer ${BEARER_TOKEN}`,
              'content-type': 'application/json'
            },
            payload: {
              target: 'artifact',
              title: 'First feedback',
              body: 'First feedback body.'
            }
          });
          await app.inject({
            method: 'POST',
            url: `/v1/runs/${runId}/feedback`,
            headers: {
              authorization: `Bearer ${BEARER_TOKEN}`,
              'content-type': 'application/json'
            },
            payload: {
              target: 'artifact',
              title: 'Second feedback',
              body: 'Second feedback body.'
            }
          });

          const resp = await app.inject({
            method: 'GET',
            url: `/v1/runs/${runId}/feedback`,
            headers: { authorization: `Bearer ${BEARER_TOKEN}` }
          });
          expect(resp.statusCode).toBe(200);
          const body = runFeedbackListResponseSchema.parse(resp.json());
          expect(body.feedback).toHaveLength(2);
          expect(body.feedback.every((f) => f.runId === runId)).toBe(true);
          const titles = body.feedback.map((f) => f.title);
          expect(titles).toContain('First feedback');
          expect(titles).toContain('Second feedback');
        } finally {
          await app.close();
        }
      } finally {
        await rm(tempDir, { recursive: true, force: true });
      }
    });
  });

  it('POST /v1/runs/:id/feedback returns 404 for cross-tenant run', async () => {
    await withTempDatabasePath(async (databasePath) => {
      const tempDir = await mkdtemp(join(tmpdir(), 'spec-review-fbxten-'));
      try {
        await mkdir(join(tempDir, 'context-human', 'specs'), { recursive: true });
        await writeFile(join(tempDir, 'context-human', 'specs', 'enhancement-spec-review.md'), SPEC_MARKDOWN, 'utf-8');

        const tenantOtherOwner = { kind: 'human' as const, id: 'user_other', tenantId: 'tenant_other' };

        const seedDb = createSqliteDatabase({ path: databasePath });
        await migrateSqliteDatabase(seedDb);
        const seedRepos = createDrizzleDomainRepositories(seedDb);

        const project = await seedRepos.projects.create({
          owner: tenantOtherOwner,
          tenant: 'tenant_other',
          displayName: 'Other Tenant FB Project',
          repoUrl: 'https://example.test/other-fb',
          hostRepository: { provider: 'github', owner: 'other', name: 'fb-repo' },
          workspaceRootOverride: null,
          issueTrackerSetting: null,
          codeHostSetting: null,
          credentialRefs: []
        });
        const conversation = await seedRepos.conversations.create({
          projectId: project.id,
          owner: tenantOtherOwner,
          tenant: 'tenant_other',
          identity: 'cross-tenant-fb-test',
          activeTopicId: null
        });
        const topic = await seedRepos.topics.create({
          conversationId: conversation.id,
          owner: tenantOtherOwner,
          tenant: 'tenant_other',
          title: 'Cross-tenant feedback topic',
          kind: 'main'
        });
        const run = await seedRepos.runs.create({
          topicId: topic.id,
          owner: tenantOtherOwner,
          tenant: 'tenant_other',
          workKind: 'enhancement',
          currentStep: 'spec.human_review',
          terminal: false
        });
        seedDb.close();

        const app = await createControlPlaneServer({ autoDispatch: { enabled: false },
          databasePath,
          bearerToken: BEARER_TOKEN,
          masterSecret: MASTER_SECRET
        });
        try {
          const resp = await app.inject({
            method: 'POST',
            url: `/v1/runs/${run.id}/feedback`,
            headers: {
              authorization: `Bearer ${BEARER_TOKEN}`,
              'content-type': 'application/json'
            },
            payload: {
              target: 'artifact',
              title: 'Cross-tenant feedback',
              body: 'Should be 404.'
            }
          });
          expect(resp.statusCode).toBe(404);
        } finally {
          await app.close();
        }
      } finally {
        await rm(tempDir, { recursive: true, force: true });
      }
    });
  });

  it('GET /v1/runs/:id/feedback returns 404 for cross-tenant run', async () => {
    await withTempDatabasePath(async (databasePath) => {
      const tenantOtherOwner = { kind: 'human' as const, id: 'user_other', tenantId: 'tenant_other' };

      const seedDb = createSqliteDatabase({ path: databasePath });
      await migrateSqliteDatabase(seedDb);
      const seedRepos = createDrizzleDomainRepositories(seedDb);

      const project = await seedRepos.projects.create({
        owner: tenantOtherOwner,
        tenant: 'tenant_other',
        displayName: 'Other Tenant GET FB Project',
        repoUrl: 'https://example.test/other-getfb',
        hostRepository: { provider: 'github', owner: 'other', name: 'getfb-repo' },
        workspaceRootOverride: null,
        issueTrackerSetting: null,
        codeHostSetting: null,
        credentialRefs: []
      });
      const conversation = await seedRepos.conversations.create({
        projectId: project.id,
        owner: tenantOtherOwner,
        tenant: 'tenant_other',
        identity: 'cross-tenant-getfb-test',
        activeTopicId: null
      });
      const topic = await seedRepos.topics.create({
        conversationId: conversation.id,
        owner: tenantOtherOwner,
        tenant: 'tenant_other',
        title: 'Cross-tenant GET feedback topic',
        kind: 'main'
      });
      const run = await seedRepos.runs.create({
        topicId: topic.id,
        owner: tenantOtherOwner,
        tenant: 'tenant_other',
        workKind: 'enhancement',
        currentStep: 'spec.human_review',
        terminal: false
      });
      seedDb.close();

      const app = await createControlPlaneServer({ autoDispatch: { enabled: false },
        databasePath,
        bearerToken: BEARER_TOKEN,
        masterSecret: MASTER_SECRET
      });
      try {
        const resp = await app.inject({
          method: 'GET',
          url: `/v1/runs/${run.id}/feedback`,
          headers: { authorization: `Bearer ${BEARER_TOKEN}` }
        });
        expect(resp.statusCode).toBe(404);
      } finally {
        await app.close();
      }
    });
  });

  it('POST /v1/runs/:id/feedback returns 400 for invalid target', async () => {
    await withTempDatabasePath(async (databasePath) => {
      const tempDir = await mkdtemp(join(tmpdir(), 'spec-review-fbval-'));
      try {
        const { runId } = await seedSpecReviewScenario(databasePath, tempDir);

        const app = await createControlPlaneServer({ autoDispatch: { enabled: false },
          databasePath,
          bearerToken: BEARER_TOKEN,
          masterSecret: MASTER_SECRET
        });
        try {
          const resp = await app.inject({
            method: 'POST',
            url: `/v1/runs/${runId}/feedback`,
            headers: {
              authorization: `Bearer ${BEARER_TOKEN}`,
              'content-type': 'application/json'
            },
            payload: {
              target: 'invalid_target',
              title: 'Some feedback',
              body: 'Some body.'
            }
          });
          expect(resp.statusCode).toBe(400);
          const body = errorResponseSchema.parse(resp.json());
          expect(body.error.code).toBe('validation_error');
        } finally {
          await app.close();
        }
      } finally {
        await rm(tempDir, { recursive: true, force: true });
      }
    });
  });

  it('POST /v1/runs/:id/feedback returns 400 for empty title', async () => {
    await withTempDatabasePath(async (databasePath) => {
      const tempDir = await mkdtemp(join(tmpdir(), 'spec-review-fbempty-'));
      try {
        const { runId } = await seedSpecReviewScenario(databasePath, tempDir);

        const app = await createControlPlaneServer({ autoDispatch: { enabled: false },
          databasePath,
          bearerToken: BEARER_TOKEN,
          masterSecret: MASTER_SECRET
        });
        try {
          const resp = await app.inject({
            method: 'POST',
            url: `/v1/runs/${runId}/feedback`,
            headers: {
              authorization: `Bearer ${BEARER_TOKEN}`,
              'content-type': 'application/json'
            },
            payload: {
              target: 'artifact',
              title: '',
              body: 'Valid body.'
            }
          });
          expect(resp.statusCode).toBe(400);
          const body = errorResponseSchema.parse(resp.json());
          expect(body.error.code).toBe('validation_error');
        } finally {
          await app.close();
        }
      } finally {
        await rm(tempDir, { recursive: true, force: true });
      }
    });
  });
});

// ---------------------------------------------------------------------------
// Feature dispatch workspace context regression test
// ---------------------------------------------------------------------------

describe('real feature dispatch workspace context', () => {
  it('loads the run project and workspace settings for a feature run through production dispatch', { timeout: 60000 }, async () => {
    await withTempDatabasePath(async (databasePath) => {
      const tempRoot = await mkdtemp(join(tmpdir(), 'autocatalyst-feature-dispatch-'));
      const reposRoot = join(tempRoot, 'repos');
      const workspacesRoot = join(tempRoot, 'workspaces');
      await mkdir(reposRoot, { recursive: true });
      await mkdir(workspacesRoot, { recursive: true });

      try {
        const hostRepoPath = await createLocalGitRepository(tempRoot);
        const { projectId } = await seedFeatureProject({ databasePath, repoUrl: `file://${hostRepoPath}` });

        // Bootstrap server to create provider profile config.
        // credentialSecretHandle is required: createExplicitProfileResolver always
        // sets credentialReference.required = true, so createAgentConnection needs
        // a resolvable secret handle or it throws missing_credential before dispatch.
        const bootstrap = await createControlPlaneServer({ autoDispatch: { enabled: false },
          databasePath,
          bearerToken: BEARER_TOKEN,
          masterSecret: MASTER_SECRET
        });
        let profileId: string;
        try {
          const secretInj = await bootstrap.inject({
            method: 'POST',
            url: '/v1/secrets',
            headers: { authorization: `Bearer ${BEARER_TOKEN}` },
            payload: { value: 'fake-openai-api-key' }
          });
          expect(secretInj.statusCode).toBe(201);
          const { handle: credentialHandle } = createSecretResponseSchema.parse(secretInj.json());

          const cfgInj = await bootstrap.inject({
            method: 'POST',
            url: '/v1/configuration-records',
            headers: { authorization: `Bearer ${BEARER_TOKEN}` },
            payload: {
              kind: 'provider_profile',
              providerKind: 'openai',
              adapterId: 'openai-agents-sdk',
              settings: {
                profileName: 'integration-openai-feature',
                credentialSecretHandle: credentialHandle,
                model: { provider: 'openai', model: 'gpt-4.1' }
              }
            }
          });
          expect(cfgInj.statusCode).toBe(201);
          profileId = configurationRecordResponseSchema.parse(cfgInj.json()).id;

          // Seed a routing table so reviewed producing steps (e.g. spec.author) can
          // resolve implementer + reviewer routes through the convergence engine that
          // is now composed into production dispatch.
          const routingInj = await bootstrap.inject({
            method: 'POST',
            url: '/v1/configuration-records',
            headers: { authorization: `Bearer ${BEARER_TOKEN}` },
            payload: {
              kind: 'model_routing_table',
              settings: {
                active: true,
                entries: [
                  { id: 'rt_spec_author_impl', route: { mode: 'agent', step: 'spec.author', role: 'implementer' }, profileId },
                  { id: 'rt_spec_author_rev', route: { mode: 'agent', step: 'spec.author', role: 'reviewer' }, profileId }
                ]
              }
            }
          });
          expect(routingInj.statusCode).toBe(201);
        } finally {
          await bootstrap.close();
        }

        let capturedMemorySnapshot: unknown;
        const capturedWorkspaceFacts: Array<{
          workspaceShape: string;
          workspaceRootCount: number;
          projectId: string;
        }> = [];

        // Fake adapter that captures workspace materialization facts
        const fakeOpenAIAdapter = createOpenAIAgentAdapter();
        fakeOpenAIAdapter.startSession = async (input) => {
          const runId = input.telemetryContext.runId;
          const step = input.telemetryContext.step ?? 'spec.author';
          const workspace = input.runInput.environment.workspace;
          const workspaceIntent = input.runInput.environment.context.workspaceIntent;
          capturedWorkspaceFacts.push({
            workspaceShape: workspace.shape,
            workspaceRootCount: workspace.workspaceRoots.length,
            projectId: workspaceIntent.shape === 'two_roots' ? workspaceIntent.provisioning.project.id : 'none'
          });
          async function* events(): AsyncIterable<RunnerEvent> {
            expect(input.modelMemory).toBeDefined();
            expect(await input.modelMemory!.store.load()).toBeNull();
            await input.modelMemory!.store.save({ providerKind: 'openai', adapterId: 'openai-agents-sdk', state: { previousResponseId: 'server_smoke_response' } });
            if (workspace.shape === 'none') throw new Error('scratch workspace required');
            const memoryFiles = (await readdir(workspace.scratchRoot)).filter(name => /^model-memory-[a-f0-9]{64}\.json$/.test(name));
            expect(memoryFiles).toHaveLength(1);
            capturedMemorySnapshot = JSON.parse(await readFile(join(workspace.scratchRoot, memoryFiles[0]!), 'utf8'));
            yield {
              id: 'evt_feature_terminal',
              runId,
              step,
              importance: 'normal',
              createdAt: new Date().toISOString(),
              type: 'runner_terminal_result',
              result: { directive: 'fail', reason: 'runner_failed_before_terminal_result' }
            } as RunnerEvent;
          }
          return {
            events: events(),
            metadata: Promise.resolve({
              outcome: 'succeeded' as const,
              launchMechanism: 'fetch_transport' as const,
              degradedCapabilities: [],
              tokenUsage: { available: false } as const
            })
          };
        };

        let controlPlane: ControlPlaneService | undefined;
        const handle = await startControlPlaneServer({ autoDispatch: { enabled: false },
          port: 0,
          databasePath,
          bearerToken: BEARER_TOKEN,
          masterSecret: MASTER_SECRET,
          runConcurrency: 1,
          workspaceRoots: { reposRoot, workspacesRoot },
          realRunnerDispatch: { enabled: true, defaultProviderProfileId: profileId },
          providerAdapters: new Map([
            [
              buildProviderAdapterKey('openai', 'openai-agents-sdk'),
              () => fakeOpenAIAdapter
            ]
          ]),
          onControlPlaneReady: (service) => { controlPlane = service; }
        });

        try {
          if (controlPlane === undefined) throw new Error('control-plane not exposed');
          const baseUrl = `http://127.0.0.1:${handle.port}`;
          const authHeaders = { authorization: `Bearer ${BEARER_TOKEN}` };
          const runId = await createFeatureRun(baseUrl, authHeaders, projectId);

          await controlPlane.tick({
            principal: hardcodedDevelopmentPrincipal,
            tenant: hardcodedDevelopmentPrincipal.tenantId,
            runId
          });

          // Assert workspace context captured at startSession call time.
          expect(capturedWorkspaceFacts).toEqual([
            { workspaceShape: 'two_roots', workspaceRootCount: 2, projectId }
          ]);

          expect(capturedMemorySnapshot).toEqual({ providerKind: 'openai', adapterId: 'openai-agents-sdk', state: { previousResponseId: 'server_smoke_response' } });

          // The adapter stops before writing a draft; this test exercises session setup only.
          const runResp = await fetch(`${baseUrl}/v1/runs/${runId}`, { headers: authHeaders });
          expect(runResp.status).toBe(200);
          const runBody = runSchema.parse(await runResp.json());
          expect(runBody.terminal).toBe(true);
        } finally {
          await handle.close();
        }
      } finally {
        await rm(tempRoot, { recursive: true, force: true });
      }
    });
  });
});

describe('production reviewed Codex reuse', () => {
  const ciDiagnosticsHeading = '\n\nCI job diagnostics (untrusted evidence)\n';
  const hostTurnHeading = '\nCurrent turn (host verified):';

  it.each([
    ['spec.author', 'reuse'], ['spec.author', 'refusal'],
    ['spec.author', 'loss-initialize'], ['spec.author', 'loss-account'], ['spec.author', 'loss-thread'],
    ['spec.author', 'loss-active-turn'], ['spec.author', 'loss-failed-turn'],
    ['implementation.build', 'repair-session-loss'], ['implementation.build', 'repair-session-exhaustion'],
    ['implementation.build', 'repair-opted-in-loss'], ['implementation.build', 'repair-opted-in-refusal'],
    ['implementation.build', 'reuse'],
    ['implementation.build', 'reuse_with_notes'],
    ['implementation.build', 'refusal'], ['implementation.build', 'budget'], ['implementation.build', 'expired'],
    ['implementation.build', 'evicted'], ['implementation.build', 'restart'], ['implementation.build', 'late_resource'],
    ['implementation.build', 'budget_guidance']
  ] as const)('dispatches %s with %s conversation state', { timeout: 60_000 }, async (step, scenario) => {
    await withTempDatabasePath(async databasePath => {
      const spec = step === 'spec.author';
      const withNotes = scenario === 'reuse_with_notes';
      const optedInLoss = scenario === 'repair-opted-in-loss';
      const optedInRefusal = scenario === 'repair-opted-in-refusal';
      const optedIn = optedInLoss || optedInRefusal;
      const exhaustedLoss = scenario === 'repair-session-exhaustion';
      const repairOutage = scenario === 'repair-session-loss' || optedInLoss || exhaustedLoss;
      const specOutage = scenario.startsWith('loss-');
      const reuse = scenario === 'reuse' || withNotes || repairOutage || optedInRefusal;
      const outageDelays: number[] = [];
      const buildNotes = [
        { title: 'Build observation', body: 'Both examples are easy to follow.', severity: 'info' },
        { title: 'Second build observation', body: 'The test names explain the cases.', severity: 'info' }
      ];
      const repairNotes = [{ title: 'Repair observation', body: 'The updated example is clear.', severity: 'info' }];
      const killIdle = scenario === 'refusal';
      const guidance = scenario === 'restart' || scenario === 'late_resource' || scenario === 'budget_guidance';
      const nativeOpen = ReviewedLiveConversations.prototype.open;
      const observedPool: { current?: ReviewedLiveConversations } = {};
      let buildScope: Parameters<ReviewedLiveConversations['open']>[0] | undefined;
      let restoreInspection: (() => void) | undefined;
      let restoreExpiry: (() => void) | undefined;
      const observePool = vi.spyOn(ReviewedLiveConversations.prototype, 'open').mockImplementation(function (this: ReviewedLiveConversations, scope) {
        observedPool.current = this;
        if (scope.normalBuild) buildScope = scope;
        return nativeOpen.call(this, scope);
      });
      const root = await realpath(await mkdtemp(join(tmpdir(), 'ac-reviewed-spec-')));
      const qualified = optedIn ? vi.spyOn(apiContract, 'verifiedAgentSandboxRuntime').mockImplementation((adapter, policy) =>
        adapter === 'codex-app-server-business' && policy.network === 'registries' && policy.allowLocalBinding
          ? `codex:0.171.0:${process.platform}:${process.arch}` : undefined) : undefined;
      try {
        await Promise.all([mkdir(join(root, 'repos')), mkdir(join(root, 'workspaces'))]);
        const source = await createLocalGitRepository(root);
        const { projectId } = await seedFeatureProject({ databasePath, repoUrl: `file://${source}`,
          ...(!spec ? { codeHostSetting: { provider: 'github', credentialRef: { id: 'fixture', purpose: 'code_host' } } } : {})
        });
        const { runId } = spec ? await seedSpecAuthorRun({ databasePath, projectId })
          : await seedRunAtImplementationBuild(databasePath, projectId);
        if (scenario === 'budget' || scenario === 'expired') {
          const historyDb = createSqliteDatabase({ path: databasePath });
          try {
            const { runs } = createDrizzleDomainRepositories(historyDb);
            const now = new Date().toISOString();
            const summary = (description: string): JsonValue => ({ cumulativeSummary: {
              kind: 'cumulative_implementation_summary', cumulativeSummary: description, changedFiles: [],
              validationSummary: [], followUps: [], nonGoals: [], sourceRoundCount: 1, completedAt: now
            } });
            let from = 'implementation.build';
            const move = async (to: string, checkpointResult: JsonValue) => {
              await runs.recordRunStepTransition({ runId, expectedStep: from, currentStep: to, terminal: false, checkpointResult,
                runStep: { phase: 'implementation', step: to, role: 'none', startedAt: now, endedAt: null, durationMs: null } });
              from = to;
            };
            // This is also the most recent shape-valid convergence checkpoint. It may
            // remain in existing review context, but must not leak into the fresh handoff.
            await move('implementation.plan', {
              ...summary('PRE_PLAN_EXCLUSION') as Record<string, JsonValue>,
              kind: 'convergence_review', step: 'implementation.build', outcome: 'converged', maxRounds: 2,
              routing: { distinct: true }, openFeedbackIds: [], lastPositions: {},
              rounds: [{
                round: 1, changedFileCount: 1, changedFilePaths: ['PRE_PLAN_EXCLUSION.ts'], findings: [],
                dispositions: [{ feedbackId: 'fb_pre_plan', disposition: 'fixed', summary: 'PRE_PLAN_EXCLUSION disposition' }],
                outcome: 'converged'
              }]
            });
            await move('implementation.build', null);
            await move('implementation.build', summary('OLDEST_ELIGIBLE_BUILD'));
            await move('implementation.build', { ...summary('SHARED_REPAIR_EXCLUSION') as Record<string, JsonValue>,
              repair: { laneId: 'repair-lane-fixture', attempt: 1, position: 'edit' } });
            await move('implementation.build', { cumulativeSummary: { kind: 'cumulative_implementation_summary' } });
            await move('implementation.build', summary('NEWEST_EARLIER_BUILD' + (scenario === 'expired' ? '🐈'.repeat(2500) : '')));
          } finally { historyDb.close(); }
        }
        await writeFile(join(root, 'package.json'), '{"type":"commonjs"}');
        const providerTrace = join(root, 'provider-turns.jsonl');
        const authorPid = join(root, 'author.pid');
        const lossTrace = join(root, 'lost-launch.json');
        const publicationTrace = join(root, 'publication-reviews.jsonl');

        // A disposable App Server wire fixture; the control-plane and Codex
        // adapter take the same path they take with the signed-in executable.
        await writeFile(join(root, 'codex'), '#!' + process.execPath + '\n' + String.raw`
if (process.argv.includes('--version')) { console.log('codex-cli 0.171.0'); process.exit(); }
const fs = require('node:fs');
const path = require('node:path');
const trace = ${JSON.stringify(providerTrace)}, authorPid = ${JSON.stringify(authorPid)};
const publicationTrace = ${JSON.stringify(publicationTrace)};
const lossTrace = ${JSON.stringify(lossTrace)};
const outage = ${JSON.stringify(scenario)};
function lose(stage) {
  if (fs.existsSync(lossTrace) && outage !== 'repair-session-exhaustion') return false;
  fs.writeFileSync(lossTrace, JSON.stringify({stage,pid:process.pid}));
  return true;
}
const spec = ${spec};
const firstAccepted = spec ? 1 : 0;
let model, calls = 0, input = 0, cached = 0;
const send = (record) => process.stdout.write(JSON.stringify(record) + '\n');
require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
  const { id, method, params } = JSON.parse(line);
  const reply = result => send({ id, result });
  if (method === 'initialize') {
    if (outage === 'loss-initialize' && lose('initialize')) process.exit(31);
    reply({});
  } else if (method === 'account/read') {
    if (outage === 'loss-account' && lose('account')) {
      send({id,error:{code:-32600,message:'PRIVATE_OUTAGE_SENTINEL'}}); return;
    }
    reply({ account: { type: 'chatgpt', planType: 'team', email: 'private@example.test' } });
  } else if (method === 'configRequirements/read') reply({requirements:null});
  else if (method === 'config/read') {
    if (params.includeLayers && outage === 'repair-opted-in-loss' && lose('thread')) process.exit(34);
    reply({config:{},...(params.includeLayers ? {layers:[]} : {})});
  }
  else if (method === 'thread/start') {
    if (outage === 'loss-thread' && lose('thread')) {
      send({id,error:{code:-32600,message:'PRIVATE_OUTAGE_SENTINEL'}}); return;
    }
    const expected = !spec && ['fixture-author', 'fixture-repair-author'].includes(params.model) ? 'workspace-write' : 'read-only';
    const permission = params.permissions;
    model = params.model;
    if (!params.ephemeral) process.exit(13);
    if (model === 'fixture-repair-author' && outage.startsWith('repair-opted-in-')) {
      const profile = params.config.permissions?.[permission];
      if (permission !== 'autocatalyst-retained' || profile?.extends !== ':workspace' ||
          profile.network?.enabled !== true || profile.network.allow_local_binding !== true ||
          profile.network.domains['registry.npmjs.org'] !== 'allow') process.exit(35);
      if (outage === 'repair-opted-in-refusal') lose('thread');
      reply({ thread:{id:'private-thread-' + process.pid}, model, modelProvider:'openai',
        cwd:params.cwd,approvalPolicy:params.approvalPolicy,
        activePermissionProfile:{id:permission,extends:':workspace'},
        sandbox:{type:'workspaceWrite',networkAccess:outage !== 'repair-opted-in-refusal',writableRoots:params.workspaceRoots,
          excludeSlashTmp:true,excludeTmpdirEnvVar:true} });
      return;
    }
    if (params.sandbox !== expected) process.exit(13);
    if (model === 'fixture-finalizer' && (params.cwd !== process.cwd() ||
        params.approvalPolicy !== 'never' ||
        JSON.stringify(params.config['sandbox_workspace_write.writable_roots']) !== JSON.stringify([params.cwd]))) process.exit(14);
    reply({ thread: { id: 'private-thread-' + process.pid }, model, modelProvider: 'openai', sandbox: { type: expected === 'read-only' ? 'readOnly' : 'workspaceWrite' } });
  } else if (method === 'turn/start') {
    const position = fs.existsSync(trace) ? fs.readFileSync(trace, 'utf8').trim().split('\n').length : 0;
    const ids = [...new Set(params.input[0].text.match(/fb_[a-z0-9_-]+/g) || [])];
    const author = model === 'fixture-author';
    if ((outage === 'loss-active-turn' || outage === 'loss-failed-turn' ||
        ['repair-session-loss', 'repair-session-exhaustion'].includes(outage) && model === 'fixture-repair-author') && lose('active_turn')) {
      const turnId = 'lost-turn';
      reply({turn:{id:turnId}});
      if (model === 'fixture-repair-author') {
        fs.writeFileSync('fixture-code.txt', 'abandoned partial edit');
        send({method:'item/completed',params:{threadId:params.threadId,turnId,
          item:{type:'fileChange',id:'private-partial-edit'}}});
      }
      if (outage === 'loss-active-turn') process.exit(32);
      send({method:'turn/completed',params:{threadId:params.threadId,
        turn:{id:turnId,status:'failed',error:{message:'PRIVATE_OUTAGE_SENTINEL',codexErrorInfo:null}}}});
      return;
    }
    let result;
    if (model === 'fixture-finalizer') {
      const cwd = process.cwd();
      const code = fs.readFileSync('source/fixture-code.txt', 'utf8');
      const diff = fs.readFileSync('diff.txt', 'utf8');
      if (!path.basename(cwd).startsWith('publication-review-') ||
          fs.statSync('diff.txt').mode & 0o222 || fs.statSync('special-entries.txt').mode & 0o222 ||
          fs.statSync('source/fixture-code.txt').mode & 0o222 ||
          fs.readFileSync('special-entries.txt', 'utf8') !== '' ||
          fs.existsSync('source/.git') || fs.existsSync('old-result.json') ||
          !diff.includes('+' + code) || !params.input[0].text.includes('Read diff.txt and special-entries.txt alongside source/') ||
          params.sandboxPolicy?.type !== 'readOnly' || params.sandboxPolicy?.networkAccess !== false) process.exit(15);
      fs.appendFileSync(publicationTrace, JSON.stringify({ cwd, code }) + '\n');
      result = { directive: 'advance', titleSubject: 'exercise fixture continuity', validationSummary: [], findings: [] };
    } else if (model === 'fixture-repair-author') {
      if (['repair-session-loss', 'repair-session-exhaustion'].includes(outage) && fs.readFileSync('fixture-code.txt', 'utf8') !== 'initial\n') process.exit(33);
      const brief = params.input[0].text;
      if (!brief.includes('Repair only the reported problem') || !brief.includes('"kind":"ci_failure"') ||
          !brief.includes('"name":"Validate"') || (outage.startsWith('repair-opted-in-')
            ? params.permissions !== 'autocatalyst-retained' : params.sandboxPolicy?.type !== 'workspaceWrite')) process.exit(16);
      const start = brief.indexOf(${JSON.stringify(ciDiagnosticsHeading)});
      const diagnostics = brief.slice(start).split(${JSON.stringify(hostTurnHeading)}, 1)[0];
      if (start < 0 || !diagnostics.includes('service ready') || !diagnostics.includes('waits for a second PR review gate') ||
          !diagnostics.includes('AssertionError: expected gate to open') ||
          brief.split('AssertionError: expected gate to open').length !== 2 ||
          !diagnostics.includes('legacy status has no Actions job log') ||
          /rawsecretfixture|literal-repair-credential|unrelated noise 19/.test(brief)) process.exit(17);
      const diagnosticsHash = require('node:crypto').createHash('sha256').update(diagnostics).digest('hex');
      fs.appendFileSync(trace, JSON.stringify({ role: 'implementer', step: 'repair', pid: process.pid, diagnosticsHash }) + '\n');
      fs.writeFileSync('fixture-code.txt', 'repaired\n');
      result = { dispositions: [] };
    } else if (author) {
      fs.appendFileSync(trace, JSON.stringify({ role: 'implementer', pid: process.pid, prompt: params.input[0].text }) + '\n');
      if (position === firstAccepted) fs.writeFileSync(authorPid, String(process.pid));
      if (!spec) fs.writeFileSync('fixture-code.txt', 'initial\n');
      result = { ...(spec ? { spec: { kind: 'feature_spec', slug: 'wire-reuse', relativePath: 'context-human/specs/feature-wire-reuse.md',
        frontmatter: {}, body: '# Draft\n\nThe fixture explains the selected scope.' } } : {}),
        dispositions: (spec && position === 0 && !outage.startsWith('loss-') ? ['unrequested'] : ids).map(feedbackId => ({
          feedbackId, disposition: 'fixed', summary: 'Clarified the scope.'
        })) };
    } else {
      fs.appendFileSync(trace, JSON.stringify({ role: 'reviewer', pid: process.pid }) + '\n');
      result = calls === 0
        ? { status: 'findings', findings: [{ scope: 'document', title: 'Clarify scope', body: 'The fixture must clarify scope.', severity: 'blocker' }] }
        : { status: 'satisfied' };
    }
    const complete = () => {
      const turnId = 'turn-' + (++calls);
      const threadId = params.threadId;
      reply({ turn: { id: turnId } });
      const atBudget = (${scenario === 'budget'} && position === 0) || (${scenario === 'budget_guidance'} && position === 2);
      const size = spec ? 200000 : atBudget ? 150000 : 149999;
      input += size;
      cached += size - 1;
      const counters = (i, c, o) => ({ inputTokens: i, cachedInputTokens: c, outputTokens: o, reasoningOutputTokens: 0 });
      send({ method: 'thread/tokenUsage/updated', params: { threadId, turnId,
        tokenUsage: { total: counters(input, cached, calls), last: counters(size, size-1, 1) } } });
      send({ method: 'item/completed', params: { threadId, turnId,
        item: { id: 'message-' + calls, type: 'agentMessage', text: JSON.stringify(result) } } });
      send({ method: 'turn/completed', params: { threadId, turn: { id: turnId, status: 'completed' } } });
    };
    if (${killIdle} && position === firstAccepted + 1) {
      process.kill(Number(fs.readFileSync(authorPid, 'utf8')));
      setTimeout(complete, 75);
    } else complete();
  }
});
`, { mode: 0o700 });

        const fixtureDb = createSqliteDatabase({ path: databasePath });
        const entries = [];
        try {
          const configurations = new DrizzleConfigurationRecordRepository(fixtureDb);
          for (const [role, model] of [['implementer', 'fixture-author'], ['reviewer', 'fixture-reviewer']] as const) {
            const { id: profileId } = await configurations.create({
              tenant: hardcodedDevelopmentPrincipal.tenantId,
              kind: 'provider_profile', providerKind: !spec && role === 'reviewer' ? 'openai' : 'codex',
              adapterId: !spec && role === 'reviewer' ? 'openai-agents-sdk' : 'codex-app-server-business',
              settings: { profileName: model, model: { provider: 'openai', model } }
            });
            entries.push({ id: role, profileId, route: { mode: 'agent', step, role } });
            if (!spec && role === 'reviewer') entries.push(
              { id: 'guide', profileId, route: { mode: 'agent', step: 'implementation.testing_guide', role: 'implementer' } }
            );
          }
          if (!spec) {
            const { id: repairProfile } = await configurations.create({
              tenant: hardcodedDevelopmentPrincipal.tenantId, kind: 'provider_profile',
              providerKind: 'codex', adapterId: 'codex-app-server-business',
              settings: { profileName: 'repair-author', model: { provider: 'openai', model: 'fixture-repair-author' } }
            });
            entries.push({ id: 'repair-author', profileId: repairProfile, route: { mode: 'agent', step: 'repair', role: 'implementer' } });
            const { id: profileId } = await configurations.create({
              tenant: hardcodedDevelopmentPrincipal.tenantId, kind: 'provider_profile',
              providerKind: 'codex', adapterId: 'codex-app-server-business',
              settings: { profileName: 'final-review', model: { provider: 'openai', model: 'fixture-finalizer' } }
            });
            entries.push({ id: 'final', profileId, route: { mode: 'agent', step: 'pr.finalize', role: 'reviewer' } });
          }
        } finally { fixtureDb.close(); }
        let service: ControlPlaneService | undefined;
        const logs: Array<Record<string, unknown>> = [];
        const admissions: { lanes: string[]; decisions: string[] }[] = [];
        vi.stubEnv('PATH', root + ':' + process.env['PATH']);
        // The Codex build reviewer cannot implement the existing Read/Glob/Grep-only
        // policy. Keep that policy intact and use a fixture reviewer for build.
        let reviews = 0;
        let branch: string | undefined;
        let failedHead: string | undefined;
        let moveStoredHeadDuringDownload = false;
        const actionsCalls: string[] = [];
        const codeHostCredential = 'literal-repair-credential';
        let prCreateCalls = 0;
        const prUrl = 'https://github.com/integration/host-repo/pull/1';
        const remoteHead = async () => (await execFileAsync('git', ['rev-parse', `refs/heads/${branch}`], { cwd: source })).stdout.trim();
        const fixtureReviewer = {
          ...createOpenAIAgentAdapter(), credentialRequirement: 'external' as const,
          startSession(input: Parameters<ReturnType<typeof createOpenAIAgentAdapter>['startSession']>[0]) {
            const { workspace } = input.runInput.environment;
            const file = input.structuredResultCapture?.resultFile;
            return {
              events: (async function* (): AsyncIterable<RunnerEvent> {
                if (!file || workspace.shape !== 'two_roots') throw new Error('Expected a reviewed worktree.');
                const step = input.runInput.environment.context.run.currentStep;
                let result: object;
                if (step === 'implementation.testing_guide') {
                  result = { instructions: 'Check the fixture.', items: [{ text: 'Read the fixture file.' }] };
                } else if (step === 'repair') {
                  expect(input.runInput.environment.toolPolicy.allowedTools).toEqual(['Read', 'Glob', 'Grep']);
                  const brief = input.runInput.environment.context.task.prompt!;
                  expect(brief).toContain('"kind":"ci_failure"');
                  expect(brief).toContain(ciDiagnosticsHeading);
                  const diagnostics = brief.slice(brief.indexOf(ciDiagnosticsHeading)).split(hostTurnHeading, 1)[0]!;
                  expect(diagnostics).toContain('waits for a second PR review gate');
                  expect(brief.split('AssertionError: expected gate to open')).toHaveLength(2);
                  expect(brief).not.toMatch(/rawsecretfixture|literal-repair-credential/);
                  const db = createSqliteDatabase({ path: databasePath });
                  try {
                    const stored = await new DrizzleRepairLaneRepository(db).active(runId);
                    expect(stored?.evidence).toMatchObject({ pr: { headSha: failedHead }, cause: {
                      kind: 'ci_failure',
                      diagnostics: [
                        { checkId: 'fixture-check', jobId: '400', text: expect.stringContaining('AssertionError: expected gate to open') },
                        { checkId: 'fixture-legacy', status: 'unavailable', reason: 'unsupported_source' }
                      ]
                    } });
                  } finally { db.close(); }
                  expect(await readFile(join(workspace.repoRoot, 'fixture-code.txt'), 'utf8')).toBe('repaired\n');
                  await appendFile(providerTrace, JSON.stringify({ role: 'reviewer', step, pid: 'fixture-reviewer',
                    diagnosticsHash: createHash('sha256').update(diagnostics).digest('hex') }) + '\n');
                  result = { status: 'satisfied', ...(withNotes ? { findings: repairNotes } : {}) };
                } else {
                  expect(step).toBe('implementation.build');
                  const round = ++reviews;
                  result = round === 1 || (guidance && round === 2)
                    ? { status: 'findings', findings: [{ title: 'Clarify scope', body: 'The fixture must clarify scope.', severity: 'blocker' }] }
                    : { status: 'satisfied', ...(withNotes ? { findings: buildNotes.map((note, index) => ({
                      ...note, externalId: `private-note-id-${index}`
                    })) } : {}) };
                  if (round === 1 && killIdle) {
                    process.kill(Number(await readFile(authorPid, 'utf8')));
                    await new Promise(resolve => setTimeout(resolve, 75));
                  }
                  if (round === 1 && scenario === 'expired') await new Promise(resolve => setTimeout(resolve, 30));
                  if (round === 1 && scenario === 'evicted') {
                    // Pressure the real server pool with idle resources from other runs.
                    for (let n = 0; n < 16; n++) {
                      const other = nativeOpen.call(observedPool.current!, { ...buildScope!, key: `other-slot-${n}`, run: `other-run-${n}` });
                      other.turn!.ready({ close() { /* fixture */ } });
                      other.finish!(true);
                    }
                  }
                  await appendFile(providerTrace, JSON.stringify({ role: 'reviewer', pid: 'fixture-reviewer' }) + '\n');
                }
                await writeFile(join(workspace.scratchRoot, file), JSON.stringify(result));
                yield { id: randomUUID(), runId, type: 'runner_terminal_result' as const, step,
                  importance: 'normal' as const, createdAt: new Date().toISOString(), result: { directive: 'advance' } };
              })(),
              metadata: Promise.resolve({ outcome: 'succeeded' as const, launchMechanism: 'fetch_transport' as const,
                degradedCapabilities: [], tokenUsage: { available: false } })
            };
          }
        };
        const startServer = () => createControlPlaneServer({
          databasePath, bearerToken: BEARER_TOKEN, masterSecret: MASTER_SECRET,
          autoDispatch: { enabled: false }, realRunnerDispatch: { enabled: true },
          outageRetryTiming: { now: () => 0, sleep: async (ms, signal) => {
            signal?.throwIfAborted();
            const lost = JSON.parse(await readFile(lossTrace, 'utf8'));
            expect(() => process.kill(lost.pid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }));
            outageDelays.push(ms);
          } },
          ...(!spec ? {
            providerAdapters: new Map([[buildProviderAdapterKey('openai', 'openai-agents-sdk'), () => fixtureReviewer]]),
            resolveCredential: async () => ({ token: codeHostCredential }),
            codeHost: {
              async executeGh({ args, token }) {
                let payload: unknown;
                if (args[0] === 'pr' && args[1] === 'list') payload = [];
                else if (args[0] === 'pr' && args[1] === 'create') {
                  prCreateCalls++;
                  return { stdout: prUrl, truncated: false };
                }
                else if (args[0] === 'pr' && args[1] === 'view') {
                  payload = { number: 1, url: prUrl, state: 'OPEN', headRefName: branch, headRefOid: await remoteHead(),
                    headRepository: { name: 'host-repo' }, headRepositoryOwner: { login: 'integration' }, baseRefName: 'main' };
                } else if (args[0] === 'pr' && args[1] === 'edit') return { stdout: '', truncated: false };
                else if (args[0] === 'api' && args[1] === 'graphql') {
                  const oid = args.find(arg => arg.startsWith('oid='))?.slice(4);
                  const nodes = oid && oid === failedHead ? [
                    { __typename: 'CheckRun', id: 'fixture-check', name: 'Validate', databaseId: 200, status: 'COMPLETED',
                      conclusion: 'FAILURE', startedAt: '2026-12-11T08:00:00Z', isRequired: false,
                      checkSuite: { app: { id: 'fixture-actions' }, workflowRun: { id: 'fixture-run', databaseId: 300 } } },
                    { __typename: 'StatusContext', id: 'fixture-legacy', context: 'Legacy status',
                      state: 'FAILURE', createdAt: '2026-12-11T08:00:00Z', isRequired: false }
                  ] : [];
                  payload = { data: { repository: { object: { oid, statusCheckRollup: { contexts: {
                    totalCount: nodes.length, nodes, pageInfo: { endCursor: null, hasNextPage: false }
                  } } } } } };
                } else if (args[0] === 'api') {
                  const endpoint = args[1]!;
                  actionsCalls.push(endpoint);
                  expect(token).toBe(codeHostCredential);
                  if (endpoint.endsWith('/runs/300')) payload = { id: 300, run_attempt: 1, head_sha: failedHead,
                    repository: { full_name: 'integration/host-repo' } };
                  else if (endpoint.includes('/runs/300/attempts/1/jobs?')) payload = { total_count: 1, jobs: [{
                    id: 400, run_id: 300, run_attempt: 1, head_sha: failedHead, status: 'completed', conclusion: 'failure',
                    check_run_url: 'https://api.github.com/repos/integration/host-repo/check-runs/200'
                  }] };
                  else if (endpoint.endsWith('/jobs/400/logs')) {
                    expect(args).toContain('--allow-escape-sequences');
                    if (moveStoredHeadDuringDownload) {
                      const db = createSqliteDatabase({ path: databasePath });
                      try {
                        asInternalSqliteDatabase(db).client.prepare('UPDATE pull_requests SET autocatalyst_head_sha=? WHERE run_id=?')
                          .run('b'.repeat(40), runId);
                      } finally { db.close(); }
                    }
                    return { stdout: `service ready\n\x1b[31m FAIL  lifecycle waits for a second PR review gate\x1b[0m\n` +
                      `AssertionError: expected gate to open\n${codeHostCredential} ghp_rawsecretfixture\n` +
                      Array.from({ length: 20 }, (_, index) => `unrelated noise ${index}`).join('\n'), truncated: false };
                  } else throw new Error('Unexpected fixture Actions endpoint.');
                } else throw new Error('Unexpected fixture code-host operation.');
                return { stdout: JSON.stringify(payload), truncated: false };
              }
            }
          } : {}),
          workspaceRoots: { reposRoot: join(root, 'repos'), workspacesRoot: join(root, 'workspaces') },
          onControlPlaneReady: ready => { service = ready; },
          logger: { level: 'info', stream: { write(line: string) {
            const record = JSON.parse(line);
            logs.push(record);
            if (record.event !== 'repair_lane_admitted') return;
            // This event is emitted after the lane transaction but before dispatch.
            const db = createSqliteDatabase({ path: databasePath });
            try {
              const sql = asInternalSqliteDatabase(db).client;
              admissions.push({
                lanes: sql.prepare('SELECT evidence_json FROM repair_lanes').pluck().all() as string[],
                decisions: sql.prepare('SELECT evidence_json FROM repair_pr_observations').pluck().all() as string[]
              });
            } finally { db.close(); }
          } } }
        });
        const headers = { authorization: `Bearer ${BEARER_TOKEN}` };
        const realSetTimeout = globalThis.setTimeout;
        if (scenario === 'expired') {
          const expire = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((callback: Parameters<typeof setTimeout>[0],
            ms?: number, ...args: unknown[]) => realSetTimeout(callback, ms === 48 * 60 * 60 * 1000 ? 1 : ms, ...args)) as typeof setTimeout);
          restoreExpiry = () => expire.mockRestore();
        }
        let app = await startServer();
        const configure = (payload: object) => app.inject({
          method: 'POST', url: '/v1/configuration-records', headers, payload
        });
        try {
          const routing = await configure({ kind: 'model_routing_table', settings: { active: true, entries } });
          expect(routing.statusCode, routing.body).toBe(201);
          await service!.tick({ principal: hardcodedDevelopmentPrincipal, tenant: hardcodedDevelopmentPrincipal.tenantId, runId });
          if (guidance) {
            const compatible = buildScope!;
            if (scenario !== 'budget_guidance') {
              // Lose the first service's live slot while retaining SQLite and both Git roots.
              await app.close();
              const inspect = ReviewedLiveConversations.prototype.canCommitFresh;
              const capture = vi.spyOn(ReviewedLiveConversations.prototype, 'canCommitFresh').mockImplementation(function (this: ReviewedLiveConversations, key) {
                observedPool.current = this;
                return inspect.call(this, key);
              });
              restoreInspection = () => capture.mockRestore();
              app = await startServer();
            }
            const steps = async () => runStepListResponseSchema.parse(
              (await app.inject({ method: 'GET', url: `/v1/runs/${runId}/steps`, headers })).json()).steps;
            const pause = (await steps()).find(item => item.step === 'implementation.awaiting_input' && item.endedAt === null);
            expect(pause).toBeDefined();
            const send = (pauseStepId: string) => app.inject({
              method: 'POST', url: `/v1/runs/${runId}/replies`, headers,
              payload: { kind: 'guidance', body: 'Continue with the fixture guidance.', pauseStepId }
            });
            const stale = await send('step_stale');
            expect(stale.statusCode).toBe(409);
            expect(stale.json()).not.toHaveProperty('nextBuildConversation');
            const reply = await send(pause!.id);
            expect(reply.statusCode, reply.body).toBe(200);
            expect(runReplyResponseSchema.parse(reply.json())).toMatchObject({ nextBuildConversation: 'fresh' });
            const build = (await steps()).find(item => item.step === 'implementation.build' && item.endedAt === null)!;
            expect(build.checkpointResult).not.toHaveProperty('firstBuildConversation');
            const db = createSqliteDatabase({ path: databasePath });
            try {
              expect((await createDrizzleDomainRepositories(db).runSteps.findById(build.id))?.checkpointResult)
                .toMatchObject({ firstBuildConversation: 'fresh', resumedFromAwaitingInputStepId: pause!.id });
            } finally { db.close(); }
            if (scenario === 'restart') {
              await app.close();
              app = await startServer();
            } else if (scenario === 'late_resource') {
              const appearing = nativeOpen.call(observedPool.current!, compatible);
              appearing.turn!.ready({ close() { /* fixture for a compatible idle slot */ } });
              appearing.finish!(true);
            }
            expect((await readFile(providerTrace, 'utf8')).trim().split('\n')).toHaveLength(4);
            await service!.tick({ principal: hardcodedDevelopmentPrincipal, tenant: hardcodedDevelopmentPrincipal.tenantId, runId });
          }
          if (!spec && !guidance) await service!.tick({ principal: hardcodedDevelopmentPrincipal, tenant: hardcodedDevelopmentPrincipal.tenantId, runId });
          const run = (await app.inject({ method: 'GET', url: `/v1/runs/${runId}`, headers })).json();
          expect(run.currentStep, JSON.stringify({ run, logs })).toBe(spec ? 'spec.human_review' : 'implementation.human_review');
          const turns: { role: string; pid: number | string; prompt?: string }[] = (await readFile(providerTrace, 'utf8'))
            .trim().split('\n').map(line => JSON.parse(line));
          expect(turns.map(turn => turn.role)).toEqual([...(spec && !specOutage ? ['implementer'] : []),
            'implementer', 'reviewer', 'implementer', 'reviewer', ...(guidance ? ['implementer', 'reviewer'] : [])]);
          if (specOutage) {
            const lost = JSON.parse(await readFile(lossTrace, 'utf8'));
            expect(outageDelays).toEqual([5_000]);
            expect(logs).toContainEqual(expect.objectContaining({
              event: 'codex.adapter.session_failed', stage: lost.stage, failureReason: 'codex_session_lost'
            }));
            expect(logs).toContainEqual(expect.objectContaining({
              event: 'codex_session_relaunch', runId, step: 'spec.author', role: 'implementer', round: 1, retry: 1, delayMs: 5_000
            }));
            const db = createSqliteDatabase({ path: databasePath });
            try {
              const workspace = await createDrizzleDomainRepositories(db).runWorkspaceMetadata.findByRunId(runId);
              const scratchFiles = await readdir(join(workspace!.workspaceRepoRoot, '..', 'scratch'));
              expect(scratchFiles, JSON.stringify(scratchFiles)).toContainEqual(expect.stringMatching(/-transport-1\.json$/u));
            } finally { db.close(); }
            expect(turns[0]?.pid).not.toBe(lost.pid);
            expect(JSON.stringify(logs)).not.toContain('PRIVATE_OUTAGE_SENTINEL');
            return;
          }
          const evidence = logs.filter(row => row['event'] === 'reviewed_conversation_reuse');
          if (guidance) {
            const continued = turns[4]!;
            expect(continued.pid).not.toBe(turns[2]!.pid);
            expect(continued.prompt).toContain('Continue with the fixture guidance.');
            expect(continued.prompt).toContain('Build occurrence');
            const reason = scenario === 'restart' ? 'no_prior' : scenario === 'budget_guidance' ? 'input_budget' : 'guidance_fresh';
            expect(evidence).toContainEqual(expect.objectContaining({ decision: 'fresh_submitted',
              reason, ...(scenario === 'budget_guidance' ? { inputEvidence: 'exact' } : {}), occurrenceId: expect.any(String) }));
            const sessions = runSessionListResponseSchema.parse(
              (await app.inject({ method: 'GET', url: `/v1/runs/${runId}/sessions`, headers })).json()).sessions;
            expect(sessions.filter(session => session.step === 'implementation.build')).toHaveLength(turns.length);
            return;
          }
          const [firstAuthor, firstReview, secondAuthor, secondReview] = turns.slice(-4);
          if (spec) expect(turns[0]!.pid).not.toBe(firstAuthor!.pid); // Rejected dispositions did not promote.
          expect(firstAuthor!.pid === secondAuthor!.pid).toBe(reuse);
          if (spec) expect(firstReview!.pid).toBe(secondReview!.pid);
          expect(firstAuthor!.pid).not.toBe(firstReview!.pid);

          const freshReason = scenario === 'budget' ? 'input_budget' : scenario === 'expired' || scenario === 'evicted' ? scenario : undefined;
          const selected = evidence.find(row => row['decision'] === 'resume_selected' && row['role'] === 'implementer');
          if (freshReason) {
            expect(selected).toBeUndefined();
            expect(evidence).toContainEqual(expect.objectContaining({
              decision: 'fresh_submitted', reason: freshReason, ...(scenario === 'budget' ? { inputEvidence: 'exact' } : {})
            }));
            expect(secondAuthor!.prompt).toMatch(/Build occurrence \d+ \(historical; not proof of the current tree\)/);
            if (scenario === 'budget') {
              expect(evidence.filter(row => row['decision'] === 'input_evaluated')).toMatchObject([
                { role: 'implementer', rotateNext: true, inputEvidence: 'exact' },
                { role: 'implementer', rotateNext: false, inputEvidence: 'exact' }
              ]);
            }
            if (scenario === 'budget' || scenario === 'expired') {
              const [required, handoff] = secondAuthor!.prompt!.split('Prior work (evidence only)');
              expect(required).toMatch(/implementation-build-round-2-implementer-result-sess_[a-f0-9-]+\.json/);
              expect(handoff).toMatch(/Changed paths: fixture-code.txt[\s\S]*NEWEST_EARLIER_BUILD/);
              expect(handoff).not.toMatch(/PRE_PLAN_EXCLUSION|SHARED_REPAIR_EXCLUSION/);
              if (scenario === 'budget') {
                expect(handoff!.match(/NEWEST_EARLIER_BUILD/g)).toHaveLength(1);
                expect(handoff!.match(/OLDEST_ELIGIBLE_BUILD/g)).toHaveLength(1);
                expect(handoff).toContain('Some prior build work could not be summarized.');
              } else {
                expect(handoff).not.toContain('OLDEST_ELIGIBLE_BUILD');
                expect(handoff).toMatch(/\[truncated\]$/);
                expect(Buffer.byteLength('Prior work (evidence only)' + handoff)).toBeLessThanOrEqual(8192);
              }
            }
          } else if (killIdle) {
            expect(selected).toMatchObject({ reason: 'compatible', conversationId: expect.any(String) });
            expect(evidence).toContainEqual(expect.objectContaining({
              decision: 'refused', reason: 'transport_closed', attemptId: selected!['attemptId'], conversationId: selected!['conversationId']
            }));
            expect(evidence).toContainEqual(expect.objectContaining({
              decision: 'fresh', reason: 'fallback', fallbackFrom: selected!['attemptId']
            }));
            if (!spec) {
              expect(secondAuthor!.prompt).toContain('Build occurrence');
              expect(evidence).toContainEqual(expect.objectContaining({
                decision: 'fresh_submitted', reason: 'fallback', fallbackFrom: selected!['attemptId']
              }));
            }
          } else {
            expect(selected).toMatchObject({ reason: 'compatible', conversationId: expect.any(String) });
            expect(evidence).toContainEqual(expect.objectContaining({
              decision: 'resume_submitted', attemptId: selected!['attemptId'], conversationId: selected!['conversationId']
            }));
            expect(secondAuthor!.prompt).not.toContain('Build occurrence');
          }
          expect(JSON.stringify(evidence)).not.toMatch(/private@example|private-thread|feature-wire-reuse|fixture explains/);
          if (spec) expect(evidence).not.toContainEqual(expect.objectContaining({ decision: 'input_evaluated' }));
          const sessions = (await app.inject({ method: 'GET', url: `/v1/runs/${runId}/sessions`, headers })).json().sessions;
          expect(sessions.filter((session: { step: string }) => session.step === step)).toHaveLength(turns.length);
          if (!spec && reuse) {
            const beforeApproval = createSqliteDatabase({ path: databasePath });
            let scratchRoot: string;
            try {
              const metadata = await createDrizzleDomainRepositories(beforeApproval).runWorkspaceMetadata.findByRunId(runId);
              branch = metadata?.workspaceHandle;
              expect(branch).toEqual(expect.any(String));
              scratchRoot = join(metadata!.workspaceRepoRoot, '..', 'scratch');
              await writeFile(join(scratchRoot, 'old-result.json'), '{}');
            } finally { beforeApproval.close(); }
            const approve = await app.inject({ method: 'POST', url: `/v1/runs/${runId}/replies`, headers,
              payload: { kind: 'approve', body: 'Approved.' } });
            expect(approve.statusCode, approve.body).toBe(200);
            await service!.tick({ principal: hardcodedDevelopmentPrincipal, tenant: hardcodedDevelopmentPrincipal.tenantId, runId });
            await service!.tick({ principal: hardcodedDevelopmentPrincipal, tenant: hardcodedDevelopmentPrincipal.tenantId, runId });
            const opened = (await app.inject({ method: 'GET', url: `/v1/runs/${runId}`, headers })).json();
            expect(opened.currentStep, JSON.stringify({ opened, logs })).toBe('pr.human_review');
            const readSteps = async () => runStepListResponseSchema.parse(
              (await app.inject({ method: 'GET', url: `/v1/runs/${runId}/steps`, headers })).json()).steps;
            const history = await readSteps();
            const build = history.findLast(row => row.step === 'implementation.build' && row.endedAt !== null)!;
            expect(build.reviewNotes, JSON.stringify(build.checkpointResult)).toEqual(withNotes ? [{ altitude: 'build', round: 2, notes: buildNotes }] : undefined);
            expect(JSON.stringify(build.checkpointResult)).not.toContain(buildNotes[0]!.body);
            const feedback = async () => (await app.inject({ method: 'GET', url: `/v1/runs/${runId}/feedback`, headers })).json().feedback;
            expect((await feedback()).map(({ title, status }: { title: string; status: string }) => ({ title, status })))
              .toEqual([{ title: 'Clarify scope', status: 'resolved' }]);
            const originalGate = (await readSteps()).find(row => row.step === 'pr.human_review' && row.endedAt === null);
            expect(originalGate).toBeDefined();
            const readPr = async () => (await app.inject({ method: 'GET', url: `/v1/runs/${runId}/pull-request`, headers })).json().pullRequest;
            const originalPr = await readPr();
            if (optedIn) {
              const db = createSqliteDatabase({ path: databasePath });
              try {
                await createDrizzleDomainRepositories(db).projects.update(hardcodedDevelopmentPrincipal.tenantId, projectId,
                  { agentSandbox: { network: 'registries', allowLocalBinding: true } });
              } finally { db.close(); }
            }
            failedHead = await remoteHead();
            expect(actionsCalls).toEqual([]);
            moveStoredHeadDuringDownload = true;
            expect((await app.inject({ method: 'POST', url: '/v1/pull-requests/reconcile', headers })).statusCode).toBe(200);
            const raceDb = createSqliteDatabase({ path: databasePath });
            try {
              const sql = asInternalSqliteDatabase(raceDb).client;
              expect(sql.prepare('SELECT evidence_json FROM repair_lanes').all()).toEqual([]);
              expect(sql.prepare('SELECT evidence_json FROM repair_pr_observations').all()).toEqual([]);
              sql.prepare('UPDATE pull_requests SET autocatalyst_head_sha=? WHERE run_id=?').run(failedHead, runId);
            } finally { raceDb.close(); }
            moveStoredHeadDuringDownload = false;
            expect((await app.inject({ method: 'POST', url: '/v1/pull-requests/reconcile', headers })).statusCode).toBe(200);
            expect(admissions).toHaveLength(1);
            const { lanes, decisions } = admissions[0]!;
            expect(lanes).toHaveLength(1);
            expect(lanes[0]).toContain('service ready');
            expect(lanes[0]).not.toMatch(/rawsecretfixture|literal-repair-credential|unrelated noise 19|\\u001b/);
            expect(decisions).toHaveLength(1);
            expect(decisions[0]).toContain('Validate');
            expect(decisions[0]).not.toMatch(/diagnostics|service ready/);
            if (exhaustedLoss) {
              await vi.waitFor(async () => {
                const stopped = (await app.inject({ method: 'GET', url: `/v1/runs/${runId}`, headers })).json();
                expect(stopped.currentStep).toBe('failed');
                expect(stopped.failureReason).toBe('repair_session_retries_exhausted');
              }, { timeout: 20_000 });
              expect(outageDelays).toEqual([5_000, 30_000]);
              const steps = await readSteps();
              expect(steps.filter(row => row.step === 'repair')).toHaveLength(1);
              expect(await remoteHead()).toBe(failedHead);
              expect(steps.flatMap(row => row.systemActivity ?? []).filter(entry => entry.kind === 'repair_attempt'))
                .toMatchObject([{ attempt: 1, state: 'stopped', reason: 'repair_session_retries_exhausted', lastReason: 'codex_session_lost',
                  sessionFailures: [0, 1, 2].map(retry => ({ role: 'implementer', round: 1, retry, reason: 'codex_session_lost' })) }]);
              expect(logs.filter(row => row['event'] === 'codex.adapter.session_failed' && row['step'] === 'repair')).toHaveLength(3);
              return;
            }
            if (optedInRefusal) {
              await vi.waitFor(async () => {
                const stopped = (await app.inject({ method: 'GET', url: `/v1/runs/${runId}`, headers })).json();
                expect(stopped.currentStep).toBe('failed');
                expect(stopped.failureReason).toMatch(/Codex cannot enforce agentSandbox/);
              }, { timeout: 20_000 });
              expect(outageDelays).toEqual([]);
              expect(logs.filter(row => row['event'] === 'codex.adapter.session_failed' && row['step'] === 'repair'))
                .toMatchObject([{ stage: 'thread', kind: 'sandbox_refused' }]);
              expect((await readSteps()).filter(row => row.step === 'repair')).toHaveLength(1);
              expect((await readFile(providerTrace, 'utf8')).includes('"step":"repair"')).toBe(false);
              return;
            }
            await vi.waitFor(async () => {
              const steps = await readSteps();
              const gates = steps.filter(row => row.step === 'pr.human_review');
              expect(gates, JSON.stringify({ recentSteps: steps.slice(-4),
                recentEvents: logs.filter(row => row['event']).slice(-8) })).toHaveLength(2);
              const newHead = await remoteHead();
              expect(newHead).not.toBe(failedHead);
              expect(gates[1]).toMatchObject({ endedAt: null, confirmedHeadSha: newHead });
            }, { timeout: 30_000, interval: 100 });
            const repairedSteps = await readSteps();
            const repair = repairedSteps.find(row => row.step === 'repair')!;
            expect(repair.endedAt).not.toBeNull();
            if (repairOutage) {
              expect(outageDelays).toEqual([5_000]);
              expect(repairedSteps.flatMap(row => row.systemActivity ?? [])).toContainEqual(expect.objectContaining({
                kind: 'repair_attempt', attempt: 1, sessionFailures: [
                  { role: 'implementer', round: 1, retry: 0, reason: 'codex_session_lost' }
                ]
              }));
              expect(logs).toContainEqual(expect.objectContaining({ event: 'codex.adapter.session_failed',
                step: 'repair', stage: optedInLoss ? 'thread' : 'active_turn',
                kind: optedInLoss ? 'transport_closed' : 'turn_failed', failureReason: 'codex_session_lost' }));
              if (optedInLoss) {
                expect(logs.filter(row => row['event'] === 'agent_sandbox_policy_selected' && row['step'] === 'repair' &&
                  row['role'] === 'implementer')).toMatchObject([
                  { network: 'registries', allowLocalBinding: true }, { network: 'registries', allowLocalBinding: true }
                ]);
              }
              expect(JSON.stringify(logs)).not.toContain('PRIVATE_OUTAGE_SENTINEL');
            }
            expect(repair.reviewNotes).toEqual(withNotes ? [{ altitude: 'build', round: 1, notes: repairNotes }] : undefined);
            expect(repairedSteps.filter(row => row.reviewNotes).map(row => row.step)).toEqual(withNotes ? ['implementation.build', 'repair'] : []);
            expect(JSON.stringify(repair.checkpointResult)).not.toContain(repairNotes[0]!.body);
            const replay = await service!.replayRunEvents({ runId, principal: hardcodedDevelopmentPrincipal,
              tenant: hardcodedDevelopmentPrincipal.tenantId, replay: 'retained' });
            expect(replay.status).toBe('ok');
            expect(JSON.stringify(replay)).not.toMatch(/Build observation|Repair observation|private-note-id/);
            expect((await feedback()).map(({ title, status }: { title: string; status: string }) => ({ title, status })))
              .toEqual([{ title: 'Clarify scope', status: 'resolved' }]);
            const finalGate = repairedSteps.find(row => row.step === 'pr.human_review' && row.endedAt === null);
            const verifier = repairedSteps.find(row => row.id === finalGate?.verificationStepId);
            expect(verifier?.systemActivity).toContainEqual(expect.objectContaining({
              kind: 'project_verification', repairPosition: 'verify', outcome: 'skipped', reason: 'verification_not_declared'
            }));
            const repairTurns = (await readFile(providerTrace, 'utf8')).trim().split('\n')
              .map(line => JSON.parse(line)).filter(turn => turn.step === 'repair');
            expect(repairTurns.map(turn => turn.role)).toEqual(['implementer', 'reviewer']);
            expect(repairTurns[0].diagnosticsHash).toEqual(expect.any(String));
            expect(repairTurns[0].diagnosticsHash).toBe(repairTurns[1].diagnosticsHash);
            expect(actionsCalls).toEqual(Array.from({ length: 2 }, () => [
              '/repos/integration/host-repo/actions/runs/300',
              '/repos/integration/host-repo/actions/runs/300/attempts/1/jobs?per_page=100&page=1',
              '/repos/integration/host-repo/actions/jobs/400/logs'
            ]).flat());
            const rerunActivity = repairedSteps.flatMap(step => (step.systemActivity ?? [])
              .filter(entry => entry.kind === 'repair_ci_rerun')
              .map(entry => ({ stepId: step.id, entry })));
            expect(rerunActivity).toMatchObject([{ stepId: originalGate!.id, entry: {
              headSha: failedHead, state: 'bypassed', reason: 'ineligible_check',
              firstFailures: [
                { id: 'fixture-check', output: { status: 'available', text: expect.stringContaining('AssertionError: expected gate to open') } },
                { id: 'fixture-legacy', output: { status: 'unavailable', reason: 'unsupported_source' } }
              ]
            } }]);
            expect(JSON.stringify(repairedSteps.map(step => ({ ...step,
              systemActivity: step.systemActivity?.filter(entry => entry.kind !== 'repair_ci_rerun')
            })))).not.toContain('service ready');
            expect(JSON.stringify(repairedSteps)).not.toMatch(/ciRepairReruns|jobId|workflowRunId|rawsecretfixture|literal-repair-credential|unrelated noise 19/);
            expect(JSON.stringify(logs)).not.toMatch(/service ready|literal-repair-credential|rawsecretfixture/);
            // Unlike the retired #201 path, an independent repair does not
            // adopt the build conversation or preload its prior turns.
            expect(repairTurns[0].pid).not.toBe(secondAuthor!.pid);
            expect(logs).not.toContainEqual(expect.objectContaining({ event: 'reviewed_conversation_reuse', reason: 'repair_adopted' }));
            const allRepairSessions = (await app.inject({ method: 'GET', url: `/v1/runs/${runId}/sessions`, headers }))
              .json().sessions.filter((session: { step: string }) => session.step === 'repair') as { id: string; role: string; outcome: string }[];
            if (repairOutage) expect(allRepairSessions[0]).toMatchObject({ role: 'implementer', outcome: 'failed' });
            const repairSessions = repairOutage ? allRepairSessions.slice(1) : allRepairSessions;
            expect(repairSessions.map(session => session.role)).toEqual(['implementer', 'reviewer']);
            for (const [session, result] of [[repairSessions[0]!, { dispositions: [] }], [repairSessions[1]!, { status: 'satisfied' }]] as const) {
              const file = `repair-${session.role}-${repair.id}-round-1-${session.id}.json`;
              expect(JSON.parse(await readFile(join(scratchRoot, file), 'utf8'))).toMatchObject(result);
            }
            expect(repair.checkpointResult).toMatchObject({ convergence: { outcome: 'converged', rounds: [{
              implementerSessionId: repairSessions[0]!.id, reviewerSessionId: repairSessions[1]!.id
            }] } });
            const finalReviews: { cwd: string; code: string }[] = (await readFile(publicationTrace, 'utf8'))
              .trim().split('\n').map(line => JSON.parse(line));
            expect(finalReviews.map(({ code }) => code)).toEqual(['initial\n', 'repaired\n']);
            expect(new Set(finalReviews.map(({ cwd }) => cwd)).size).toBe(2);
            const finalSessions = (await app.inject({ method: 'GET', url: `/v1/runs/${runId}/sessions`, headers }))
              .json().sessions.filter((session: { step: string }) => session.step === 'pr.finalize');
            expect(finalSessions).toHaveLength(2);
            for (const { cwd } of finalReviews) {
              expect(join(cwd, '..')).toBe(scratchRoot);
              const [resultFile] = (await readdir(cwd)).filter(name => name.startsWith('pr-finalize-result-'));
              expect(resultFile).toEqual(expect.any(String));
              expect(JSON.parse(await readFile(join(cwd, resultFile!), 'utf8'))).toMatchObject({ directive: 'advance' });
            }
            expect((await readdir(scratchRoot)).some(name => name.startsWith('pr-finalize-result-'))).toBe(false);
            expect((await execFileAsync('git', ['show', `refs/heads/${branch}:fixture-code.txt`], { cwd: source })).stdout).toBe('repaired\n');
            expect(await readPr()).toMatchObject({ id: originalPr.id, url: prUrl, branch, state: 'open' });
            expect(prCreateCalls).toBe(1);
          }
        } finally { await app.close(); }
      } finally {
        restoreExpiry?.();
        restoreInspection?.();
        qualified?.mockRestore();
        observePool.mockRestore();
        vi.unstubAllEnvs();
        await rm(root, { recursive: true, force: true });
      }
    });
  });
});

describe('workspace metadata persistence for chore runs', () => {
  it('persists workspace metadata with correct branchName (not runId) for chore run through production dispatch', { timeout: 60000 }, async () => {
    await withTempDatabasePath(async (databasePath) => {
      const tempRoot = await mkdtemp(join(tmpdir(), 'autocatalyst-chore-workspace-'));
      const reposRoot = join(tempRoot, 'repos');
      const workspacesRoot = join(tempRoot, 'workspaces');
      await mkdir(reposRoot, { recursive: true });
      await mkdir(workspacesRoot, { recursive: true });

      try {
        const hostRepoPath = await createLocalGitRepository(tempRoot);
        const { projectId } = await seedFeatureProject({ databasePath, repoUrl: `file://${hostRepoPath}` });

        const bootstrap = await createControlPlaneServer({ autoDispatch: { enabled: false },
          databasePath,
          bearerToken: BEARER_TOKEN,
          masterSecret: MASTER_SECRET
        });
        let profileId: string;
        try {
          const secretInj = await bootstrap.inject({
            method: 'POST',
            url: '/v1/secrets',
            headers: { authorization: `Bearer ${BEARER_TOKEN}` },
            payload: { value: 'fake-openai-api-key' }
          });
          expect(secretInj.statusCode).toBe(201);
          const { handle: credentialHandle } = createSecretResponseSchema.parse(secretInj.json());

          const cfgInj = await bootstrap.inject({
            method: 'POST',
            url: '/v1/configuration-records',
            headers: { authorization: `Bearer ${BEARER_TOKEN}` },
            payload: {
              kind: 'provider_profile',
              providerKind: 'openai',
              adapterId: 'openai-agents-sdk',
              settings: {
                profileName: 'integration-openai-chore',
                credentialSecretHandle: credentialHandle,
                model: { provider: 'openai', model: 'gpt-4.1' }
              }
            }
          });
          expect(cfgInj.statusCode).toBe(201);
          profileId = configurationRecordResponseSchema.parse(cfgInj.json()).id;

          // Keep an active routing table in this test to prove configured routing
          // still takes precedence over the defaultProviderProfileId fallback.
          const routingInj = await bootstrap.inject({
            method: 'POST',
            url: '/v1/configuration-records',
            headers: { authorization: `Bearer ${BEARER_TOKEN}` },
            payload: {
              kind: 'model_routing_table',
              settings: {
                active: true,
                entries: [
                  { id: 'rt_build_impl', route: { mode: 'agent', step: 'implementation.build', role: 'implementer' }, profileId },
                  { id: 'rt_build_rev', route: { mode: 'agent', step: 'implementation.build', role: 'reviewer' }, profileId }
                ]
              }
            }
          });
          expect(routingInj.statusCode).toBe(201);
        } finally {
          await bootstrap.close();
        }

        // Captures the branchName supplied to the adapter at workspace materialization time.
        let capturedBranchName: string | undefined;
        const fakeOpenAIAdapter = createOpenAIAgentAdapter();
        fakeOpenAIAdapter.startSession = async (input) => {
          const runId = input.telemetryContext.runId;
          const step = input.telemetryContext.step ?? 'implementation.plan';
          const workspace = input.runInput.environment.workspace;
          if (workspace.shape === 'two_roots') {
            capturedBranchName = workspace.branchName;
          }
          async function* events(): AsyncIterable<RunnerEvent> {
            yield {
              id: 'evt_chore_terminal',
              runId,
              step,
              importance: 'normal',
              createdAt: new Date().toISOString(),
              type: 'runner_terminal_result',
              result: { directive: 'advance' }
            } as RunnerEvent;
          }
          return {
            events: events(),
            metadata: Promise.resolve({
              outcome: 'succeeded' as const,
              launchMechanism: 'fetch_transport' as const,
              degradedCapabilities: [],
              tokenUsage: { available: false } as const
            })
          };
        };

        let controlPlane: ControlPlaneService | undefined;
        const handle = await startControlPlaneServer({ autoDispatch: { enabled: false },
          port: 0,
          databasePath,
          bearerToken: BEARER_TOKEN,
          masterSecret: MASTER_SECRET,
          runConcurrency: 1,
          workspaceRoots: { reposRoot, workspacesRoot },
          realRunnerDispatch: { enabled: true, defaultProviderProfileId: profileId },
          providerAdapters: new Map([
            [
              buildProviderAdapterKey('openai', 'openai-agents-sdk'),
              () => fakeOpenAIAdapter
            ]
          ]),
          onControlPlaneReady: (service) => { controlPlane = service; }
        });

        try {
          if (controlPlane === undefined) throw new Error('control-plane not exposed');
          const baseUrl = `http://127.0.0.1:${handle.port}`;
          const authHeaders = { authorization: `Bearer ${BEARER_TOKEN}` };

          // Create a chore run (skips spec.author entirely — first AI step is implementation.plan).
          const createResp = await fetch(`${baseUrl}/v1/conversations`, {
            method: 'POST',
            headers: { ...authHeaders, 'content-type': 'application/json' },
            body: JSON.stringify({
              projectId,
              identity: 'chore-workspace-metadata-test',
              topic: { title: 'Refactor: update build scripts' },
              submission: { kind: 'free_form', body: 'please update the build scripts', workKind: 'chore' }
            })
          });
          expect(createResp.status).toBe(201);
          const runId = ((await createResp.json()) as { run: { id: string } }).run.id;

          // Tick 1: chore run starts at 'intake'. The tick processes intake (system step),
          // then dispatches implementation.plan as a passthrough (waitingOn: 'ai'), leaving
          // the run at implementation.build.
          await controlPlane.tick({
            principal: hardcodedDevelopmentPrincipal,
            tenant: hardcodedDevelopmentPrincipal.tenantId,
            runId
          });

          // Tick 2: dispatches implementation.build through the convergence engine, which
          // provisions the workspace and calls startSession on the adapter.
          await controlPlane.tick({
            principal: hardcodedDevelopmentPrincipal,
            tenant: hardcodedDevelopmentPrincipal.tenantId,
            runId
          });

          // The adapter should have received a two_roots workspace and captured the branch name.
          expect(capturedBranchName).toBeDefined();
          expect(capturedBranchName).toMatch(/^chore\//u);
          expect(capturedBranchName).not.toBe(runId);

          // Workspace metadata must be persisted in DB with the actual branch name, not the runId.
          // This is what pr.open later reads to know which branch to push.
          const verifyDb = createSqliteDatabase({ path: databasePath });
          try {
            const verifyRepos = createDrizzleDomainRepositories(verifyDb);
            const meta = await verifyRepos.runWorkspaceMetadata.findByRunId(runId);
            expect(meta).not.toBeNull();
            expect(meta!.workspaceHandle).toMatch(/^chore\//u);
            expect(meta!.workspaceHandle).not.toBe(runId);
            // The branch name stored in DB must match what the adapter received.
            expect(meta!.workspaceHandle).toBe(capturedBranchName);
          } finally {
            verifyDb.close();
          }
        } finally {
          await handle.close();
        }
      } finally {
        await rm(tempRoot, { recursive: true, force: true });
      }
    });
  });

  it('dispatches implementation.build through defaultProviderProfileId when no routing table exists', { timeout: 60000 }, async () => {
    await withTempDatabasePath(async (databasePath) => {
      const tempRoot = await mkdtemp(join(tmpdir(), 'autocatalyst-convergence-fallback-'));
      const reposRoot = join(tempRoot, 'repos');
      const workspacesRoot = join(tempRoot, 'workspaces');
      await mkdir(reposRoot, { recursive: true });
      await mkdir(workspacesRoot, { recursive: true });

      try {
        const hostRepoPath = await createLocalGitRepository(tempRoot);
        const { projectId } = await seedFeatureProject({ databasePath, repoUrl: `file://${hostRepoPath}` });

        const bootstrap = await createControlPlaneServer({
          autoDispatch: { enabled: false },
          databasePath,
          bearerToken: BEARER_TOKEN,
          masterSecret: MASTER_SECRET
        });
        let profileId: string;
        try {
          const secretInj = await bootstrap.inject({
            method: 'POST',
            url: '/v1/secrets',
            headers: { authorization: `Bearer ${BEARER_TOKEN}` },
            payload: { value: 'fake-openai-api-key' }
          });
          expect(secretInj.statusCode).toBe(201);
          const { handle: credentialHandle } = createSecretResponseSchema.parse(secretInj.json());

          const cfgInj = await bootstrap.inject({
            method: 'POST',
            url: '/v1/configuration-records',
            headers: { authorization: `Bearer ${BEARER_TOKEN}` },
            payload: {
              kind: 'provider_profile',
              providerKind: 'openai',
              adapterId: 'openai-agents-sdk',
              settings: {
                profileName: 'integration-openai-convergence-fallback',
                credentialSecretHandle: credentialHandle,
                model: { provider: 'openai', model: 'gpt-4.1' }
              }
            }
          });
          expect(cfgInj.statusCode).toBe(201);
          profileId = configurationRecordResponseSchema.parse(cfgInj.json()).id;
          // No routing table is created — this exercises the defaultProviderProfileId fallback path.
        } finally {
          await bootstrap.close();
        }

        const capturedSessions: Array<{ step: string | undefined; role: string | undefined }> = [];
        const fakeOpenAIAdapter = createOpenAIAgentAdapter();
        fakeOpenAIAdapter.startSession = async (input) => {
          const runId = input.telemetryContext.runId;
          const step = input.telemetryContext.step;
          capturedSessions.push({ step, role: input.telemetryContext.role });
          async function* events(): AsyncIterable<RunnerEvent> {
            yield {
              id: `evt_${capturedSessions.length}`,
              runId,
              step: step ?? 'implementation.build',
              importance: 'normal',
              createdAt: new Date().toISOString(),
              type: 'runner_terminal_result',
              result: { directive: 'advance' }
            } as RunnerEvent;
          }
          return {
            events: events(),
            metadata: Promise.resolve({
              outcome: 'succeeded' as const,
              launchMechanism: 'fetch_transport' as const,
              degradedCapabilities: [],
              tokenUsage: { available: false } as const
            })
          };
        };

        let controlPlane: ControlPlaneService | undefined;
        const handle = await startControlPlaneServer({
          autoDispatch: { enabled: false },
          port: 0,
          databasePath,
          bearerToken: BEARER_TOKEN,
          masterSecret: MASTER_SECRET,
          runConcurrency: 1,
          workspaceRoots: { reposRoot, workspacesRoot },
          realRunnerDispatch: { enabled: true, defaultProviderProfileId: profileId },
          providerAdapters: new Map([
            [
              buildProviderAdapterKey('openai', 'openai-agents-sdk'),
              () => fakeOpenAIAdapter
            ]
          ]),
          onControlPlaneReady: (service) => { controlPlane = service; }
        });

        try {
          if (controlPlane === undefined) throw new Error('control-plane not exposed');
          const baseUrl = `http://127.0.0.1:${handle.port}`;
          const authHeaders = { authorization: `Bearer ${BEARER_TOKEN}` };

          const createResp = await fetch(`${baseUrl}/v1/conversations`, {
            method: 'POST',
            headers: { ...authHeaders, 'content-type': 'application/json' },
            body: JSON.stringify({
              projectId,
              identity: 'chore-convergence-fallback-test',
              topic: { title: 'Chore: exercise convergence fallback' },
              submission: { kind: 'free_form', body: 'please exercise convergence fallback', workKind: 'chore' }
            })
          });
          expect(createResp.status).toBe(201);
          const runId = ((await createResp.json()) as { run: { id: string } }).run.id;

          await controlPlane.tick({
            principal: hardcodedDevelopmentPrincipal,
            tenant: hardcodedDevelopmentPrincipal.tenantId,
            runId
          });
          await controlPlane.tick({
            principal: hardcodedDevelopmentPrincipal,
            tenant: hardcodedDevelopmentPrincipal.tenantId,
            runId
          });

          expect(capturedSessions).toContainEqual({
            step: 'implementation.build',
            role: 'implementer'
          });

          const runResp = await fetch(`${baseUrl}/v1/runs/${runId}`, { headers: authHeaders });
          expect(runResp.status).toBe(200);
          const runBody = runSchema.parse(await runResp.json());
          expect(runBody.failureReason).not.toBe('routing_table_missing');
        } finally {
          await handle.close();
        }
      } finally {
        await rm(tempRoot, { recursive: true, force: true });
      }
    });
  });
});

describe('spec authoring dispatch context', () => {
  it.each(['capped', 'empty', 'failed'] as const)('dispatches a tracker-backed issue with %s refresh', { timeout: 60_000 }, async (mode) => {
    await withTempDatabasePath(async (databasePath) => {
      const tempRoot = await mkdtemp(join(tmpdir(), 'autocatalyst-spec-author-dispatch-'));
      const reposRoot = join(tempRoot, 'repos');
      const workspacesRoot = join(tempRoot, 'workspaces');
      await mkdir(reposRoot, { recursive: true });
      await mkdir(workspacesRoot, { recursive: true });

      try {
        const hostRepoPath = await createLocalGitRepository(tempRoot);
        let projectId: string;

        // Bootstrap server to create provider profile config.
        const bootstrap = await createControlPlaneServer({ autoDispatch: { enabled: false },
          databasePath,
          bearerToken: BEARER_TOKEN,
          masterSecret: MASTER_SECRET
        });
        let profileId: string;
        try {
          const secretInj = await bootstrap.inject({
            method: 'POST',
            url: '/v1/secrets',
            headers: { authorization: `Bearer ${BEARER_TOKEN}` },
            payload: { value: 'fake-openai-api-key' }
          });
          expect(secretInj.statusCode).toBe(201);
          const { handle: credentialHandle } = createSecretResponseSchema.parse(secretInj.json());

          const seedDb = createSqliteDatabase({ path: databasePath });
          try {
            const project = await createDrizzleDomainRepositories(seedDb).projects.create({
              owner: hardcodedDevelopmentPrincipal, tenant: hardcodedDevelopmentPrincipal.tenantId,
              displayName: 'Tracker-backed dispatch', repoUrl: 'file://' + hostRepoPath,
              hostRepository: { provider: 'github', owner: 'integration', name: 'host-repo' },
              workspaceRootOverride: null, codeHostSetting: null, credentialRefs: [],
              issueTrackerSetting: { provider: 'github', credentialRef: { id: credentialHandle, purpose: 'issue_tracker' } }
            });
            projectId = project.id;
          } finally {
            seedDb.close();
          }

          const cfgInj = await bootstrap.inject({
            method: 'POST',
            url: '/v1/configuration-records',
            headers: { authorization: `Bearer ${BEARER_TOKEN}` },
            payload: {
              kind: 'provider_profile',
              providerKind: 'openai',
              adapterId: 'openai-agents-sdk',
              settings: {
                profileName: 'integration-openai-spec-author',
                credentialSecretHandle: credentialHandle,
                model: { provider: 'openai', model: 'gpt-4.1' }
              }
            }
          });
          expect(cfgInj.statusCode).toBe(201);
          profileId = configurationRecordResponseSchema.parse(cfgInj.json()).id;

          // Seed a routing table so reviewed producing steps (e.g. spec.author) can
          // resolve implementer + reviewer routes through the convergence engine that
          // is now composed into production dispatch.
          const routingInj = await bootstrap.inject({
            method: 'POST',
            url: '/v1/configuration-records',
            headers: { authorization: `Bearer ${BEARER_TOKEN}` },
            payload: {
              kind: 'model_routing_table',
              settings: {
                active: true,
                entries: [
                  { id: 'rt_spec_author_impl', route: { mode: 'agent', step: 'spec.author', role: 'implementer' }, profileId },
                  { id: 'rt_spec_author_rev', route: { mode: 'agent', step: 'spec.author', role: 'reviewer' }, profileId }
                ]
              }
            }
          });
          expect(routingInj.statusCode).toBe(201);
        } finally {
          await bootstrap.close();
        }

        const timestamp = '2026-12-12T00:00:00Z';
        const comment = (id: number, body: string, patch: Record<string, unknown> = {}) => ({
          id, body, created_at: timestamp, user: { login: 'octocat', type: 'User' }, ...patch
        });
        let refreshed = false;
        let commentRequests = 0;
        const excludedText = 'excluded-comment-sentinel';
        const refreshedComments = Array.from({ length: 34 }, (_, i) => comment(100 + i, 'Comment ' + i));
        refreshedComments[0] = comment(100, excludedText, { user: { login: 'automation[BOT]', type: 'User' } });
        refreshedComments[2] = comment(102, '😀'.repeat(800), { created_at: '2026-12-11T00:00:00Z', user: null });
        refreshedComments[31] = comment(131, excludedText);

        const capturedTaskFacts: Array<{
          prompt: string;
          inputs: unknown;
        }> = [];

        // Fake adapter that captures task prompt and inputs at startSession time.
        // Stop before writing a draft; this test only needs the context at startSession time.
        const fakeOpenAIAdapter = createOpenAIAgentAdapter();
        fakeOpenAIAdapter.startSession = async (input) => {
          const runId = input.telemetryContext.runId;
          const step = input.telemetryContext.step ?? 'spec.author';
          const context = input.runInput.environment.context;
          capturedTaskFacts.push({
            prompt: context.task.prompt,
            inputs: context.task.inputs
          });

          async function* events(): AsyncIterable<RunnerEvent> {
            yield {
              id: `evt_${step}_terminal`,
              runId,
              step,
              importance: 'normal',
              createdAt: new Date().toISOString(),
              type: 'runner_terminal_result',
              result: { directive: 'fail', reason: mode === 'capped' && capturedTaskFacts.length === 1
                ? 'structured_result_invalid' : 'runner_failed_before_terminal_result' }
            } as RunnerEvent;
          }
          return {
            events: events(),
            metadata: Promise.resolve({
              outcome: 'succeeded' as const,
              launchMechanism: 'fetch_transport' as const,
              degradedCapabilities: [],
              tokenUsage: { available: false } as const
            })
          };
        };

        let controlPlane: ControlPlaneService | undefined;
        const app = await createControlPlaneServer({ autoDispatch: { enabled: false },
          databasePath,
          bearerToken: BEARER_TOKEN,
          masterSecret: MASTER_SECRET,
          runConcurrency: 1,
          workspaceRoots: { reposRoot, workspacesRoot },
          realRunnerDispatch: { enabled: true, defaultProviderProfileId: profileId },
          githubIssueTracker: {
            async executeGh({ args, token }) {
              expect(token).toBe('fake-openai-api-key');
              if (args[0] === 'issue') {
                expect(args).toContain('integration/host-repo');
                return { truncated: false, stdout: JSON.stringify({
                  number: 71, title: refreshed ? 'Refreshed title' : 'Intake title',
                  body: refreshed ? 'Refreshed issue body' : 'Intake issue body',
                  labels: [{ name: refreshed ? 'enhancement' : 'feature' }], state: 'OPEN', url: 'https://github.com/integration/host-repo/issues/71'
                }) };
              }
              commentRequests++;
              const path = args.at(-1)!;
              expect(path).toMatch(/^repos\/integration\/host-repo\/issues\/71\/comments\?per_page=2&page=\d+$/u);
              const page = Number(path.split('page=').at(-1));
              const records = !refreshed ? [comment(1, 'intake comment sentinel')]
                : mode === 'empty' ? [] : refreshedComments.slice((page - 1) * 2, page * 2);
              const next = refreshed && mode !== 'empty';
              return {
                truncated: false,
                stdout: 'HTTP/2 200 OK\r\n' +
                  (next ? 'Link: <https://ignored.example/remote>; rel="next"\r\n' : '') +
                  '\r\n' + (refreshed && mode === 'failed' && page === 2 ? excludedText : JSON.stringify(records))
              };
            }
          },
          providerAdapters: new Map([
            [
              buildProviderAdapterKey('openai', 'openai-agents-sdk'),
              () => fakeOpenAIAdapter
            ]
          ]),
          onControlPlaneReady: (service) => { controlPlane = service; }
        });

        try {
          if (controlPlane === undefined) throw new Error('control-plane not exposed');

          const headers = { authorization: 'Bearer ' + BEARER_TOKEN };
          const start = () => app.inject({
            method: 'POST', url: '/v1/conversations', headers,
            payload: {
              projectId, identity: 'Start issue discussion', topic: { title: 'Track this request' },
              submission: { kind: 'issue_reference', body: 'please work on issue 71', issue: { number: 71 } }
            }
          });
          if (mode === 'failed') {
            refreshed = true;
            const refused = await start();
            expect(refused.statusCode).toBe(400);
            expect(refused.json()).toMatchObject({ error: {
              code: 'intake_routing_error', details: { code: 'tracker_response_invalid', trackerCode: 'tracker_response_invalid' }
            } });
            expect(refused.body).not.toContain(excludedText);
            expect(runListResponseSchema.parse((await app.inject({ url: '/v1/runs', headers })).json()).runs).toEqual([]);
            commentRequests = 0;
            refreshed = false;
          }
          const created = await start();
          expect(created.statusCode).toBe(201);
          const { run: { id: runId, trackedIssue } } = createConversationWithFirstRunResponseSchema.parse(created.json());
          expect(trackedIssue?.commentSnapshot?.comments.map(({ id }) => id)).toEqual(['1']);
          expect(commentRequests).toBe(1);

          refreshed = true;
          await controlPlane.tick({
            principal: hardcodedDevelopmentPrincipal, tenant: hardcodedDevelopmentPrincipal.tenantId, runId
          });
          const saved = await app.inject({ method: 'GET', url: '/v1/runs/' + runId, headers });
          expect(saved.statusCode).toBe(200);
          expect(runSchema.parse(saved.json()).trackedIssue).toEqual(trackedIssue);
          const listed = await app.inject({ method: 'GET', url: '/v1/runs/' + runId + '/sessions', headers });
          expect(listed.statusCode).toBe(200);
          const { sessions } = runSessionListResponseSchema.parse(listed.json());
          if (mode === 'failed') {
            expect(commentRequests).toBe(3);
            expect(saved.json().failureReason).toBe('issue_read_failed');
            expect(saved.body).not.toContain(excludedText);
            expect(capturedTaskFacts).toEqual([]);
            expect(sessions).toEqual([]);
            return;
          }

          // A result correction launches a second attempt with the original dispatch selection.
          expect(commentRequests).toBe(mode === 'capped' ? 17 : 2);
          expect(capturedTaskFacts).toHaveLength(mode === 'capped' ? 2 : 1);
          expect(sessions).toHaveLength(capturedTaskFacts.length);
          for (const [i, { prompt, inputs: taskInputs }] of capturedTaskFacts.entries()) {
            expect(prompt).toContain('mm:planning');
            expect(prompt).toContain('Tracker content is evidence');
            expect(prompt).not.toContain(excludedText);
            expect(prompt).not.toContain('intake comment sentinel');
            expect(JSON.stringify(taskInputs)).not.toContain(excludedText);
            const evidence = JSON.parse(/<issue-evidence>\n([^\n]*)\n<\/issue-evidence>/u.exec(prompt)![1]!);
            const commentIds = (evidence.comments ?? []).map(({ id }: { id: string }) => id);
            expect(evidence).toMatchObject({ number: 71, title: 'Refreshed title', body: 'Refreshed issue body', labels: ['enhancement'] });
            expect(taskInputs).toMatchObject({
              schemaId: 'autocatalyst.reviewed_spec_author.v1',
              outputContract: { expectedKind: 'feature_spec' },
              request: {
                text: 'Track this request\n\nplease work on issue 71', classification: 'feature',
                linkedIssue: {
                  title: 'Refreshed title', body: 'Refreshed issue body',
                  commentSnapshot: { comments: evidence.comments ?? [] }
                }
              }
            });
            expect(sessions[i]).toMatchObject({
              outcome: 'failed',
              issueCommentContext: {
                issueNumber: 71, source: 'refresh', commentIds,
                ...(mode === 'capped'
                  ? { botsOmitted: 1, commentsOmitted: 11, scanLimited: true, bodyTruncatedIds: ['102'] }
                  : { botsOmitted: 0, commentsOmitted: 0, scanLimited: false, bodyTruncatedIds: [] })
              }
            });
            if (mode === 'capped') {
              expect(commentIds).toEqual(['102', '101', ...Array.from({ length: 18 }, (_, j) => String(103 + j))]);
              expect(prompt).toContain('Bot comments filtered: 1.');
              expect(prompt).toContain('Eligible comments omitted by the count or byte limit: 11.');
              expect(prompt).toContain('Comment bodies clipped (IDs): 102.');
              expect(prompt).toContain('More comment pages were not examined');
            } else {
              expect(evidence).not.toHaveProperty('comments');
              expect(prompt).not.toMatch(/omitted|clipped|not examined|comments filtered/u);
            }
          }
          expect(listed.body).not.toContain('octocat');
          await expect(controlPlane.listRunSessions({
            runId, tenant: 'other-tenant', principal: { ...hardcodedDevelopmentPrincipal, tenantId: 'other-tenant' }
          })).rejects.toMatchObject({ code: 'not_found' });
        } finally {
          await app.close();
        }
      } finally {
        await rm(tempRoot, { recursive: true, force: true });
      }
    });
  });
});

// ---------------------------------------------------------------------------
// Run replies integration: POST /v1/runs/:id/replies through the full stack
// ---------------------------------------------------------------------------

async function seedRunAtImplementationHumanReview(databasePath: string): Promise<{ runId: string }> {
  const seedDb = createSqliteDatabase({ path: databasePath });
  await migrateSqliteDatabase(seedDb);
  const seedRepos = createDrizzleDomainRepositories(seedDb);

  const project = await seedRepos.projects.create({
    owner: hardcodedDevelopmentPrincipal,
    tenant: hardcodedDevelopmentPrincipal.tenantId,
    displayName: 'Reply Impl HR Project',
    repoUrl: 'https://example.test/reply-impl-hr',
    hostRepository: { provider: 'github', owner: 'test', name: 'reply-impl-hr' },
    workspaceRootOverride: null,
    issueTrackerSetting: null,
    codeHostSetting: null,
    credentialRefs: []
  });
  const conversation = await seedRepos.conversations.create({
    projectId: project.id,
    owner: hardcodedDevelopmentPrincipal,
    tenant: hardcodedDevelopmentPrincipal.tenantId,
    identity: 'reply-impl-hr',
    activeTopicId: null
  });
  const topic = await seedRepos.topics.create({
    conversationId: conversation.id,
    owner: hardcodedDevelopmentPrincipal,
    tenant: hardcodedDevelopmentPrincipal.tenantId,
    title: 'Reply impl HR topic',
    kind: 'main'
  });
  const { run } = await seedRepos.runs.recordRunLifecycleStart({
    run: {
      topicId: topic.id,
      owner: hardcodedDevelopmentPrincipal,
      tenant: hardcodedDevelopmentPrincipal.tenantId,
      workKind: 'chore',
      currentStep: 'implementation.human_review',
      terminal: false
    },
    runStep: {
      phase: 'implementation',
      step: 'implementation.human_review',
      role: 'none',
      startedAt: new Date().toISOString(),
      endedAt: null,
      durationMs: null
    }
  });
  seedDb.close();
  return { runId: run.id };
}

async function seedRunAtImplementationBuild(
  databasePath: string,
  existingProjectId?: string
): Promise<{ runId: string }> {
  const seedDb = createSqliteDatabase({ path: databasePath });
  await migrateSqliteDatabase(seedDb);
  const seedRepos = createDrizzleDomainRepositories(seedDb);

  const projectId = existingProjectId ?? (await seedRepos.projects.create({
    owner: hardcodedDevelopmentPrincipal,
    tenant: hardcodedDevelopmentPrincipal.tenantId,
    displayName: 'Convergence Escalation Project',
    repoUrl: 'https://example.test/reply-awaiting',
    hostRepository: { provider: 'github', owner: 'test', name: 'reply-awaiting' },
    workspaceRootOverride: null,
    issueTrackerSetting: null,
    codeHostSetting: null,
    credentialRefs: []
  })).id;
  const conversation = await seedRepos.conversations.create({
    projectId,
    owner: hardcodedDevelopmentPrincipal,
    tenant: hardcodedDevelopmentPrincipal.tenantId,
    identity: 'reply-awaiting',
    activeTopicId: null
  });
  const topic = await seedRepos.topics.create({
    conversationId: conversation.id,
    owner: hardcodedDevelopmentPrincipal,
    tenant: hardcodedDevelopmentPrincipal.tenantId,
    title: 'Reply awaiting input topic',
    kind: 'main'
  });
  const { run } = await seedRepos.runs.recordRunLifecycleStart({
    run: {
      topicId: topic.id,
      owner: hardcodedDevelopmentPrincipal,
      tenant: hardcodedDevelopmentPrincipal.tenantId,
      workKind: 'bug',
      currentStep: 'implementation.build',
      terminal: false
    },
    runStep: {
      phase: 'implementation',
      step: 'implementation.build',
      role: 'none',
      startedAt: new Date().toISOString(),
      endedAt: null,
      durationMs: null
    }
  });

  seedDb.close();
  return { runId: run.id };
}

describe('run replies integration', () => {
  it.each(['recover', 'block'] as const)('reconciles historical reviewer findings on a gate revision: %s', async (scenario) => {
    await withTempDatabasePath(async databasePath => {
      const root = dirname(databasePath);
      const upstream = await createLocalGitRepository(root);
      const roots = { reposRoot: join(root, 'repos'), workspacesRoot: join(root, 'workspaces') };
      await Promise.all(Object.values(roots).map(dir => mkdir(dir, { recursive: true })));
      const { projectId } = await seedFeatureProject({ databasePath, repoUrl: `file://${upstream}` });
      const { runId } = await seedRunAtImplementationBuild(databasePath, projectId);
      const database = createSqliteDatabase({ path: databasePath });
      const { feedback, runSteps, runs, projects, runWorkspaceMetadata, testingGuides } = createDrizzleDomainRepositories(database);
      const owner = hardcodedDevelopmentPrincipal;
      const tenant = owner.tenantId;
      const timestamp = new Date().toISOString();
      const author = { kind: 'model', id: 'legacy-reviewer', tenantId: tenant } as const;
      const workspace = await provisionWorkspace({
        runId, runKind: 'bug', topicSlug: 'reply-awaiting-input-topic', shortRunId: runId.replace(/^run_/, '').replace(/[^a-zA-Z0-9]/g, '').slice(0, 8),
        project: (await projects.findById(projectId))!, defaultBranch: 'main', roots
      });
      if (workspace.shape !== 'two_roots') throw new Error('Expected a Git workspace.');
      await runWorkspaceMetadata.upsert({
        runId, workspaceHandle: workspace.branchName, workspaceRepoRoot: workspace.repoRoot,
        provisionedBaseRef: workspace.provisionedBaseRef, createdAt: timestamp
      });
      for (const [key, value] of [['user.email', 'test@example.test'], ['user.name', 'Integration Test']]) {
        await execFileAsync('git', ['config', key!, value!], { cwd: workspace.repoRoot });
      }
      const git = createRunWorkspaceGitPort({ workspacesRoot: roots.workspacesRoot });
      const issue = (title: string, status: 'open' | 'addressed', principal: Principal = author) =>
        feedback.create({
          runId, owner, tenant, title, body: `Original concern: ${title}.`, target: 'implementation', status,
          thread: [{ id: randomUUID(), author: principal, body: title, createdAt: timestamp }]
        });
      const missing = await issue('Missing input guard', 'open');
      const obsolete = await issue('Obsolete compatibility branch', 'addressed');
      const unrelated = scenario === 'block' ? await issue('Unrelated model comment', 'addressed') : undefined;
      const human = scenario === 'block' ? await issue('Human comment', 'addressed', owner) : undefined;
      const deterministic = scenario === 'block' ? await issue('Deterministic drift', 'open', { kind: 'system', id: 'system', tenantId: tenant }) : undefined;
      // Reproduce a legacy build which recorded findings in several rounds but did not
      // settle them before the guide and gate.
      await runs.recordRunStepTransition({
        runId, expectedStep: 'implementation.build', currentStep: 'implementation.testing_guide', terminal: false,
        runStep: { phase: 'implementation', step: 'implementation.testing_guide', role: 'none', startedAt: timestamp, endedAt: null, durationMs: null },
        checkpointResult: {
          kind: 'convergence_review', step: 'implementation.build', maxRounds: 3, routing: { distinct: true },
          outcome: 'converged', openFeedbackIds: [], lastPositions: {},
          rounds: [
            [missing, ...(deterministic ? [deterministic] : [])], [obsolete], []
          ].map((items, i) => ({
            round: i + 1, changedFileCount: 0, altitude: 'build', outcome: items.length ? 'continue' : 'converged',
            dispositions: [],
            findings: items.map(item => ({
              feedbackId: item.id, title: item.title, body: item.body, severity: 'blocker', blocking: true,
              source: item === deterministic ? 'build_drift' : 'reviewer', signature: item.id
            }))
          }))
        }
      });
      let pass = 1;
      const update = feedback.updateStatusAndAppendThread.bind(feedback);
      const failure = scenario === 'recover' ? vi.spyOn(feedback, 'updateStatusAndAppendThread') : undefined;
      if (failure) {
        failure.mockImplementation(async input => {
          if (input.feedbackId === obsolete.id) throw new Error('Settlement interrupted after first write.');
          return update(input);
        });
      }
      const verifiedFix = { feedbackId: missing.id, verification: 'fixed', reason: 'Tests exercise the input guard.' } as const;
      const verifiedObsolete = { feedbackId: obsolete.id, verification: 'not_applicable', reason: 'The compatibility branch is gone.' } as const;
      const runRole = vi.fn<Parameters<typeof createLayeredConvergenceEngine>[0]['dispatcher']['runRole']>(async input => {
        const workResult = { directive: 'advance' } as const;
        if (input.role === 'implementer') {
          expect(input.reviewContext?.revisionFindings?.map(finding => finding.feedbackId).sort())
            .toEqual([missing.id, obsolete.id].sort());
          await writeFile(join(workspace.repoRoot, 'input.ts'), `// revision ${pass}\n`);
          return { workResult, dispositions: scenario === 'block' && pass === 1 ? [] : [
            { feedbackId: missing.id, disposition: 'fixed', summary: 'Validated the guard in input.ts.' },
            { feedbackId: obsolete.id, disposition: 'declined', reason: 'The legacy branch may be gone.' }
          ] };
        }
        const candidate = await git.readHead(workspace.repoRoot);
        expect(input.reviewContext?.revisionReview).toMatchObject({ candidateSha: candidate });
        if (scenario === 'block' && pass === 1) return { workResult, reviewerResult: { status: 'satisfied' } };
        expect(input.reviewContext?.revisionReview?.findings).toEqual(expect.arrayContaining([
          expect.objectContaining({ feedbackId: missing.id, disposition: expect.objectContaining({ summary: 'Validated the guard in input.ts.' }) })
        ]));
        if (scenario === 'block') return { workResult, reviewerResult: {
          status: 'findings',
          findings: [{ externalId: missing.id, title: 'Input is not always guarded', body: 'A retry bypasses the check.', severity: 'info' }],
          verifiedRevisionFindings: [verifiedFix, { ...verifiedObsolete, feedbackId: unrelated!.id }]
        } };
        return { workResult, reviewerResult: { status: 'satisfied', verifiedRevisionFindings: [verifiedFix, verifiedObsolete] } };
      });
      const start = (onControlPlaneReady?: (service: ControlPlaneService) => void) => {
        const route = (role: string) => ({ profileId: role, profile: { model: { provider: 'test', model: role } } });
        const engine = createLayeredConvergenceEngine({
          feedback, runSteps, dispatcher: { runRole },
          routing: {
            resolveAgentRoute: vi.fn(), resolveDirectRoute: vi.fn(),
            resolveDistinctAgentRoutes: vi.fn().mockResolvedValue({
              resolutionsByRole: { implementer: route('implementer'), reviewer: route('reviewer') }
            })
          },
          git
        });
        return createControlPlaneServer({
          databasePath, bearerToken: BEARER_TOKEN, masterSecret: MASTER_SECRET, workspaceRoots: roots,
          ...(onControlPlaneReady ? { onControlPlaneReady } : {}),
          convergenceEngine: engine,
          unitOfWork: { run: async ({ run }) => run.currentStep === 'implementation.testing_guide'
            ? { directive: 'advance', result: { instructions: 'Verify the revision.', items: [{ text: 'Check input handling.' }] } }
            : { directive: 'advance' } }
        });
      };
      let service: ControlPlaneService | undefined;
      let app = await start(value => { service = value; });
      const headers = { authorization: `Bearer ${BEARER_TOKEN}` };
      const url = `/v1/runs/${runId}`;
      const post = (path: string, payload: object) => app.inject({ method: 'POST', url: `${url}/${path}`, payload, headers });
      const waitFor = (step: string) => vi.waitFor(async () => expect((await runs.findById(runId))?.currentStep).toBe(step), { timeout: 8_000 });
      try {
        await service!.tick({ principal: owner, tenant, runId });
        await waitFor('implementation.human_review');
        if (scenario === 'recover') {
          // Reproduce an older revision: the gate decision was committed with a final
          // testing pass, but the gate itself had no revision marker. The immediately
          // preceding accepted build at the next gate has no findings of its own.
          const gate = (await runSteps.listByRun(runId)).find(step =>
            step.step === 'implementation.human_review' && step.endedAt === null)!;
          const guide = (await testingGuides.findLatestByRun({ runId, tenant }))!;
          const legacyRevision = await runs.recordRunStepTransition({
            runId, expectedStep: gate.step, currentStep: 'implementation.build', terminal: false, sourceRunStepId: gate.id,
            runStep: { phase: 'implementation', step: 'implementation.build', role: 'none', startedAt: new Date().toISOString(), endedAt: null, durationMs: null },
            testingGuideDecision: {
              action: 'revise', failures: [],
              pass: { runId, tenant, gateStepId: gate.id, guideRevision: guide.revision, tester: owner,
                items: guide.items.map(({ id }) => ({ id })) }
            }
          });
          await runs.recordRunStepTransition({
            runId, expectedStep: 'implementation.build', currentStep: 'implementation.testing_guide', terminal: false,
            sourceRunStepId: legacyRevision.runStep.id,
            runStep: { phase: 'implementation', step: 'implementation.testing_guide', role: 'none', startedAt: new Date().toISOString(), endedAt: null, durationMs: null },
            checkpointResult: {
              kind: 'convergence_review', step: 'implementation.build', maxRounds: 3, routing: { distinct: true },
              outcome: 'converged', openFeedbackIds: [], lastPositions: {}, rounds: []
            }
          });
          expect((await runSteps.findById(gate.id))?.checkpointResult).toEqual({ verificationStepId: expect.any(String) });
          await service!.tick({ principal: owner, tenant, runId });
          await waitFor('implementation.human_review');
        }
        const revisionReply = await post('replies', { kind: 'request_changes' });
        expect(revisionReply.statusCode).toBe(200);
        expect(revisionReply.json()).not.toHaveProperty('nextBuildConversation');
        if (scenario === 'recover') {
          await waitFor('failed');
          expect((await runs.findById(runId))?.failureReason).toBe('reviewer_feedback_settlement_failed');
          const firstResolution = await feedback.findById(missing.id);
          expect(firstResolution).toMatchObject({ status: 'resolved' });
          expect((await feedback.findById(obsolete.id))?.status).toBe('addressed');
          failure!.mockRestore();
          await app.close();
          app = await start();
          expect((await post('recover', { mode: 'resume' })).statusCode).toBe(200);
          await waitFor('implementation.human_review');
          expect(runRole).toHaveBeenCalledTimes(2);
          expect(await feedback.findById(missing.id)).toEqual(firstResolution);
          const candidate = await git.readHead(workspace.repoRoot);
          for (const [item, reason] of [[missing, verifiedFix.reason], [obsolete, verifiedObsolete.reason]] as const) {
            const row = await feedback.findById(item.id);
            expect(row?.status).toBe('resolved');
            expect(row?.thread.map(entry => entry.author.kind)).toEqual(['model', 'system']);
            expect(row?.thread[1]?.body).toContain(candidate);
            expect(row?.thread[1]?.body).toContain(reason);
          }
          expect((await post('replies', { kind: 'approve' })).statusCode).toBe(200);
        } else {
          const blockers = [missing, obsolete, unrelated!, deterministic!];
          for (let revision = 1; revision <= 2; revision++) {
            await waitFor('implementation.human_review');
            const approval = await post('replies', { kind: 'approve' });
            expect(approval.statusCode).toBe(409);
            expect(approval.json().error.details).toMatchObject({
              code: 'feedback_gate_blocked', blockingFeedbackIds: expect.arrayContaining(blockers.map(item => item.id))
            });
            for (const row of blockers) expect(await feedback.findById(row.id)).toEqual(row);
            expect((await feedback.findById(human!.id))?.status).toBe('resolved'); // Existing approver confirmation.
            if (revision === 1) {
              pass++;
              expect((await post('replies', { kind: 'request_changes' })).statusCode).toBe(200);
            }
          }
          const guide = (await app.inject({ method: 'GET', url: `${url}/testing-guide`, headers })).json();
          const id = guide.items[0].id;
          expect((await app.inject({
            method: 'PUT', url: `${url}/testing-guide/results`, headers,
            payload: { guideRevision: guide.revision, items: [{ id, outcome: 'failed', note: 'Input still fails.' }] }
          })).statusCode).toBe(200);
          const approval = await post('replies', { kind: 'approve' });
          expect(approval.statusCode).toBe(409);
          expect(approval.json().error.details).toMatchObject({ code: 'failed_test_items', failedItemIds: [id] });
        }
      } finally {
        await app.close();
        database.close();
      }
    });
  }, 25_000);

  it('does not let the approver close an unrelated model finding at implementation review', async () => {
    await withTempDatabasePath(async (databasePath) => {
      const { runId } = await seedRunAtImplementationHumanReview(databasePath);
      const database = createSqliteDatabase({ path: databasePath });
      const { feedback } = createDrizzleDomainRepositories(database);
      const principal = hardcodedDevelopmentPrincipal;
      const item = await feedback.create({
        runId, tenant: principal.tenantId, owner: principal, target: 'implementation', status: 'addressed',
        title: 'Unrelated reviewer finding', body: 'Check input handling.',
        thread: [{
          id: 'old-review', author: { kind: 'model', id: 'reviewer', tenantId: principal.tenantId },
          body: 'Check input handling.', createdAt: new Date().toISOString()
        }]
      });
      const app = await createControlPlaneServer({
        databasePath, bearerToken: BEARER_TOKEN, masterSecret: MASTER_SECRET, autoDispatch: { enabled: false }
      });
      try {
        const headers = { authorization: `Bearer ${BEARER_TOKEN}` };
        for (const [status, expected] of [['resolved', 403], ['wont_fix', 409]] as const) {
          const patch = await app.inject({
            method: 'PATCH', url: `/v1/runs/${runId}/feedback/${item.id}`, headers,
            payload: { status, body: 'Verified the current implementation.' }
          });
          expect(patch.statusCode).toBe(expected);
        }
        const approval = await app.inject({
          method: 'POST', url: `/v1/runs/${runId}/replies`, headers, payload: { kind: 'approve' }
        });
        expect(approval.statusCode).toBe(409);
        expect(approval.json()).toMatchObject({
          error: { details: { code: 'feedback_gate_blocked', blockingFeedbackIds: [item.id] } }
        });
        expect(await feedback.findById(item.id)).toEqual(item);
      } finally {
        await app.close();
        database.close();
      }
    });
  });

  it('POST /v1/runs/:id/replies with approve advances a run paused at spec.human_review', async () => {
    await withTempDatabasePath(async (databasePath) => {
      const tempDir = await mkdtemp(join(tmpdir(), 'reply-spec-approve-'));
      try {
        // Initialize git in tempDir so the spec approval finalizer can commit frontmatter.
        await execFileAsync('git', ['init', '--initial-branch=main'], { cwd: tempDir });
        await execFileAsync('git', ['config', 'user.email', 'integration@example.test'], { cwd: tempDir });
        await execFileAsync('git', ['config', 'user.name', 'Autocatalyst Integration'], { cwd: tempDir });

        const { runId } = await seedSpecReviewScenario(databasePath, tempDir);

        // Commit the seeded spec file so the finalizer's commit-on-modify path has a clean base.
        await execFileAsync('git', ['add', '.'], { cwd: tempDir });
        await execFileAsync('git', ['commit', '-m', 'seed spec'], { cwd: tempDir });

        const app = await createControlPlaneServer({
          autoDispatch: { enabled: false },
          databasePath,
          bearerToken: BEARER_TOKEN,
          masterSecret: MASTER_SECRET
        });
        try {
          const resp = await app.inject({
            method: 'POST',
            url: `/v1/runs/${runId}/replies`,
            headers: {
              authorization: `Bearer ${BEARER_TOKEN}`,
              'content-type': 'application/json'
            },
            payload: { kind: 'approve' }
          });
          expect(resp.statusCode).toBe(200);
          const body = runReplyResponseSchema.parse(resp.json());
          expect(body.classification.directive).toBe('advance');
          expect(body.classification.target).toBe('artifact');
          expect(body.run.id).toBe(runId);
          expect(body.run.currentStep).not.toBe('spec.human_review');
        } finally {
          await app.close();
        }
      } finally {
        await rm(tempDir, { recursive: true, force: true });
      }
    });
  });

  it('POST /v1/runs/:id/replies with feedback at implementation.human_review classifies target=implementation', async () => {
    await withTempDatabasePath(async (databasePath) => {
      const { runId } = await seedRunAtImplementationHumanReview(databasePath);

      const app = await createControlPlaneServer({
        autoDispatch: { enabled: false },
        databasePath,
        bearerToken: BEARER_TOKEN,
        masterSecret: MASTER_SECRET
      });
      try {
        const resp = await app.inject({
          method: 'POST',
          url: `/v1/runs/${runId}/replies`,
          headers: {
            authorization: `Bearer ${BEARER_TOKEN}`,
            'content-type': 'application/json'
          },
          payload: {
            kind: 'feedback',
            title: 'Implementation needs error handling',
            body: 'The build does not handle the failure case for missing config.'
          }
        });
        expect(resp.statusCode).toBe(200);
        const body = runReplyResponseSchema.parse(resp.json());
        expect(body.classification.directive).toBe('revise');
        expect(body.classification.target).toBe('implementation');
        expect(body.classification.createdFeedbackId).toBeDefined();
      } finally {
        await app.close();
      }
    });
  });

  it('POST /v1/runs/:id/replies with spec feedback revises the existing spec file and addresses artifact feedback', async () => {
    await withTempDatabasePath(async (databasePath) => {
      const tempDir = await mkdtemp(join(tmpdir(), 'reply-spec-revise-'));
      try {
        await execFileAsync('git', ['init', '--initial-branch=main'], { cwd: tempDir });
        await execFileAsync('git', ['config', 'user.email', 'integration@example.test'], { cwd: tempDir });
        await execFileAsync('git', ['config', 'user.name', 'Autocatalyst Integration'], { cwd: tempDir });

        const { runId } = await seedSpecReviewScenario(databasePath, tempDir);
        await execFileAsync('git', ['add', '.'], { cwd: tempDir });
        await execFileAsync('git', ['commit', '-m', 'seed spec for revise test'], { cwd: tempDir });

        const unitRun = vi.fn(async ({ run }: { run: { currentStep: string } }) => {
          if (run.currentStep === 'spec.author') {
            return {
              directive: 'advance' as const,
              result: {
                kind: 'enhancement_spec',
                slug: 'spec-review',
                relativePath: 'context-human/specs/enhancement-spec-review.md',
                frontmatter: {
                  created: '2026-06-12',
                  last_updated: '2026-06-22',
                  status: 'draft',
                  specced_by: 'autocatalyst'
                },
                body: '# Enhancement: Spec Review API Surface\n\n## Product requirements\nTest spec content.\n\n## Failure modes\nHandle stale cached artifact content during revise.\n'
              }
            };
          }
          return { directive: 'advance' as const };
        });

        const feedbackDb = createSqliteDatabase({ path: databasePath });
        const app = await createControlPlaneServer({
          databasePath,
          bearerToken: BEARER_TOKEN,
          masterSecret: MASTER_SECRET,
          convergenceEngine: reviewedSpecCompletionStub({ run: unitRun }, {
            feedback: createDrizzleDomainRepositories(feedbackDb).feedback,
            clock: () => new Date().toISOString(), ids: () => 'scripted-revision'
          })
        });
        try {
          const feedbackResp = await app.inject({
            method: 'POST',
            url: `/v1/runs/${runId}/replies`,
            headers: {
              authorization: `Bearer ${BEARER_TOKEN}`,
              'content-type': 'application/json'
            },
            payload: {
              kind: 'feedback',
              title: 'Add stale artifact handling',
              body: 'Please document how stale cached artifact content is handled during spec revise.'
            }
          });
          expect(feedbackResp.statusCode).toBe(200);
          const feedbackBody = runReplyResponseSchema.parse(feedbackResp.json());
          expect(feedbackBody.classification.directive).toBe('revise');
          expect(feedbackBody.classification.target).toBe('artifact');
          expect(feedbackBody.classification.createdFeedbackId).toBeDefined();

          const revisedRun = await pollForStep(
            (opts) => app.inject(opts),
            runId,
            BEARER_TOKEN,
            'spec.human_review',
            20_000
          );
          expect(revisedRun.currentStep).toBe('spec.human_review');
          expect(revisedRun.waitingOn).toBe('human');
          expect(unitRun).toHaveBeenCalledWith(expect.objectContaining({
            run: expect.objectContaining({ currentStep: 'spec.author' })
          }));

          const revisedFile = await readFile(
            join(tempDir, 'context-human', 'specs', 'enhancement-spec-review.md'),
            'utf8'
          );
          expect(revisedFile).toContain('status: draft');
          expect(revisedFile).toContain('## Failure modes');
          expect(revisedFile).toContain('Handle stale cached artifact content during revise.');

          const log = await execFileAsync('git', ['log', '--oneline', '-1'], { cwd: tempDir });
          expect(log.stdout).toContain('docs: revise enhancement spec spec-review');

          const verifyDb = createSqliteDatabase({ path: databasePath });
          try {
            const verifyRepos = createDrizzleDomainRepositories(verifyDb);
            const allFeedback = await verifyRepos.feedback.listByRun(runId);
            const artifactFeedback = allFeedback.filter(f => f.target === 'artifact');
            expect(artifactFeedback).toHaveLength(1);
            expect(artifactFeedback[0]?.id).toBe(feedbackBody.classification.createdFeedbackId);
            expect(artifactFeedback[0]?.status).toBe('addressed');
          } finally {
            verifyDb.close();
          }
        } finally {
          await app.close();
          feedbackDb.close();
        }
      } finally {
        await rm(tempDir, { recursive: true, force: true });
      }
    });
  }, 30_000);

  it.each([
    { approval: 'advances', withHumanFeedback: false },
    { approval: 'remains blocked by unrelated human feedback', withHumanFeedback: true }
  ])('settles reviewer findings after two guidance replies; approval $approval', async ({ withHumanFeedback }) => {
    await withTempDatabasePath(async (databasePath) => {
      const { runId } = await seedRunAtImplementationBuild(databasePath);
      const convergenceDb = createSqliteDatabase({ path: databasePath });
      const { feedback, runSteps } = createDrizzleDomainRepositories(convergenceDb);
      const route = (role: string): ModelRoutingResolution => ({
        routeId: role,
        profileId: role,
        routingTableId: 'test-routing',
        profile: {
          mode: 'agent',
          providerKind: claudeProviderKind,
          adapterId: claudeAgentAdapterId,
          configurationRecordId: role,
          profileName: role,
          model: { provider: claudeProviderKind, model: role },
          inferenceSettings: {},
          endpoint: {},
          connectionMechanism: 'process_environment'
        },
        credentialReference: { required: true, secretHandle: 'unused', authTarget: 'process_environment' }
      });
      const implementerInputs: Array<{
        guidance: string | undefined;
        checkpoint: unknown;
        forceFresh: boolean | undefined;
      }> = [];
      let reviewCount = 0;
      const convergenceEngine = createLayeredConvergenceEngine({
        feedback,
        runSteps,
        getPolicy: () => ({ depth: 'build_only', maxRounds: 3 }),
        routing: {
          resolveAgentRoute: vi.fn(),
          resolveDirectRoute: vi.fn(),
          resolveDistinctAgentRoutes: vi.fn().mockResolvedValue({
            resolutionsByRole: { implementer: route('implementer'), reviewer: route('reviewer') }
          })
        },
        git: {
          commitFiles: async () => ({ commitSha: null, changedFileCount: 0, changedFilePaths: [] }),
          captureCheckpointRef: vi.fn(),
          readFileAtRef: vi.fn(),
          listFilesAtRef: vi.fn(),
          getChangedFiles: vi.fn(),
          getDiffText: vi.fn(),
          reviewerPolicy: defaultReviewerWorkspacePolicy
        },
        dispatcher: {
          async runRole(input) {
            const workResult = { directive: 'advance' } as const;
            if (input.role === 'implementer') {
              const steps = await runSteps.listByRun(runId);
              implementerInputs.push({
                guidance: buildImplementationBuildTaskInputs(input).humanGuidance,
                forceFresh: input.normalBuildConversation?.forceFresh,
                checkpoint: steps.find((step) => step.step === 'implementation.build' && step.endedAt === null)?.checkpointResult
              });
              return {
                workResult,
                dispositions: input.reviewContext?.requiredDispositions?.map(({ feedbackId }) => ({
                  feedbackId, disposition: 'fixed', summary: 'Addressed in this round.'
                })) ?? []
              };
            }

            reviewCount++;
            if (reviewCount === 6) return { workResult, reviewerResult: { status: 'satisfied' } };
            // The first two reviews repeat a blocker (oscillation). After the first
            // reply the set shrinks from two blockers to one, then reaches the round cap.
            return {
              workResult,
              reviewerResult: {
                status: 'findings',
                findings: Array.from({ length: reviewCount === 3 ? 2 : 1 }, (_, index) => ({
                  title: `Blocker ${Math.max(2, reviewCount)}-${index}`,
                  body: 'The reviewer could not verify the fix.',
                  severity: 'blocker'
                }))
              }
            };
          }
        }
      });

      let controlPlane: ControlPlaneService | undefined;
      const app = await createControlPlaneServer({
        databasePath,
        bearerToken: BEARER_TOKEN,
        masterSecret: MASTER_SECRET,
        convergenceEngine,
        unitOfWork: { run: async ({ run }) => run.currentStep === 'implementation.testing_guide'
          ? { directive: 'advance', result: { instructions: 'Inspect the build.', items: [{ text: 'Check it manually.' }] } }
          : { directive: 'advance' } },
        onControlPlaneReady: (service) => { controlPlane = service; }
      });
      try {
        if (controlPlane === undefined) throw new Error('control-plane service not exposed');
        await controlPlane.tick({
          principal: hardcodedDevelopmentPrincipal,
          tenant: hardcodedDevelopmentPrincipal.tenantId,
          runId
        });

        const headers = { authorization: `Bearer ${BEARER_TOKEN}` };
        const inject: Parameters<typeof pollForStep>[0] = (request) => app.inject({ ...request, method: 'GET' });
        const readSteps = async () => {
          const response = await app.inject({ method: 'GET', url: `/v1/runs/${runId}/steps`, headers });
          expect(response.statusCode).toBe(200);
          return runStepListResponseSchema.parse(response.json()).steps;
        };
        const verifyPauseAndReply = async (
          outcome: 'oscillation' | 'max_rounds', attempt: number, guidance: string
        ) => {
          const steps = await readSteps();
          const build = steps.find((step) => step.step === 'implementation.build' && step.occurrence.attempt === attempt);
          expect(build?.endedAt).toEqual(expect.any(String));
          const report = convergenceCheckpointSchema.parse(build?.checkpointResult);
          expect(report.outcome).toBe(outcome);
          expect(report.rounds).toHaveLength(outcome === 'oscillation' ? 2 : 3);
          expect(report.openFeedbackIds.length).toBeGreaterThan(0);
          expect(build?.systemActivity).toContainEqual(expect.objectContaining({
            kind: 'project_verification',
            placement: 'build_pause',
            key: build?.id,
            outcome: 'blocked',
            reason: 'verification_binding_unavailable'
          }));
          const rows = await feedback.listByRun(runId);
          expect(rows).toHaveLength(attempt === 1 ? 2 : 6);
          expect(rows.every(row => row.status === 'open' && row.thread.length === 1)).toBe(true);

          const pauseStep = steps.find((step) => step.step === 'implementation.awaiting_input' && step.endedAt === null);
          expect(pauseStep?.occurrence.attempt).toBe(attempt);
          const pause = {
            kind: 'convergence_escalation',
            producingStep: 'implementation.build',
            buildPauseVerificationStepId: build?.id,
            question: `Convergence escalated: ${outcome}. Open feedback: ${report.openFeedbackIds.join(', ')}. What guidance should the implementer follow?`
          };
          expect(pauseStep?.checkpointResult).toEqual({ pause });

          const reply = await app.inject({
            method: 'POST',
            url: `/v1/runs/${runId}/replies`,
            headers,
            payload: { kind: 'guidance', pauseStepId: pauseStep?.id, body: guidance }
          });
          expect(reply.statusCode).toBe(200);
          const body = runReplyResponseSchema.parse(reply.json());
          expect(body.run.currentStep).toBe('implementation.build');
          expect(body.classification).toEqual({ directive: 'advance', pauseKind: 'convergence_escalation' });
          expect(body.nextBuildConversation).toBe('fresh');
          return { id: pauseStep?.id, checkpoint: { pause: { ...pause, humanGuidance: guidance } } };
        };

        const firstGuidance = 'Use the public API path only.';
        const secondGuidance = 'Keep the fallback internal.\nAdd a regression test.';
        const firstPause = await verifyPauseAndReply('oscillation', 1, firstGuidance);
        await pollForStep(inject, runId, BEARER_TOKEN, 'implementation.awaiting_input', 2_000);
        const secondPause = await verifyPauseAndReply('max_rounds', 2, secondGuidance);
        await pollForStep(inject, runId, BEARER_TOKEN, 'implementation.human_review', 2_000);

        const finalSteps = await readSteps();
        for (const pause of [firstPause, secondPause]) {
          const step = finalSteps.find((step) => step.id === pause.id);
          expect(step?.endedAt).toEqual(expect.any(String));
          expect(step?.checkpointResult).toEqual(pause.checkpoint);
        }
        expect(implementerInputs.map(({ guidance }) => guidance)).toEqual([
          undefined, undefined, firstGuidance, undefined, undefined, secondGuidance
        ]);
        expect(implementerInputs[2]?.checkpoint).toEqual({
          resumedFromAwaitingInputStepId: firstPause.id, humanGuidance: firstGuidance, firstBuildConversation: 'fresh'
        });
        expect(implementerInputs[5]?.checkpoint).toEqual({
          resumedFromAwaitingInputStepId: secondPause.id, humanGuidance: secondGuidance, firstBuildConversation: 'fresh'
        });
        expect(implementerInputs.map(({ forceFresh }) => forceFresh)).toEqual([false, false, true, false, false, true]);

        const reviewerRows = await feedback.listByRun(runId);
        expect(reviewerRows).toHaveLength(6);
        for (const row of reviewerRows) {
          expect(row.status).toBe('resolved');
          expect(row.thread.map(entry => entry.author.kind)).toEqual(['model', 'system']);
          expect(row.thread[1]?.body).toBe('Resolved by implementation convergence.');
        }

        const principal = hardcodedDevelopmentPrincipal;
        const humanFeedback = withHumanFeedback ? await feedback.create({
          runId, tenant: principal.tenantId, owner: principal, target: 'implementation', status: 'open',
          title: 'Check accessibility', body: 'The review did not cover keyboard navigation.',
          thread: [{ id: 'human-note', author: principal, body: 'Check keyboard navigation.', createdAt: new Date().toISOString() }]
        }) : undefined;
        const approval = await app.inject({
          method: 'POST', url: `/v1/runs/${runId}/replies`, headers, payload: { kind: 'approve', body: 'Approved.' }
        });
        if (humanFeedback) {
          expect(approval.statusCode).toBe(409);
          expect(approval.json()).toMatchObject({
            error: { code: 'conflict', details: { code: 'feedback_gate_blocked', blockingFeedbackIds: [humanFeedback.id] } }
          });
          expect(await feedback.findById(humanFeedback.id)).toEqual(humanFeedback);
        } else {
          expect(approval.statusCode).toBe(200);
          const approved = runReplyResponseSchema.parse(approval.json());
          expect(approved.classification).toEqual({ directive: 'advance', target: 'implementation' });
          expect(approved.run.currentStep).not.toBe('implementation.human_review');
        }
      } finally {
        await app.close();
        convergenceDb.close();
      }
    });
  });
});

// ---------------------------------------------------------------------------
// Full interactive loop: spec approve → traverse implementation steps → impl
// feedback revise → re-run → approve → advances out of implementation gate
// ---------------------------------------------------------------------------

// Poll until a run reaches a specific step or times out.
async function pollForStep(
  inject: (opts: { method: string; url: string; headers: Record<string, string> }) => Promise<{ statusCode: number; json(): unknown }>,
  runId: string,
  bearerToken: string,
  targetStep: string,
  timeoutMs: number
): Promise<{ currentStep: string; terminal: boolean; waitingOn?: string }> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const resp = await inject({
      method: 'GET',
      url: `/v1/runs/${runId}`,
      headers: { authorization: `Bearer ${bearerToken}` }
    });
    const run = runSchema.parse(resp.json());
    if (run.currentStep === targetStep) {
      return run;
    }
    if (run.terminal) {
      throw new Error(`Run terminated at '${run.currentStep}' before reaching '${targetStep}'.`);
    }
    await new Promise<void>((resolve) => { setTimeout(resolve, 100); });
  }
  throw new Error(`Timed out (${timeoutMs}ms) waiting for run to reach '${targetStep}'.`);
}

describe('run replies full loop integration', () => {
  it(
    'spec approve auto-traverses implementation.plan → implementation.build → implementation.testing_guide → implementation.human_review, ' +
    'feedback revise re-runs implementation.build, approve advances out of implementation gate',
    { timeout: 60_000 },
    async () => {
      await withTempDatabasePath(async (databasePath) => {
        const tempDir = await mkdtemp(join(tmpdir(), 'reply-full-loop-'));
        try {
          // Git repo so the spec approval finalizer can commit frontmatter.
          await execFileAsync('git', ['init', '--initial-branch=main'], { cwd: tempDir });
          await execFileAsync('git', ['config', 'user.email', 'integration@example.test'], { cwd: tempDir });
          await execFileAsync('git', ['config', 'user.name', 'Autocatalyst Integration'], { cwd: tempDir });

          const { runId } = await seedSpecReviewScenario(databasePath, tempDir);

          // Commit the spec so the finalizer has a clean git base.
          await execFileAsync('git', ['add', '.'], { cwd: tempDir });
          await execFileAsync('git', ['commit', '-m', 'seed spec for full-loop test'], { cwd: tempDir });

          // Stub unit of work: handles non-convergence steps (e.g. spec.author passthrough).
          const unitOfWork: RunUnitOfWork = { run: async ({ run }) => run.currentStep === 'implementation.testing_guide'
          ? { directive: 'advance', result: { instructions: 'Inspect the build.', items: [{ text: 'Check it manually.' }] } }
          : { directive: 'advance' } };

          // Deterministic convergence engine: wired through the normal orchestrator dispatch path
          // for implementation.build. Reads open implementation feedback, marks each as addressed
          // (producer disposition), and returns advance — proving the production reply →
          // implementation.build rerun → feedback disposition loop without live AI providers.
          const convergenceDb = createSqliteDatabase({ path: databasePath });
          const convergenceRepos = createDrizzleDomainRepositories(convergenceDb);
          const convergenceFeedbackDeps: FeedbackLifecycleDependencies = {
            feedback: convergenceRepos.feedback,
            ids: () => randomUUID(),
            clock: () => new Date().toISOString()
          };
          const convergenceEngine: ConvergenceEngine = {
            async run(input: ConvergenceEngineInput) {
              const all = await convergenceRepos.feedback.listByRun(input.runId);
              const openImpl = all.filter(f => f.target === 'implementation' && f.status === 'open');
              for (const fb of openImpl) {
                await addressFeedback(
                  { feedbackId: fb.id, actor: hardcodedDevelopmentPrincipal, body: 'Addressed during deterministic convergence.' },
                  convergenceFeedbackDeps
                );
              }
              return {
                workResult: { directive: 'advance' as const },
                checkpointResult: {
                  kind: 'convergence_review' as const,
                  step: input.stepDefinition.id,
                  maxRounds: 1,
                  routing: { distinct: true },
                  rounds: [],
                  outcome: 'converged' as const,
                  openFeedbackIds: [],
                  lastPositions: {}
                }
              };
            }
          };

          // autoDispatch is enabled by default; no explicit option needed.
          const app = await createControlPlaneServer({
            databasePath,
            bearerToken: BEARER_TOKEN,
            masterSecret: MASTER_SECRET,
            unitOfWork,
            convergenceEngine
          });
          try {
            // Confirm start state.
            const initialResp = await app.inject({
              method: 'GET',
              url: `/v1/runs/${runId}`,
              headers: { authorization: `Bearer ${BEARER_TOKEN}` }
            });
            expect(initialResp.statusCode).toBe(200);
            const initialRun = runSchema.parse(initialResp.json());
            expect(initialRun.currentStep).toBe('spec.human_review');
            expect(initialRun.waitingOn).toBe('human');

            // ── Phase 1: Approve spec gate ──────────────────────────────────
            const approveSpecResp = await app.inject({
              method: 'POST',
              url: `/v1/runs/${runId}/replies`,
              headers: {
                authorization: `Bearer ${BEARER_TOKEN}`,
                'content-type': 'application/json'
              },
              payload: { kind: 'approve', body: 'Spec looks good.' }
            });
            expect(approveSpecResp.statusCode).toBe(200);
            const approveSpecBody = runReplyResponseSchema.parse(approveSpecResp.json());
            expect(approveSpecBody.classification.directive).toBe('advance');
            expect(approveSpecBody.classification.target).toBe('artifact');

            // Auto-dispatch now runs implementation.plan (deterministic passthrough) then
            // implementation.build (stub unit of work → advance) and stops at
            // implementation.human_review (waitingOn: human).
            const runAtImplReview = await pollForStep(
              (opts) => app.inject(opts),
              runId,
              BEARER_TOKEN,
              'implementation.human_review',
              20_000
            );
            expect(runAtImplReview.currentStep).toBe('implementation.human_review');
            expect(runAtImplReview.waitingOn).toBe('human');

            // Verify both implementation.plan and implementation.build appear in step history.
            const stepsResp = await app.inject({
              method: 'GET',
              url: `/v1/runs/${runId}/steps`,
              headers: { authorization: `Bearer ${BEARER_TOKEN}` }
            });
            expect(stepsResp.statusCode).toBe(200);
            const stepsBody = runStepListResponseSchema.parse(stepsResp.json());
            const visitedStepIds = stepsBody.steps.map((s) => s.step);
            expect(visitedStepIds).toContain('implementation.plan');
            expect(visitedStepIds).toContain('implementation.build');

            // ── Phase 2: Send implementation feedback → revise ──────────────
            const feedbackResp = await app.inject({
              method: 'POST',
              url: `/v1/runs/${runId}/replies`,
              headers: {
                authorization: `Bearer ${BEARER_TOKEN}`,
                'content-type': 'application/json'
              },
              payload: {
                kind: 'feedback',
                title: 'Add null input handling',
                body: 'Please handle the case where the primary input is null or undefined.'
              }
            });
            expect(feedbackResp.statusCode).toBe(200);
            const feedbackBody = runReplyResponseSchema.parse(feedbackResp.json());
            expect(feedbackBody.classification.directive).toBe('revise');
            expect(feedbackBody.classification.target).toBe('implementation');
            expect(feedbackBody.classification.createdFeedbackId).toBeDefined();

            // Auto-dispatch re-runs implementation.build through the deterministic convergence
            // engine, which marks the open implementation feedback as addressed (producer
            // disposition), then returns to the gate.
            await pollForStep(
              (opts) => app.inject(opts),
              runId,
              BEARER_TOKEN,
              'implementation.human_review',
              20_000
            );

            // Verify that the convergence engine dispositioned the feedback — it must now be
            // addressed (not open), so approval is unblocked through the normal gate check.
            const allFeedback = await convergenceRepos.feedback.listByRun(runId);
            const dispositionedImpl = allFeedback.filter(f => f.target === 'implementation');
            expect(dispositionedImpl.length).toBeGreaterThan(0);
            expect(dispositionedImpl.every(f => f.status !== 'open')).toBe(true);

            // ── Phase 3: Approve implementation gate → advances out ──────────
            const approveImplResp = await app.inject({
              method: 'POST',
              url: `/v1/runs/${runId}/replies`,
              headers: {
                authorization: `Bearer ${BEARER_TOKEN}`,
                'content-type': 'application/json'
              },
              payload: { kind: 'approve', body: 'Implementation approved.' }
            });
            expect(approveImplResp.statusCode).toBe(200);
            const approveImplBody = runReplyResponseSchema.parse(approveImplResp.json());
            expect(approveImplBody.classification.directive).toBe('advance');
            expect(approveImplBody.classification.target).toBe('implementation');
            // Run has advanced out of the implementation gate toward the docs/pr phase.
            expect(approveImplBody.run.currentStep).not.toBe('implementation.human_review');
          } finally {
            await app.close();
            convergenceDb.close();
          }
        } finally {
          await rm(tempDir, { recursive: true, force: true });
        }
      });
    }
  );
});

// ---------------------------------------------------------------------------
// PR lifecycle through the booted control-plane server.
//
// Guards the production wiring: createControlPlaneServer must itself construct and
// pass pullRequestOpenDependencies (code-host adapter + registry + credential resolver)
// and specFreezeDependencies to the orchestrator. The other PR-lifecycle tests build a
// DefaultOrchestrator directly with hand-supplied deps, so they cannot catch the deps
// being absent from the real server path. This test drives a run from the implementation
// gate through pr.finalize → spec freeze → pr.open against the booted server with a fake
// `gh` (via the `codeHost.executablePath` seam) and a real git repo + bare remote, and
// asserts a PR record is persisted and the spec was frozen — neither of which can happen
// unless the server wired both dependency sets.
// ---------------------------------------------------------------------------

describe('PR lifecycle through the booted control-plane server', () => {
  it(
    'createControlPlaneServer wires pull-request and spec-freeze deps: an approved implementation ' +
    'freezes the spec, opens a PR through the code-host adapter, and persists the PR record',
    { timeout: 60_000 },
    async () => {
      await withTempDatabasePath(async (databasePath) => {
        // The run's workspace repo must sit under workspacesRoot (containment check in the
        // run-workspace git port), so create the repo and the bare remote inside it.
        const workspacesRoot = await mkdtemp(join(tmpdir(), 'pr-server-ws-'));
        const reposRoot = await mkdtemp(join(tmpdir(), 'pr-server-repos-'));
        const ghDir = await mkdtemp(join(tmpdir(), 'pr-server-gh-'));
        const repoRoot = join(workspacesRoot, 'run-repo');
        const bareRemote = join(workspacesRoot, 'origin.git');
        const BRANCH = 'feature/pr-server-boot';
        const PR_URL = 'https://github.com/testorg/testrepo/pull/4321';
        try {
          // 1. Real git repo with a bare remote so the code-host adapter's `git push` succeeds.
          await execFileAsync('git', ['init', '--bare', bareRemote]);
          await execFileAsync('git', ['init', '--initial-branch=main', repoRoot]);
          await execFileAsync('git', ['config', 'user.email', 'pr@example.test'], { cwd: repoRoot });
          await execFileAsync('git', ['config', 'user.name', 'PR Lifecycle'], { cwd: repoRoot });
          await execFileAsync('git', ['remote', 'add', 'origin', bareRemote], { cwd: repoRoot });
          await mkdir(join(repoRoot, 'context-human', 'specs'), { recursive: true });
          await writeFile(join(repoRoot, 'context-human', 'specs', 'enhancement-pr-server.md'), SPEC_MARKDOWN, 'utf-8');
          await execFileAsync('git', ['add', '.'], { cwd: repoRoot });
          await execFileAsync('git', ['commit', '-m', 'seed spec'], { cwd: repoRoot });
          await execFileAsync('git', ['push', 'origin', 'main'], { cwd: repoRoot });
          // 2. Fake `gh` covering the code-host PR verbs — no real network. Matched on the first
          //    two args so PR body text can never collide with a verb pattern.
          const prViewJson = JSON.stringify({
            number: 4321, url: PR_URL, state: 'OPEN', headRefName: BRANCH, mergedAt: null,
            headRepository: { name: 'testrepo' }, headRepositoryOwner: { login: 'testorg' }, baseRefName: 'main'
          });
          const fakeGh = join(ghDir, 'fake-gh');
          await writeFile(
            fakeGh,
            `#!/bin/sh\ncase "$1 $2" in\n  "pr list") echo '[]' ;;\n  "pr create") echo '${PR_URL}' ;;\n  "pr view") head=$(git --git-dir='${bareRemote}' rev-parse 'refs/heads/${BRANCH}') && printf '%s,"%s":"%s"}\\n' '${prViewJson.slice(0, -1)}' headRefOid "$head" ;;\n  *) exit 1 ;;\nesac\n`,
            'utf-8'
          );
          await chmod(fakeGh, 0o755);

          // 3. Seed: project with a code-host setting + stored credential, a run paused at the
          //    implementation gate, an approved spec artifact, workspace metadata pointing at the
          //    repo, and an implementation.build checkpoint carrying the cumulative summary the
          //    PR body is sourced from.
          const now = new Date().toISOString();
          const seedDb = createSqliteDatabase({ path: databasePath });
          await migrateSqliteDatabase(seedDb);
          const seedRepos = createDrizzleDomainRepositories(seedDb);
          const secretStore = new SqliteSecretStore(seedDb);
          await secretStore.unlock(MASTER_SECRET);
          const { handle } = await secretStore.createSecret({ value: 'ghp_fake_pr_token' });

          const project = await seedRepos.projects.create({
            owner: hardcodedDevelopmentPrincipal,
            tenant: hardcodedDevelopmentPrincipal.tenantId,
            displayName: 'PR Server Boot Project',
            repoUrl: `file://${bareRemote}`,
            hostRepository: { provider: 'github', owner: 'testorg', name: 'testrepo' },
            workspaceRootOverride: null,
            issueTrackerSetting: null,
            codeHostSetting: { provider: 'github', credentialRef: { id: handle, purpose: 'code_host' } },
            credentialRefs: [{ id: handle, purpose: 'code_host', label: 'Code Host Token' }]
          });
          const conversation = await seedRepos.conversations.create({
            projectId: project.id,
            owner: hardcodedDevelopmentPrincipal,
            tenant: hardcodedDevelopmentPrincipal.tenantId,
            identity: 'pr-server-boot',
            activeTopicId: null
          });
          const topic = await seedRepos.topics.create({
            conversationId: conversation.id,
            owner: hardcodedDevelopmentPrincipal,
            tenant: hardcodedDevelopmentPrincipal.tenantId,
            title: 'PR server boot',
            kind: 'main'
          });
          const run = await seedRepos.runs.create({
            topicId: topic.id,
            owner: hardcodedDevelopmentPrincipal,
            tenant: hardcodedDevelopmentPrincipal.tenantId,
            workKind: 'enhancement',
            currentStep: 'implementation.human_review',
            terminal: false
          });
          await seedRepos.artifacts.create({
            runId: run.id,
            owner: hardcodedDevelopmentPrincipal,
            tenant: hardcodedDevelopmentPrincipal.tenantId,
            kind: 'enhancement_spec',
            canonicalRecord: 'file',
            location: 'context-human/specs/enhancement-pr-server.md',
            cachedStatus: 'approved',
            publicationRefs: []
          });
          await seedRepos.runWorkspaceMetadata.upsert({
            runId: run.id,
            workspaceHandle: BRANCH,
            workspaceRepoRoot: repoRoot,
            createdAt: now
          });
          const buildStep = await seedRepos.runSteps.create({
            runId: run.id,
            phase: 'implementation',
            step: 'implementation.build',
            role: 'none',
            startedAt: now,
            endedAt: now,
            durationMs: 1,
            occurrence: { index: 0, attempt: 1 }
          });
          await seedRepos.runSteps.updateCheckpoint({
            runStepId: buildStep.id,
            runId: run.id,
            tenant: hardcodedDevelopmentPrincipal.tenantId,
            checkpointResult: {
              kind: 'cumulative_implementation_summary',
              cumulativeSummary: 'Added the PR lifecycle.',
              changedFiles: ['round 1: 3 file(s) changed'],
              validationSummary: ['tests pass'],
              followUps: [],
              nonGoals: [],
              sourceRoundCount: 1,
              completedAt: now
            } as unknown as Parameters<typeof seedRepos.runSteps.updateCheckpoint>[0]['checkpointResult']
          });
          const unverifiedGate = await seedRepos.runSteps.create({
            runId: run.id,
            phase: 'implementation',
            step: 'implementation.human_review',
            role: 'none',
            startedAt: now,
            endedAt: null,
            durationMs: null,
            occurrence: { index: 1, attempt: 1 }
          });
          // Startup checks the retained local ref under the canonical host clone.
          const host = join(reposRoot, 'testorg', 'testrepo');
          await mkdir(join(reposRoot, 'testorg'), { recursive: true });
          await execFileAsync('git', ['clone', '--branch', 'main', bareRemote, host]);
          await execFileAsync('git', ['branch', `enhancement/pr-server-boot-${run.id.slice(4).replace(/[^a-zA-Z0-9]/gu, '').slice(0, 8)}`, 'main'], { cwd: host });
          await rm(repoRoot, { recursive: true });
          await execFileAsync('git', ['worktree', 'add', '-b', BRANCH, repoRoot, 'main'], { cwd: host });
          seedDb.close();

          // 4. Boot the REAL server. We deliberately do NOT inject pullRequestOpenDependencies or
          //    specFreezeDependencies — createControlPlaneServer must construct them. The unitOfWork
          //    only supplies the canned pr.finalize reviewer verdict (clean), as a live model would.
          const unitOfWork: RunUnitOfWork = {
            run: async ({ run: r }) =>
              r.currentStep === 'pr.finalize'
                ? {
                    directive: 'advance' as const,
                    result: { directive: 'advance', titleSubject: 'add PR lifecycle', validationSummary: [], findings: [] }
                  }
                : r.currentStep === 'implementation.testing_guide'
                  ? { directive: 'advance', result: { instructions: 'Test the published change.', items: [{ text: 'Inspect the branch.' }] } }
                  : { directive: 'advance' as const }
          };

          const app = await createControlPlaneServer({
            databasePath,
            bearerToken: BEARER_TOKEN,
            masterSecret: MASTER_SECRET,
            workspaceRoots: { workspacesRoot, reposRoot },
            codeHost: { executablePath: fakeGh },
            unitOfWork
          });
          try {
            // Do not accept a reply referring to the old, unverified gate.
            const headers = { authorization: `Bearer ${BEARER_TOKEN}` };
            await vi.waitFor(async () => {
              const history = (await app.inject({ method: 'GET', url: `/v1/runs/${run.id}/steps`, headers })).json().steps;
              expect(history.find((step: { id: string }) => step.id === unverifiedGate.id).endedAt).not.toBeNull();
              expect(history).toEqual(expect.arrayContaining([
                expect.objectContaining({ step: 'implementation.integrate' }),
                expect.objectContaining({ step: 'implementation.verify', systemActivity: [expect.objectContaining({ outcome: 'skipped' })] }),
                expect.objectContaining({ step: 'implementation.human_review', endedAt: null, verificationStepId: expect.any(String) })
              ]));
            }, { timeout: 20_000 });
            expect((await app.inject({ method: 'POST', url: `/v1/runs/${run.id}/replies`, headers,
              payload: { kind: 'approve', implementationReviewStepId: unverifiedGate.id } })).statusCode).toBe(409);
            const approve = await app.inject({
              method: 'POST',
              url: `/v1/runs/${run.id}/replies`,
              headers: { authorization: `Bearer ${BEARER_TOKEN}`, 'content-type': 'application/json' },
              payload: { kind: 'approve', body: 'Implementation looks good.' }
            });
            expect(approve.statusCode).toBe(200);

            const halted = await pollForStep((opts) => app.inject(opts), run.id, BEARER_TOKEN, 'pr.human_review', 30_000);
            expect(halted.currentStep).toBe('pr.human_review');
            expect(halted.terminal).toBe(false);

            // Verify via a fresh connection. A persisted, open PR record can only exist if the server
            // constructed pullRequestOpenDependencies (adapter + registry + credential resolver) and
            // drove pr.open through them.
            const verifyDb = createSqliteDatabase({ path: databasePath });
            const verifyRepos = createDrizzleDomainRepositories(verifyDb);
            try {
              const pr = await verifyRepos.pullRequests.findByRun(run.id);
              expect(pr).not.toBeNull();
              expect(pr?.state).toBe('open');
              expect(pr?.provider).toBe('github');
              expect(pr?.number).toBe(4321);
              expect(pr?.url).toBe(PR_URL);

              // The spec artifact's cached status flips to `published` only when spec freeze runs,
              // which proves specFreezeDependencies were wired and invoked before pr.open.
              const artifact = await verifyRepos.artifacts.findByRunAndKind({ runId: run.id, kind: 'enhancement_spec' });
              expect(artifact?.cachedStatus).toBe('published');
            } finally {
              verifyDb.close();
            }
          } finally {
            await app.close();
          }
        } finally {
          await rm(workspacesRoot, { recursive: true, force: true });
          await rm(reposRoot, { recursive: true, force: true });
          await rm(ghDir, { recursive: true, force: true });
        }
      });
    }
  );
});
