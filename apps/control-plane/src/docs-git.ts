import { spawn } from 'node:child_process';
import { lstat, mkdtemp, readFile, readdir, realpath, rm } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, sep } from 'node:path';
import {
  DOCS_MAX_DIFF_BYTES, DOCS_MAX_EDITS, DOCS_MAX_TEXT_BYTES, gitObjectIdSchema,
  type DocsEdit
} from '@autocatalyst/api-contract';
import {
  docsDigest, InvalidDocsResult,
  type DocsCandidate, type DocsGitPort, type DocsManifestEntry, type DocsWorkspace
} from '@autocatalyst/core';

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const decode = (bytes: Buffer) => utf8.decode(bytes);
const regular = (mode: string) => mode === '100644' || mode === '100755';
function inside(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel !== '' && rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel);
}
const alias = (path: string) => path.normalize('NFKC').toUpperCase().toLowerCase();
const invalid = (): never => { throw new InvalidDocsResult(); };

function git(root: string, args: readonly string[], options: { input?: string; index?: string; max?: number } = {}): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')));
    const child = spawn('git', ['--no-replace-objects', '-c', 'core.hooksPath=/dev/null',
      '-c', 'core.fsmonitor=false', '-c', 'core.autocrlf=false', '-c', 'core.quotePath=true',
      '-c', 'core.ignorestat=false', '-c', 'commit.gpgSign=false', ...args], {
      cwd: root, env: { ...env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0',
        ...(options.index ? { GIT_INDEX_FILE: options.index } : {}) }, stdio: ['pipe', 'pipe', 'ignore']
    });
    const chunks: Buffer[] = [];
    let size = 0;
    let overflow = false;
    child.stdout.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > (options.max ?? 16 * DOCS_MAX_TEXT_BYTES)) {
        overflow = true;
        child.kill();
      } else chunks.push(chunk);
    });
    const timer = setTimeout(() => child.kill('SIGKILL'), 15_000);
    child.once('error', reject);
    child.stdin.on('error', reject);
    child.stdin.end(options.input);
    child.once('close', code => {
      clearTimeout(timer);
      if (overflow) reject(new InvalidDocsResult());
      else if (code === 0) resolve(Buffer.concat(chunks));
      else reject(new Error('Documentation Git check failed.'));
    });
  });
}

const oid = (bytes: Buffer) => gitObjectIdSchema.parse(decode(bytes).trim());
const parts = (path: string) => path.split('/');
const prefixes = (path: string) => parts(path).map((_, index, all) => all.slice(0, index + 1).join('/'));

function validatePath(edit: DocsEdit, owner: 'agent' | 'human') {
  const { path } = edit;
  if (!path.endsWith('.md') || path !== path.normalize('NFC') ||
      /[\p{C}\\:*?"<>|]/u.test(path) || parts(path).some(part =>
        !part || Buffer.byteLength(part) > 255 || alias(part) === '.git' || /^git~[1-9]$/iu.test(part) ||
        /[. ]$/u.test(part) ||
        /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/iu.test(part))) invalid();
  if (owner === 'agent' ? !path.startsWith('context-agent/') :
    !(path === 'context-human/spec.md' ? edit.operation !== 'delete'
      : path.startsWith('context-human/concepts/') || path.startsWith('context-human/adrs/'))) invalid();
  if ('text' in edit && (edit.text.includes('\0') || Buffer.from(edit.text).toString('utf8') !== edit.text)) invalid();
}

type Entry = { mode: string; type: string; id: string };

async function listTree(root: string, base: string): Promise<Map<string, Entry>> {
  const raw = await git(root, ['ls-tree', '-rzt', '--full-tree', base]);
  const rows = new Map<string, Entry>();
  for (const row of decode(raw).split('\0').filter(Boolean)) {
    const tab = row.indexOf('\t');
    const [mode, type, id] = row.slice(0, tab).split(' ');
    if (!mode || !type || !id || tab < 0) return invalid();
    rows.set(row.slice(tab + 1), { mode, type, id });
  }
  return rows;
}

async function fileState(root: string, path: string) {
  try { return await lstat(join(root, path)); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; return null; }
}

