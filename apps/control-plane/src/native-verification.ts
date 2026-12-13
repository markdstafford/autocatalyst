import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { randomUUID, createHash } from 'node:crypto';
import { closeSync, constants, fsyncSync, openSync, writeSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, readFile, readlink, realpath, rm } from 'node:fs/promises';
import { basename, delimiter, dirname, isAbsolute, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify, stripVTControlCharacters } from 'node:util';
import { verificationPlatformSchema, type VerificationPhaseEvidence } from '@autocatalyst/api-contract';
import { fullGitSha, unstartedPhases, type VerificationExecutionPort } from '@autocatalyst/core';
import { processGroupExists as group, VerificationLease, verificationLeaseHeld, verificationLeaseName } from './verification-lease.js';

const exec = promisify(execFile);
const logLimit = 32 * 1024 * 1024;
const tailLimit = 8192;
const noFollow = constants.O_NOFOLLOW;
const gitEnvironment = {
  PATH: '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_TERMINAL_PROMPT: '0', GIT_ATTR_NOSYSTEM: '1', GIT_OPTIONAL_LOCKS: '0'
};
const gitArgs = ['--no-replace-objects', '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'core.attributesFile=/dev/null'];

async function git(cwd: string, ...args: string[]): Promise<Buffer> {
  return (await exec('/usr/bin/git', [...gitArgs, ...args], {
    cwd, env: gitEnvironment, encoding: 'buffer', timeout: 60_000, maxBuffer: 32 * 1024 * 1024
  })).stdout;
}

function completion(child: ChildProcess) {
  return new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => resolve({ code, signal }));
  });
}

async function pack(cwd: string, args: string[], input: number | string, output: number | 'ignore', signal: AbortSignal) {
  signal.throwIfAborted();
  const child = spawn('/usr/bin/git', [...gitArgs, ...args], {
    cwd, env: gitEnvironment, stdio: [typeof input === 'number' ? input : 'pipe', output, 'ignore']
  });
  const stop = () => child.kill('SIGKILL');
  const timer = setTimeout(stop, 120_000);
  signal.addEventListener('abort', stop, { once: true });
  try {
    if (typeof input === 'string') {
      child.stdin?.on('error', () => undefined);
      child.stdin?.end(input + '\n');
    }
    if ((await completion(child)).code !== 0) throw new Error('verification_checkout_failed');
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', stop);
  }
}

interface TrackedEntry { readonly path: string; readonly mode: string; readonly object: string }

async function prepare(entryRoot: string, candidate: string, packPath: string, signal: AbortSignal) {
  const checkout = join(entryRoot, 'checkout');
  const objectFormat = candidate.length === 64 ? 'sha256' : 'sha1';
  await mkdir(checkout);
  await git(checkout, 'init', '--quiet', '--template=', '--object-format=' + objectFormat);
  const packed = await open(packPath, 'r');
  try { await pack(checkout, ['index-pack', '--stdin'], packed.fd, 'ignore', signal); }
  finally { await packed.close(); }
  await git(checkout, '-c', 'core.autocrlf=false', 'checkout', '--detach', '--quiet', candidate);
  const index = await git(checkout, 'ls-files', '--stage', '-z');
  const indexFlags = await git(checkout, 'ls-files', '-v', '-z');
  const decoded = index.toString('utf8');
  if (!Buffer.from(decoded).equals(index)) throw new Error('verification_checkout_invalid_path');
  const tracked: TrackedEntry[] = decoded.split('\0').filter(Boolean).map(value => {
    const match = /^(100644|100755|120000) ([a-f0-9]+) 0\t([\s\S]+)$/u.exec(value);
    if (value.startsWith('160000 ')) throw new Error('verification_checkout_submodule');
    if (!match || isAbsolute(match[3]!) || match[3]!.split('/').some(part => !part || part === '.' || part === '..' || part.toLowerCase() === '.git')) {
      throw new Error('verification_checkout_unsupported_entry');
    }
    return { mode: match[1]!, object: match[2]!, path: match[3]! };
  });
  async function unchanged() {
    try {
      if (!(await lstat(checkout)).isDirectory() || !(await lstat(join(checkout, '.git'))).isDirectory() ||
          (await git(checkout, 'rev-parse', '--absolute-git-dir')).toString().trim() !== await realpath(join(checkout, '.git')) ||
          (await git(checkout, 'rev-parse', '--verify', 'HEAD^{commit}')).toString().trim() !== candidate ||
          !(await git(checkout, 'ls-files', '--stage', '-z')).equals(index) ||
          !(await git(checkout, 'ls-files', '-v', '-z')).equals(indexFlags)) return false;
      try { await git(checkout, 'symbolic-ref', '-q', 'HEAD'); return false; }
      catch (error) { if ((error as {code?: number}).code !== 1) return false; }
      const seen = new Set<string>();
      for (const item of tracked) {
        const parts = item.path.split('/');
        parts.pop();
        let parent = checkout;
        for (const part of parts) {
          parent = join(parent, part);
          if (!seen.has(parent)) {
            if (!(await lstat(parent)).isDirectory()) return false;
            seen.add(parent);
          }
        }
        const path = join(checkout, item.path);
        const info = await lstat(path);
        const symlink = item.mode === '120000';
        if (symlink ? !info.isSymbolicLink() : !info.isFile() || Boolean(info.mode & 0o100) !== (item.mode === '100755')) return false;
        const contents = symlink ? await readlink(path, { encoding: 'buffer' }) : await readFile(path);
        if (createHash(objectFormat).update('blob ' + contents.length + '\0').update(contents).digest('hex') !== item.object) return false;
      }
      return true;
    } catch { return false; }
  }
  if (!await unchanged()) throw new Error('verification_checkout_transformed');
  return { checkout, unchanged };
}

