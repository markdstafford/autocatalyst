import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { expect, it, vi } from 'vitest';

import { claudeAgentAdapterId, claudeProviderKind, createClaudeAgentAdapter } from '@autocatalyst/claude-agent-adapter';
import { codexAgentAdapterId, codexProviderKind, createCodexAgentAdapter } from '@autocatalyst/codex-agent-adapter';
import { buildProviderAdapterKey, hardcodedDevelopmentPrincipal, type ControlPlaneService } from '@autocatalyst/core';
import type { AgentProviderSessionInput } from '@autocatalyst/execution';
import { createDrizzleDomainRepositories, createSqliteDatabase, DrizzleConversationIngressRepository, migrateSqliteDatabase } from '@autocatalyst/persistence';

import { createControlPlaneServer } from './server.js';

const principal = hardcodedDevelopmentPrincipal;
const tenant = principal.tenantId;
const bearerToken = 'sandbox-dispatch-token';
const headers = { authorization: `Bearer ${bearerToken}` };
const agentSandbox = { network: 'registries', allowLocalBinding: true } as const;
const noOptIn = { network: 'off', allowLocalBinding: false };
const sentinel = 'never-log-stored-setting-bytes';

async function seedRun(databasePath: string, corrupt: boolean, upstream: string) {
  const db = createSqliteDatabase({ path: databasePath });
  try {
    await migrateSqliteDatabase(db);
    const { projects } = createDrizzleDomainRepositories(db);
    const owner = principal;
    const project = await projects.create({
      owner, tenant, displayName: 'Fixture', repoUrl: 'file://' + upstream,
      hostRepository: { provider: 'github', owner: 'test', name: 'demo' }, workspaceRootOverride: null,
      issueTrackerSetting: null, codeHostSetting: null, credentialRefs: [], agentSandbox
    });
    if (corrupt) {
      const sql = new DatabaseSync(databasePath);
      try {
        sql.prepare('UPDATE projects SET agent_sandbox_json = ? WHERE id = ?').run(`{"${sentinel}":`, project.id);
      } finally { sql.close(); }
    }
    const { run } = await new DrizzleConversationIngressRepository(db).createConversationTopicMessageAndRun({
      conversation: { owner, tenant, projectId: project.id, identity: 'sandbox-test', activeTopicId: null },
      topic: { owner, tenant, title: 'Sandbox test', kind: 'main' },
      run: { owner, tenant, workKind: 'chore', currentStep: 'implementation.build', terminal: false },
      runStep: { phase: 'implementation', step: 'implementation.build', role: 'none',
        startedAt: new Date().toISOString(), endedAt: null, durationMs: null }
    });
    return { runId: run.id, projectId: project.id };
  } finally { db.close(); }
}

