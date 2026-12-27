import { randomUUID } from 'node:crypto';
import { spawn, spawnSync, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { closeSync, constants, fstatSync, fsyncSync, openSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { nativeMonotonicSeconds, nativeProcessIdentity, type NativeProcessIdentity, type VerificationPlace } from './verification-place.js';
import { z } from 'zod';

const fileId = z.string().regex(/^\d+:\d+$/u);
const vmJobSchema = z.object({
  occurrence: z.string().min(1), root: z.string().min(1), rootId: fileId,
  name: z.string().regex(/^verification-[0-9a-f-]{36}$/u), directoryId: fileId
}).strict();
const recordSchema = z.object({
  ownerPid: z.number().int().positive(),
  acquiredAt: z.string().datetime(),
  group: z.number().int().positive().optional(),
  launchedAt: z.string().datetime().optional(),
  inspectionRequired: z.boolean().optional(),
  native: z.object({
    occurrence: z.string().min(1), generation: z.string().uuid(), start: z.string().min(1), boot: z.string().min(1),
    groupStart: z.string().min(1).optional(), deadline: z.number().finite().nonnegative().optional()
  }).strict().optional(),
  vmJob: vmJobSchema.optional(),
  vm: z.object({ nonce: z.string().uuid(), occurrence: z.string().min(1), launcherDigest: z.string().regex(/^[a-f0-9]{64}$/u),
    startToken: z.string().min(1).optional() }).strict().optional()
}).strict();
type LeaseRecord = z.infer<typeof recordSchema>;
export const integrationLeaseName = 'autocatalyst-integration-active';
export const verificationLeaseName = 'autocatalyst-verification-active';

export function processGroupExists(group: number | undefined, signal: NodeJS.Signals | 0 = 0): boolean {
  return group !== undefined && exists(-group, signal);
}
function exists(pid: number, signal: NodeJS.Signals | 0 = 0): boolean {
  try { process.kill(pid, signal); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== 'ESRCH'; }
}

function startToken(pid: number) {
  const result = spawnSync('/bin/ps', ['-p', String(pid), '-o', 'lstart='], { encoding: 'utf8', timeout: 2000,
    env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' } });
  return result.status === 0 && result.stdout.trim() || undefined;
}

function syncDirectory(path: string) {
  const directory = openSync(path, 'r');
  try { fsyncSync(directory); } finally { closeSync(directory); }
}

function readPrivateFile(path: string, limit: number): string {
  const file = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(file);
    if (!info.isFile() || info.nlink !== 1 || info.size > limit) throw new Error('invalid_verification_record');
    return readFileSync(file, 'utf8');
  } finally { closeSync(file); }
}

function privateDirectoryId(path: string): string {
  const info = lstatSync(path, { bigint: true });
  const uid = process.getuid?.();
  if (uid === undefined || !info.isDirectory() || info.uid !== BigInt(uid) || (info.mode & 0o077n) !== 0n ||
      !isAbsolute(path) || resolve(path) !== path || realpathSync(path) !== path) throw new Error('invalid_vm_job_directory');
  return info.dev + ':' + info.ino;
}

function removeVmJob(job: z.infer<typeof vmJobSchema>) {
  // The root was qualified (root-owned ancestors, private service-owned
  // directory) before launch. Neither the guest nor the candidate agent can
  // change its children. Check both filesystem identities before removal;
  // rm does not follow symlinks among the job's descendants.
  if (privateDirectoryId(job.root) !== job.rootId) throw new Error('vm_job_root_changed');
  const directory = join(job.root, job.name);
  try {
    if (privateDirectoryId(directory) !== job.directoryId) throw new Error('vm_job_directory_changed');
  } catch (error) {
    // A crash after deletion but before lease retirement is idempotent.
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      syncDirectory(job.root);
      return;
    }
    throw error;
  }
  rmSync(directory, { recursive: true });
  syncDirectory(job.root);
}

function vmStopped(path: string, record: LeaseRecord): boolean {
  if (!record.vm?.startToken || !record.group || exists(record.ownerPid) || processGroupExists(record.group) ||
      startToken(record.group) !== undefined) return false;
  const receipt = join(path, 'vm-stopped-' + record.vm.nonce);
  return readPrivateFile(receipt, 255) === record.group + ':' + record.vm.nonce + '\n';
}

/** Only retire a dead owner's record if its last released process group is dead.
 * Malformed/legacy records and known escaped workers require host inspection.
 */
export function verificationLeaseHeld(path: string, occurrenceId?: string, identity = nativeProcessIdentity): boolean {
  try {
    if (!lstatSync(path).isDirectory()) return true;
  } catch (error) { return (error as NodeJS.ErrnoException).code !== 'ENOENT'; }
  try {
    const inode = lstatSync(path).ino;
    const record = recordSchema.parse(JSON.parse(readPrivateFile(join(path, 'owner.json'), 64 * 1024)));
    if (occurrenceId !== undefined && (record.native?.occurrence ?? record.vmJob?.occurrence) !== occurrenceId) return true;
    if (record.native) {
      const boot = identity.boot();
      if (!boot || record.inspectionRequired) return true;
      const sameBoot = boot === record.native.boot;
      if (sameBoot) {
        const token = identity.start(record.ownerPid);
        if (token === record.native.start || (!token && exists(record.ownerPid)) || processGroupExists(record.group)) return true;
      }
      const current = recordSchema.parse(JSON.parse(readPrivateFile(join(path, 'owner.json'), 64 * 1024)));
      if (lstatSync(path).ino !== inode || JSON.stringify(current) !== JSON.stringify(record)) return true;
      renameSync(path, path + '.retired-' + record.native.generation);
      syncDirectory(dirname(path));
      return false;
    }
    // Absence of a PID alone never proves VM teardown. The pinned launcher
    // writes a stop receipt only after observing the hypervisor stopped.
    if (record.vm && (record.vm.occurrence !== record.vmJob?.occurrence || !vmStopped(path, record))) return true;
    if (record.vmJob && !record.vm && record.group !== undefined) return true;
    // A VM hold may be resolved by a matching stop receipt after its owner
    // dies. An explicit native hold has no equivalent proof and stays set.
    if ((!record.vm && record.inspectionRequired) || exists(record.ownerPid) || processGroupExists(record.group)) return true;
    const retired = path + '.retired-' + randomUUID();
    if (lstatSync(path).ino !== inode) return true;
    if (record.vmJob) {
      removeVmJob(record.vmJob);
      if (lstatSync(path).ino !== inode) return true;
    }
    renameSync(path, retired);
    rmSync(retired, { recursive: true, force: true });
    return false;
  } catch { return true; }
}

export class VerificationLease {
  static acquire(path: string, nativeOccurrence?: string, identity = nativeProcessIdentity): VerificationLease | undefined {
    if (verificationLeaseHeld(path, undefined, identity)) return undefined;
    const native = nativeOccurrence === undefined ? undefined : (() => {
      const start = identity.start(process.pid);
      const boot = identity.boot();
      if (!start || !boot) throw new Error('verification_identity_unavailable');
      return { occurrence: nativeOccurrence, generation: randomUUID(), start, boot };
    })();
    try { mkdirSync(path, { mode: 0o700 }); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') return undefined;
      throw error;
    }
    const lease = new VerificationLease(path, identity);
    if (native) lease.#record.native = native;
    lease.#persist();
    if (native) syncDirectory(dirname(path));
    return lease;
  }

  #record: LeaseRecord = { ownerPid: process.pid, acquiredAt: new Date().toISOString() };
  private constructor(private readonly path: string, private readonly identity: NativeProcessIdentity) {}

  #persist() {
    const temp = join(this.path, 'owner.tmp-' + randomUUID());
    writeFileSync(temp, JSON.stringify(this.#record), { mode: 0o600, flag: 'wx' });
    const file = openSync(temp, 'r');
    try { fsyncSync(file); } finally { closeSync(file); }
    renameSync(temp, join(this.path, 'owner.json'));
    syncDirectory(this.path);
  }

  launch(file: string, args: readonly string[], options: SpawnOptions): ChildProcess {
    // The group waits on a pipe before executing any command. A crash before
    // the record is installed closes the pipe without releasing the command.
    const child = spawn('/bin/sh', ['-c', 'IFS= read -r ready && test "$ready" = launch && exec "$@"', 'verification-lease', file, ...args],
      { ...options, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
    child.stdin?.on('error', () => undefined);
    if (child.pid !== undefined) {
      try {
        this.#record = { ...this.#record, group: child.pid, launchedAt: new Date().toISOString() };
        this.#persist();
        child.stdin?.end('launch\n');
      } catch (error) {
        child.stdin?.end();
        throw error;
      }
    }
    return child;
  }

  launchNative(file: string, args: readonly string[], options: SpawnOptions,
    timeoutMs: number, place?: VerificationPlace, io?: { input: number | 'pipe'; output: number | 'pipe' | 'ignore' }) {
    const inputRedirect = io ? '<&3' : '</dev/null';
    const child = spawn('/bin/sh', ['-c', 'IFS= read -r ready && test "$ready" = launch && exec "$@" ' + inputRedirect,
      'verification-native', file, ...args], {
      ...options, detached: true, stdio: ['pipe', io?.output ?? 'pipe', 'pipe', io?.input ?? 'ignore']
    });
    child.stdin?.on('error', () => undefined);
    if (child.pid !== undefined) {
      // Remember the gated child even if the first identity or disk write fails.
      // The caller may release the checkout only after that group has drained.
      this.#record.group = child.pid;
      try {
        const start = this.identity.start(child.pid);
        if (!start || !this.#record.native) throw new Error('verification_group_identity_unavailable');
        const deadline = nativeMonotonicSeconds() + timeoutMs / 1000;
        this.#record = { ...this.#record, group: child.pid, launchedAt: new Date().toISOString(),
          native: { ...this.#record.native, groupStart: start, deadline } };
        this.#persist();
        place?.recordGroup({ id: child.pid, start, deadline });
        child.stdin?.end('launch\n');
      } catch (error) {
        child.stdin?.end();
        child.on('error', () => undefined);
        throw error;
      }
    }
    return child;
  }

  reserveVmJob(root: string, occurrence: string): string {
    root = resolve(root);
    const rootId = privateDirectoryId(root);
    const name = 'verification-' + randomUUID();
    const directory = join(root, name);
    mkdirSync(directory, { mode: 0o700 });
    this.#record.vmJob = { occurrence, root, rootId, name, directoryId: privateDirectoryId(directory) };
    syncDirectory(root);
    this.#persist();
    syncDirectory(dirname(this.path));
    return directory;
  }

  launchVm(file: string, args: readonly string[], options: SpawnOptions, vm: NonNullable<LeaseRecord['vm']>): ChildProcess {
    const job = this.#record.vmJob;
    if (!job || job.occurrence !== vm.occurrence || options.cwd !== join(job.root, job.name, vm.nonce)) {
      throw new Error('unbound_vm_job');
    }
    this.#record.vm = vm;
    this.#persist();
    syncDirectory(dirname(this.path));
    const child = spawn('/bin/sh', ['-c', 'IFS= read -r ready && test "$ready" = launch && exec "$@"', 'verification-vm', file, ...args,
      join(this.path, 'vm-stopped-' + vm.nonce), vm.nonce],
      { ...options, detached: true, stdio: ['pipe', 'pipe', 'ignore'] });
    child.stdin?.on('error', () => undefined);
    if (!child.pid) return child;
    try {
      const token = startToken(child.pid);
      if (!token) throw new Error('vm_identity_unavailable');
      this.#record = { ...this.#record, group: child.pid, launchedAt: new Date().toISOString(),
        vm: { ...vm, startToken: token } };
      this.#persist();
      child.stdin?.write('launch\n');
    } catch (error) {
      child.stdin?.end();
      child.on('error', () => undefined);
      throw error;
    }
    return child;
  }

  groupIsLive() { return processGroupExists(this.#record.group); }

  assertNativeIdle() {
    const current = recordSchema.parse(JSON.parse(readPrivateFile(join(this.path, 'owner.json'), 64 * 1024)));
    if (!this.#record.native || current.native?.generation !== this.#record.native.generation ||
        current.native.occurrence !== this.#record.native.occurrence || current.ownerPid !== process.pid ||
        current.inspectionRequired || current.group !== undefined || this.#record.group !== undefined) {
      throw new Error('verification_lease_changed');
    }
  }

  clearGroup() {
    if (this.#record.native) {
      if (processGroupExists(this.#record.group)) throw new Error('verification_group_running');
      delete this.#record.native.groupStart;
      delete this.#record.native.deadline;
    }
    delete this.#record.vm;
    delete this.#record.group;
    delete this.#record.launchedAt;
    this.#persist();
  }

  release(inspectionRequired = false) {
    if (this.#record.native) {
      const current = recordSchema.parse(JSON.parse(readPrivateFile(join(this.path, 'owner.json'), 64 * 1024)));
      if (current.native?.generation !== this.#record.native.generation) throw new Error('verification_lease_changed');
    }
    if (inspectionRequired || this.#record.vm || processGroupExists(this.#record.group)) {
      this.#record.inspectionRequired = true;
      this.#persist();
      return;
    }
    if (this.#record.vmJob) removeVmJob(this.#record.vmJob);
    if (this.#record.native) {
      renameSync(this.path, this.path + '.retired-' + this.#record.native.generation);
      syncDirectory(dirname(this.path));
      return;
    }
    rmSync(this.path, { recursive: true, force: true });
  }
}
