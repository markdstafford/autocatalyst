import { randomUUID } from 'node:crypto';
import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';

const recordSchema = z.object({
  ownerPid: z.number().int().positive(),
  acquiredAt: z.string().datetime(),
  group: z.number().int().positive().optional(),
  launchedAt: z.string().datetime().optional(),
  inspectionRequired: z.boolean().optional()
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
    renameSync(temp, join(this.path, 'owner.json'));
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

  groupIsLive() { return processGroupExists(this.#record.group); }

  clearGroup() {
    delete this.#record.group;
    delete this.#record.launchedAt;
    this.#persist();
  }

  release(inspectionRequired = false) {
    if (inspectionRequired || processGroupExists(this.#record.group)) {
      this.#record.inspectionRequired = true;
      this.#persist();
      return;
    }
    rmSync(this.path, { recursive: true, force: true });
  }
}