async function assertFiles(root: string, base: string, entries: readonly DocsManifestEntry[], tree: Map<string, Entry>) {
  for (const entry of entries) {
    const spelled = parts(entry.path);
    let parent = root;
    for (const [index, name] of spelled.entries()) {
      const children = await readdir(parent).catch((error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') return [];
        throw error;
      });
      if (children.some(child => child !== name && alias(child) === alias(name))) invalid();
      if (index === spelled.length - 1) break;
      parent = join(parent, name);
      const fs = await fileState(dirname(parent), name);
      if (fs && !fs.isDirectory()) invalid();
    }
    const fs = await fileState(root, entry.path);
    if (entry.oldBlob === null ? fs !== null : !fs?.isFile()) invalid();
    if (entry.oldBlob !== null &&
      !(await readFile(join(root, entry.path))).equals(await git(root, ['cat-file', 'blob', entry.oldBlob],
        { max: DOCS_MAX_TEXT_BYTES }))) invalid();
    if (tree.get(entry.path)?.id !== (entry.oldBlob ?? undefined)) invalid();
    const attrs = decode(await git(root, ['check-attr', '-z', '--source=' + base, 'filter', 'working-tree-encoding', 'ident', 'eol', '--', entry.path]));
    const fields = attrs.split('\0');
    if (fields.some((value, index) => index % 3 === 2 && value !== 'unspecified' && value !== 'unset')) invalid();
  }
}

async function build(
  root: string, base: string, edits: readonly DocsEdit[], verifyFiles: boolean
): Promise<{ tree: string; entries: DocsManifestEntry[]; bytes: number }> {
  const before = await listTree(root, base);
  const names = new Map<string, string | null>();
  for (const key of before.keys()) {
    const folded = alias(key);
    names.set(folded, !names.has(folded) ? key : null);
  }
  const seen = new Set<string>();
  const entries: DocsManifestEntry[] = [];
  let bytes = 0;
  const scratch = join(dirname(root), 'scratch');
  if (!(await lstat(scratch)).isDirectory() || await realpath(scratch) !== join(await realpath(dirname(root)), 'scratch')) {
    throw new Error('Documentation scratch root is unavailable.');
  }
  const indexDir = await mkdtemp(join(scratch, 'docs-index-'));
  const index = join(indexDir, 'index');
  try {
    await git(root, ['read-tree', base], { index });
    for (const edit of [...edits].sort((a, b) => a.path < b.path ? -1 : a.path === b.path ? 0 : 1)) {
      const { path } = edit;
      const pathParts = prefixes(path);
      for (const prefix of pathParts) {
        const folded = alias(prefix);
        if (names.has(folded) && names.get(folded) !== prefix) invalid();
        names.set(folded, prefix);
      }
      if (seen.has(path) || pathParts.slice(0, -1).some(prefix => before.has(prefix) && before.get(prefix)?.type !== 'tree')) invalid();
      seen.add(path);
      const old = before.get(path);
      if (edit.operation === 'add' ? old !== undefined : old?.type !== 'blob' || !regular(old.mode)) invalid();
      if (old) {
        const oldText = await git(root, ['cat-file', 'blob', old.id], { max: DOCS_MAX_TEXT_BYTES });
        try { decode(oldText); } catch { invalid(); }
        if (oldText.includes(0)) invalid();
        bytes += oldText.length;
      }
      let newBlob: string | null = null;
      if ('text' in edit) {
        bytes += Buffer.byteLength(edit.text);
        if (bytes > DOCS_MAX_TEXT_BYTES) invalid();
        newBlob = oid(await git(root, ['hash-object', '-w', '--stdin'], { input: edit.text }));
        if (old?.id === newBlob) invalid();
        await git(root, ['update-index', '--add', '--cacheinfo', old?.mode ?? '100644', newBlob, path], { index });
      } else await git(root, ['update-index', '--force-remove', '--', path], { index });
      if (bytes > DOCS_MAX_TEXT_BYTES) invalid();
      entries.push({ ...edit, oldBlob: old?.id ?? null, newBlob });
    }
    if (verifyFiles) await assertFiles(root, base, entries, before);
    const tree = oid(await git(root, ['write-tree'], { index }));
    const after = await listTree(root, tree);
    const expected = new Map(before);
    for (const entry of entries) {
      if (entry.newBlob === null) expected.delete(entry.path);
      else expected.set(entry.path, { mode: before.get(entry.path)?.mode ?? '100644', type: 'blob', id: entry.newBlob });
    }
    const leaves = (map: Map<string, Entry>) => [...map].filter(([, value]) => value.type !== 'tree')
      .map(([path, value]) => JSON.stringify([path, value.mode, value.type, value.id])).sort();
    if (JSON.stringify(leaves(expected)) !== JSON.stringify(leaves(after))) invalid();
    return { tree, entries, bytes };
  } finally {
    await rm(indexDir, { recursive: true, force: true });
  }
}

