import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import type { VerificationNoLaunch } from '@autocatalyst/api-contract';
import {
  fullGitSha, pinDeclaration, unstartedPhases, verificationExecutorMatches,
  type VerificationExecutionInput, type VerificationExecutionResult
} from '@autocatalyst/core';
import { completion, git, gitArgs, gitDirectory, gitEnvironment, logLimit, safeTail, scratchFor, tailLimit } from './verification-host-files.js';
import { VerificationLease, integrationLeaseName, verificationLeaseHeld, verificationLeaseName } from './verification-lease.js';
import { VmQualificationPolicy, vmExecutorIdentity, type VmQualification } from './verification-vm-qualification.js';
import { hashVmFile, sealVmMedia, vmBlockSize, vmManifestLimit, VmWire, type VmJobIdentity } from './verification-vm-wire.js';

type VmPolicy = Pick<VmQualificationPolicy, 'current' | 'staged'>;
type SimpleCode = Exclude<VerificationNoLaunch, { name: string }>['code'];
class Block extends Error {
  constructor(readonly code: SimpleCode) { super(code); }
}
function boundedExit(child: ChildProcess) {
  return completion(child).catch(() => ({ code: null, signal: null }));
}

async function packSnapshot(input: VerificationExecutionInput, path: string, qualification: VmQualification) {
  const candidate = fullGitSha.parse(input.candidateSha);
  const tree = fullGitSha.parse((await git(input.repoRoot, 'rev-parse', candidate + '^{tree}')).toString().trim());
  const listed = await git(input.repoRoot, 'ls-tree', '-rtz', candidate);
  const rows = listed.toString('utf8').split('\0');
  if (rows.pop() !== '' || rows.length > qualification.fileCount) throw new Block('guest_input_invalid');
  const objects = new Set([candidate, tree]);
  for (const row of rows) {
    const object = /^(?:100644|100755|120000|040000) (?:blob|tree) ([0-9a-f]+)\t/u.exec(row)?.[1];
    if (!object || object.length !== candidate.length) throw new Block('guest_input_invalid');
    objects.add(object);
  }
  // Supply exact object IDs, not a revision walk. No ancestors, refs, or local
  // Git config files are sent, and stored deltas cannot add unrelated objects.
  const signal = AbortSignal.any([input.signal, AbortSignal.timeout(120_000)]);
  signal.throwIfAborted();
  const child = spawn('/usr/bin/git', [...gitArgs, '-c', 'core.bigFileThreshold=1m', 'pack-objects',
    '--stdout', '--window=0', '--threads=1', '--no-reuse-delta', '--no-reuse-object'],
    { cwd: input.repoRoot, env: gitEnvironment, signal, stdio: ['pipe', 'pipe', 'ignore'] });
  const exit = boundedExit(child);
  child.stdin.on('error', () => undefined);
  child.stdin.end([...objects].join('\n') + '\n');
  let size = 0;
  try {
    await pipeline(child.stdout, async function* (chunks) {
      for await (const chunk of chunks) {
        size += chunk.length;
        if (size > qualification.mediaBytes) throw new Block('guest_input_invalid');
        yield chunk;
      }
    }, createWriteStream(path, { flags: 'wx', mode: 0o600 }), { signal });
    if ((await exit).code !== 0) throw new Block('guest_input_invalid');
  } finally {
    if (child.exitCode === null) child.kill('SIGKILL');
    await exit;
  }
  return size;
}

type Frame = Awaited<ReturnType<VmWire['read']>>;
type StopReason = 'timeout' | 'output_limit';
class PhaseStop extends Error {
  constructor(readonly reason: StopReason) { super(reason); }
}

