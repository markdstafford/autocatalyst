import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import type { ExecutionContext } from '@autocatalyst/api-contract';
import { createCodexAgentAdapter } from '@autocatalyst/codex-agent-adapter';
import {
  createAgentConnection, createAgentRunnerFactory, createStepResultContractRegistry,
  getAgentProviderAdapterKey, IMPLEMENTER_DISPOSITIONS_SCHEMA_ID, registerImplementerDispositionsResultContract
} from '@autocatalyst/execution';
import { describe, expect, it, vi } from 'vitest';
import { createRunWorkspaceGitPort } from './run-workspace-git-port.js';
import { createDelegatingExecutionEntryPoint, createExplicitProfileResolver } from './server.js';

const exec = promisify(execFile);
const runId = 'fixture-run';
const tenant = 'fixture-tenant';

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
      binary, repoRoot, scratchRoot, git, dispose,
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
        expect(await present(join(scratchRoot, 'writer-ready'))).toBe(true);
        expect(await present(join(scratchRoot, 'writer-closed'))).toBe(false);
        expect(await readFile(sentinel, 'utf8')).toBe('base\n');
        expect(await git('--no-optional-locks', 'status', '--porcelain')).toBe('');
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

describe('checkout writer custody evidence (#270)', () => {
  it('admits a legacy host commit after a cold turn closes while a descendant still holds the checkout', async () => {
    const fixture = await checkoutFixture();
    try {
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
      const branchName = await fixture.git('branch', '--show-current');
      const workspaceRoots = [repoRoot, scratchRoot];
      const entryPoint = createDelegatingExecutionEntryPoint({
        factory, registry: registerImplementerDispositionsResultContract(createStepResultContractRegistry()),
        materialize: async context => ({
          context, workspace: { shape: 'two_roots', repoRoot, scratchRoot, branchName, provisionedBaseRef: 'HEAD', workspaceRoots },
          environment: { variables: {}, secretVariableNames: [] }, toolPolicy: { allowedTools: ['shell'], workspaceRoots },
          skills: context.skills, capabilities: {
            shell: { kind: 'bash', available: true }, paths: { repoRoot, scratchRoot }, lsp: { requested: false, available: false }
          }
        })
      });
      // This is the ordinary cold launch: no retained conversation, supervisor
      // reservation, or sealed-and-exited receipt. Only the binary is substituted.
      const events = [];
      for await (const event of entryPoint.execute({ context, signal: AbortSignal.timeout(10_000) })) events.push(event);
      expect(events.at(-1)).toMatchObject({
        type: 'runner_terminal_result', result: { directive: 'advance' },
        resultContract: { schemaId: IMPLEMENTER_DISPOSITIONS_SCHEMA_ID }, sessionMetadata: { outcome: 'succeeded' }
      });
      await fixture.assertParentExitedWhileWriterWaits();

      const before = await fixture.git('rev-parse', 'HEAD');
      await writeFile(join(repoRoot, 'host.txt'), 'host edit\n');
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
});
