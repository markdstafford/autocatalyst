import { randomUUID, createHash } from 'node:crypto';
import { closeSync, constants, fsyncSync, openSync, writeSync } from 'node:fs';
import { lstat, mkdir, open, readFile, readlink, realpath } from 'node:fs/promises';
import { delimiter, isAbsolute, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { verificationPlatformSchema, type VerificationPhaseEvidence } from '@autocatalyst/api-contract';
import { fullGitSha, unstartedPhases, type VerificationExecutionPort, type VerificationExecutionResult } from '@autocatalyst/core';
import { integrationLeaseName, processGroupExists as group, VerificationLease, verificationLeaseHeld, verificationLeaseName } from './verification-lease.js';

import { createNativeScratch } from './native-verification-scratch.js';
import { completion, gitArgs, gitEnvironment, gitDirectory, logLimit, noFollow, safeTail, scratchFor, tailLimit } from './verification-host-files.js';

import { nativeProcessIdentity, nativeOwnerLive, type VerificationPlace, type VerificationPlaces } from './verification-place.js';
import type { Writable } from 'node:stream';

function nativeGit(lease: VerificationLease, place: VerificationPlace | undefined, signal: AbortSignal, unproved: () => void) {
  return async (cwd: string, args: string[], io?: { input: string | number; output: number | 'ignore' }) => {
    signal.throwIfAborted();
    const child = lease.launchNative('/usr/bin/git', [...gitArgs, ...args], { cwd, env: gitEnvironment }, 120_000, place,
      io ? { input: typeof io.input === 'string' ? 'pipe' : io.input, output: io.output } : undefined);
    const done = completion(child);
    let forceDrain: NodeJS.Timeout | undefined;
    let drainUnproved = false;
    const stop = () => {
      if (forceDrain) return;
      group(child.pid, 'SIGKILL');
      forceDrain = setTimeout(() => {
        drainUnproved = true;
        child.stdout?.destroy();
        child.stderr?.destroy();
      }, 5000);
    };
    let length = 0;
    let capped = false;
    let timedOut = false;
    const chunks: Buffer[] = [];
    child.stdout?.on('data', (chunk: Buffer) => {
      length += chunk.length;
      if (length > logLimit) { capped = true; stop(); }
      else chunks.push(chunk);
    });
    child.stderr?.resume();
    if (typeof io?.input === 'string') {
      const fd = child.stdio[3] as Writable;
      fd.on('error', () => undefined);
      fd.end(io.input + '\n');
    }
    const timer = setTimeout(() => { timedOut = true; stop(); }, 120_000);
    signal.addEventListener('abort', stop, { once: true });
    if (signal.aborted) stop();
    // Detect inherited pipes even when the git leader exited normally.
    let drainTimer: NodeJS.Timeout | undefined;
    child.once('exit', () => { drainTimer = setTimeout(stop, 500); });
    try {
      const exit = await done;
      // A drain timeout by itself cannot prove that a detached child stopped.
      if (group(child.pid, 0) || drainUnproved) {
        unproved();
        throw new Error('verification_process_state_unknown');
      }
      lease.clearGroup();
      place?.clearGroup();
      signal.throwIfAborted();
      if (capped || timedOut) throw new Error('verification_checkout_failed');
      if (exit.code !== 0) throw Object.assign(new Error('verification_checkout_failed'), { code: exit.code });
      return Buffer.concat(chunks, length);
    } finally {
      clearTimeout(timer);
      clearTimeout(drainTimer);
      clearTimeout(forceDrain);
      signal.removeEventListener('abort', stop);
    }
  };
}

interface TrackedEntry { readonly path: string; readonly mode: string; readonly object: string }

async function prepare(entryRoot: string, candidate: string, packPath: string, runGit: ReturnType<typeof nativeGit>) {
  const git = (cwd: string, ...args: string[]) => runGit(cwd, args);
  const checkout = join(entryRoot, 'checkout');
  const objectFormat = candidate.length === 64 ? 'sha256' : 'sha1';
  await mkdir(checkout);
  await git(checkout, 'init', '--quiet', '--template=', '--object-format=' + objectFormat);
  const packed = await open(packPath, 'r');
  try { await runGit(checkout, ['index-pack', '--stdin'], { input: packed.fd, output: 'ignore' }); }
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
  command: string; timeoutSeconds: number; cwd: string; env: NodeJS.ProcessEnv; signal: AbortSignal; file: number; lease: VerificationLease; place: VerificationPlace | undefined
}) {
  input.signal.throwIfAborted();
  const start = performance.now();
  const child = input.lease.launchNative('/bin/sh', ['-c', input.command], { cwd: input.cwd, env: input.env }, input.timeoutSeconds * 1000, input.place);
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
    } catch { writeFailed = true; stop('cleanup_unproved'); return; }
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
  occurrenceId: string; stage: 'progress' | 'entry' | 'pack' | 'lease' | 'rerun_setup'; code: string;
  runId?: string; commandIndex?: number; retry?: number; delayMs?: number; exitCode?: number | null;
}) => void, places?: VerificationPlaces, identity = nativeProcessIdentity,
sleep: (ms: number, signal: AbortSignal) => Promise<void> = (ms, signal) => delay(ms, undefined, { signal })): VerificationExecutionPort {
  const platform = verificationPlatformSchema.safeParse(process.platform);
  const path = toolchainPath.split(delimiter).filter(isAbsolute).join(delimiter) || '/usr/bin:/bin';
  return {
    platform: process.platform,
    nativeOwnerLive: owner => nativeOwnerLive(owner, identity),
    ...(places ? { probeNativePlaces: (projectId: string) => places.probe(projectId) } : {}),
    async execute(input) {
      const phases = unstartedPhases(input.declaration);
      const blocked = (reason: string, hold = false) => ({ outcome: 'blocked' as const, reason, phases, hold });
      if (!platform.success || !await input.authorize()) return blocked('verification_executor_unavailable');
      if (input.declaration.some(entry => entry.platform !== undefined && entry.platform !== platform.data)) return blocked('verification_platform_mismatch');
      const root = await scratchFor(input.repoRoot).catch(() => undefined);
      if (!root) return blocked('verification_scratch_unavailable');
      const admin = await gitDirectory(input.repoRoot).catch(() => undefined);
      if (!admin) return blocked('verification_workspace_unavailable');
      let place: VerificationPlace | undefined;
      if (places) {
        if (!input.admission?.projectId || !input.runId) return blocked('verification_host_lock_unavailable');
        const admission = places.claim({ projectId: input.admission.projectId, runId: input.runId,
          occurrenceId: input.occurrenceId, checkout: admin });
        if (admission.kind === 'unavailable') return blocked('verification_host_lock_unavailable');
        if (admission.kind === 'waiting') return { outcome: 'waiting', phases, waiting: {
          state: admission.state, runIds: admission.runIds
        } };
        place = admission.place;
      }
      const unstarted = (reason: string, held = false) => {
        try { place?.release(false); }
        catch { return blocked('verification_host_lock_unavailable', true); }
        return blocked(reason, held);
      };
      let lease: VerificationLease | undefined;
      try {
        if (input.signal.aborted || !await input.authorize()) return unstarted('verification_executor_unavailable');
        if (input.beginNative) {
          const start = identity.start(process.pid);
          const boot = identity.boot();
          if (!start || !boot) throw new Error('verification_identity_unavailable');
          await input.beginNative({ pid: process.pid, start, boot });
        }
        input.signal.throwIfAborted();
        if (!verificationLeaseHeld(join(admin, integrationLeaseName))) {
          lease = VerificationLease.acquire(join(admin, verificationLeaseName), input.occurrenceId, identity);
        }
        if (!lease) return unstarted('verification_process_state_unknown', true);
      } catch {
        // No command was granted. A partially published checkout lease is
        // still authoritative and must never be deleted from this path.
        return unstarted('verification_scratch_unavailable', verificationLeaseHeld(join(admin, verificationLeaseName)));
      }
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
        const runGit = nativeGit(lease, place, input.signal, () => { hold = true; });
        packScope = await createNativeScratch(root, 'pack');
        const packPath = join(packScope.path, 'objects.pack');
        const candidate = fullGitSha.parse(input.candidateSha);
        const file = await open(packPath, 'wx', 0o600);
        try { await runGit(input.repoRoot, ['pack-objects', '--stdout', '--revs'], { input: candidate, output: file.fd }); }
        finally { await file.close(); }
        const retryCustodyCurrent = () => {
          try {
            lease.assertNativeIdle();
            place?.assertIdle();
            return !verificationLeaseHeld(join(admin, integrationLeaseName));
          } catch { return false; }
        };
        const runEntry = async (index: number, attempt: number): Promise<VerificationExecutionResult | 'rerun' | 'setup_retry' | undefined> => {
          const entry = input.declaration[index]!;
          if (cleanupFailed) return blocked('verification_cleanup_failed');
          if (input.signal.aborted) return { outcome: 'canceled', phases };
          if (!await input.authorize()) return blocked('verification_executor_unavailable');
          if (attempt === 2 && !retryCustodyCurrent()) {
            hold = true;
            return blocked('verification_process_state_unknown', true);
          }
          const entryScope = await createNativeScratch(root, 'entry');
          const entryRoot = entryScope.path;
          try {
            const prepared = await prepare(entryRoot, candidate, packPath, runGit);
            const env = {
              PATH: path, HOME: join(entryRoot, 'home'), TMPDIR: join(entryRoot, 'tmp'),
              XDG_CACHE_HOME: join(entryRoot, 'cache'), GIT_TERMINAL_PROMPT: '0',
              // The temporary HOME must not be kept alive by an Nx daemon.
              NX_DAEMON: 'false'
            };
            await Promise.all([env.HOME, env.TMPDIR, env.XDG_CACHE_HOME].map(path => mkdir(path, { mode: 0o700 })));
            for (const [phaseIndex, evidence] of phases.entries()) {
              if (evidence.commandIndex !== index || (evidence.attempt ?? 1) !== attempt) continue;
              const declaration = evidence.phase === 'setup' ? entry.setup! : entry;
              if (input.signal.aborted) return { outcome: 'canceled', phases };
              const logKey = randomUUID();
              const fd = openSync(join(root, 'verification-' + logKey + '.log'), constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | noFollow, 0o600);
              let result;
              let logPersisted = true;
              try {
                if (!await input.authorize()) return blocked('verification_executor_unavailable');
                if (input.signal.aborted) return { outcome: 'canceled', phases };
                if (input.reportProgress) {
                  // Omit an absent attempt: saved evidence rejects explicit undefined.
                  phases[phaseIndex] = { commandIndex: index, phase: evidence.phase, name: evidence.name,
                    ...(evidence.attempt === undefined ? {} : { attempt: evidence.attempt }),
                    status: 'running', command: declaration.command, platform: hostPlatform, logKey };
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
                if (attempt === 2 && !retryCustodyCurrent()) {
                  hold = true;
                  phases[phaseIndex] = evidence;
                  return blocked('verification_process_state_unknown', true);
                }
                result = await runPhase({ ...declaration, cwd: prepared.checkout, env, signal: input.signal, file: fd, lease, place });
                hold = result.hold;
                if (!hold) { lease.clearGroup(); place?.clearGroup(); }
                try { fsyncSync(fd); } catch { logPersisted = false; }
              } finally { closeSync(fd); }
              const unchanged = !hold && await prepared.unchanged();
              const termination = result.termination ?? (!unchanged ? 'tracked_mutation' : undefined);
              const canceled = input.signal.aborted || termination === 'canceled';
              const passed = !canceled && !hold && !termination && !result.writeFailed && logPersisted && result.exitCode === 0;
              phases[phaseIndex] = {
                ...evidence, status: canceled ? 'canceled' : passed ? 'passed' : 'failed',
                command: declaration.command, platform: hostPlatform, exitCode: result.exitCode, signal: result.signal,
                durationMs: result.durationMs, tail: result.tail, logKey,
                ...(termination ? { termination } : {}),
                ...(termination === 'output_limit' || termination === 'timeout' || hold || result.writeFailed || !logPersisted
                  ? { partial: true } : {})
              };
              if (canceled) return { outcome: 'canceled', phases, hold };
              const recorded = await progress();
              if (termination === 'timeout') return blocked('verification_timeout', hold);
              if (!recorded) return blocked('verification_progress_failed', hold);
              if (result.writeFailed || !logPersisted) return blocked('verification_log_unavailable', hold);
              if (termination === 'cleanup_unproved') return blocked('verification_process_state_unknown', hold);
              if (!passed) {
                if (attempt === 1 && evidence.phase === 'check' && !termination && !hold &&
                    unchanged && result.exitCode !== null && result.exitCode !== 0 && result.signal === null) return 'rerun';
                if (attempt === 2 && evidence.phase === 'setup') {
                  if (!termination && !hold && unchanged && result.exitCode !== null && result.exitCode !== 0 &&
                      result.signal === null) return 'setup_retry';
                  return blocked(hold ? 'verification_process_state_unknown' : 'verification_evidence_unavailable', hold);
                }
                return { outcome: 'failed', phases, hold };
              }
            }
          } finally {
            // A failure inside runPhase can bypass its normal shutdown result.
            hold ||= lease.groupIsLive();
            if (!hold) await retire('entry', entryScope);
          }
          if (hold) return blocked('verification_process_state_unknown', true);
          if (cleanupFailed) return blocked('verification_cleanup_failed');
          return undefined;
        };
        for (let index = 0; index < input.declaration.length; index++) {
          let result = await runEntry(index, 1);
          if (result === 'rerun') {
            if (hold || cleanupFailed || !await input.authorize()) {
              return blocked(hold ? 'verification_process_state_unknown' : cleanupFailed
                ? 'verification_cleanup_failed' : 'verification_executor_unavailable', hold);
            }
            if (input.signal.aborted) return { outcome: 'canceled', phases };
            const first = phases.filter(row => row.commandIndex === index);
            const insertion = phases.findIndex(row => row.commandIndex > index);
            phases.splice(insertion === -1 ? phases.length : insertion, 0,
              ...first.map(({ phase, name, commandIndex }) => ({ phase, name, commandIndex, attempt: 2, status: 'not_run' as const })));
            try { await input.reserveRerun?.(index, phases); }
            catch (error) { diagnose('progress', error); return blocked('verification_progress_failed'); }
            for (let retry = 0; ; retry++) {
              result = await runEntry(index, 2);
              if (result !== 'setup_retry') break;
              if (hold || lease.groupIsLive()) return blocked('verification_process_state_unknown', true);
              if (cleanupFailed) return blocked('verification_cleanup_failed');
              if (input.signal.aborted) return { outcome: 'canceled', phases };
              const delayMs = [30_000, 120_000][retry] ?? 0;
              const code = phases.find(phase => phase.commandIndex === index && phase.attempt === 2 && phase.phase === 'setup')?.exitCode;
              try {
                warn?.({ occurrenceId: input.occurrenceId, ...(input.runId ? { runId: input.runId } : {}), stage: 'rerun_setup',
                  code: 'verification_rerun_setup_failed', commandIndex: index, retry, delayMs,
                  exitCode: typeof code === 'number' && Number.isInteger(code) && code >= 0 && code <= 255 ? code : null });
              } catch { /* Diagnostics do not own verification. */ }
              if (!delayMs) return blocked('verification_rerun_setup_failed');
              await sleep(delayMs, input.signal);
              if (input.signal.aborted) return { outcome: 'canceled', phases };
              if (lease.groupIsLive()) return blocked('verification_process_state_unknown', true);
            }
          }
          if (result && result !== 'rerun' && result !== 'setup_retry') return result;
        }
        return { outcome: 'passed', phases };
      };
      const result = await run(lease, platform.data).catch((error: unknown) => {
        const code = error instanceof Error ? error.message : '';
        hold ||= code === 'verification_process_state_unknown' || lease.groupIsLive();
        return blocked(['verification_checkout_submodule', 'verification_checkout_transformed'].includes(code)
          ? code : 'verification_checkout_or_log_unavailable', hold);
      });
      hold ||= lease.groupIsLive();
      if (!hold && packScope) await retire('pack', packScope);
      let releaseFailed = false;
      try { lease.release(hold); } catch (error) { releaseFailed = true; diagnose('lease', error); }
      try { place?.release(hold || releaseFailed); } catch (error) { releaseFailed = true; diagnose('lease', error); }
      if (input.signal.aborted || result.outcome === 'canceled') return { outcome: 'canceled', phases, hold: hold || releaseFailed };
      if (hold) return { ...result, hold: true };
      if (result.outcome === 'blocked' && result.reason === 'verification_timeout') return { ...result, hold: releaseFailed };
      return cleanupFailed || releaseFailed ? blocked('verification_cleanup_failed', releaseFailed) : result;
    },
    async workspaceHeld(repoRoot, occurrenceId) {
      try {
        return verificationLeaseHeld(join(await gitDirectory(repoRoot), verificationLeaseName), occurrenceId, identity);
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
