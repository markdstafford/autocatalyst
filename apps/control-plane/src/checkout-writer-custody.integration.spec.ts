import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

import type { ExecutionContext } from '@autocatalyst/api-contract';
import { createCodexAgentAdapter } from '@autocatalyst/codex-agent-adapter';
import {
  createAgentConnection, createAgentRunnerFactory, createStepResultContractRegistry,
  getAgentProviderAdapterKey, IMPLEMENTER_DISPOSITIONS_SCHEMA_ID, registerImplementerDispositionsResultContract,
  type ExecutionEntryPointInput, type ExecutionBoundaryEvent
} from '@autocatalyst/execution';
import { describe, expect, it, vi } from 'vitest';
import { ReviewedLiveConversations } from './reviewed-live-conversations.js';
import { createRunWorkspaceGitPort } from './run-workspace-git-port.js';
import { createDelegatingExecutionEntryPoint, createExplicitProfileResolver } from './server.js';

const exec = promisify(execFile);
const runId = 'fixture-run';
const tenant = 'fixture-tenant';
const ownerRoot = process.env['AC_CHECKOUT_WRITER_OWNER_ROOT'];

async function checkoutFixture() {
  const root = await mkdtemp(join(await realpath(tmpdir()), 'ac-writer-'));
  const repoRoot = join(root, 'repo');
  const scratchRoot = join(root, 'scratch');
  const sentinel = join(repoRoot, 'sentinel.txt');
  const git = async (...args: string[]) => (await exec('git', args, { cwd: repoRoot, timeout: 8_000 })).stdout.trim();
  async function dispose() {
    try {
      await writeFile(join(scratchRoot, 'cancel'), '').catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
      });
      if (await present(join(scratchRoot, 'writer-ready'))) await waitForWriterClose();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
  async function present(file: string) {
    return readFile(file).then(() => true, (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return false;
      throw error;
    });
  }
  async function waitForWriterClose() {
    await vi.waitFor(async () => expect(await present(join(scratchRoot, 'writer-closed'))).toBe(true), { timeout: 3_000 });
  }
  async function assertWriterWaiting() {
    expect(await present(join(scratchRoot, 'writer-ready'))).toBe(true);
    expect(await present(join(scratchRoot, 'writer-closed'))).toBe(false);
    expect(await readFile(sentinel, 'utf8')).toBe('base\n');
    expect(await git('--no-optional-locks', 'status', '--porcelain')).toBe('');
  }
  try {
    await mkdir(repoRoot);
    await mkdir(scratchRoot);
    await git('init', '--quiet', '--template=');
    await git('config', 'user.name', 'Custody fixture');
    await git('config', 'user.email', 'custody@example.test');
    await git('config', 'commit.gpgsign', 'false');
    await git('config', 'core.hooksPath', scratchRoot);
    await git('config', 'core.autocrlf', 'false');
    await writeFile(sentinel, 'base\n');
    await git('add', 'sentinel.txt');
    await git('commit', '-qm', 'fixture baseline');
    const parentScript = await readFile(new URL('./fixtures/checkout-writer.cjs', import.meta.url), 'utf8');
    const binary = join(root, 'checkout-writer.cjs');
    await writeFile(binary, `#!${process.execPath}\n${parentScript}`, { mode: 0o700 });
    const port = createRunWorkspaceGitPort({ workspacesRoot: root });
    return {
      root, binary, repoRoot, scratchRoot, git, dispose, assertWriterWaiting,
      async installPostCommitHook() {
        await writeFile(join(root, 'post-commit'), '#!/bin/sh\nexec "$(dirname "$0")/checkout-writer.cjs" --git-hook\n', { mode: 0o700 });
        await git('config', 'core.hooksPath', root);
      },
      commit: (message: string) => port.commitFiles({ runId, workspaceRepoRoot: repoRoot, message }),
      async assertParentExitedWhileWriterWaits() {
        const pid = Number(await readFile(join(scratchRoot, 'parent-pid'), 'utf8'));
        expect(pid).toBeGreaterThan(1);
        // Observe immediate-parent exit only. PID absence says nothing about the
        // already-open writer handle acknowledged by the descendant.
        await vi.waitFor(() => {
          expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }));
        }, { timeout: 3_000 });
        await assertWriterWaiting();
      },
      async releaseWriter() {
        await writeFile(join(scratchRoot, 'release'), '');
        await waitForWriterClose();
        expect(await readFile(sentinel, 'utf8')).toBe('late\n');
        expect(await git('--no-optional-locks', 'status', '--porcelain')).toBe('M sentinel.txt');
      }
    };
  } catch (error) {
    await dispose();
    throw error;
  }
}