async function receive<T>(pending: Promise<T>, deadline: number, input: VerificationExecutionInput,
  policy: VmPolicy, qualification: VmQualification, timeout: Error): Promise<T> {
  const tick = new AbortController();
  let cancel: () => void = () => undefined;
  const interrupted = new Promise<never>((_, reject) => {
    cancel = () => reject(input.signal.reason);
    if (input.signal.aborted) cancel();
    else input.signal.addEventListener('abort', cancel, { once: true });
  });
  const watchdog = async () => {
    for (;;) {
      await delay(500, undefined, { signal: tick.signal });
      if (typeof await policy.current(qualification.digest) === 'string') throw new Block('stale_policy');
    }
  };
  const timedOut = delay(Math.max(0, deadline - performance.now()), undefined, { signal: tick.signal })
    .then(() => { throw timeout; });
  try {
    const value = await Promise.race([pending, watchdog(), timedOut, interrupted]);
    input.signal.throwIfAborted();
    if (performance.now() >= deadline) throw timeout;
    return value;
  } finally {
    tick.abort();
    input.signal.removeEventListener('abort', cancel);
  }
}

async function settledWithin<T>(pending: Promise<T>, milliseconds: number): Promise<T | undefined> {
  const timer = new AbortController();
  try { return await Promise.race([pending, delay(milliseconds, undefined, { signal: timer.signal })]); }
  finally { timer.abort(); }
}

async function stopVm(child: ChildProcess, exit: ReturnType<typeof boundedExit>, wire: VmWire, graceful: boolean) {
  // Keep the serial reader drained while stopping, so an output flood can't
  // prevent the trusted supervisor observing a stop request.
  if (!graceful) child.stdout?.resume();
  if (!graceful) void wire.send({ type: 'stop' }).catch(() => undefined);
  let stopped = await settledWithin(exit, 5000);
  if (!stopped) {
    child.kill('SIGTERM'); // The helper calls Virtualization.framework's force-stop.
    stopped = await settledWithin(exit, 5000);
  }
  if (!stopped) child.kill('SIGKILL');
  child.stdin?.destroy();
  child.stdout?.destroy();
  return stopped?.signal === null && (stopped.code === 0 || stopped.code === 2);
}