async function gitDirectory(repoRoot: string) {
  return realpath((await git(repoRoot, 'rev-parse', '--absolute-git-dir')).toString().trim());
}

async function scratchFor(repoRoot: string) {
  if (basename(repoRoot) !== 'repo') throw new Error('verification_scratch_invalid');
  const root = await realpath(dirname(repoRoot));
  const scratch = join(root, 'scratch');
  if (!(await lstat(scratch)).isDirectory() || await realpath(scratch) !== scratch) throw new Error('verification_scratch_invalid');
  return scratch;
}

export function sanitizeVerificationOutput(output: string): string {
  return stripVTControlCharacters(output)
    .replace(/[^\P{C}\r\n\t]/gu, '')
    .replace(/(?:authorization|password|secret|api[_-]?key|token)\s*[:=][^\r\n]*/giu, '[redacted]')
    .replace(/:\/\/[^/@\s]+@/gu, '://[redacted]@')
    .replace(/\b(?:gh[pousr]_|github_pat_|sk-|AKIA)[A-Za-z0-9_-]+|\b[A-Za-z0-9_-]{36,}\b/gu, '[redacted]');
}

function safeTail(tail: Buffer): string {
  const bytes = Buffer.from(sanitizeVerificationOutput(tail.toString('utf8')));
  let start = Math.max(0, bytes.length - tailLimit);
  while (start < bytes.length && (bytes[start]! & 0xc0) === 0x80) start++;
  return bytes.subarray(start).toString('utf8');
}

