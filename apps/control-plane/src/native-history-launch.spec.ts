import { randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { lstat, mkdtemp, mkdir, readFile, readlink, realpath, rm, rmdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { codexAgentAdapterId, codexBusinessAdapterId, codexProviderKind, createCodexAgentAdapter } from '@autocatalyst/codex-agent-adapter';
import { claudeProviderKind, claudeSubscriptionAdapterId } from '@autocatalyst/claude-agent-adapter';
import { createAgentConnection, createAgentOrchestratorRunner, createExecutionEntryPoint,
  createStepResultContractRegistry, IMPLEMENTER_DISPOSITIONS_SCHEMA_ID, nativeHistoryLeaseOwner,
  privateConversationDirectory, registerImplementerDispositionsResultContract, type MaterializedExecutionEnvironment,
  type NativeConversationTurn, type ResolvedAgentRunnerProfile } from '@autocatalyst/execution';
import { applyRunDirective, recordExecutionSession, runWorkflows, startRunLifecycle } from '@autocatalyst/core';
import { createDrizzleDomainRepositories, createSqliteDatabase, DrizzleAgentConversationRepository,
  migrateSqliteDatabase } from '@autocatalyst/persistence';
import { createNativeHistoryLaunch } from './native-history-launch.js';
import { createFreshConversationResolver, createReviewedAttemptPort, reviewedWorkspaceProof } from './reviewed-conversation.js';

// Scripted supervisor models the process boundary, not native execution or OS confinement.
const script = `
const {existsSync, readFileSync, writeFileSync} = require('node:fs');
const {join} = require('node:path');
const [action, a, b, c, d, e] = process.argv.slice(2);
const protocol = 'autocatalyst.native-history.v1';
const emit = row => console.log(JSON.stringify(row));
if (action === 'describe') {
  emit({protocol, provider:a, home:b, executable:join(__dirname, 'native.cjs'),
    version:a === 'codex' ? '0.171.0' : 'subscription:0.3.177:2.1.328',
    sha256:'a'.repeat(64), confinement:'scripted', accountBinding:'binding',
    credentialRevision:'revision', storageNamespace:a, accountEmail:'fixture@example.test',
    historyToolIsolation:'all_launches'});
} else if (action === 'run') {
  if (!existsSync(join(__dirname, a+'.reserved'))) process.exit(11);
  const provider = process.argv[8];
  const home = process.argv[9];
  const actual = provider === 'codex' ? process.env.CODEX_HOME : process.env.CLAUDE_CONFIG_DIR;
  if (actual !== home) process.exit(12);
  writeFileSync(join(home, provider === 'codex' ? 'sessions' : 'projects', 'fixture'), 'synthetic');
  const separator = process.argv.indexOf('--', 8);
  const args = separator < 0 ? [] : process.argv.slice(separator + 1);
  if (args.length) {
    // Run the scripted transport inside the bridge for the wire comparison.
    // This does not model production confinement or qualify this bridge.
    const executable = join(__dirname, 'native.cjs');
    process.env.AC_SCRIPTED_WRITER = a;
    process.argv = [process.execPath, executable, ...args];
    require(executable);
  }
} else {
  const reserved = join(__dirname, a+'.reserved');
  const sealed = join(__dirname, a+'.sealed');
  const row = {protocol, writerIdentity:a, descendantGroup:b, tenant:c, runId:d, generation:e};
  if (action === 'reserve') writeFileSync(reserved, JSON.stringify(row), {flag:'wx'});
  if (action === 'seal' && existsSync(reserved)) writeFileSync(sealed, readFileSync(reserved));
  if (action === 'reserve') emit({...row, state:'reserved'});
  else if (existsSync(sealed)) emit({...JSON.parse(readFileSync(sealed)), state:'sealed_and_exited'});
  else emit({...row, state:'pid_missing'});
}
`;

async function fixture(action: (fixture: {
  host: { supervisor: string; homes: { codex: string; claude: string } };
  base: string; workspaceRoot: string;
  input: (runId: string, provider?: 'codex' | 'claude') => Promise<Parameters<ReturnType<typeof createNativeHistoryLaunch>['admit']>[0]>;
}) => Promise<void>) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'history-launch-')));
  const workspaceRoot = join(base, 'managed');
  const host = { supervisor: join(base, 'supervisor.cjs'), homes: { codex: join(base, 'codex'), claude: join(base, 'claude') } };
  try {
    await Promise.all([mkdir(workspaceRoot), ...Object.values(host.homes).map(home => mkdir(home, { mode: 0o700 })),
      writeFile(host.supervisor, '#!' + process.execPath + '\n' + script, { mode: 0o700 }),
      writeFile(join(base, 'native.cjs'), '#!' + process.execPath + '\nconsole.log("2.1.328 (Claude Code)")', { mode: 0o700 })
    ]);
    await action({
      host, base, workspaceRoot,
      async input(runId, provider = 'codex') {
        const runRoot = join(workspaceRoot, runId);
        const repoRoot = join(runRoot, 'repo');
        const scratchRoot = join(runRoot, 'scratch');
        await Promise.all([mkdir(repoRoot, { recursive: true }), mkdir(scratchRoot, { recursive: true })]);
        const workspaceRoots = [repoRoot, scratchRoot];
        const environment: MaterializedExecutionEnvironment = {
          context: { run: { id: runId, workKind: 'feature', currentStep: 'implementation.build', tenant: 'tenant' },
            task: { prompt: 'fixture', inputs: {} }, workspaceIntent: { shape: 'none' }, secretBindings: [],
            skills: { resolved: [], requested: [] }, toolPolicy: { allowedTools: [], workspaceScope: 'declared_workspace' },
            capabilityRequirements: { shell: { kind: 'bash', required: false }, paths: { canonicalWorkspacePaths: true }, lsp: { requested: false } }
          },
          environment: { variables: { HOME: base }, secretVariableNames: [] },
          workspace: { shape: 'two_roots', repoRoot, scratchRoot, workspaceRoots, branchName: 'work', provisionedBaseRef: 'fixture' },
          toolPolicy: { allowedTools: [], workspaceRoots }, skills: { resolved: [], requested: [] },
          capabilities: { shell: { kind: 'bash', available: false }, paths: { repoRoot, scratchRoot }, lsp: { requested: false, available: false } }
        };
        return { workspaceRoot, generation: 'generation', tenant: 'tenant', referencedScopes: () => new Set(), environment,
          profile: (provider === 'codex' ? { providerKind: codexProviderKind, adapterId: codexBusinessAdapterId }
            : { providerKind: claudeProviderKind, adapterId: claudeSubscriptionAdapterId }) as ResolvedAgentRunnerProfile };
      }
    });
  } finally { await rm(base, { recursive: true, force: true }); }
}

