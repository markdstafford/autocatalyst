import { randomUUID } from 'node:crypto';
import { spawn, spawnSync, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { closeSync, fsyncSync, openSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { z } from 'zod';

const recordSchema = z.object({
  ownerPid: z.number().int().positive(),
  acquiredAt: z.string().datetime(),
  group: z.number().int().positive().optional(),
  launchedAt: z.string().datetime().optional(),
  inspectionRequired: z.boolean().optional(),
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

function vmStopped(path: string, record: LeaseRecord): boolean {
  if (!record.vm?.startToken || !record.group || exists(record.ownerPid) || processGroupExists(record.group) ||
      startToken(record.group) !== undefined) return false;
  const receipt = join(path, 'vm-stopped-' + record.vm.nonce);
  const info = lstatSync(receipt);
  return info.isFile() && info.nlink === 1 && info.size < 256 &&
    readFileSync(receipt, 'utf8') === record.group + ':' + record.vm.nonce + '\n';
}

/** Only retire a dead owner's record if its last released process group is dead.
 * Malformed/legacy records and known escaped workers require host inspection.
 */
export function verificationLeaseHeld(path: string): boolean {
  try {
    if (!lstatSync(path).isDirectory()) return true;
  } catch (error) { return (error as NodeJS.ErrnoException).code !== 'ENOENT'; }
  try {
    const inode = lstatSync(path).ino;
    const recordPath = join(path, 'owner.json');
    if (!lstatSync(recordPath).isFile()) return true;
    const record = recordSchema.parse(JSON.parse(readFileSync(recordPath, 'utf8')));
    // Absence of a PID alone never proves VM teardown. The pinned launcher
    // writes a stop receipt only after observing the hypervisor stopped.
    if (record.vm && !vmStopped(path, record)) return true;
    if (record.inspectionRequired || exists(record.ownerPid) || processGroupExists(record.group)) return true;
    const retired = path + '.retired-' + randomUUID();
    if (lstatSync(path).ino !== inode) return true;
    renameSync(path, retired);
    rmSync(retired, { recursive: true, force: true });
    return false;
  } catch { return true; }
}

export class VerificationLease {
  static acquire(path: string): VerificationLease | undefined {
    if (verificationLeaseHeld(path)) return undefined;
    try { mkdirSync(path, { mode: 0o700 }); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') return undefined;
      throw error;
    }
    const lease = new VerificationLease(path);
    lease.#persist();
    return lease;
  }

  #record: LeaseRecord = { ownerPid: process.pid, acquiredAt: new Date().toISOString() };
  private constructor(private readonly path: string) {}

  #persist() {
    const temp = join(this.path, 'owner.tmp');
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

  launchVm(file: string, args: readonly string[], options: SpawnOptions, vm: NonNullable<LeaseRecord['vm']>): ChildProcess {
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

  clearGroup() {
    delete this.#record.vm;
    delete this.#record.group;
    delete this.#record.launchedAt;
    this.#persist();
  }

  release(inspectionRequired = false) {
    if (inspectionRequired || this.#record.vm || processGroupExists(this.#record.group)) {
      this.#record.inspectionRequired = true;
      this.#persist();
      return;
    }
    rmSync(this.path, { recursive: true, force: true });
  }
}
