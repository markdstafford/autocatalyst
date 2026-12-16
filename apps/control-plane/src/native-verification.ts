import { randomUUID, createHash } from 'node:crypto';
import { closeSync, constants, fsyncSync, openSync, writeSync } from 'node:fs';
import { lstat, mkdir, open, readFile, readlink, realpath } from 'node:fs/promises';
import { delimiter, isAbsolute, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { verificationPlatformSchema, type VerificationPhaseEvidence } from '@autocatalyst/api-contract';
import { fullGitSha, unstartedPhases, type VerificationExecutionPort, type VerificationExecutionResult } from '@autocatalyst/core';
import { processGroupExists as group, VerificationLease, verificationLeaseHeld, verificationLeaseName } from './verification-lease.js';

import { createNativeScratch } from './native-verification-scratch.js';
import { completion, git, gitDirectory, logLimit, noFollow, pack, safeTail, scratchFor, tailLimit } from './verification-host-files.js';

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

export { sanitizeVerificationOutput } from '@autocatalyst/core';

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
export function createNativeVerification(toolchainPath: string, warn?: (fields: {
  occurrenceId: string; stage: 'progress' | 'entry' | 'pack' | 'lease'; code: string;
}) => void): VerificationExecutionPort {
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
      let cleanupFailed = false;
      const diagnose = (stage: 'progress' | 'entry' | 'pack' | 'lease', error: unknown) => {
        const code = error instanceof Error && 'code' in error ? error.code : undefined;
        const safe = typeof code === 'string' && ['ENOTEMPTY', 'EBUSY', 'EEXIST', 'ENOENT', 'EPERM', 'EACCES',
          'ENOSPC', 'EIO', 'EROFS', 'EMFILE', 'ENFILE', 'SQLITE_BUSY', 'SQLITE_FULL', 'SQLITE_IOERR'].includes(code);
        try { warn?.({ occurrenceId: input.occurrenceId, stage, code: safe ? code : 'unknown' }); }
        catch { /* A diagnostic sink cannot prevent lease release. */ }
      };
      const progress = async () => {
        try { await input.reportProgress?.(phases); return true; }
        catch (error) { diagnose('progress', error); return false; }
      };
      const retire = async (stage: 'entry' | 'pack', scope: Awaited<ReturnType<typeof createNativeScratch>>) => {
        try { await scope.remove(); }
        catch (error) { cleanupFailed = true; diagnose(stage, error); }
      };
      let packScope: Awaited<ReturnType<typeof createNativeScratch>> | undefined;
      const run = async (lease: VerificationLease, hostPlatform: 'darwin' | 'linux'): Promise<VerificationExecutionResult> => {
        if (input.signal.aborted) return { outcome: 'canceled', phases };
        packScope = await createNativeScratch(root, 'pack');
        const packPath = join(packScope.path, 'objects.pack');
        const candidate = fullGitSha.parse(input.candidateSha);
        const file = await open(packPath, 'wx', 0o600);
        try { await pack(input.repoRoot, ['pack-objects', '--stdout', '--revs'], candidate, file.fd, input.signal); }
        finally { await file.close(); }
        for (const [index, entry] of input.declaration.entries()) {
          if (input.signal.aborted) return { outcome: 'canceled', phases };
          if (!await input.authorize()) return blocked('verification_executor_unavailable');
          const entryScope = await createNativeScratch(root, 'entry');
          const entryRoot = entryScope.path;
          try {
            const prepared = await prepare(entryRoot, candidate, packPath, input.signal);
            const env = {
              PATH: path, HOME: join(entryRoot, 'home'), TMPDIR: join(entryRoot, 'tmp'),
              XDG_CACHE_HOME: join(entryRoot, 'cache'), GIT_TERMINAL_PROMPT: '0',
              // The temporary HOME must not be kept alive by an Nx daemon.
              NX_DAEMON: 'false'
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
                  phases[phaseIndex] = { ...evidence, status: 'running', command: declaration.command, platform: hostPlatform };
                  if (!await progress()) {
                    phases[phaseIndex] = evidence;
                    return blocked('verification_progress_failed');
                  }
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
                command: declaration.command, platform: hostPlatform, exitCode: result.exitCode, signal: result.signal,
                durationMs: result.durationMs, tail: result.tail, logKey,
                ...(termination ? { termination, partial: termination === 'output_limit' } : {})
              };
              if (canceled) return { outcome: 'canceled', phases, hold };
              if (!passed) return { outcome: 'failed', phases, hold };
              if (!await progress()) return blocked('verification_progress_failed');
            }
          } finally {
            // A failure inside runPhase can bypass its normal shutdown result.
            hold ||= lease.groupIsLive();
            if (!hold) await retire('entry', entryScope);
          }
          if (hold) return blocked('verification_process_state_unknown', true);
          if (cleanupFailed) return blocked('verification_cleanup_failed');
        }
        return { outcome: 'passed', phases };
      };
      const result = await run(lease, platform.data).catch((error: unknown) => {
        const code = error instanceof Error ? error.message : '';
        return blocked(['verification_checkout_submodule', 'verification_checkout_transformed'].includes(code)
          ? code : 'verification_checkout_or_log_unavailable', hold);
      });
      if (!hold && packScope) await retire('pack', packScope);
      let releaseFailed = false;
      try { lease.release(hold); } catch (error) { releaseFailed = true; diagnose('lease', error); }
      if (input.signal.aborted || result.outcome === 'canceled') return { outcome: 'canceled', phases, hold: hold || releaseFailed };
      if (hold) return { ...result, hold: true };
      return cleanupFailed || releaseFailed ? blocked('verification_cleanup_failed', releaseFailed) : result;
    },
    async workspaceHeld(repoRoot, occurrenceId) {
      try {
        return verificationLeaseHeld(join(await gitDirectory(repoRoot), verificationLeaseName), occurrenceId);
      } catch { return occurrenceId !== undefined; }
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