export async function executeVmVerification(input: VerificationExecutionInput, policy: VmPolicy): Promise<VerificationExecutionResult> {
  const phases = unstartedPhases(input.declaration);
  const bootDurationsMs: number[] = [];
  let launcherObserved = false;
  const cleanup = (hold: boolean) => ({
    ...(launcherObserved ? { executorCleanup: hold ? 'inspection_required' as const : 'vm_stopped' as const } : {})
  });
  const blocked = (code: SimpleCode, hold = false): VerificationExecutionResult => ({
    outcome: 'blocked', reason: 'verification_executor_unavailable', noLaunch: { code }, phases, bootDurationsMs, hold, ...cleanup(hold)
  });
  const admission = input.admission;
  if (!admission || admission.executor.kind !== 'local_ubuntu_vm' || admission.repoRoot !== input.repoRoot ||
      admission.candidateSha !== input.candidateSha || pinDeclaration(admission.declaration).digest !== pinDeclaration(input.declaration).digest ||
      input.declaration.some(entry => entry.platform !== 'linux')) {
    return blocked('guest_unavailable');
  }
  const qualification = await policy.current(admission.executor.qualificationDigest);
  if (typeof qualification === 'string') return blocked(qualification);
  const staging = await policy.staged({ ...admission, candidateSha: input.candidateSha }, qualification).catch(() => undefined);
  if (!staging || !verificationExecutorMatches(vmExecutorIdentity(qualification, staging), admission.executor)) return blocked('staging_unavailable');

  const admin = await gitDirectory(input.repoRoot).catch(() => undefined);
  const scratch = await scratchFor(input.repoRoot).catch(() => undefined);
  if (!admin || !scratch) return { outcome: 'blocked', reason: 'verification_workspace_unavailable', phases };
  if (verificationLeaseHeld(join(admin, integrationLeaseName))) {
    return { outcome: 'blocked', reason: 'verification_workspace_held', phases, hold: true };
  }
  const lease = await Promise.resolve().then(() => VerificationLease.acquire(join(admin, verificationLeaseName))).catch(() => undefined);
  if (!lease) return { outcome: 'blocked', reason: 'verification_process_state_unknown', phases, hold: true };
  let hold = false;
  let job: string | undefined;
  try {
    const authorize = async () => {
      input.signal.throwIfAborted();
      if (!await input.authorize() || typeof await policy.current(qualification.digest) === 'string') throw new Block('stale_policy');
      input.signal.throwIfAborted();
    };
    await authorize();
    job = await mkdtemp(join(qualification.jobRoot, 'verification-'));
    const pack = join(job, 'snapshot.pack');
    const packLength = await packSnapshot(input, pack, qualification);
    const declaration = join(job, 'declaration.json');
    const pin = pinDeclaration(input.declaration);
    const bytes = Buffer.from(JSON.stringify(pin.declaration));
    await writeFile(declaration, bytes, { mode: 0o400, flag: 'wx' });
    if (staging.some(bundle => packLength + bytes.length + (bundle?.bytes ?? 0) +
        vmManifestLimit + vmBlockSize + 16 > qualification.mediaBytes)) throw new Block('guest_input_invalid');

    for (const [entry, command] of input.declaration.entries()) {
      const nonce = randomUUID();
      const identity: VmJobIdentity = { occurrenceId: input.occurrenceId, entry, nonce, candidateSha: input.candidateSha,
        declarationDigest: pin.digest, qualificationId: qualification.id };
      const directory = join(job, nonce);
      await mkdir(directory, { mode: 0o700 });
      const mediaPath = join(directory, 'input.raw');
      const bundle = staging[entry];
      const media = await sealVmMedia(mediaPath, identity, [
        { path: pack, length: packLength }, { path: declaration, length: bytes.length, digest: pin.digest },
        ...(bundle ? [{ path: join(qualification.root, bundle.file), length: bundle.bytes, digest: bundle.digest }] : [])
      ], qualification.mediaBytes, input.signal).catch(() => { throw new Block('guest_input_invalid'); });
      if ((await lstat(mediaPath)).size !== media.length || await hashVmFile(mediaPath, media.length, input.signal) !== media.digest) throw new Block('guest_input_invalid');
      await authorize();
      const boot = performance.now();
      hold = true;
      launcherObserved = true;
      const child = lease.launchVm(join(qualification.root, qualification.launcher.file), [
        join(qualification.root, qualification.image.file), join(directory, 'system.raw'),
        join(qualification.root, qualification.kernel.file), join(qualification.root, qualification.initrd.file),
        mediaPath, String(qualification.cpu), String(qualification.memoryMiB)
      ], { cwd: directory, env: { PATH: '/usr/bin:/bin', HOME: directory } },
      { nonce, occurrence: input.occurrenceId, launcherDigest: qualification.launcher.digest });
      const exit = boundedExit(child);
      const wire = new VmWire(child.stdout!, child.stdin!, nonce);
      let protocolEnd: Promise<boolean> | undefined;
      let commandFailed = false;
      try {
        const deadline = boot + qualification.bootSeconds * 1000;
        await receive(wire.awaitGuestSerial(), deadline, input, policy, qualification, new Block('guest_unhealthy'))
          .catch(error => { if (error instanceof Block || input.signal.aborted) throw error; throw new Block('guest_unhealthy'); });
        await receive(wire.send({ type: 'bootstrap', identity, ...media, mediaBytes: qualification.mediaBytes,
          expandedBytes: qualification.expandedBytes, fileCount: qualification.fileCount, guestKernel: qualification.guestKernel }),
        deadline, input, policy, qualification, new Block('guest_unhealthy'));
        const ready = await receive(wire.read(), deadline, input, policy, qualification, new Block('guest_unhealthy'))
          .catch(error => { if (error instanceof Block || input.signal.aborted) throw error; throw new Block('guest_unhealthy'); });
        if (ready.type === 'reject') throw new Block(ready.code);
        if (ready.type !== 'ready') throw new Block('guest_protocol_invalid');
        bootDurationsMs.push(Math.round(performance.now() - boot));

        for (const [index, base] of phases.entries()) {
          if (base.commandIndex !== entry) continue;
          const declared = base.phase === 'setup' ? command.setup! : command;
          const preGrant = performance.now() + 30_000;
          await receive(input.reportProgress?.([...phases]) ?? Promise.resolve(), preGrant,
            input, policy, qualification, new Block('guest_unhealthy'));
          const logKey = randomUUID();
          const log = await open(join(scratch, 'verification-' + logKey + '.log'), 'wx', 0o600);
          let started = false;
          let size = 0;
          let tail: Buffer = Buffer.alloc(0);
          const start = performance.now();
          const expires = start + declared.timeoutSeconds * 1000;
          const timeout = new PhaseStop('timeout');
          const next = () => receive(wire.read(), expires, input, policy, qualification, timeout);
          const evidence = {
            ...base, command: declared.command, platform: 'linux' as const, logKey
          };
          try {
            // No awaited write between the final custody check and the grant.
            await receive(authorize(), preGrant, input, policy, qualification, new Block('guest_unhealthy'));
            input.signal.throwIfAborted();
            await receive(wire.send({ type: 'grant', phase: base.phase }), expires, input, policy, qualification, timeout);
            const acknowledgement = await next();
            if (acknowledgement.type !== 'started' || acknowledgement.phase !== base.phase) throw new Block('guest_protocol_invalid');
            started = true;
            phases[index] = { ...evidence, status: 'running' };
            await receive(input.reportProgress?.([...phases]) ?? Promise.resolve(), expires, input, policy, qualification, timeout);

            let frame: Frame;
            while ((frame = await next()).type === 'output' && frame.phase === base.phase) {
              const data = Buffer.from(frame.data, 'base64');
              if (data.toString('base64') !== frame.data) throw new Block('guest_protocol_invalid');
              const prefix = data.subarray(0, logLimit - size);
              for (let at = 0; at < prefix.length;) {
                const { bytesWritten } = await log.write(prefix, at);
                if (!bytesWritten) throw new Error('verification_log_unavailable');
                at += bytesWritten;
              }
              size += prefix.length;
              tail = Buffer.concat([tail, prefix]).subarray(-tailLimit);
              if (prefix.length < data.length) throw new PhaseStop('output_limit');
            }
            if (frame.type !== 'result' || frame.phase !== base.phase) throw new Block('guest_protocol_invalid');
            if (!frame.empty) throw new Block('guest_unhealthy');
            if (!frame.intact) throw new Block('guest_input_invalid');
            commandFailed = frame.exitCode !== 0;
            phases[index] = { ...evidence, status: commandFailed ? 'failed' : 'passed', exitCode: frame.exitCode,
              durationMs: Math.round(performance.now() - start), tail: safeTail(tail) };
          } catch (error) {
            if (!started || !(error instanceof PhaseStop)) throw error;
            phases[index] = { ...evidence, status: 'failed', exitCode: null, durationMs: Math.round(performance.now() - start),
              termination: error.reason, partial: error.reason === 'output_limit', tail: safeTail(tail) };
            commandFailed = true;
            break;
          } finally {
            try { await log.sync(); } finally { await log.close(); }
          }
          if (commandFailed) break;
        }

        if (!phases.some(phase => phase.commandIndex === entry && phase.termination)) {
          const deadline = performance.now() + 5000;
          const timeout = new Block('guest_unhealthy');
          await receive(wire.send({ type: 'finish' }), deadline, input, policy, qualification, timeout);
          const end = await receive(wire.read(), deadline, input, policy, qualification, timeout);
          if (end.type !== 'stopped') throw new Block('guest_protocol_invalid');
          protocolEnd = wire.expectEnd().then(() => true, () => false);
        }
      } finally {
        hold = !await stopVm(child, exit, wire, protocolEnd !== undefined);
        if (!hold) lease.clearGroup();
      }
      if (hold) return blocked('guest_unhealthy', true);
      if (protocolEnd && !await protocolEnd) throw new Block('guest_protocol_invalid');
      await authorize();
      await rm(directory, { recursive: true, force: true });
      if (commandFailed) return { outcome: 'failed', phases, bootDurationsMs, ...cleanup(hold) };
    }
    await authorize();
    return { outcome: 'passed', phases, bootDurationsMs, ...cleanup(hold) };
  } catch (error) {
    if (input.signal.aborted) return { outcome: 'canceled', phases, bootDurationsMs, hold, ...cleanup(hold) };
    for (const [index, phase] of phases.entries()) {
      if (phase.status === 'running') phases[index] = { ...phase, status: 'canceled' };
    }
    return blocked(error instanceof Block ? error.code : 'guest_protocol_invalid', hold);
  } finally {
    try { if (job && !hold) await rm(job, { recursive: true, force: true }); }
    finally { lease.release(hold); }
  }
}