async function diff(root: string, base: string, tree: string, max: number): Promise<string> {
  return decode(await git(root, ['diff', '--no-color', '--no-ext-diff', '--no-textconv', '--no-renames',
    '--full-index', '--src-prefix=a/', '--dst-prefix=b/', '--text', '--unified=3', '--diff-algorithm=myers',
    '--no-indent-heuristic', base, tree, '--'], { max }));
}

async function commit(root: string, parent: string, tree: string, subject: string): Promise<DocsCandidate> {
  return { tree, commit: oid(await git(root, ['-c', 'user.name=Autocatalyst', '-c', 'user.email=autocatalyst@localhost',
    'commit-tree', tree, '-p', parent, '-m', subject])) };
}

export function createDocsGit(workspaceRoot: (workspace: DocsWorkspace) => Promise<string>): DocsGitPort {
  const requireHead = async (workspace: DocsWorkspace) => {
    const root = await realpath(workspace.root);
    if (!inside(await realpath(await workspaceRoot(workspace)), root) ||
        await realpath(decode(await git(root, ['rev-parse', '--show-toplevel'])).trim()) !== root ||
        decode(await git(root, ['symbolic-ref', 'HEAD'])).trim() !== `refs/heads/${workspace.branch}`) throw new Error('Docs branch unavailable.');
    for (const marker of ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply', 'sequencer', 'index.lock', 'BISECT_START']) {
      const path = decode(await git(root, ['rev-parse', '--path-format=absolute', '--git-path', marker])).trim();
      if (await fileState(dirname(path), path.slice(dirname(path).length + 1))) throw new Error('Docs workspace is busy.');
    }
    return oid(await git(root, ['rev-parse', '--verify', 'HEAD^{commit}']));
  };
  const requireBase: DocsGitPort['requireBase'] = async (workspace, expected) => {
    const head = await requireHead(workspace);
    const files = decode(await git(workspace.root, ['ls-files', '-v', '-z']));
    if ((expected !== undefined && expected !== head) || files.split('\0').some(row => row && !row.startsWith('H ')) ||
        (await git(workspace.root, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--ignore-submodules=none'])).length) {
      throw new Error('Docs workspace does not match review base.');
    }
    return head;
  };
  return {
    async resolve({ root }, ref) { return oid(await git(root, ['rev-parse', '--verify', '--end-of-options', gitObjectIdSchema.parse(ref) + '^{commit}'])); },
    requireBase,
    async requireAncestor({ root }, ancestor, head) { await git(root, ['merge-base', '--is-ancestor', ancestor, head]); },
    async evidence({ root }, basis, specPath) {
      const spec = specPath?.startsWith('context-human/specs/') && !parts(specPath).includes('..')
        ? await git(root, ['show', basis.implementationSha + ':' + specPath], { max: DOCS_MAX_TEXT_BYTES }).then(decode).catch(() => undefined)
        : undefined;
      return { diff: await diff(root, basis.comparisonSha, basis.implementationSha, DOCS_MAX_DIFF_BYTES), ...(spec === undefined ? {} : { spec }) };
    },
    async prepare(workspace, base, result) {
      await requireBase(workspace, base);
      const { root } = workspace;
      if (result.agentEdits.length + result.humanEdits.length > DOCS_MAX_EDITS) invalid();
      for (const edit of result.agentEdits) validatePath(edit, 'agent');
      for (const edit of result.humanEdits) validatePath(edit, 'human');
      const agentTree = await build(root, base, result.agentEdits, true);
      const humanTree = await build(root, agentTree.tree, result.humanEdits, true);
      if (agentTree.bytes + humanTree.bytes > DOCS_MAX_TEXT_BYTES) invalid();
      const reviewDiff = await diff(root, agentTree.tree, humanTree.tree, DOCS_MAX_DIFF_BYTES);
      const agent = result.agentEdits.length ? await commit(root, base, agentTree.tree, 'docs: Refresh agent context') : undefined;
      return { ...(agent ? { agent } : {}), manifest: { version: 1, entries: humanTree.entries }, diff: reviewDiff };
    },
    async prepareHuman(workspace, proposal) {
      await requireBase(workspace, proposal.reviewBaseSha);
      const { root } = workspace;
      if (proposal.digest !== docsDigest(proposal.reviewBaseSha, proposal.manifest)) invalid();
      const edits: DocsEdit[] = proposal.manifest.entries.map(entry => entry.operation === 'delete'
        ? { path: entry.path, operation: entry.operation } : { path: entry.path, operation: entry.operation, text: entry.text });
      for (const edit of edits) validatePath(edit, 'human');
      const built = await build(root, proposal.reviewBaseSha, edits, true);
      if (docsDigest(proposal.reviewBaseSha, { version: 1, entries: built.entries }) !== proposal.digest ||
          await diff(root, proposal.reviewBaseSha, built.tree, DOCS_MAX_DIFF_BYTES) !== proposal.diff) invalid();
      return commit(root, proposal.reviewBaseSha, built.tree, 'docs: Apply approved documentation');
    },
    async apply(workspace, operation, retryParent = true) {
      const { root, branch } = workspace;
      try {
        gitObjectIdSchema.parse(operation.parent);
        gitObjectIdSchema.parse(operation.commit);
        gitObjectIdSchema.parse(operation.tree);
        if (branch !== operation.branch) return 'pending';
        const head = await requireHead(workspace);
        const [commitId, parent, tree] = decode(await git(root, ['show', '-s', '--format=%H %P %T', operation.commit])).trim().split(' ');
        if (commitId !== operation.commit || parent !== operation.parent || tree !== operation.tree) return 'pending';
        const old = await listTree(root, operation.parent);
        const next = await listTree(root, operation.commit);
        const paths = decode(await git(root, ['diff-tree', '--no-commit-id', '--name-only', '--no-renames', '-r', '-z',
          operation.parent, operation.commit, '--'])).split('\0').filter(Boolean);
        const inspect = async (candidate: boolean) => {
          const entries = paths.map((path): DocsManifestEntry => {
            const blob = (candidate ? next : old).get(path);
            const edit: DocsEdit = blob ? { path, operation: 'replace', text: '' } : { path, operation: 'delete' };
            if (path === 'context-human/spec.md' && !blob && !candidate) {
              validatePath({ path, operation: 'add', text: '' }, 'human');
            } else validatePath(edit, operation.kind === 'agent_apply' ? 'agent' : 'human');
            if (blob && (blob.type !== 'blob' || !regular(blob.mode))) invalid();
            return { ...edit, oldBlob: blob?.id ?? null, newBlob: null };
          });
          await assertFiles(root, candidate ? operation.commit : operation.parent, entries, candidate ? next : old);
        };
        if (head === operation.parent) {
          await requireBase(workspace, operation.parent);
          await inspect(false);
          if (!retryParent) return 'not_applied';
          await git(root, ['update-ref', `refs/heads/${branch}`, operation.commit, operation.parent]);
        } else if (head !== operation.commit) return 'pending';
        try { await requireBase(workspace, operation.commit); }
        catch {
          if (await requireHead(workspace) !== operation.commit) return 'pending';
          await inspect(false);
          // Refuse a mixed or modified index before attempting a two-tree checkout.
          await git(root, ['diff-index', '--quiet', '--cached', operation.parent, '--']);
          await git(root, ['read-tree', '-m', '-u', operation.parent, operation.commit]);
          await requireBase(workspace, operation.commit);
        }
        await inspect(true);
        return 'completed';
      } catch {
        try { await requireBase(workspace, operation.parent); return 'not_applied'; }
        catch { return 'pending'; }
      }
    }
  };
}
