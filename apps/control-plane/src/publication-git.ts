import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { access, lstat, mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { integrationLeaseName, processGroupExists, VerificationLease, verificationLeaseHeld } from './verification-lease.js';
import { fullGitSha, type PublicationGitPort, type PublicationReviewSnapshot, type PublicationWorkspace } from '@autocatalyst/core';

const exec = promisify(execFile);
const timeoutMs = 25_000;
export const publicationReviewDirectoryPrefix = 'publication-review-';
async function leasedGit(lease: VerificationLease, args: readonly string[], cwd: string, env: NodeJS.ProcessEnv, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const child = lease.launch('/usr/bin/git', args, { cwd, env });
  const output: Buffer[] = [];
  let bytes = 0;
  let stopped = false;
  let escalation: NodeJS.Timeout | undefined;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    processGroupExists(child.pid, 'SIGTERM');
    escalation = setTimeout(() => {
      processGroupExists(child.pid, 'SIGKILL');
      child.stdout?.destroy();
      child.stderr?.destroy();
    }, 5000);
  };
  const timer = setTimeout(stop, timeoutMs);
  signal?.addEventListener('abort', stop, { once: true });
  if (signal?.aborted) stop();
  child.stdout?.on('data', (chunk: Buffer) => {
    bytes += chunk.length;
    if (bytes > 8 * 1024 * 1024) stop();
    else output.push(chunk);
  });
  child.stderr?.resume();
  try {
    const code = await new Promise<number | null>((accept, reject) => {
      child.once('error', reject);
      child.once('close', accept);
    });
    if (lease.groupIsLive()) {
      stop();
      const deadline = performance.now() + 5500;
      while (lease.groupIsLive() && performance.now() < deadline) await delay(50);
    }
    if (!lease.groupIsLive()) lease.clearGroup();
    if (stopped || code !== 0 || lease.groupIsLive()) throw new Error('publication_git_interrupted');
    return Buffer.concat(output).toString('utf8');
  } finally {
    clearTimeout(timer);
    clearTimeout(escalation);
    signal?.removeEventListener('abort', stop);
  }
}