it.each([
  { provider: 'Codex', corrupt: false }, { provider: 'Codex', corrupt: true },
  { provider: 'Claude', corrupt: false }, { provider: 'Claude', corrupt: true }
])('$provider dispatch uses trusted project state (corrupt=$corrupt)', async ({ provider, corrupt }) => {
  const root = await mkdtemp(join(tmpdir(), 'ac-sandbox-dispatch-'));
  const databasePath = join(root, 'db.sqlite');
  const workspaceRoots = { reposRoot: join(root, 'repos'), workspacesRoot: join(root, 'workspaces') };
  const clone = join(workspaceRoots.reposRoot, 'test', 'demo');
  const upstream = join(root, 'upstream.git');
  const git = (...args: string[]) => execFileSync('git', ['-C', clone, ...args], { stdio: 'pipe' });
  const options = { databasePath, workspaceRoots, bearerToken, masterSecret: 'sandbox-dispatch-master',
    autoDispatch: { enabled: false } };
  try {
    await mkdir(clone, { recursive: true });
    await mkdir(workspaceRoots.workspacesRoot);
    git('init', '--initial-branch=main');
    git('-c', 'user.name=Test', '-c', 'user.email=test@example.test', 'commit', '--allow-empty', '-m', 'fixture');
    git('clone', '--bare', '.', upstream);
    git('remote', 'add', 'origin', upstream);
    git('fetch', 'origin');
    git('remote', 'set-head', 'origin', 'main');
    const { runId, projectId } = await seedRun(databasePath, corrupt, upstream);
    const codex = provider === 'Codex';
    const providerKind = codex ? codexProviderKind : claudeProviderKind;
    const adapterId = codex ? codexAgentAdapterId : claudeAgentAdapterId;
    const bootstrap = await createControlPlaneServer(options);
    try {
      const secret = await bootstrap.inject({ method: 'POST', url: '/v1/secrets', headers, payload: { value: sentinel } });
      expect(secret.statusCode).toBe(201);
      const profileIds: string[] = [];
      for (const model of ['implementation-fixture', 'review-fixture']) {
        const profile = await bootstrap.inject({ method: 'POST', url: '/v1/configuration-records', headers, payload: {
          kind: 'provider_profile', providerKind, adapterId, settings: { profileName: model,
            credentialSecretHandle: secret.json().handle, model: { provider: providerKind, model },
            endpoint: {} }
        } });
        expect(profile.statusCode, profile.body).toBe(201);
        profileIds.push(profile.json().id);
      }
      const routes = await bootstrap.inject({ method: 'POST', url: '/v1/configuration-records', headers, payload: {
        kind: 'model_routing_table', settings: { active: true, entries: ['implementer', 'reviewer'].map((role, index) => ({
          id: role, route: { mode: 'agent', step: 'implementation.build', role }, profileId: profileIds[index]
        })) }
      } });
      expect(routes.statusCode, routes.body).toBe(201);
    } finally { await bootstrap.close(); }

    const logs: Record<string, unknown>[] = [];
    const nativeLaunch = vi.fn(() => { throw new Error('Unplanned native tool submission'); });
    const warn = (event: string, fields: unknown) => logs.push({ event, ...fields as object });
    const logger = { info: vi.fn(), warn, error: vi.fn() };
    const authProbe = vi.fn(async () => ({ status: 'authenticated' as const, accountType: 'business' as const }));
    const adapter = codex
      ? createCodexAgentAdapter({ launchCodexSession: nativeLaunch, probeCodexAuth: authProbe, logger })
      : createClaudeAgentAdapter({ launchClaudeSession: nativeLaunch, logger });
    const startSession = vi.fn((input: AgentProviderSessionInput) => {
      // Check the real resolution path, then stop the default case without calling a provider.
      if (corrupt) throw new Error(sentinel);
      return adapter.startSession(input);
    });
    let service!: ControlPlaneService;
    const app = await createControlPlaneServer({
      ...options, realRunnerDispatch: { enabled: true },
      logger: { stream: { write(line: string) { logs.push(JSON.parse(line)); } } },
      onControlPlaneReady(ready) { service = ready; },
      providerAdapters: new Map([[buildProviderAdapterKey(providerKind, adapterId), () => ({ ...adapter, startSession })]])
    });
    const read = async () => {
      const response = await app.inject({ method: 'GET', url: `/v1/runs/${runId}`, headers });
      expect(response.statusCode).toBe(200);
      expect(response.body).not.toContain(sentinel);
      expect(response.body).not.toMatch(/retry with|unrestricted retry/iu);
      return response.json();
    };
    const reason = `${provider} cannot enforce agentSandbox (network=registries, allowLocalBinding=true). The agent session did not run tools.`;
    try {
      await service.tick({ runId, tenant, principal });
      const run = await read();
      expect(run).toMatchObject({ currentStep: 'failed', failureReason: corrupt ? 'Runner failed before terminal result.' : reason });
      expect(startSession).toHaveBeenCalledTimes(1);
      expect(startSession.mock.calls[0]?.[0].runInput.environment.toolPolicy).toMatchObject({
        accessMode: 'write', agentSandbox: corrupt ? noOptIn : agentSandbox
      });
      expect(nativeLaunch).not.toHaveBeenCalled();
      expect(authProbe).not.toHaveBeenCalled();
      expect(logs).toContainEqual(expect.objectContaining(corrupt
        ? { category: 'project_agent_sandbox_invalid', tenant, projectId, runId, ...noOptIn }
        : { category: 'agent_sandbox_policy_unsupported', adapterId, runId, step: 'implementation.build', role: 'implementer', ...agentSandbox }));
      expect(JSON.stringify(logs)).not.toContain(sentinel);
    } finally { await app.close(); }

    if (!corrupt) {
      const restarted = await createControlPlaneServer(options);
      try {
        const response = await restarted.inject({ method: 'GET', url: `/v1/runs/${runId}`, headers });
        expect(response.statusCode).toBe(200);
        expect(response.json()).toMatchObject({ currentStep: 'failed', failureReason: reason });
      } finally { await restarted.close(); }
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