async function sessionFixture(
  fixture: Pick<Awaited<ReturnType<typeof checkoutFixture>>, 'binary' | 'repoRoot' | 'scratchRoot'>,
  mode: 'finish' | 'wait' | 'transport-loss' = 'finish'
) {
  const { repoRoot, scratchRoot } = fixture;
  const adapter = createCodexAgentAdapter({ codexBinary: fixture.binary });
  const adapters = new Map([[getAgentProviderAdapterKey(adapter.providerKind, adapter.adapterId), adapter]]);
  const factory = createAgentRunnerFactory({
    adapters,
    resolveProfile: createExplicitProfileResolver({
      registry: adapters, defaultProviderProfileId: 'fixture-profile',
      listRecords: async () => [{
        id: 'fixture-profile', kind: 'provider_profile', tenant, providerKind: adapter.providerKind, adapterId: adapter.adapterId,
        settings: { profileName: 'fixture', model: { provider: 'openai', model: 'fixture' } },
        createdAt: '2026-12-14T00:00:00.000Z', updatedAt: '2026-12-14T00:00:00.000Z'
      }]
    }),
    createConnection: input => createAgentConnection({
      ...input, credentialResolver: { resolveCredential: async () => { throw new Error('Unexpected credential lookup'); } }
    })
  });
  const context: ExecutionContext = {
    run: { id: runId, tenant, workKind: 'enhancement', currentStep: 'implementation.build' },
    task: { prompt: 'Emit the fixture result.', inputs: { role: 'implementer' } },
    workspaceIntent: { shape: 'none' }, // Fixture supplies an already materialized checkout below.
    secretBindings: [], toolPolicy: { allowedTools: ['shell'], workspaceScope: 'declared_workspace' },
    skills: { requested: [], resolved: [] },
    capabilityRequirements: { shell: { kind: 'bash', required: false }, paths: { canonicalWorkspacePaths: true }, lsp: { requested: false } }
  };
  const branchName = (await exec('git', ['branch', '--show-current'], { cwd: repoRoot })).stdout.trim();
  const workspaceRoots = [repoRoot, scratchRoot];
  const entryPoint = createDelegatingExecutionEntryPoint({
    factory, registry: registerImplementerDispositionsResultContract(createStepResultContractRegistry()),
    materialize: async context => ({
      context, workspace: { shape: 'two_roots', repoRoot, scratchRoot, branchName, provisionedBaseRef: 'HEAD', workspaceRoots },
      environment: { variables: { AC_WRITER_FIXTURE_MODE: mode }, secretVariableNames: [] }, toolPolicy: { allowedTools: ['shell'], workspaceRoots },
      skills: context.skills, capabilities: {
        shell: { kind: 'bash', available: true }, paths: { repoRoot, scratchRoot }, lsp: { requested: false, available: false }
      }
    })
  });
  return async (input: Omit<ExecutionEntryPointInput, 'context'> = {}) => {
    const events = [];
    const signal = AbortSignal.any([AbortSignal.timeout(20_000), ...(input.signal ? [input.signal] : [])]);
    for await (const event of entryPoint.execute({ ...input, context, signal })) events.push(event);
    return events.at(-1);
  };
}

