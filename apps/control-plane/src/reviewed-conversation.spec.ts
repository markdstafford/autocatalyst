import { execFile } from 'node:child_process';
import { mkdtemp, mkdir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it, vi } from 'vitest';
import { claudeAgentAdapterId, claudeSubscriptionAdapterId } from '@autocatalyst/claude-agent-adapter';
import { agentSandboxMappingRevision, type MaterializedExecutionEnvironment, type ResolvedAgentRunnerProfile } from '@autocatalyst/execution';
import { allowsRetention, canCommitFreshBuildConversation, createFreshConversationResolver, reviewedExecutionCompatibility, reviewedScopeDigest, reviewedWorkspaceProof, type RetentionBuild } from './reviewed-conversation.js';
import { ReviewedLiveConversations } from './reviewed-live-conversations.js';
import { createHash } from 'node:crypto';

const exec = promisify(execFile);
describe('reviewed conversation admission', () => {
  it('inspects only the same tenant, run and role without opening or verifying a lease', () => {
    const live = new ReviewedLiveConversations();
    const tenant = 'tenant-a';
    const runId = 'run-a';
    const key = (role: string) => createHash('sha256').update(JSON.stringify([tenant, runId, 'implementation.build', role])).digest('hex');
    const verifyWorkspace = vi.fn(async () => true);
    const open = (role: string) => live.open({ key: key(role), run: runId, generation: 'workspace',
      compatibility: 'scope', verifyLaunch: verifyWorkspace, verifyWorkspace });
    try {
      open('reviewer');
      expect(canCommitFreshBuildConversation(live, { tenant, runId })).toBe(true);
      const implementer = open('implementer');
      expect(canCommitFreshBuildConversation(live, { tenant, runId })).toBe(false);
      expect(canCommitFreshBuildConversation(live, { tenant: 'tenant-b', runId })).toBe(true);
      expect(canCommitFreshBuildConversation(live, { tenant, runId: 'run-b' })).toBe(true);
      const resource = { close: vi.fn() };
      implementer.turn!.ready(resource);
      implementer.finish!(true);
      expect(canCommitFreshBuildConversation(live, { tenant, runId })).toBe(false);
      expect(verifyWorkspace).not.toHaveBeenCalled();
      expect(resource.close).not.toHaveBeenCalled();
      expect(open('implementer').turn?.resource).toBe(resource);
    } finally { live.close(); }
  });
  it('fences an otherwise identical retained opt-in conversation after a mapping revision bump', () => {
    const digest = (revision: number) => reviewedExecutionCompatibility({
      skills: [], capabilities: {} as MaterializedExecutionEnvironment['capabilities'],
      toolPolicy: { allowedTools: ['shell'], workspaceRoots: ['/fixture/repo'],
        agentSandbox: { network: 'off', allowLocalBinding: true }, agentSandboxMapping: { revision } }
    }, { adapter: 'codex-app-server', runtime: 'codex:0.171.0:darwin:arm64' });
    const live = new ReviewedLiveConversations();
    const verify = async () => true;
    const scope = { key: 'build/implementer', run: 'run', generation: 'repo', verifyLaunch: verify, verifyWorkspace: verify };
    const original = live.open({ ...scope, compatibility: digest(agentSandboxMappingRevision) });
    const old = { close: vi.fn() };
    original.turn!.ready(old);
    original.finish!(true);
    const next = live.open({ ...scope, compatibility: digest(agentSandboxMappingRevision + 1) });
    expect(next.reason).toBe('scope_changed');
    expect(next.turn?.resource).toBeUndefined();
    expect(old.close).toHaveBeenCalledOnce();
    live.close();
  });

  it('uses the verified fresh option only for the exact resolved Claude launch build', async () => {
    const subscriptionBuild = 'subscription:0.3.177:2.1.328:darwin:arm64';
    const env = { PATH: '/fixture/bin' };
    const environment = { environment: { variables: env } } as unknown as MaterializedExecutionEnvironment;
    const subscription = { providerKind: 'anthropic', adapterId: claudeSubscriptionAdapterId } as ResolvedAgentRunnerProfile;
    const apiKey = { ...subscription, adapterId: claudeAgentAdapterId };
    const readBuild = vi.fn(async (auth: 'subscription' | 'api_key') =>
      auth === 'subscription' ? subscriptionBuild : 'api_key:0.3.177:2.1.177:darwin:arm64');
    const resolve = createFreshConversationResolver(new Set([subscriptionBuild]), readBuild);

    expect(await resolve(environment, subscription)).toEqual({ mode: 'fresh_only', verifiedNonPersistence: true });
    expect(readBuild).toHaveBeenCalledWith('subscription', env);
    expect(await resolve(environment, apiKey)).toEqual({ mode: 'fresh_only', verifiedNonPersistence: false });
    expect(readBuild).toHaveBeenCalledWith('api_key', env);
    expect(await resolve(environment, { ...subscription, providerKind: 'codex' })).toEqual({
      mode: 'fresh_only', verifiedNonPersistence: false
    });
    expect(await resolve(environment)).toEqual({ mode: 'fresh_only', verifiedNonPersistence: false });
    expect(readBuild).toHaveBeenCalledTimes(2);

    const resolveReleaseBuild = createFreshConversationResolver(undefined, readBuild);
    expect(await resolveReleaseBuild(environment, subscription)).toEqual({
      mode: 'fresh_only', verifiedNonPersistence: true
    });
    expect(await resolveReleaseBuild(environment, apiKey)).toEqual({
      mode: 'fresh_only', verifiedNonPersistence: false
    });
  });

  it('requires an exact release, including adapter, native runtime, confinement and authentication', () => {
    const exact: RetentionBuild = { provider: 'claude', adapterBuild: 'adapter', nativeBuild: 'runtime', confinementBuild: 'host', authMode: 'subscription' };
    expect(allowsRetention(exact)).toBe(false);
    expect(allowsRetention(exact, [exact])).toBe(true);
    for (const [dimension, value] of Object.entries({
      provider: 'codex', adapterBuild: 'upgrade', nativeBuild: 'patch', confinementBuild: 'new-host', authMode: 'api_key'
    })) expect(allowsRetention({ ...exact, [dimension]: value }, [exact])).toBe(false);
  });

  it('hashes the stable contract and deliverable, not the current revision or publication binding', () => {
    const first = { step: 'implementation.build', role: 'implementer', workflow: { id: 'feature', rev: 2 },
      workItemId: 'topic-x', deliverable: ['test/repo', 'feature/work'] } as const;
    expect(reviewedScopeDigest(first)).toBe(reviewedScopeDigest({ ...first, workflow: { rev: 2, id: 'feature' } }));
    expect(reviewedScopeDigest(first)).not.toBe(reviewedScopeDigest({ ...first, workflow: { ...first.workflow, rev: 3 } }));
    expect(reviewedScopeDigest(first)).not.toBe(reviewedScopeDigest({ ...first, deliverable: ['test/repo', 'feature/another'] }));
    expect(reviewedScopeDigest({ ...first, workItemId: '' })).toBeUndefined();
    expect(reviewedScopeDigest({ ...first, deliverable: [] })).toBeUndefined();
  });

  it('proves both instances and rejects same-path scratch replacement or missing workspace roots', async () => {
    const base = await realpath(await mkdtemp(join(tmpdir(), 'continuity-workspace-')));
    const host = join(base, 'host');
    const root = join(base, 'managed');
    const runRoot = join(root, 'run_proof');
    const repoRoot = join(runRoot, 'repo');
    const scratchRoot = join(runRoot, 'scratch');
    const git = async (cwd: string, ...args: string[]) => exec('git', args, { cwd, env: {
      ...process.env, GIT_AUTHOR_NAME: 'Test', GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test', GIT_COMMITTER_EMAIL: 'test@example.com'
    } });
    try {
      await mkdir(host);
      await mkdir(scratchRoot, { recursive: true });
      await git(host, 'init', '-b', 'main');
      await git(host, 'commit', '--allow-empty', '-m', 'base');
      await git(host, 'worktree', 'add', '-b', 'feature/work', repoRoot);
      const environment = {
        context: { run: { id: 'run_proof' } }, workspace: {
          shape: 'two_roots', branchName: 'feature/work', repoRoot, scratchRoot
        }
      } as MaterializedExecutionEnvironment;
      const first = await reviewedWorkspaceProof(environment, root);
      expect(first).toEqual(expect.any(String));
      await writeFile(join(repoRoot, 'ordinary'), 'content');
      await git(repoRoot, 'add', 'ordinary');
      await git(repoRoot, 'commit', '-m', 'ordinary revision');
      expect(await reviewedWorkspaceProof(environment, root)).toBe(first);
      await rename(scratchRoot, scratchRoot + '-old');
      expect(await reviewedWorkspaceProof(environment, root)).toBeNull();
      await mkdir(scratchRoot);
      const replacement = await reviewedWorkspaceProof(environment, root);
      expect(replacement).toEqual(expect.any(String));
      expect(replacement).not.toBe(first);
      expect(await reviewedWorkspaceProof(environment, host)).toBeNull();
    } finally { await rm(base, { recursive: true, force: true }); }
  });
});