const operationMarkers = ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'rebase-merge', 'rebase-apply', 'sequencer', 'BISECT_START', 'index.lock'];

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
  async function git(input: PublicationWorkspace, args: readonly string[], remote = false, authorize?: () => Promise<boolean>, checkedBinding = false, lease?: VerificationLease, signal?: AbortSignal): Promise<string> {
    const [root, cwd] = await Promise.all([realpath(input.workspaceRootOverride ?? workspacesRoot), realpath(input.workspaceRepoRoot)]);
    const contained = relative(root, cwd);
    if (contained === '' || contained === '..' || contained.startsWith(`..${sep}`)) throw new Error('publication_workspace_outside_root');
    const env: NodeJS.ProcessEnv = {
      PATH: '/usr/bin:/bin', GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_SYSTEM: '/dev/null', GIT_ATTR_NOSYSTEM: '1',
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
    const local = async (command: readonly string[]) =>
      (await exec('/usr/bin/git', [...config, ...command], { cwd, env, timeout: timeoutMs, maxBuffer: 8 * 1024 * 1024 })).stdout;
    if (!checkedBinding && reposRoot !== undefined) {
      if (!/^[a-z\d_.-]+\/[a-z\d_.-]+$/iu.test(input.repository) ||
          input.repository.split('/').some(part => part === '.' || part === '..')) throw new Error('publication_repository_invalid');
      const trusted = resolve(await realpath(reposRoot), input.repository, '.git');
      const actual = (await local(['rev-parse', '--path-format=absolute', '--git-common-dir'])).trim();
      if (await realpath(actual) !== trusted || !(await lstat(trusted)).isDirectory()) throw new Error('publication_repository_changed');
    }
    const localConfig = checkedBinding ? [] : (await local(['config', '--local', '--no-includes', '--name-only', '--list'])).split('\n');
    if (localConfig.some(key => /^(?:include(?:if)?\.|filter\.|merge\..*\.driver$|url\.|diff\..*\.(?:command|textconv)$|remote\..*\.(?:uploadpack|receivepack)$|(?:http\..*\.|http\.)proxy$|gpg\.(?:program|openpgp\.program|ssh\.program|x509\.program)$|core\.(?:askpass|worktree|attributesfile|gitproxy|alternaterefscommand)$|extensions\.worktreeconfig$)/iu.test(key))) {
      throw new Error('publication_workspace_unsafe_config');
    }
    if (authorize !== undefined && !await authorize()) throw new Error('repair_claim_retired');
    return lease ? leasedGit(lease, [...config, ...args], cwd, env, signal) : local(args);
  }

  async function candidate(input: PublicationWorkspace, allowEdits = false): Promise<string> {
    if ((await git(input, ['symbolic-ref', '-q', 'HEAD'])).trim() !== ref(input.branch)) throw new Error('publication_branch_changed');
    const checkedGit = (...args: string[]) => git(input, args, false, undefined, true);
    if ((await checkedGit('rev-parse', '--show-prefix')).trim() !== '') throw new Error('publication_workspace_not_root');
    if ((!allowEdits && (await checkedGit('status', '--porcelain=v1', '-z', '--untracked-files=all')).length !== 0) ||
        (await checkedGit('ls-files', '-v', '-z')).split('\0').some(path => /^[a-zS] /u.test(path))) {
      throw new Error('publication_workspace_dirty');
    }
    const markers = (await checkedGit('rev-parse', ...operationMarkers.flatMap(marker => ['--git-path', marker]))).trimEnd().split('\n');
    if (markers.length !== operationMarkers.length) throw new Error('publication_workspace_busy');
    for (const path of markers) {
      try {
        await access(resolve(input.workspaceRepoRoot, path));
        throw new Error('publication_workspace_busy');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      }
    }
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

  const integrationLeasePath = async (input: PublicationWorkspace) => resolve(input.workspaceRepoRoot,
    (await git(input, ['rev-parse', '--git-path', integrationLeaseName])).trim());
  const readCandidate: PublicationGitPort['readCandidate'] = async input => candidate(input).catch(() => null);
  return {
    readCandidate,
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
      let lease: VerificationLease | undefined;
      try { lease = VerificationLease.acquire(await integrationLeasePath(input)); }
      catch { return { kind: 'workspace_unavailable' }; }
      if (!lease) return { kind: 'workspace_unavailable', hold: true };
      let inspectionRequired = false;
      try {
        const sourceSha = await readCandidate(input);
        if (sourceSha === null || (expectedSource !== undefined && sourceSha !== expectedSource)) return { kind: 'workspace_unavailable' };
        const pin = `refs/autocatalyst/integration/${randomUUID()}`;
        let targetSha: string;
        try {
          await git(input, ['fetch', '--no-tags', '--no-write-fetch-head', '--no-recurse-submodules', '--refmap=', '--', input.remote, `${ref(input.base)}:${pin}`], true, undefined, false, lease, options?.signal);
          targetSha = sha(await git(input, ['rev-parse', '--verify', `${pin}^{commit}`]));
        } catch {
          if (lease.groupIsLive()) {
            inspectionRequired = true;
            return { kind: 'workspace_unavailable', sourceSha, hold: true };
          }
          return { kind: 'target_unverified', sourceSha };
        } finally {
          if (!lease.groupIsLive()) await git(input, ['update-ref', '-d', pin]).catch(() => undefined);
        }
        if (options?.pin && !await options.pin(sourceSha, targetSha)) return { kind: 'workspace_unavailable', sourceSha, targetSha };
        if (await readCandidate(input) !== sourceSha) return { kind: 'workspace_unavailable', sourceSha, targetSha };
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
              await git(input, ['merge', '--abort'], false, undefined, false, lease);
              if (await readCandidate(input) === sourceSha) cleanup = 'restored';
            }
          } catch { /* Keep the workspace for host inspection. */ }
          inspectionRequired = cleanup === 'inspection_required';
          return { kind: 'conflict', sourceSha, targetSha, paths, cleanup };
        }
      } finally { lease.release(inspectionRequired); }
    },
    async verifyFreeze(input, reviewedSha, freeze) {
      const publishSha = await readCandidate(input);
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
          await git(input, ['merge-base', '--is-ancestor', fullGitSha.parse(expectedOldHead), fullGitSha.parse(headSha)]);
        }
        const remoteRef = ref(input.branch);
        const report = await git(input, ['push', '--porcelain', '--no-follow-tags', '--recurse-submodules=no',
          ...(expectedOldHead !== undefined ? [`--force-with-lease=${remoteRef}:${expectedOldHead}`] : []),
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
