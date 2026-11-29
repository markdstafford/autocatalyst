import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { DOCS_MAX_TEXT_BYTES, type DocsUpdateResult } from '@autocatalyst/api-contract';
import { docsDigest, type DocDiffProposal, type DocsGitOperation } from '@autocatalyst/core';
import { afterEach, expect, it } from 'vitest';
import { createDocsGit } from './docs-git.js';

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map(root => rm(root, { recursive: true, force: true })));
});
const empty: DocsUpdateResult = { agentEdits: [], humanEdits: [], dispositions: [] };

async function fixture() {
  const allowedRoot = await mkdtemp(join(tmpdir(), 'docs-git-'));
  dirs.push(allowedRoot);
  const root = join(allowedRoot, 'repo');
  const branch = 'main';
  const workspace = { root, branch };
  await mkdir(join(root, 'context-agent'), { recursive: true });
  await mkdir(join(allowedRoot, 'scratch'));
  await mkdir(join(root, 'context-human/concepts'), { recursive: true });
  const git = async (...args: string[]) => (await promisify(execFile)('git', args, { cwd: root })).stdout.trim();
  await git('init', '-b', branch);
  await git('config', 'user.name', 'Test');
  await git('config', 'user.email', 'test@test.invalid');
  await writeFile(join(root, 'context-agent/Guide.md'), 'Before\n', { mode: 0o755 });
  await writeFile(join(root, 'context-human/concepts/old.md'), 'Old\n');
  await symlink('concepts', join(root, 'context-human/adrs'));
  await git('add', '.');
  await git('commit', '-m', 'Fixture');
  return { git, root, workspace, port: createDocsGit(async () => allowedRoot), head: await git('rev-parse', 'HEAD') };
}

it('rejects ownership, aliases, symlink ancestors, duplicate paths, unchanged operations and excessive bytes', async () => {
  const { git, port, head, workspace } = await fixture();
  const invalid: DocsUpdateResult[] = [
    { ...empty, humanEdits: [{ path: 'context-human/specs/no.md', operation: 'add', text: 'No' }] },
    { ...empty, humanEdits: [{ path: 'context-human/adrs/no.md', operation: 'add', text: 'No' }] },
    { ...empty, humanEdits: [{ path: 'context-human/concepts/old.md/no.md', operation: 'add', text: 'No' }] },
    { ...empty, humanEdits: [{ path: 'context-human/concepts/../concepts/no.md', operation: 'add', text: 'No' }] },
    { ...empty, humanEdits: [{ path: 'context-human/spec.md', operation: 'delete' }] },
    { ...empty, agentEdits: [{ path: 'context-agent/guide.md', operation: 'add', text: 'No' }] },
    { ...empty, agentEdits: [{ path: 'context-agent/Guide.md', operation: 'replace', text: 'Before\n' }] },
    { ...empty, agentEdits: [{ path: 'context-agent/Guide.md', operation: 'delete' }, { path: 'context-agent/Guide.md', operation: 'delete' }] },
    { ...empty, agentEdits: [{ path: 'context-agent/Guide.md', operation: 'replace', text: 'x'.repeat(DOCS_MAX_TEXT_BYTES) }] }
  ];
  for (const result of invalid) await expect(port.prepare(workspace, head, result)).rejects.toThrow();
  expect(await git('rev-parse', 'HEAD')).toBe(head);
  expect(await git('status', '--porcelain')).toBe('');
});

it('constructs a human-only immutable diff, preserves modes and verifies the exact apply', async () => {
  const { port, head, workspace, git, root } = await fixture();
  const prepared = await port.prepare(workspace, head, {
    ...empty,
    agentEdits: [{ path: 'context-agent/Guide.md', operation: 'replace', text: 'Agent\n' }],
    humanEdits: [
      { path: 'context-human/concepts/new.md', operation: 'add', text: '\uFEFFNew\n' },
      { path: 'context-human/concepts/old.md', operation: 'delete' }
    ]
  });
  const agent = prepared.agent!;
  expect(prepared.diff).not.toContain('context-agent');
  expect(prepared.diff).toContain('new file mode 100644');
  expect(prepared.diff).toContain('deleted file mode 100644');
  const proposal: DocDiffProposal = {
    runId: 'r', tenant: 't', id: 'p', producerStepId: 'producer', approvalStepId: 'approval',
    branch: workspace.branch, implementationSha: head, reviewBaseSha: agent.commit, createdAt: new Date().toISOString(),
    manifest: prepared.manifest, diff: prepared.diff, digest: docsDigest(agent.commit, prepared.manifest)
  };
  const scope = { runId: 'r', tenant: 't', branch: workspace.branch, approvalStepId: 'approval' };
  const op: DocsGitOperation = { ...scope, ...agent, id: 'a', stepId: 'producer', parent: head, kind: 'agent_apply',
    transition: { proposal }, gate: { kind: 'docs_gate', proposalId: proposal.id, declinedHumanIds: [],
      basis: { approvalStepId: 'approval', branch: workspace.branch, implementationSha: head, comparisonSha: head, baseline: agent.commit } }
  };
  await expect(port.apply(workspace, op)).resolves.toBe('completed');
  expect(await git('ls-tree', 'HEAD', 'context-agent/Guide.md')).toMatch(/^100755/u);
  await expect(port.prepareHuman(workspace, { ...proposal, diff: '' })).rejects.toThrow();
  const human = await port.prepareHuman(workspace, proposal);
  const operation: DocsGitOperation = { ...scope, ...human, id: 'h', stepId: 'gate', parent: agent.commit, kind: 'human_apply',
    transition: { reference: { proposalId: 'p', gateStepId: 'gate' } }, approver: { kind: 'human', id: 'reviewer', tenantId: 't' },
    publication: { kind: 'docs_publication', proposalId: 'p', gateStepId: 'gate', approvalStepId: 'approval', outcome: 'approved', sourceSha: human.commit }
  };
  await expect(port.apply(workspace, operation, false)).resolves.toBe('not_applied');
  await expect(port.apply(workspace, operation)).resolves.toBe('completed');
  await expect(port.apply(workspace, operation, false)).resolves.toBe('completed');
  expect(await git('rev-parse', 'HEAD')).toBe(human.commit);
  expect(await readFile(join(root, 'context-human/concepts/new.md'), 'utf8')).toBe('\uFEFFNew\n');
  await git('commit', '--allow-empty', '-m', 'Unrecognized head');
  await expect(port.apply(workspace, operation, false)).resolves.toBe('pending');
});
