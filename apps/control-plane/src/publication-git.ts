import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { lstat, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { integrationLeaseName, processGroupExists, VerificationLease, verificationLeaseHeld, verificationLeaseName } from './verification-lease.js';
import { fullGitSha, type IntegrationFetchCause, type IntegrationFetchFailure, type PublicationGitPort, type PublicationReviewSnapshot, type PublicationWorkspace } from '@autocatalyst/core';

import { captureTestEditEvidence } from './repair-test-edit-git.js';

const exec = promisify(execFile);
const timeoutMs = 25_000;
export const publicationReviewDirectoryPrefix = 'publication-review-';
class IntegrationFetchError extends Error {
  constructor(readonly evidence: IntegrationFetchFailure) {
    super('publication_integration_fetch_failed');
  }
}

function classifyIntegrationFetch(stderr: string): IntegrationFetchCause {
  if (/^fatal: couldn't find remote ref /mu.test(stderr)) return 'target_missing';
  if (/^fatal: (?:authentication failed|could not read (?:username|password)|repository .* not found|.*permission denied)|^(?:remote|error): (?:repository not found|permission to .* denied|access denied)|the requested URL returned error: (?:401|403|404)\b|permission denied \(publickey/imu.test(stderr)) return 'access_refused';
  if (/(?:SSL )?certificate (?:problem|verification failed|verify failed|has expired|subject name matches)|bad owner or permissions|host key verification failed|remote host identification has changed|bad config|invalid config|unsupported protocol|protocol .* (?:not supported|not allowed)|^fatal: .* does not appear to be a git repository/imu.test(stderr)) return 'fetch_configuration_invalid';
  if (/(?:the requested URL returned error:|HTTP) (?:408|429|500|502|503|504)\b/iu.test(stderr)) return 'remote_unavailable';
  if (/could not resolve (?:host|proxy|hostname)|temporary failure in name resolution/iu.test(stderr)) return 'dns_unavailable';
  if (/timed out|timeout was reached/iu.test(stderr)) return 'fetch_timeout';
  if (/connection (?:reset|refused)|failed to connect|could not connect/iu.test(stderr)) return 'connection_unavailable';
  return 'fetch_unknown';
}

async function leasedGit(lease: VerificationLease, args: readonly string[], cwd: string, env: NodeJS.ProcessEnv, signal?: AbortSignal, admitFetch?: () => boolean) {
  signal?.throwIfAborted();
  if (admitFetch && !admitFetch()) throw new Error('publication_fetch_not_admitted');
  const child = lease.launch('/usr/bin/git', args, { cwd, env: admitFetch ? { ...env, LC_ALL: 'C' } : env });
  const output: Buffer[] = [];
  const diagnostics: Buffer[] = [];
  let bytes = 0;
  let diagnosticBytes = 0;
  let timedOut = false;
  let overflow = false;
  let drainUnproved = false;
  let pipeDeadline: NodeJS.Timeout | undefined;
  let stopped = false;
  let escalation: NodeJS.Timeout | undefined;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    processGroupExists(child.pid, 'SIGTERM');
    escalation = setTimeout(() => {
      processGroupExists(child.pid, 'SIGKILL');
      drainUnproved = true;
      child.stdout?.destroy();
      child.stderr?.destroy();
    }, 5000);
  };
  const timer = setTimeout(() => { timedOut = true; stop(); }, timeoutMs);
  signal?.addEventListener('abort', stop, { once: true });
  if (signal?.aborted) stop();
  child.stdout?.on('data', (chunk: Buffer) => {
    bytes += chunk.length;
    if (bytes > 8 * 1024 * 1024) { overflow = true; stop(); }
    else output.push(chunk);
  });
  if (admitFetch) {
    child.stderr?.on('data', (chunk: Buffer) => {
      diagnosticBytes += chunk.length;
      if (diagnosticBytes > 64 * 1024) { overflow = true; stop(); }
      else diagnostics.push(chunk);
    });
    child.once('exit', () => { pipeDeadline = setTimeout(stop, 500); });
  } else child.stderr?.resume();
  try {
    const { code, killedBy } = await new Promise<{ code: number | null; killedBy: NodeJS.Signals | null }>((accept, reject) => {
      child.once('error', reject);
      child.once('close', (code, killedBy) => accept({ code, killedBy }));
    });
    const lingering = lease.groupIsLive();
    if (lingering) {
      stop();
      const deadline = performance.now() + 5500;
      while (lease.groupIsLive() && performance.now() < deadline) await delay(50);
    }
    if (admitFetch && drainUnproved) throw new Error('publication_fetch_drain_unproved');
    if (!lease.groupIsLive()) {
      try { lease.clearGroup(); }
      catch { throw new Error('publication_fetch_drain_unproved'); }
    }
    signal?.throwIfAborted();
    if (admitFetch && !overflow && !lingering) {
      const exitCode = typeof code === 'number' && Number.isInteger(code) && code >= 0 && code <= 255 ? code : undefined;
      if (timedOut) throw new IntegrationFetchError({ cause: 'fetch_timeout',
        ...(exitCode === undefined ? {} : { exitCode }),
        ...(killedBy ? { signal: killedBy === 'SIGTERM' || killedBy === 'SIGKILL' || killedBy === 'SIGINT' ||
          killedBy === 'SIGHUP' || killedBy === 'SIGPIPE' ? killedBy : 'unknown' } : {}) });
      if (!stopped && exitCode !== undefined && exitCode !== 0) {
        throw new IntegrationFetchError({ cause: classifyIntegrationFetch(Buffer.concat(diagnostics).toString('utf8')), exitCode });
      }
    }
    if (stopped || code !== 0 || lease.groupIsLive()) throw new Error('publication_git_interrupted');
    return Buffer.concat(output).toString('utf8');
  } finally {
    clearTimeout(timer);
    clearTimeout(pipeDeadline);
    clearTimeout(escalation);
    signal?.removeEventListener('abort', stop);
  }
}

const operationMarkers = ['MERGE_HEAD', 'MERGE_AUTOSTASH', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge',
  'rebase-apply', 'sequencer', 'BISECT_START', 'index.lock', 'HEAD.lock'];

function ref(branch: string): string {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,249}$/u.test(branch) || branch.includes('..')) throw new Error('publication_ref_invalid');
  return `refs/heads/${branch}`;
}