function expectSuccess(event: ExecutionBoundaryEvent | undefined) {
  expect(event).toMatchObject({
    type: 'runner_terminal_result', result: { directive: 'advance' },
    resultContract: { schemaId: IMPLEMENTER_DISPOSITIONS_SCHEMA_ID }, sessionMetadata: { outcome: 'succeeded' }
  });
}

function waitForTurn(scratchRoot: string, turn: number) {
  return vi.waitFor(async () => {
    const pid = await readFile(join(scratchRoot, `fixture-turn-${turn}`), 'utf8');
    expect(pid).toMatch(/^[1-9]\d+$/u);
    return pid;
  }, { timeout: 10_000 });
}

// The restart case kills this disposable service composition, not the test
// harness or any shared service. A thread pool keeps the owner in this PID.
it.skipIf(!ownerRoot)('isolated checkout session-owner process fixture', async () => {
  const root = ownerRoot!;
  const scratchRoot = join(root, 'scratch');
  const run = await sessionFixture({ binary: join(root, 'checkout-writer.cjs'), repoRoot: join(root, 'repo'), scratchRoot }, 'wait');
  await writeFile(join(scratchRoot, 'owner-pid'), String(process.pid));
  await run();
  throw new Error('The session-owner fixture should be stopped by the parent test');
}, 25_000);