async function runPhase(input: {
  command: string; timeoutSeconds: number; cwd: string; env: NodeJS.ProcessEnv; signal: AbortSignal; file: number; lease: VerificationLease
}) {
  const start = performance.now();
  const child = input.lease.launch('/bin/sh', ['-c', input.command], { cwd: input.cwd, env: input.env });
  let termination: VerificationPhaseEvidence['termination'];
  let grace: NodeJS.Timeout | undefined;
  let pipeDeadline: NodeJS.Timeout | undefined;
  let leaderExited = false;
  let escapedPipes = false;
  let writeFailed = false;
  let size = 0;
  let tail = Buffer.alloc(0);
  const stop = (reason: NonNullable<VerificationPhaseEvidence['termination']>) => {
    if (termination) return;
    termination = reason;
    group(child.pid, 'SIGTERM');
    grace = setTimeout(() => {
      const killedGroup = group(child.pid, 'SIGKILL');
      // A deliberately detached descendant can hold a pipe after the leader
      // and its process group vanish. In that case the group cannot prove cleanup.
      if (leaderExited && !killedGroup) escapedPipes = true;
      child.stdout?.destroy();
      child.stderr?.destroy();
    }, 5000);
  };
  const onAbort = () => stop('canceled');
  const timer = setTimeout(() => stop('timeout'), input.timeoutSeconds * 1000);
  input.signal.addEventListener('abort', onAbort, { once: true });
  if (input.signal.aborted) onAbort();
  const collect = (chunk: Buffer) => {
    if (writeFailed) return;
    const prefix = chunk.subarray(0, logLimit - size);
    try {
      let offset = 0;
      while (offset < prefix.length) offset += writeSync(input.file, prefix, offset);
    } catch { writeFailed = true; stop('output_limit'); return; }
    size += prefix.length;
    tail = Buffer.concat([tail, prefix]).subarray(-tailLimit);
    if (prefix.length < chunk.length) stop('output_limit');
  };
  child.stdout?.on('data', collect);
  child.stderr?.on('data', collect);
  child.once('exit', () => {
    leaderExited = true;
    // Normally close follows exit immediately. Do not wait indefinitely on an
    // inherited pipe, even if the declared timeout is long.
    if (!termination) pipeDeadline = setTimeout(() => stop('cleanup_unproved'), 500);
  });
  let exit;
  try {
    const exited = await completion(child);
    exit = exited;
    if (group(child.pid, 0) && !termination) stop('cleanup_unproved');
    if (group(child.pid, 0)) {
      const deadline = performance.now() + 5500;
      while (group(child.pid, 0) && performance.now() < deadline) await delay(50);
    }
  } finally {
    clearTimeout(timer);
    clearTimeout(grace);
    clearTimeout(pipeDeadline);
    input.signal.removeEventListener('abort', onAbort);
  }
  return {
    termination, hold: escapedPipes || group(child.pid, 0), writeFailed, exitCode: exit.code, signal: exit.signal,
    tail: safeTail(tail), durationMs: Math.max(0, Math.round(performance.now() - start))
  };
}