describe('production native history composition', () => {
  it('publishes a supervised scope through the reviewed port and reclaims it after retirement', async () => {
    await fixture(async ({ host, base, input, workspaceRoot }) => {
      const dbPath = join(base, 'control.sqlite');
      const db = createSqliteDatabase({ path: dbPath });
      const nextDb = createSqliteDatabase({ path: dbPath });
      try {
        await migrateSqliteDatabase(db);
        const repos = createDrizzleDomainRepositories(db);
        const tenant = 'tenant';
        const owner = { kind: 'human' as const, id: 'test', tenantId: tenant };
        const project = await repos.projects.create({
          owner, tenant, displayName: 'Fixture', repoUrl: 'https://github.com/test/repo',
          hostRepository: { provider: 'github', owner: 'test', name: 'repo' }, workspaceRootOverride: null,
          issueTrackerSetting: null, codeHostSetting: null, credentialRefs: []
        });
        const conversation = await repos.conversations.create({
          owner, tenant, projectId: project.id, identity: 'test', activeTopicId: null
        });
        const topic = await repos.topics.create({ owner, tenant, conversationId: conversation.id, title: 'Fixture', kind: 'main' });
        const clock = () => new Date().toISOString();
        let work = await startRunLifecycle({ runs: repos.runs, run: { owner, tenant, topicId: topic.id, workKind: 'feature' }, clock });
        while (work.run.currentStep !== 'implementation.build') {
          work = await applyRunDirective({ runs: repos.runs, runId: work.run.id, directive: 'advance', clock });
        }
        const { run, runStep } = work;
        const { environment: original, profile } = await input(run.id);
        if (original.workspace.shape !== 'two_roots') throw new Error('Expected two roots.');
        const ws = { ...original.workspace, branchName: 'work' };
        const environment = { ...original, workspace: ws };
        const git = promisify(execFile);
        const hostRepository = join(base, 'host');
        await mkdir(hostRepository);
        const args = { cwd: hostRepository, env: { ...process.env, GIT_AUTHOR_NAME: 'Test',
          GIT_AUTHOR_EMAIL: 'test@example.test', GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.test' } };
        await git('git', ['init', '-b', 'main'], args);
        await git('git', ['commit', '--allow-empty', '-m', 'base'], args);
        await git('git', ['worktree', 'add', '-b', ws.branchName, ws.repoRoot], args);
        await repos.runWorkspaceMetadata.upsert({
          runId: run.id, workspaceHandle: ws.branchName, workspaceRepoRoot: ws.repoRoot, createdAt: clock()
        });
        const makePort = (database: typeof db, allow: boolean) => {
          const repository = new DrizzleAgentConversationRepository(database);
          const leases = createNativeHistoryLaunch(host, () => allow);
          return createReviewedAttemptPort({
            repository, workspacesRoot: workspaceRoot, hostRepository, repositoryIdentity: 'test/repo', freshHandoff: 'handoff',
            roleInput: { run, runId: run.id, tenant, role: 'implementer', round: 1,
              reviewedOccurrence: { id: runStep.id, workflow: runWorkflows.feature } },
            prepareFreshConversation: leases.protectFresh(async () => ({ mode: 'fresh_only', verifiedNonPersistence: true })),
            qualifiedBuild: () => allow,
            admit: (environment, generation, profile) => leases.admit({
              environment, generation, profile, tenant, workspaceRoot,
              referencedScopes: () => repository.referencedScopes(tenant, run.id, generation)
            }),
            async reconcileWorkspace(_environment, generation) {
              const referenced = repository.referencedScopes(tenant, run.id, generation);
              await leases.lifecycle.reconcileConversationScopes({ tenant, runId: run.id, runRoot: join(workspaceRoot, run.id),
                keep: scope => referenced.has(scope) });
            }
          })!;
        };
        const port = makePort(db, true);
        const attemptId = 'sess_' + randomUUID();
        const native = await port.prepare({ attemptId, environment, profile, fallback: false });
        if (native?.mode !== 'retained') throw new Error('Expected a supervised retained start.');
        expect(await native.verifyLaunch()).toBe(true);
        const marker = await nativeHistoryLeaseOwner(host.homes.codex);
        expect(marker?.runId).toBe(run.id);
        const writer = native.supervisedProcess!;
        const child = writer.spawn({ command: writer.executable, args: [], cwd: ws.repoRoot, env: {} });
        child.stderr.resume();
        await new Promise<void>((resolve, reject) => child.on('error', reject).on('close', code =>
          code === 0 ? resolve() : reject(new Error('Scripted writer failed.'))));
        native.completed('thread_fixture');
        await recordExecutionSession({ sessions: repos.sessions }, {
          runId: run.id, step: 'implementation.build', phase: 'implementation', role: 'implementer', round: 1, attemptId,
          model: { provider: 'openai', model: 'fixture' }, inferenceSettings: {}, outcome: 'succeeded',
          startedAt: clock(), endedAt: clock(), usageAvailable: false
        });
        await port.finish({ attemptId, accepted: true });
        const ready = new DrizzleAgentConversationRepository(nextDb).readyWorkspaceScopes({
          tenant, runId: run.id, root: ws.repoRoot, branch: ws.branchName
        });
        expect(ready?.scopes.size).toBe(1);
        const scopePath = join(workspaceRoot, run.id, privateConversationDirectory, [...ready!.scopes][0]!);
        expect((await lstat(scopePath)).isDirectory()).toBe(true);
        const restart = makePort(nextDb, true);
        const resumedId = 'sess_' + randomUUID();
        expect(await restart.prepare({ attemptId: resumedId, environment, profile, fallback: false }))
          .toMatchObject({ mode: 'retained', resumeId: 'thread_fixture' });
        // Rejected/retired claims cannot preserve the old history.
        await restart.finish({ attemptId: resumedId, accepted: false });
        await expect(lstat(scopePath)).rejects.toMatchObject({ code: 'ENOENT' });
      } finally { nextDb.close(); db.close(); }
    });
  }, 10_000);

  it.each(['codex', 'claude'] as const)('leases the dedicated %s home and resumes in the same scope after restart', async provider => {
    await fixture(async ({ host, workspaceRoot, input }) => {
      const work = await input('run_first', provider);
      expect(await createNativeHistoryLaunch(host).admit(work)).toBeUndefined();
      const retained = createNativeHistoryLaunch(host, build => build.provider === provider && build.confinementBuild === 'scripted');
      const opened = await (await retained.admit(work))?.open();
      expect(await opened?.native.verifyLaunch()).toBe(true);
      const cwd = work.environment.workspace.workspaceRoots[1]!;
      const writer = opened!.native.supervisedProcess!;
      const child = writer.spawn({ command: writer.executable, args: [], cwd, env: {} });
      child.stderr.resume();
      await new Promise<void>((resolve, reject) => {
        child.on('error', reject).on('close', code => code === 0 ? resolve() : reject(new Error('Scripted writer failed.')));
      });
      const scope = join(workspaceRoot, 'run_first', privateConversationDirectory, opened!.storageScope);
      const history = provider === 'codex' ? 'sessions' : 'projects';
      expect(await readlink(join(host.homes[provider], history))).toBe(join(scope, history));

      // Even an observed bridge process exit cannot substitute for the host receipt.
      const restarted = createNativeHistoryLaunch(host, () => true);
      expect(await (await restarted.admit(await input('run_competing', provider)))?.open()).toBeUndefined();
      expect(await restarted.lifecycle.reconcileConversationScopes({
        runRoot: join(workspaceRoot, 'run_first'), runId: 'run_first'
      })).toBe(false);

      const handle = randomUUID();
      if (provider === 'claude') {
        const project = join(scope, history, cwd.replace(/[^a-zA-Z0-9]/gu, '-'));
        await mkdir(project);
        await writeFile(join(project, handle + '.jsonl'), JSON.stringify({ type: 'user', cwd, sessionId: handle }) + '\n');
      }
      expect(await opened!.finish?.()).toBe(true);
      expect(await nativeHistoryLeaseOwner(host.homes[provider])).toBeNull();
      const launch = await restarted.admit({ ...work, referencedScopes: () => new Set([opened!.storageScope]) });
      const resume = await launch?.open({ handle, storageScope: opened!.storageScope });
      expect(resume?.storageScope).toBe(opened!.storageScope);
      if (provider === 'claude') {
        expect(await resume?.native.lookupRootSession?.(handle, cwd)).toBe(true);
        expect(await resume?.native.lookupRootSession?.(randomUUID(), cwd)).toBe(false);
      }
      expect(await resume?.finish?.()).toBe(true);
      expect(await restarted.lifecycle.reconcileConversationScopes({
        runRoot: join(workspaceRoot, 'run_first'), runId: 'run_first', tenant: 'tenant'
      })).toBe(true);
      await expect(lstat(scope)).rejects.toMatchObject({ code: 'ENOENT' });
    });
  });

  it('reclaims an interrupted lease only from a matching durable receipt', async () => {
    await fixture(async ({ host, base, workspaceRoot, input }) => {
      const work = await input('run_interrupted');
      const launch = createNativeHistoryLaunch(host, () => true);
      const opened = await (await launch.admit(work))?.open();
      const writer = await nativeHistoryLeaseOwner(host.homes.codex);
      expect(writer).not.toBeNull();
      const restart = createNativeHistoryLaunch(host, () => true);
      const evidence = join(base, writer!.writerIdentity + '.sealed');
      const check = () => restart.lifecycle.reconcileConversationScopes({
        runRoot: join(workspaceRoot, writer!.runId), runId: writer!.runId, tenant: writer!.tenant
      });
      const receipt = { protocol: 'autocatalyst.native-history.v1', ...writer, state: 'sealed_and_exited' };
      await writeFile(evidence, JSON.stringify({ ...receipt, descendantGroup: 'other-group' }));
      await restart.recover();
      expect(await check()).toBe(false);
      expect(await nativeHistoryLeaseOwner(host.homes.codex)).not.toBeNull();
      expect(await (await restart.admit(work))?.open()).toBeUndefined();
      const other = await (await restart.admit(await input('run_other', 'claude')))?.open();
      expect(await other?.finish?.()).toBe(true);
      await writeFile(evidence, JSON.stringify(receipt));
      await restart.recover();
      expect(await check()).toBe(true);
      await expect(lstat(join(workspaceRoot, writer!.runId, privateConversationDirectory, opened!.storageScope)))
        .rejects.toMatchObject({ code: 'ENOENT' });
    });
  });

  it('does not provide reserved history authority to an ordinary cold writer of the same run and generation', async () => {
    await fixture(async ({ host, input }) => {
      const retained = await input('run_scope');
      const launch = createNativeHistoryLaunch(host, () => true);
      const supervised = await (await launch.admit(retained))?.open();
      expect(supervised?.native.supervisedProcess).toBeDefined();
      const ordinary = { ...retained, profile: { ...retained.profile, adapterId: codexAgentAdapterId } };
      expect(await launch.admit(ordinary)).toBeUndefined();
      expect(await supervised?.finish?.()).toBe(true);
      expect(await launch.admit(ordinary)).toBeUndefined();
    });
  });

  it('cannot supervise an ephemeral Codex turn with the existing retained launch grant', async () => {
    await fixture(async ({ host, base, input, workspaceRoot }) => {
      const work = await input('run_fresh');
      const original = work.environment;
      const ws = original.workspace;
      if (ws.shape !== 'two_roots') throw new Error('Expected two roots.');
      const hostRepository = join(base, 'host');
      await mkdir(hostRepository);
      const git = promisify(execFile);
      const options = { cwd: hostRepository, timeout: 5000,
        env: { PATH: process.env['PATH'], GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' } };
      await git('git', ['init', '-b', 'main', '--template='], options);
      await git('git', ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test',
        '-c', 'commit.gpgSign=false', 'commit', '--allow-empty', '-m', 'base'], options);
      await rmdir(ws.repoRoot);
      await git('git', ['worktree', 'add', '-b', ws.branchName, ws.repoRoot], options);

      const binary = join(base, 'native.cjs');
      const trace = join(base, 'launch.jsonl');
      const fixtureScript = await readFile(new URL('./fixtures/checkout-writer-launch.cjs', import.meta.url), 'utf8');
      await writeFile(binary, '#!' + process.execPath + '\n' + fixtureScript);
      const environment = { ...original, toolPolicy: { ...original.toolPolicy, allowedTools: ['shell'] },
        context: { ...original.context, task: { ...original.context.task, inputs: { role: 'implementer' } } } };
      const generation = await reviewedWorkspaceProof(environment, workspaceRoot, hostRepository);
      if (!generation) throw new Error('Expected a new attributable worktree.');
      const profile: ResolvedAgentRunnerProfile = {
        ...work.profile, mode: 'agent', profileName: 'fixture', connectionMechanism: 'process_environment',
        model: { provider: 'openai', model: 'fixture' }, endpoint: {}, inferenceSettings: {}
      };
      const launch = createNativeHistoryLaunch(host, build => build.confinementBuild === 'scripted');
      const freshHandoff = 'Durable handoff: continue from the saved fixture checkpoint.';
      const registry = registerImplementerDispositionsResultContract(createStepResultContractRegistry());
      async function execute(prepareConversation: () => Promise<NativeConversationTurn>) {
        const adapter = createCodexAgentAdapter({ authentication: 'business_sign_in', codexBinary: binary });
        const telemetryContext = { runId: environment.context.run.id, step: 'implementation.build', role: 'implementer' };
        const connection = await createAgentConnection({
          profile, telemetryContext, credentialReference: { required: false },
          credentialResolver: { async resolveCredential() { throw new Error('Unexpected credential lookup.'); } }
        });
        const entry = createExecutionEntryPoint({
          runner: createAgentOrchestratorRunner({ adapter, profile, telemetryContext, connection }),
          materialize: async () => environment,
          resultValidation: { mode: 'scratch_file', contractRegistry: registry, step: 'implementation.build',
            schemaId: IMPLEMENTER_DISPOSITIONS_SCHEMA_ID, resultFile: 'fixture-result.json' }
        });
        const events = [];
        for await (const event of entry.execute({ context: environment.context, attemptId: 'sess_' + randomUUID(),
          freshHandoff, prepareConversation, signal: AbortSignal.timeout(5000) })) events.push(event);
        expect(events.at(-1)).toMatchObject({ type: 'runner_terminal_result', result: { directive: 'advance' } });
      }
      async function readTrace() {
        return (await readFile(trace, 'utf8')).trim().split('\n').map(line => JSON.parse(line) as unknown);
      }

      // Same business profile and worktree in both routes. The existing fresh route
      // spends its auth probe and writable submission outside the supervisor.
      await execute(() => launch.protectFresh(createFreshConversationResolver())(environment, profile));
      const freshTrace = await readTrace();
      expect(freshTrace).toEqual([
        { method: 'initialize', cwd: ws.repoRoot, home: null, writer: null },
        { method: 'initialize', cwd: ws.repoRoot, home: null, writer: null },
        { method: 'thread/start', ephemeral: true },
        { method: 'turn/start', prompt: expect.stringContaining(freshHandoff) }
      ]);
      expect(await nativeHistoryLeaseOwner(host.homes.codex)).toBeNull();

      // Positive control for reachability of the existing supervisor. With no resume handle,
      // it still uses the retained login and turns persistence on. It is not the approved fresh path.
      const opened = await (await launch.admit({ ...work, environment, profile, generation }))?.open();
      if (!opened) throw new Error('Expected an available scripted retained launch.');
      try {
        const owner = await nativeHistoryLeaseOwner(host.homes.codex);
        expect(owner).toMatchObject({ generation, runId: environment.context.run.id });
        await execute(async () => ({ ...opened.native, mode: 'retained', completed() {} }));
        expect((await readTrace()).slice(freshTrace.length)).toEqual([
          { method: 'initialize', cwd: ws.repoRoot, home: host.homes.codex, writer: owner?.writerIdentity },
          { method: 'thread/start', ephemeral: false },
          { method: 'turn/start', prompt: expect.stringContaining(freshHandoff) }
        ]);
      } finally {
        await opened.finish?.();
      }
    });
  }, 15_000);

  it('protects fresh fallback and pinned publication copies without assigning a lease', async () => {
    await fixture(async ({ host, workspaceRoot, input }) => {
      const { environment, profile } = await input('run_final');
      const launch = createNativeHistoryLaunch({ ...host, supervisor: undefined });
      const fresh = launch.protectFresh(async () => ({ mode: 'fresh_only', verifiedNonPersistence: false }));
      const runRoot = join(workspaceRoot, 'run_final');
      const ws = environment.workspace;
      if (ws.shape !== 'two_roots') throw new Error('Expected two roots.');
      const reviewRoot = join(ws.scratchRoot, 'publication-review-test');
      const { context } = environment;
      const isolated = { ...environment,
        context: { ...context, run: { ...context.run, currentStep: 'pr.finalize' } },
        workspace: { shape: 'scratch_only' as const, scratchRoot: reviewRoot, workspaceRoots: [reviewRoot] }
      };
      expect(await fresh(isolated, profile)).toEqual({ mode: 'fresh_only', verifiedNonPersistence: false,
        protectedHistoryRoots: [host.homes.codex, host.homes.claude, join(runRoot, privateConversationDirectory)] });
      const localOnly = createNativeHistoryLaunch({ supervisor: undefined, homes: { codex: undefined, claude: undefined } });
      await mkdir(join(runRoot, privateConversationDirectory));
      const freshLocalOnly = localOnly.protectFresh(async () => ({ mode: 'fresh_only', verifiedNonPersistence: false }));
      expect((await freshLocalOnly(isolated, profile))?.protectedHistoryRoots)
        .toEqual([join(runRoot, privateConversationDirectory)]);
      const sourceRoot = join(reviewRoot, 'source');
      expect((await freshLocalOnly({
        ...environment,
        context: { ...context, run: { ...context.run, currentStep: 'docs.update' } },
        workspace: { ...ws, scratchRoot: reviewRoot, repoRoot: sourceRoot, workspaceRoots: [sourceRoot, reviewRoot] }
      }, profile))?.protectedHistoryRoots)
        .toEqual([join(runRoot, privateConversationDirectory)]);
      await expect(fresh({ ...environment, environment: {
        ...environment.environment, variables: { CODEX_HOME: host.homes.codex }
      } }, profile)).rejects.toThrow('Fresh native login is not isolated');
      expect(await nativeHistoryLeaseOwner(host.homes.codex)).toBeNull();
    });
  });
});