describe('checkout writer custody evidence (#270)', () => {
  it('admits a legacy host commit after a cold turn closes while a descendant still holds the checkout', async () => {
    const fixture = await checkoutFixture();
    try {
      // This is the ordinary cold launch: no retained conversation, supervisor
      // reservation, or sealed-and-exited receipt. Only the binary is substituted.
      expectSuccess(await (await sessionFixture(fixture))());
      await fixture.assertParentExitedWhileWriterWaits();

      const before = await fixture.git('rev-parse', 'HEAD');
      await writeFile(join(fixture.repoRoot, 'host.txt'), 'host edit\n');
      const commit = await fixture.commit('host mutation');
      const after = await fixture.git('rev-parse', 'HEAD');
      expect(after).not.toBe(before);
      expect(commit).toMatchObject({ commitSha: after, changedFilePaths: ['host.txt'] });
      expect(await fixture.git('show', 'HEAD:host.txt')).toBe('host edit');
      await fixture.releaseWriter();
      expect(await fixture.git('show', 'HEAD:sentinel.txt')).toBe('base');
    } finally {
      await fixture.dispose();
    }
  }, 25_000);

  it('returns from an ordinary host commit while a post-commit helper still holds a writable handle', async () => {
    const fixture = await checkoutFixture();
    try {
      await fixture.installPostCommitHook();
      await writeFile(join(fixture.repoRoot, 'host.txt'), 'host edit\n');
      const commit = await fixture.commit('commit with test hook');
      expect(commit).toMatchObject({ commitSha: await fixture.git('rev-parse', 'HEAD'), changedFilePaths: ['host.txt'] });
      await fixture.assertParentExitedWhileWriterWaits();
      await fixture.releaseWriter();
    } finally {
      await fixture.dispose();
    }
  }, 25_000);

  it('reuses a live resource across an inter-turn commit; stopping it prevents reuse without draining the handle', async () => {
    const fixture = await checkoutFixture();
    const live = new ReviewedLiveConversations();
    const scope = {
      key: 'fixture-build-implementer', run: runId, generation: 'fixture-generation', compatibility: 'fixture-route',
      verifyLaunch: async () => true, verifyWorkspace: async () => true
    };
    try {
      const run = await sessionFixture(fixture);
      const first = live.open(scope);
      expect(first.reason).toBe('no_prior');
      expectSuccess(await run({ nativeConversation: first.turn! }));
      first.finish!(true);
      await fixture.assertWriterWaiting();
      await writeFile(join(fixture.repoRoot, 'host.txt'), 'between turns\n');
      const commit = await fixture.commit('inter-turn host commit');
      expect(commit).toMatchObject({ commitSha: await fixture.git('rev-parse', 'HEAD'), changedFilePaths: ['host.txt'] });

      const second = live.open(scope);
      expect(second).toMatchObject({ reason: 'compatible', id: first.id });
      expect(second.turn?.resource).toBeDefined();
      expectSuccess(await run({ nativeConversation: second.turn! }));
      second.finish!(true);
      expect(await waitForTurn(fixture.scratchRoot, 2)).toBe(await waitForTurn(fixture.scratchRoot, 1));

      const next = live.open(scope);
      expect(next.turn?.resource).toBe(second.turn?.resource);
      next.turn!.resource!.close();
      await expect(run({ nativeConversation: next.turn! })).rejects.toMatchObject({
        name: 'PreTerminalRunnerFailure',
        cause: { name: 'NativeResumeRefused', decision: 'transport_closed', launched: false }
      });
      next.finish!(false);
      await fixture.assertParentExitedWhileWriterWaits();
      // Removing pathname write permission does not revoke an already-open fd.
      await chmod(join(fixture.repoRoot, 'sentinel.txt'), 0o400);
      await fixture.releaseWriter();
    } finally {
      live.close();
      await fixture.dispose();
    }
  }, 25_000);

  it.each(['cancel', 'transport-loss'] as const)('does not get evidence of writer stop after %s following submission', async stop => {
    const fixture = await checkoutFixture();
    const controller = new AbortController();
    const session = (async () => {
      try {
        const run = await sessionFixture(fixture, stop === 'cancel' ? 'wait' : 'transport-loss');
        return { event: await run({ signal: controller.signal }) };
      } catch (error) { return { error }; }
    })();
    try {
      await waitForTurn(fixture.scratchRoot, 1);
      if (stop === 'cancel') {
        controller.abort();
        expect(await session).toMatchObject({ event: { type: 'runner_terminal_result', outcome: 'cancelled' } });
      } else {
        await writeFile(join(fixture.scratchRoot, 'drop-transport'), '');
        expect(await session).toMatchObject({
          error: { name: 'PreTerminalRunnerFailure', cause: { code: 'process_launch_failed' } }
        });
      }
      await fixture.assertParentExitedWhileWriterWaits();
      await fixture.releaseWriter();
    } finally {
      controller.abort();
      await session;
      await fixture.dispose();
    }
  }, 25_000);

  it('another service process can commit after owner process death while the previous handle can still write', async () => {
    const cli = join(dirname(createRequire(import.meta.url).resolve('vitest/package.json')), 'vitest.mjs');
    const file = fileURLToPath(import.meta.url);
    const fixture = await checkoutFixture();
    const owner = spawn(process.execPath, [cli, 'run', file, '--pool=threads', '-t', 'isolated checkout session-owner process fixture'], {
      cwd: fileURLToPath(new URL('..', import.meta.url)),
      env: { ...process.env, AC_CHECKOUT_WRITER_OWNER_ROOT: fixture.root }, stdio: 'ignore'
    });
    const exited = once(owner, 'exit').then(([code, signal]) => ({ code, signal }), (error: unknown) => ({ error }));
    try {
      await waitForTurn(fixture.scratchRoot, 1);
      expect(Number(await readFile(join(fixture.scratchRoot, 'owner-pid'), 'utf8'))).toBe(owner.pid);
      expect(owner.kill('SIGKILL')).toBe(true);
      expect(await exited).toEqual({ code: null, signal: 'SIGKILL' });
      await fixture.assertWriterWaiting();
      // A new service-side port targets the original checkout. The legacy
      // composition has no durable stop proof after the owner goes away.
      const replacement = createRunWorkspaceGitPort({ workspacesRoot: fixture.root });
      await writeFile(join(fixture.repoRoot, 'host.txt'), 'replacement commit\n');
      const result = await replacement.commitFiles({ runId, workspaceRepoRoot: fixture.repoRoot, message: 'replacement commit' });
      expect(result).toMatchObject({ commitSha: await fixture.git('rev-parse', 'HEAD'), changedFilePaths: ['host.txt'] });
      await fixture.releaseWriter();
    } finally {
      owner.kill('SIGKILL');
      await exited;
      await fixture.dispose();
    }
  }, 25_000);
});