function sha(stdout: string): string {
  return fullGitSha.parse(stdout.trim());
}

function safePath(path: string): boolean {
  return path.length > 0 && path.length <= 240 && !/[\\\p{C}]/u.test(path) &&
    path.split('/').every(part => part !== '' && part !== '.' && part !== '..') &&
    !/(?:^|[^a-z\d])(?:gh[pousr]_|github_pat_|sk-|AKIA)[a-z\d_-]{8,}/iu.test(path);
}

const gitPaths = (output: string) => output.split('\0').filter(Boolean);

async function repairFilePath(repo: string, path: string): Promise<boolean> {
  if (!safePath(path) || path.includes('\ufffd') || path.split('/').some(part => part.toLowerCase() === '.git')) return false;
  let current = repo;
  const parts = path.split('/');
  for (const [index, part] of parts.entries()) {
    current = join(current, part);
    const stat = await lstat(current).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (stat === null) return true;
    if (index === parts.length - 1) return stat.isFile() || stat.isSymbolicLink();
    if (!stat.isDirectory()) return false;
  }
  return false;
}

// A restore must not replace an ignored file, a directory containing one,
// or a path beneath an ignored obstruction (including on case-folding filesystems).
function overlapsPaths(paths: readonly string[], protectedPaths: readonly string[]): boolean {
  const canonical = (path: string) => path.replace(/\/$/u, '').normalize('NFC').toLowerCase();
  const overlaps = (left: readonly string[], right: ReadonlySet<string>) => left.some(path => {
    for (let prefix = path; prefix; prefix = prefix.slice(0, Math.max(0, prefix.lastIndexOf('/')))) {
      if (right.has(prefix)) return true;
    }
    return false;
  });
  const left = paths.map(canonical);
  const right = protectedPaths.map(canonical);
  return overlaps(left, new Set(right)) || overlaps(right, new Set(left));
}

/** Materialize review inputs without checking out a branch or running Git filters. */
export async function materializePublicationReviewSnapshot(input: {
  repoRoot: string;
  scratchRoot: string;
  review: PublicationReviewSnapshot;
}): Promise<{ sourceRoot: string; reviewRoot: string }> {
  const repo = await realpath(input.repoRoot);
  const scratch = await realpath(input.scratchRoot);
  if (dirname(repo) !== dirname(scratch) || repo !== join(dirname(scratch), 'repo') ||
      scratch !== join(dirname(repo), 'scratch') || !(await lstat(input.scratchRoot)).isDirectory()) {
    throw new Error('publication_review_workspace_invalid');
  }
  const git = async (...args: string[]) => (await exec('git', ['--no-replace-objects', ...args], {
    cwd: repo, env: { PATH: process.env['PATH'], GIT_TERMINAL_PROMPT: '0' },
    timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024, encoding: 'buffer'
  })).stdout;
  const candidate = fullGitSha.parse(input.review.candidateSha);
  const target = fullGitSha.parse(input.review.targetSha);
  const tree = sha((await git('rev-parse', '--verify', `${candidate}^{tree}`)).toString('utf8'));
  if (input.review.treeSha !== undefined && input.review.treeSha !== tree) throw new Error('publication_review_tree_invalid');
  const rawList = await git('ls-tree', '-r', '-z', tree);
  const utf8List = rawList.toString('utf8');
  if (!Buffer.from(utf8List, 'utf8').equals(rawList)) throw new Error('publication_review_source_invalid');
  const list = utf8List.split('\0').filter(Boolean);
  const diff = await git('diff', '--no-ext-diff', '--no-textconv', '--no-color', '--no-renames', target, candidate, '--');
  const reviewRoot = await mkdtemp(join(scratch, publicationReviewDirectoryPrefix));
  const sourceRoot = join(reviewRoot, 'source');
  let total = 0;
  const specialEntries: string[] = [];
  const copy = async (entry: string) => {
    const match = /^(100644|100755|120000|160000) (blob|commit) ([a-f0-9]+)\t(.+)$/u.exec(entry);
    const mode = match?.[1];
    const object = fullGitSha.safeParse(match?.[3]);
    const relativePath = match?.[4];
    if (!mode || !object.success || !relativePath || !safePath(relativePath) ||
        relativePath.split('/').some(part => part.toLowerCase() === '.git')) throw new Error('publication_review_source_invalid');
    if (mode === '160000') {
      specialEntries.push(`${relativePath}: gitlink at ${object.data}`);
      return;
    }
    const contents = await git('cat-file', 'blob', object.data);
    total += contents.length;
    if (total > 256 * 1024 * 1024) throw new Error('publication_review_source_too_large');
    if (mode === '120000') {
      specialEntries.push(`${relativePath}: symbolic link to ${JSON.stringify(contents.toString('utf8'))}`);
      return;
    }
    const file = join(sourceRoot, relativePath);
    await mkdir(dirname(file), { recursive: true, mode: 0o700 });
    await writeFile(file, contents, { mode: 0o400, flag: 'wx' });
  };
  try {
    await mkdir(sourceRoot, { mode: 0o700 });
    for (let i = 0; i < list.length; i += 8) {
      // Drain every writer in the batch before cleanup or the caller's scratch teardown.
      const copies = await Promise.allSettled(list.slice(i, i + 8).map(copy));
      const failure = copies.find(result => result.status === 'rejected');
      if (failure) throw failure.reason;
    }
    await writeFile(join(reviewRoot, 'diff.txt'), diff, { mode: 0o400, flag: 'wx' });
    await writeFile(join(reviewRoot, 'special-entries.txt'), specialEntries.sort().join('\n'), { mode: 0o400, flag: 'wx' });
    return { sourceRoot, reviewRoot };
  } catch (error) {
    await rm(reviewRoot, { recursive: true, force: true });
    throw error;
  }
}