/** Trusted native fallback; disposable directories and environment hygiene are not isolation. */
export function createNativeVerification(toolchainPath: string): VerificationExecutionPort {
  const platform = verificationPlatformSchema.safeParse(process.platform);
  const path = toolchainPath.split(delimiter).filter(isAbsolute).join(delimiter) || '/usr/bin:/bin';
  return {
    platform: process.platform,
    async execute(input) {
      const phases = unstartedPhases(input.declaration);
      const blocked = (reason: string, hold = false) => ({ outcome: 'blocked' as const, reason, phases, hold });
      if (!platform.success || !await input.authorize()) return blocked('verification_executor_unavailable');
      if (input.declaration.some(entry => entry.platform !== undefined && entry.platform !== platform.data)) return blocked('verification_platform_mismatch');
      const root = await scratchFor(input.repoRoot).catch(() => undefined);
      if (!root) return blocked('verification_scratch_unavailable');
      const admin = await gitDirectory(input.repoRoot).catch(() => undefined);
      if (!admin) return blocked('verification_workspace_unavailable');
      let lease: VerificationLease | undefined;
      try { lease = VerificationLease.acquire(join(admin, verificationLeaseName)); }
      catch { return blocked('verification_scratch_unavailable'); }
      if (!lease) return blocked('verification_process_state_unknown', true);
      let hold = false;
      let packRoot: string | undefined;
      try {
        if (input.signal.aborted) return { outcome: 'canceled', phases };
        packRoot = await mkdtemp(join(root, 'verification-pack-'));
        const packPath = join(packRoot, 'objects.pack');
        const candidate = fullGitSha.parse(input.candidateSha);
        const file = await open(packPath, 'wx', 0o600);
        try { await pack(input.repoRoot, ['pack-objects', '--stdout', '--revs'], candidate, file.fd, input.signal); }
        finally { await file.close(); }
        for (const [index, entry] of input.declaration.entries()) {
          if (input.signal.aborted) return { outcome: 'canceled', phases };
          if (!await input.authorize()) return blocked('verification_executor_unavailable');
          const entryRoot = await mkdtemp(join(root, 'verification-entry-'));
          try {
            const prepared = await prepare(entryRoot, candidate, packPath, input.signal);
            const env = {
              PATH: path, HOME: join(entryRoot, 'home'), TMPDIR: join(entryRoot, 'tmp'),
              XDG_CACHE_HOME: join(entryRoot, 'cache'), GIT_TERMINAL_PROMPT: '0'
            };
            await Promise.all([env.HOME, env.TMPDIR, env.XDG_CACHE_HOME].map(path => mkdir(path, { mode: 0o700 })));
            for (const [phaseIndex, evidence] of phases.entries()) {
              if (evidence.commandIndex !== index) continue;
              const declaration = evidence.phase === 'setup' ? entry.setup! : entry;
              if (input.signal.aborted) return { outcome: 'canceled', phases };
              const logKey = randomUUID();
              const fd = openSync(join(root, 'verification-' + logKey + '.log'), constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | noFollow, 0o600);
              let result;
              try {
                if (!await input.authorize()) return blocked('verification_executor_unavailable');
                if (input.signal.aborted) return { outcome: 'canceled', phases };
                if (input.reportProgress) {
                  phases[phaseIndex] = { ...evidence, status: 'running', command: declaration.command, platform: platform.data };
                  await input.reportProgress(phases);
                  if (input.signal.aborted || !await input.authorize()) {
                    phases[phaseIndex] = evidence;
                    if (input.signal.aborted) return { outcome: 'canceled', phases };
                    return blocked('verification_executor_unavailable');
                  }
                }
                result = await runPhase({ ...declaration, cwd: prepared.checkout, env, signal: input.signal, file: fd, lease });
                hold = result.hold;
                if (!hold) lease.clearGroup();
                try { fsyncSync(fd); } catch { return blocked('verification_log_unavailable', hold); }
              } finally { closeSync(fd); }
              if (result.writeFailed) return blocked('verification_log_unavailable', hold);
              const termination = result.termination ?? (!await prepared.unchanged() ? 'tracked_mutation' : undefined);
              const canceled = input.signal.aborted || termination === 'canceled';
              const passed = !canceled && !hold && !termination && result.exitCode === 0;
              phases[phaseIndex] = {
                ...evidence, status: canceled ? 'canceled' : passed ? 'passed' : 'failed',
                command: declaration.command, platform: platform.data, exitCode: result.exitCode, signal: result.signal,
                durationMs: result.durationMs, tail: result.tail, logKey,
                ...(termination ? { termination, partial: termination === 'output_limit' } : {})
              };
              if (canceled) return { outcome: 'canceled', phases, hold };
              if (!passed) return { outcome: 'failed', phases, hold };
              await input.reportProgress?.(phases);
            }
          } finally { if (!hold) await rm(entryRoot, { recursive: true, force: true }); }
        }
        return { outcome: 'passed', phases };
      } catch (error) {
        if (input.signal.aborted) return { outcome: 'canceled', phases, hold };
        const code = error instanceof Error ? error.message : '';
        return blocked(['verification_checkout_submodule', 'verification_checkout_transformed'].includes(code)
          ? code : 'verification_checkout_or_log_unavailable', hold);
      } finally {
        try { if (packRoot) await rm(packRoot, { recursive: true, force: true }); }
        finally { lease.release(hold); }
      }
    },
    async workspaceHeld(repoRoot) {
      try {
        return verificationLeaseHeld(join(await gitDirectory(repoRoot), verificationLeaseName));
      } catch { return false; }
    },
    async readLog(repoRoot, logKey) {
      if (!/^[a-f0-9-]{36}$/u.test(logKey)) return null;
      try {
        const scratch = await scratchFor(repoRoot);
        const path = join(scratch, 'verification-' + logKey + '.log');
        const file = await open(path, constants.O_RDONLY | noFollow | constants.O_NONBLOCK);
        try {
          const info = await file.stat();
          if (!info.isFile() || info.nlink !== 1 || info.size > logLimit) return null;
          // A file can grow after fstat. Never read beyond the native log bound.
          const buffer = Buffer.alloc(info.size);
          let offset = 0;
          while (offset < buffer.length) {
            const { bytesRead } = await file.read(buffer, offset, buffer.length - offset, offset);
            if (!bytesRead) break;
            offset += bytesRead;
          }
          return buffer.subarray(0, offset);
        } finally { await file.close(); }
      } catch (error) {
        if (['ENOENT', 'ENOTDIR', 'ELOOP'].includes((error as NodeJS.ErrnoException).code ?? '') ||
            (error instanceof Error && error.message === 'verification_scratch_invalid')) return null;
        throw error;
      }
    }
  };
}