export function createPublicationGit(workspacesRoot: string, reposRoot?: string): PublicationGitPort {
  async function gitContext(input: PublicationWorkspace, remote: boolean) {
    const [root, cwd] = await Promise.all([realpath(input.workspaceRootOverride ?? workspacesRoot), realpath(input.workspaceRepoRoot)]);
    const contained = relative(root, cwd);
    if (contained === '' || contained === '..' || contained.startsWith(`..${sep}`)) throw new Error('publication_workspace_outside_root');
    const env: NodeJS.ProcessEnv = {
      PATH: '/usr/bin:/bin', GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_SYSTEM: '/dev/null', GIT_ATTR_NOSYSTEM: '1', GIT_OPTIONAL_LOCKS: '0',
      GIT_AUTHOR_NAME: 'Autocatalyst', GIT_AUTHOR_EMAIL: 'autocatalyst@localhost',
      GIT_COMMITTER_NAME: 'Autocatalyst', GIT_COMMITTER_EMAIL: 'autocatalyst@localhost'
    };
    const config = ['--no-replace-objects', '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false',
      '-c', 'commit.gpgSign=false', '-c', 'gc.auto=0', '-c', 'rerere.enabled=false',
      '-c', 'merge.autoStash=false', '-c', 'credential.helper=', '-c', 'core.sshCommand=/usr/bin/ssh -F /dev/null',
      '-c', 'maintenance.auto=false', '-c', 'core.filemode=true', '-c', 'core.ignoreStat=false',
      '-c', 'submodule.recurse=false', '-c', 'core.attributesFile=/dev/null', '-c', 'merge.verifySignatures=false'];
    if (remote) {
      if (!/^(?:https:\/\/[^\s]+|ssh:\/\/[^\s]+|git@[\w.-]+:[\w./-]+|file:\/\/\/[^\r\n]+|\/[^\r\n]+)$/u.test(input.remote)) {
        throw new Error('publication_remote_invalid');
      }
      if (/^(?:https|ssh|file):/u.test(input.remote)) {
        const url = new URL(input.remote);
        if (url.password !== '' || url.search !== '' || url.hash !== '' ||
            (url.username !== '' && (url.protocol !== 'ssh:' || url.username !== 'git'))) throw new Error('publication_remote_invalid');
        if (url.protocol === 'https:' && url.hostname === 'github.com' &&
            url.pathname.replace(/\.git$/u, '').toLowerCase() !== `/${input.repository}`.toLowerCase()) {
          throw new Error('publication_remote_binding_changed');
        }
      }
      const normalized = input.remote.toLowerCase();
      const bound = `https://github.com/${input.repository}`.toLowerCase();
      if (input.token && (normalized === bound || normalized === `${bound}.git`)) {
        Object.assign(env, {
          GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'http.https://github.com/.extraheader',
          GIT_CONFIG_VALUE_0: `Authorization: Basic ${Buffer.from(`x-access-token:${input.token}`).toString('base64')}`
        });
      }
      config.push('-c', 'protocol.ext.allow=never', '-c', 'http.followRedirects=false');
    }
    return { cwd, env, config };
  }

  async function verifyGitBinding(input: PublicationWorkspace, local: (args: readonly string[]) => Promise<string>) {
    if (reposRoot !== undefined) {
      if (!/^[a-z\d_.-]+\/[a-z\d_.-]+$/iu.test(input.repository) ||
          input.repository.split('/').some(part => part === '.' || part === '..')) throw new Error('publication_repository_invalid');
      const trusted = resolve(await realpath(reposRoot), input.repository, '.git');
      const actual = (await local(['rev-parse', '--path-format=absolute', '--git-common-dir'])).trim();
      if (await realpath(actual) !== trusted || !(await lstat(trusted)).isDirectory()) throw new Error('publication_repository_changed');
    }
    const localConfig = (await local(['config', '--local', '--no-includes', '--name-only', '--list'])).split('\n');
    if (localConfig.some(key => /^(?:include(?:if)?\.|filter\.|merge\..*\.driver$|url\.|diff\..*\.(?:command|textconv)$|remote\..*\.(?:uploadpack|receivepack)$|(?:http\..*\.|http\.)proxy$|gpg\.(?:program|openpgp\.program|ssh\.program|x509\.program)$|core\.(?:askpass|worktree|attributesfile|gitproxy|alternaterefscommand)$|extensions\.worktreeconfig$)/iu.test(key))) {
      throw new Error('publication_workspace_unsafe_config');
    }
  }

  async function git(input: PublicationWorkspace, args: readonly string[], remote = false, authorize?: () => Promise<boolean>, checkedBinding = false, lease?: VerificationLease, signal?: AbortSignal, admitFetch?: () => boolean): Promise<string> {
    const { cwd, env, config } = await gitContext(input, remote);
    const local = async (command: readonly string[]) =>
      (await exec('/usr/bin/git', [...config, ...command], { cwd, env, timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 })).stdout;
    if (!checkedBinding) await verifyGitBinding(input, local);
    if (authorize !== undefined && !await authorize()) throw new Error('repair_claim_retired');
    return lease ? leasedGit(lease, [...config, ...args], cwd, env, signal, admitFetch) : local(args);
  }

  async function requireIdleGit(input: PublicationWorkspace, retainedMerge = false) {
    const names = operationMarkers.filter(name => !retainedMerge || name !== 'MERGE_HEAD');
    const markers = (await git(input, ['rev-parse', ...names.flatMap(marker => ['--git-path', marker])],
      false, undefined, true)).trimEnd().split('\n');
    if (markers.length !== names.length) throw new Error('publication_workspace_busy');
    for (const path of markers) {
      try {
        await lstat(resolve(input.workspaceRepoRoot, path));
        throw new Error('publication_workspace_busy');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
  }

  async function candidate(input: PublicationWorkspace, allowEdits = false): Promise<string> {
    if ((await git(input, ['symbolic-ref', '-q', 'HEAD'])).trim() !== ref(input.branch)) throw new Error('publication_branch_changed');
    const checkedGit = (...args: string[]) => git(input, args, false, undefined, true);
    if ((await checkedGit('rev-parse', '--show-prefix')).trim() !== '') throw new Error('publication_workspace_not_root');
    if ((!allowEdits && (await checkedGit('status', '--porcelain=v1', '-z', '--untracked-files=all')).length !== 0) ||
        (await checkedGit('ls-files', '-v', '-z')).split('\0').some(path => /^[a-zS] /u.test(path))) {
      throw new Error('publication_workspace_dirty');
    }
    await requireIdleGit(input);
    return sha(await checkedGit('rev-parse', '--verify', 'HEAD^{commit}'));
  }

  async function remoteHead(input: PublicationWorkspace, branch: string): Promise<string | null> {
    const expectedRef = ref(branch);
    const output = await git(input, ['ls-remote', '--refs', '--', input.remote, expectedRef], true);
    if (output === '') return null;
    const [head, reported, ...rest] = output.trimEnd().split('\t');
    if (reported !== expectedRef || rest.length > 0) throw new Error('publication_remote_ref_invalid');
    return sha(head ?? '');
  }

  const leasePath = async (input: PublicationWorkspace, name: string) => resolve(input.workspaceRepoRoot,
    (await git(input, ['rev-parse', '--git-path', name])).trim());
  const integrationLeasePath = (input: PublicationWorkspace) => leasePath(input, integrationLeaseName);
  const retained = new Map<string, {
    lease: VerificationLease; source: string; target: string; paths: ReadonlySet<string>; index: string; diff: string; ignored: string;
  }>();
  const retainedKey = (input: PublicationWorkspace, owner: string) => JSON.stringify([input.workspaceRepoRoot, owner]);
  const mergeMatches = async (input: PublicationWorkspace, merge: { source: string; target: string }) =>
    (await git(input, ['symbolic-ref', '-q', 'HEAD'])).trim() === ref(input.branch) &&
    sha(await git(input, ['rev-parse', '--verify', 'HEAD'])) === merge.source &&
    sha(await git(input, ['rev-parse', '--verify', 'MERGE_HEAD'])) === merge.target;

  const ignoredRepairPaths = (input: PublicationWorkspace) => git(input, [
    'ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z'
  ]);
  const mergeDiff = (input: PublicationWorkspace) => git(input, [
    'diff', '--no-ext-diff', '--no-textconv', '--binary', '--'
  ]);
  const mergeHasOnlyResolutionEdits = async (input: PublicationWorkspace, merge: { paths: ReadonlySet<string>; index: string }) =>
    await git(input, ['ls-files', '--stage', '-z']) === merge.index &&
    await git(input, ['ls-files', '--others', '--exclude-standard', '-z']) === '' &&
    (await git(input, ['diff', '--no-renames', '--name-only', '-z'])).split('\0')
      .every(path => !path || merge.paths.has(path));

  const protectedPath = (path: string, protectedPaths: readonly string[]) =>
    !safePath(path) || path === 'context-human' || path.startsWith('context-human/') || protectedPaths.includes(path);
  const readCandidate: PublicationGitPort['readCandidate'] = async input => candidate(input).catch(() => null);
  return {
    readCandidate,
    async observeExactRefs(input) {
      try {
        const targetRef = ref(input.base), sourceRef = ref(input.branch);
        if (targetRef === sourceRef) return null;
        const output = await git(input, ['ls-remote', '--refs', '--', input.remote, targetRef, sourceRef], true);
        const observed = new Map<string, string>();
        for (const line of output.trimEnd().split('\n')) {
          const [head, name, ...extras] = line.split('\t');
          if (!name || extras.length || (name !== targetRef && name !== sourceRef) || observed.has(name)) return null;
          observed.set(name, sha(head ?? ''));
        }
        const target = observed.get(targetRef);
        return target ? { target, source: observed.get(sourceRef) ?? null } : null;
      } catch { return null; }
    },
    async inspectExactWorkspace(input, options) {
      try {
        // Exact admission is observation only. Even a potentially reclaimable
        // lease must be handled by the ordinary recovery or inspection path.
        const held = async (path: string) => lstat(path).then(() => true,
          (error: NodeJS.ErrnoException) => error.code !== 'ENOENT');
        if (await held(await integrationLeasePath(input)) ||
            (!options?.insideVerifier && await held(await leasePath(input, verificationLeaseName)))) return { kind: 'workspace_held' };
        try { await requireIdleGit(input); }
        catch { return { kind: 'workspace_held' }; }
        const checkedGit = (...args: string[]) => git(input, args, false, undefined, true);
        if ((await checkedGit('rev-parse', '--show-prefix')).trim() !== '') return { kind: 'workspace_unavailable' };
        if ((await checkedGit('status', '--porcelain=v1', '-z', '--untracked-files=all')) !== '' ||
            (await checkedGit('ls-files', '-v', '-z')).split('\0').some(path => /^[a-zS] /u.test(path))) {
          return { kind: 'workspace_dirty' };
        }
        const head = sha(await checkedGit('rev-parse', '--verify', 'HEAD^{commit}'));
        const branch = await checkedGit('symbolic-ref', '-q', 'HEAD').catch(() => '');
        return branch.trim() === ref(input.branch) ? { kind: 'clean', sha: head } : { kind: 'candidate_changed' };
      } catch { return { kind: 'workspace_unavailable' }; }
    },
    async readBlob(input, commit, path) {
      if (!safePath(path)) return null;
      try { return await git(input, ['show', `${fullGitSha.parse(commit)}:${path}`]); }
      catch { return null; }
    },
    captureRepairTestEdits(input, comparisons, signal) {
      return captureTestEditEvidence(comparisons, signal, async read => {
        const { cwd, env, config } = await gitContext(input, false);
        const local = (args: readonly string[]) => read([...config, ...args], cwd, env);
        const text = async (args: readonly string[]) => (await local(args)).toString('utf8');
        await verifyGitBinding(input, text);
        if ((await text(['rev-parse', '--show-toplevel'])).trimEnd() !== cwd) throw new Error('publication_workspace_unbound');
        return local;
      });
    },
    async repairReviewDiff(input, sourceSha, candidateSha) {
      if (await readCandidate(input) !== candidateSha) return '';
      return (await git(input, ['diff', '--no-ext-diff', '--no-textconv', '--no-renames',
        fullGitSha.parse(sourceSha), fullGitSha.parse(candidateSha), '--'])).slice(0, 12_000);
    },
    async commitRepairEdits(input, sourceSha, round, protectedPaths, allowedPaths) {
      const lease = VerificationLease.acquire(await integrationLeasePath(input));
      if (!lease) throw new Error('repair_workspace_held');
      let held = false;
      try {
        if (await candidate(input, true) !== sourceSha ||
            await git(input, ['diff', '--cached', '--name-only', '-z']) !== '') throw new Error('repair_candidate_changed');
        const tracked = await git(input, ['diff', '--name-only', '--no-renames', '-z']);
        const untracked = await git(input, ['ls-files', '--others', '--exclude-standard', '-z']);
        const paths = [...new Set((tracked + untracked).split('\0').filter(Boolean))];
        if (paths.some(path => protectedPath(path, protectedPaths) || (allowedPaths && !allowedPaths.includes(path)))) throw new Error('repair_protected_path');
        if (!paths.length) return { commitSha: null, changedFileCount: 0, changedFilePaths: [] };
        await git(input, ['--literal-pathspecs', 'add', '-A', '--', ...paths], false, undefined, false, lease);
        if (await candidate(input, true) !== sourceSha) throw new Error('repair_candidate_changed');
        await git(input, ['commit', '--no-verify', '-m', 'repair: convergence round ' + round], false, undefined, false, lease);
        const commitSha = await readCandidate(input);
        if (!commitSha || (await git(input, ['rev-list', '--parents', '-n', '1', commitSha])).trim() !== commitSha + ' ' + sourceSha) {
          held = true;
          throw new Error('repair_candidate_changed');
        }
        return { commitSha, changedFileCount: paths.length, changedFilePaths: paths };
      } finally { lease.release(held || lease.groupIsLive()); }
    },
    async completeRepairMerge(input, owner, protectedPaths = [], observe) {
      const key = retainedKey(input, owner);
      const merge = retained.get(key);
      if (!merge) return null;
      try {
        if ([...merge.paths].some(path => protectedPath(path, protectedPaths)) || !await mergeMatches(input, merge) || await git(input, ['ls-files', '--stage', '-z']) !== merge.index) return null;
        const changed = await git(input, ['diff', '--name-only', '--no-renames', '-z']);
        const untracked = await git(input, ['ls-files', '--others', '--exclude-standard', '-z']);
        if ([...changed.split('\0'), ...untracked.split('\0')].some(path => path && !merge.paths.has(path))) return null;
        await git(input, ['--literal-pathspecs', 'add', '-A', '--', ...merge.paths], false, undefined, false, merge.lease);
        if (await git(input, ['ls-files', '-u', '-z']) !== '' || !await mergeMatches(input, merge)) return null;
        try {
          await git(input, ['--literal-pathspecs', 'diff', '--cached', '--check', '--', ...merge.paths]);
        } catch (error) {
          const failure = error as { code?: unknown; stdout?: unknown };
          if (typeof failure.code !== 'number' || typeof failure.stdout !== 'string' ||
              !failure.stdout || failure.stdout.includes('leftover conflict marker')) return null;
          // Git also reports whitespace warnings. Those are not unresolved
          // conflicts and are assessed separately by project verification.
        }
        await git(input, ['commit', '--no-edit', '--no-verify'], false, undefined, false, merge.lease);
        const head = await readCandidate(input);
        if (!head || (await git(input, ['rev-list', '--parents', '-n', '1', head])).trim() !==
            [head, merge.source, merge.target].join(' ')) return null;
        retained.delete(key);
        merge.lease.release(false);
        observe?.({ sourceSha: merge.source, targetSha: merge.target, paths: merge.paths });
        return head;
      } catch { return null; }
    },
    async prepareRepairCleanup(input, sourceSha) {
      const ignoredPaths = async () => gitPaths(await git(input, [
        'ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z'
      ]));
      if (await readCandidate(input) !== sourceSha) return null;
      const repo = await realpath(input.workspaceRepoRoot);
      const previouslyIgnored = await ignoredPaths();
      return async authorize => {
        let lease: VerificationLease | undefined;
        let mutated = false;
        let clean = false;
        try {
          if (!await authorize() || await realpath(input.workspaceRepoRoot) !== repo) return false;
          lease = VerificationLease.acquire(await integrationLeasePath(input));
          if (!lease || verificationLeaseHeld(await leasePath(input, verificationLeaseName)) ||
              await candidate(input, true) !== sourceSha) return false;
          if (await readCandidate(input) === sourceSha) return await authorize();

          const diff = async (...options: string[]) => gitPaths(await git(input, [
            'diff', '--no-ext-diff', '--no-textconv', '--ignore-submodules=none', '--no-renames', '--name-only',
            '-z', ...options, sourceSha, '--'
          ]));
          const tracked = [...new Set([...await diff(), ...await diff('--cached')])];
          const untracked = gitPaths(await git(input, ['ls-files', '--others', '--exclude-standard', '-z']));
          const paths = [...tracked, ...untracked];
          const ignoredIndex = new Set(gitPaths(await git(input, ['ls-files', '--cached', '--ignored', '--exclude-standard', '-z'])));
          if (overlapsPaths(paths, [...previouslyIgnored, ...await ignoredPaths()]) ||
              (await diff('--cached', '--diff-filter=A')).some(path => ignoredIndex.has(path))) return false;
          for (const path of paths) if (!await repairFilePath(repo, path)) return false;

          // No reset of HEAD and no recursive/unbounded clean. Git must still
          // see the listed files as non-ignored at the point of deletion.
          if (await candidate(input, true) !== sourceSha || !await authorize()) return false;
          if (untracked.length) {
            mutated = true;
            await git(input, ['--literal-pathspecs', 'clean', '-f', '--', ...untracked], false, authorize, false, lease);
          }
          if (tracked.length) {
            mutated = true;
            await git(input, ['--literal-pathspecs', 'restore', '--source', sourceSha, '--staged', '--worktree', '--', ...tracked],
              false, authorize, false, lease);
          }
          clean = await readCandidate(input) === sourceSha && await authorize();
          return clean;
        } catch { return false; }
        finally { lease?.release((mutated && !clean) || lease.groupIsLive()); }
      };
    },
    async checkRepairMerge(input, owner, source, target) {
      const merge = retained.get(retainedKey(input, owner));
      try {
        return !!merge && merge.source === source && merge.target === target && !merge.lease.groupIsLive() &&
          !verificationLeaseHeld(await leasePath(input, verificationLeaseName)) && await mergeMatches(input, merge) &&
          await mergeHasOnlyResolutionEdits(input, merge) && await mergeDiff(input) === merge.diff &&
          await ignoredRepairPaths(input) === merge.ignored;
      } catch { return false; }
    },
    async resetRepairMerge(input, owner, authorize, recreate) {
      const key = retainedKey(input, owner);
      const merge = retained.get(key);
      if (!merge) return false;
      let safe = false;
      try {
        if (!await authorize() || merge.lease.groupIsLive() || verificationLeaseHeld(await leasePath(input, verificationLeaseName)) ||
            !await mergeMatches(input, merge) || !await mergeHasOnlyResolutionEdits(input, merge) ||
            await ignoredRepairPaths(input) !== merge.ignored) return false;
        await requireIdleGit(input, true);
        await git(input, ['merge', '--abort'], false, authorize, false, merge.lease);
        if (await readCandidate(input) !== merge.source || !await authorize()) return false;
        if (!recreate) return safe = true;
        // A conflict is expected. Never allow the retry to choose a new target or move HEAD.
        try {
          await git(input, ['merge', '--no-commit', '--no-ff', '--no-edit', '--no-autostash', '--no-overwrite-ignore',
            '--no-verify', '--', merge.target], false, authorize, false, merge.lease);
          return false;
        } catch {
          return safe = !merge.lease.groupIsLive() && await mergeMatches(input, merge) &&
            await mergeHasOnlyResolutionEdits(input, merge) && await mergeDiff(input) === merge.diff && await authorize();
        }
      } catch { return false; }
      finally {
        if (!safe || !recreate) {
          retained.delete(key);
          merge.lease.release(!safe);
        }
      }
    },
    async abortRepairMerge(input, owner, authorize) {
      const key = retainedKey(input, owner);
      const merge = retained.get(key);
      if (!merge) return false;
      let restored = false;
      try {
        if (!merge.lease.groupIsLive() && await mergeMatches(input, merge)) {
          await requireIdleGit(input, true);
          await git(input, ['merge', '--abort'], false, authorize, false, merge.lease);
          restored = await readCandidate(input) === merge.source;
        }
        return restored;
      } catch { return false; }
      finally { retained.delete(key); merge.lease.release(!restored); }
    },
    readIdleHead: input => candidate(input, true).catch(() => null),
    async workspaceHeld(input) {
      try {
        return verificationLeaseHeld(await integrationLeasePath(input));
      } catch { return false; }
    },
    async validateResolution(input, source, target) {
      try {
        const head = await candidate(input);
        const parents = (await git(input, ['rev-list', '--parents', '-n', '1', head])).trim();
        return parents === [head, fullGitSha.parse(source), fullGitSha.parse(target)].join(' ') ? head : null;
      } catch { return null; }
    },
    async readTree(input, commit) {
      try { return sha(await git(input, ['rev-parse', '--verify', `${fullGitSha.parse(commit)}^{tree}`])); }
      catch { return null; }
    },
    async isAncestor(input, ancestor, candidate) {
      try {
        await git(input, ['merge-base', '--is-ancestor', fullGitSha.parse(ancestor), fullGitSha.parse(candidate)]);
        return true;
      } catch { return false; }
    },
    async readTarget(input) {
      return remoteHead(input, input.base).catch(() => null);
    },
    async readSource(input) {
      return remoteHead(input, input.branch).catch(() => null);
    },
    async integrate(input, expectedSource, options) {
      const lease = await integrationLeasePath(input).then(path => VerificationLease.acquire(path))
        .catch(() => null);
      if (lease === null) return { kind: 'workspace_unavailable' };
      if (!lease) return { kind: 'workspace_unavailable', hold: true };
      let inspectionRequired = false;
      let keepLease = false;
      const integrateUnderLease = async (): ReturnType<PublicationGitPort['integrate']> => {
        if (options?.exactCandidate && verificationLeaseHeld(await leasePath(input, verificationLeaseName))) {
          return { kind: 'workspace_unavailable', hold: true };
        }
        const sourceSha = await readCandidate(input);
        if (sourceSha === null) return { kind: 'workspace_unavailable', ...(options?.exactCandidate ? { hold: true } : {}) };
        if (expectedSource !== undefined && sourceSha !== expectedSource) return {
          kind: 'workspace_unavailable', ...(options?.exactCandidate ? { candidateChanged: true } : {})
        };
        let targetSha: string;
        if (options?.pinnedTarget) {
          // Only a repair of an already observed conflict can use the recorded
          // commit. Post-repair integration still fetches the live target.
          if (!options.retainConflictFor || !expectedSource) return { kind: 'target_unverified', sourceSha };
          try {
            targetSha = fullGitSha.parse(options.pinnedTarget);
            if (sha(await git(input, ['rev-parse', '--verify', `${targetSha}^{commit}`])) !== targetSha) {
              return { kind: 'target_unverified', sourceSha };
            }
          } catch { return { kind: 'target_unverified', sourceSha }; }
        } else {
          const pin = `refs/autocatalyst/integration/${randomUUID()}`;
          let failed: IntegrationFetchFailure | undefined;
          let resolved: string | undefined;
          const canFetch = options?.admitFetch;
          let mayHaveFetched = !canFetch;
          const admitFetch = canFetch ? () => { mayHaveFetched = canFetch(); return mayHaveFetched; } : undefined;
          try {
            await git(input, ['fetch', '--no-tags', '--no-write-fetch-head', '--no-recurse-submodules', '--refmap=', '--', input.remote, `${ref(input.base)}:${pin}`], true, undefined, false,
              lease, options?.signal, admitFetch);
            resolved = sha(await git(input, ['rev-parse', '--verify', `${pin}^{commit}`]));
          } catch (error) {
            if (lease.groupIsLive() || (error instanceof Error && error.message === 'publication_fetch_drain_unproved')) {
              inspectionRequired = true;
              return { kind: 'workspace_unavailable', sourceSha, hold: true };
            }
            if (error instanceof IntegrationFetchError) failed = error.evidence;
          }
          if (mayHaveFetched) {
            const removeRef = ['update-ref', '-d', pin];
            if (!canFetch) {
              await git(input, removeRef).catch(() => undefined);
            } else {
              try { await git(input, removeRef, false, undefined, false, lease); }
              catch {
                inspectionRequired = true;
                return { kind: 'workspace_unavailable', sourceSha, hold: true };
              }
            }
          }
          if (!resolved) return { kind: 'target_unverified', sourceSha, ...(failed ? { fetchFailure: failed } : {}) };
          targetSha = resolved;
        }
        if (options?.pin && !await options.pin(sourceSha, targetSha)) return { kind: 'workspace_unavailable', sourceSha, targetSha };
        if (await readCandidate(input) !== sourceSha) return { kind: 'workspace_unavailable', sourceSha, targetSha,
          ...(options?.exactCandidate ? { hold: true } : {}) };
        if (options?.exactCandidate && verificationLeaseHeld(await leasePath(input, verificationLeaseName))) {
          return { kind: 'workspace_unavailable', sourceSha, targetSha, hold: true };
        }
        if (options?.exactCandidate) {
          const containsTarget = await git(input, ['merge-base', '--is-ancestor', targetSha, sourceSha])
            .then(() => true, () => false);
          return containsTarget ? { kind: 'integrated', sourceSha, targetSha, headSha: sourceSha }
            : { kind: 'target_changed', sourceSha, targetSha };
        }
        try {
          // Merge strategies do not consistently honor --no-overwrite-ignore. Check for
          // incoming paths colliding with ignored untracked files or directories first.
          const mergeBase = sha(await git(input, ['merge-base', sourceSha, targetSha]));
          if (mergeBase === targetSha) return { kind: 'integrated', sourceSha, targetSha, headSha: sourceSha };
          const ignored = new Set((await git(input, [
            'ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z'
          ])).split('\0').filter(Boolean).map(path => path.replace(/\/$/u, '')));
          if (ignored.size > 0) {
            const incoming = (await git(input, [
              'diff', '--name-only', '--no-renames', '--diff-filter=ACMRT', '-z', mergeBase, targetSha, '--'
            ])).split('\0').filter(Boolean);
            const writes = new Set(incoming);
            const overlaps = (path: string, paths: ReadonlySet<string>) => {
              for (let prefix = path; prefix !== ''; prefix = prefix.slice(0, Math.max(0, prefix.lastIndexOf('/')))) {
                if (paths.has(prefix)) return true;
              }
              return false;
            };
            if (incoming.some(path => overlaps(path, ignored)) || [...ignored].some(path => overlaps(path, writes))) {
              return { kind: 'workspace_unavailable' };
            }
          }
          if (await readCandidate(input) !== sourceSha) return { kind: 'workspace_unavailable', sourceSha, targetSha };
          await git(input, ['merge', '--ff', '--no-edit', '--no-autostash', '--no-overwrite-ignore', '--no-verify', '--', targetSha], false, undefined, false, lease, options?.signal);
          const headSha = await candidate(input);
          return { kind: 'integrated', sourceSha, targetSha, headSha };
        } catch {
          const unmerged = await git(input, ['diff', '--name-only', '--diff-filter=U', '-z']).catch(() => '');
          if (lease.groupIsLive() || unmerged === '') {
            inspectionRequired = lease.groupIsLive() || await readCandidate(input) !== sourceSha;
            return { kind: 'workspace_unavailable', sourceSha, targetSha, hold: inspectionRequired };
          }
          const paths = [...new Set(unmerged.split('\0').filter(path => path.length > 0 && !path.includes('\\') &&
            path.split('/').every(part => part !== '' && part !== '.' && part !== '..')))].sort();
          let cleanup: 'restored' | 'inspection_required' = 'inspection_required';
          try {
            const mergeHead = sha(await git(input, ['rev-parse', '--verify', 'MERGE_HEAD']));
            const head = sha(await git(input, ['rev-parse', '--verify', 'HEAD']));
            if (mergeHead === targetSha && head === sourceSha) {
              const rawPaths = unmerged.split('\0').filter(Boolean);
              if (options?.retainConflictFor && !options.signal?.aborted && paths.length > 0 && paths.length <= 100 &&
                  rawPaths.every(safePath)) {
                const index = await git(input, ['ls-files', '--stage', '-z']);
                retained.set(retainedKey(input, options.retainConflictFor), {
                  source: sourceSha, target: targetSha, paths: new Set(paths), index, diff: await mergeDiff(input), ignored: await ignoredRepairPaths(input), lease
                });
                keepLease = true;
                return { kind: 'conflict', sourceSha, targetSha, paths, cleanup: 'inspection_required', retained: true };
              }
              await git(input, ['merge', '--abort'], false, undefined, false, lease);
              if (await readCandidate(input) === sourceSha) cleanup = 'restored';
            }
          } catch { /* Keep the workspace for host inspection. */ }
          inspectionRequired = cleanup === 'inspection_required';
          return { kind: 'conflict', sourceSha, targetSha, paths, cleanup };
        }
      };
      let releaseFailed = false;
      const result = await integrateUnderLease().finally(() => {
        if (!keepLease) {
          try { lease.release(inspectionRequired); }
          catch { releaseFailed = true; }
        }
      });
      return releaseFailed ? { kind: 'workspace_unavailable', hold: true } : result;
    },
    async verifyFreeze(input, reviewedSha, freeze, options) {
      const publishSha = options?.objectOnly ? freeze.commitSha : await readCandidate(input);
      if (freeze.commitSha === null) return publishSha === reviewedSha;
      if (publishSha !== freeze.commitSha || !fullGitSha.safeParse(publishSha).success || !safePath(freeze.artifactPath) ||
          freeze.expectedContents === undefined) return false;
      try {
        const parents = (await git(input, ['rev-list', '--parents', '-n', '1', publishSha])).trim();
        if (parents !== `${publishSha} ${reviewedSha}`) return false;
        const paths = await git(input, ['diff', '--no-renames', '--name-only', '-z', reviewedSha, publishSha, '--']);
        if (paths !== `${freeze.artifactPath}\0`) return false;
        const mode = async (commit: string) => (await git(input, ['--literal-pathspecs', 'ls-tree', commit, '--', freeze.artifactPath])).split(' ', 1)[0];
        const priorMode = await mode(reviewedSha);
        return (priorMode === '100644' || priorMode === '100755') && priorMode === await mode(publishSha) &&
          await git(input, ['show', `${publishSha}:${freeze.artifactPath}`]) === freeze.expectedContents;
      } catch { return false; }
    },
    async sameTree(input, first, second) {
      const tree = async (commit: string) => sha(await git(input, ['rev-parse', '--verify', `${fullGitSha.parse(commit)}^{tree}`]));
      return await tree(first) === await tree(second);
    },
    async pushCandidate(input, headSha, expectedOldHead, authorize) {
      try {
        if (await readCandidate(input) !== headSha) return 'unverified';
        const old = await remoteHead(input, input.branch);
        if (old === headSha) return 'already_present';
        if (expectedOldHead !== undefined) {
          if (old !== expectedOldHead) return 'unverified';
          if (expectedOldHead !== null) await git(input, ['merge-base', '--is-ancestor', fullGitSha.parse(expectedOldHead), fullGitSha.parse(headSha)]);
        }
        const remoteRef = ref(input.branch);
        const report = await git(input, ['push', '--porcelain', '--no-follow-tags', '--recurse-submodules=no',
          ...(expectedOldHead !== undefined ? [`--force-with-lease=${remoteRef}:${expectedOldHead ?? ''}`] : []),
          '--', input.remote, `${fullGitSha.parse(headSha)}:${remoteRef}`], true, authorize)
          .catch(error => typeof error?.stdout === 'string' ? error.stdout as string : '');
        const update = report.split('\n').map(line => line.split('\t'))
          .find(([, updateRef]) => updateRef === `${headSha}:${remoteRef}`);
        // A head read by itself does not prove that this process wrote it. Require
        // Git's update acknowledgment too, even when the process exited with an error.
        if (update === undefined || await remoteHead(input, input.branch) !== headSha) return 'unverified';
        if (update[0] === '=') return 'already_present';
        return update[0] === ' ' || update[0] === '*' ? 'pushed' : 'unverified';
      } catch { return 'unverified'; }
    }
  };
}
