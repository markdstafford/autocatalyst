import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readSync,
  realpathSync, renameSync, statfsSync, writeFileSync } from 'node:fs';
import { userInfo } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { z } from 'zod';
import { processGroupExists } from './verification-lease.js';

const maxPlaces = 20;
const maxRecordBytes = 8192;
const id = z.string().min(1).max(512);
const groupSchema = z.object({
  id: z.number().int().positive(), start: id, deadline: z.number().finite().nonnegative()
}).strict();
const ownerSchema = z.object({
  projectId: id, runId: id, occurrenceId: id, checkout: z.string().min(1).max(4096),
  generation: z.string().uuid(), pid: z.number().int().positive(), start: id, boot: id,
  group: groupSchema.optional(), inspectionRequired: z.literal(true).optional()
}).strict();
type Owner = z.infer<typeof ownerSchema>;
export type NativeGroup = z.infer<typeof groupSchema>;
export interface PlaceBinding { projectId: string; runId: string; occurrenceId: string; checkout: string }

export function nativeStartIdentity(pid: number): string | undefined {
  try {
    if (process.platform === 'linux') {
      const stat = readFileSync('/proc/' + pid + '/stat', 'utf8');
      return /^\d+$/u.exec(stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19] ?? '')?.[0];
    }
    return hostCommand('/bin/ps', ['-p', String(pid), '-o', 'lstart=']);
  } catch { return undefined; }
}

export interface NativeProcessIdentity {
  boot(): string | undefined;
  start(pid: number): string | undefined;
}

export function nativeOwnerLive(owner: { pid: number; start: string; boot: string },
  identity: NativeProcessIdentity = nativeProcessIdentity) {
  const boot = identity.boot();
  if (!boot) return true;
  if (boot !== owner.boot) return false;
  const start = identity.start(owner.pid);
  if (start) return start === owner.start;
  try { process.kill(owner.pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== 'ESRCH'; }
}

function hostCommand(file: string, args: string[]) {
  const result = spawnSync(file, args, { encoding: 'utf8', timeout: 2000, maxBuffer: 8192,
    env: { PATH: '/usr/bin:/bin', LC_ALL: 'C', TZ: 'UTC' } });
  return result.status === 0 ? result.stdout.trim() || undefined : undefined;
}

export function nativeBootIdentity() {
  try {
    if (process.platform === 'linux') return readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim() || undefined;
    if (process.platform === 'darwin') return hostCommand('/usr/sbin/sysctl', ['-n', 'kern.bootsessionuuid']);
  } catch { /* Unavailable is not proof of a previous boot. */ }
  return undefined;
}

// On Linux and macOS Node's hrtime uses the host monotonic clock, not process
// uptime or wall-clock time. The boot identity scopes all persisted deadlines.
export function nativeMonotonicSeconds() { return Number(process.hrtime.bigint()) / 1e9; }

export const nativeProcessIdentity: NativeProcessIdentity = { boot: nativeBootIdentity, start: nativeStartIdentity };

function missing(error: unknown) { return (error as NodeJS.ErrnoException).code === 'ENOENT'; }
function syncDirectory(path: string) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY);
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

function checkDirectory(path: string, uid: number, privateMode: boolean) {
  const info = lstatSync(path);
  if (!info.isDirectory() || info.uid !== uid || (info.mode & (privateMode ? 0o077 : 0o022)) !== 0 ||
      resolve(path) !== path || realpathSync(path) !== path) throw new Error('unsafe_native_verification_directory');
  return info;
}

function ensureDirectory(path: string, uid: number) {
  try { mkdirSync(path, { mode: 0o700 }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
  return checkDirectory(path, uid, true);
}

function localHome(home: string) {
  if (process.platform === 'darwin') return hostCommand('/bin/df', ['-l', home]) !== undefined;
  // Known local filesystems only; a mount type Node cannot identify fails closed.
  return process.platform === 'linux' && new Set([0xef53, 0x58465342, 0x9123683e, 0x2fc12fc1,
    0xf2f52010, 0x01021994, 0x794c7630]).has(statfsSync(home).type >>> 0);
}

function readOwner(path: string, uid: number) {
  const dir = checkDirectory(path, uid, true);
  const fd = openSync(join(path, 'owner.json'), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.uid !== uid || info.nlink !== 1 || (info.mode & 0o077) !== 0 ||
        info.size > maxRecordBytes) throw new Error('invalid_place_record');
    const data = Buffer.alloc(maxRecordBytes + 1);
    const size = readSync(fd, data, 0, data.length, 0);
    if (size > maxRecordBytes) throw new Error('invalid_place_record');
    return { owner: ownerSchema.parse(JSON.parse(data.subarray(0, size).toString('utf8'))), dir };
  } finally { closeSync(fd); }
}

function persist(path: string, owner: Owner) {
  const bytes = Buffer.from(JSON.stringify(ownerSchema.parse(owner)));
  if (bytes.length > maxRecordBytes) throw new Error('invalid_place_record');
  const temp = join(path, 'owner-' + randomUUID());
  const fd = openSync(temp, 'wx', 0o600);
  try { writeFileSync(fd, bytes); fsyncSync(fd); } finally { closeSync(fd); }
  renameSync(temp, join(path, 'owner.json'));
  syncDirectory(path);
  syncDirectory(dirname(path));
}

/** A nonempty destination is a permanent fence for stale observations of this generation. */
function retire(path: string, observed: ReturnType<typeof readOwner>, uid: number,
  beforeRename?: (active: string, retired: string) => void) {
  const current = readOwner(path, uid);
  if (current.owner.generation !== observed.owner.generation || current.dir.ino !== observed.dir.ino ||
      current.dir.dev !== observed.dir.dev || JSON.stringify(current.owner) !== JSON.stringify(observed.owner)) return false;
  const destination = join(dirname(path), 'retired-' + observed.owner.generation);
  beforeRename?.(path, destination);
  renameSync(path, destination);
  syncDirectory(dirname(path));
  return true;
}

export class VerificationPlace {
  readonly #directory: ReturnType<typeof checkDirectory>;
  constructor(private readonly path: string, private readonly owner: Owner, private readonly uid: number,
    private readonly beforeRename?: (active: string, retired: string) => void) {
    this.#directory = checkDirectory(path, uid, true);
    persist(path, owner);
  }
  private active() {
    const observed = readOwner(this.path, this.uid);
    if (observed.owner.generation !== this.owner.generation || observed.dir.ino !== this.#directory.ino ||
        observed.dir.dev !== this.#directory.dev) throw new Error('verification_place_changed');
    return observed;
  }
  assertIdle() {
    const { owner } = this.active();
    if (owner.inspectionRequired || owner.group !== undefined) throw new Error('verification_place_changed');
  }
  recordGroup(group: NativeGroup) {
    this.active();
    this.owner.group = group;
    persist(this.path, this.owner);
  }
  clearGroup() {
    this.active();
    if (processGroupExists(this.owner.group?.id)) throw new Error('verification_group_running');
    delete this.owner.group;
    persist(this.path, this.owner);
  }
  release(hold: boolean) {
    const observed = this.active();
    if (hold || processGroupExists(this.owner.group?.id)) {
      this.owner.inspectionRequired = true;
      persist(this.path, this.owner);
      return;
    }
    if (!retire(this.path, observed, this.uid, this.beforeRename)) {
      throw new Error('verification_place_changed');
    }
  }
}

type Waiting = { state: 'busy' | 'inspection_required'; runIds: string[] };
export type PlaceStatus = { kind: 'available' } | { kind: 'unavailable' } | ({ kind: 'waiting' } & Waiting);
export type PlaceAdmission = Exclude<PlaceStatus, { kind: 'available' }> | { kind: 'granted'; place: VerificationPlace };
type LiveLimit = <T>(projectId: string, work: (limit: number) => T) => T;

export class VerificationPlaces {
  constructor(private readonly withLiveLimit: LiveLimit, startupWarning: () => void, private readonly host: {
    account?: () => { homedir: string; uid: number };
    beforeRename?: (active: string, retired: string) => void;
    uptime?: () => number;
    identity?: NativeProcessIdentity;
  } = {}, private readonly acquired?: (fields: { projectId: string; runId: string; occurrenceId: string; place: number }) => void) {
    try { this.root(); } catch { startupWarning(); }
  }
  private root() {
    const { homedir, uid } = (this.host.account ?? userInfo)();
    const home = checkDirectory(homedir, uid, false);
    if (!localHome(homedir)) throw new Error('nonlocal_native_verification_home');
    const root = join(homedir, '.autocatalyst-native-verification');
    if (ensureDirectory(root, uid).dev !== home.dev) throw new Error('nonlocal_native_verification_root');
    return { root, uid, dev: home.dev };
  }
  probe(projectId: string): PlaceStatus {
    const result = this.inspect(projectId);
    return result.kind === 'granted' ? { kind: 'available' } : result;
  }
  claim(binding: PlaceBinding): PlaceAdmission {
    const result = this.inspect(binding.projectId, binding);
    return result.kind === 'available' ? { kind: 'unavailable' } : result;
  }
  private inspect(projectId: string, binding?: PlaceBinding): PlaceStatus | PlaceAdmission {
    try {
      if (!/^proj_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u.test(projectId)) return { kind: 'unavailable' };
      const { root, uid, dev } = this.root();
      const identity = this.host.identity ?? nativeProcessIdentity;
      const boot = identity.boot();
      const start = identity.start(process.pid);
      if (!boot || !start) return { kind: 'unavailable' };
      const project = join(root, projectId);
      if (ensureDirectory(project, uid).dev !== dev) return { kind: 'unavailable' };
      const places = Array.from({ length: maxPlaces }, (_, i) => join(project, String(i + 1)));
      const active = places.map(place => join(place, 'active'));
      const ambiguous = new Set<string>();
      for (const [index, place] of places.entries()) {
        try { if (ensureDirectory(place, uid).dev !== dev) ambiguous.add(active[index]!); }
        catch { ambiguous.add(active[index]!); }
      }
      // Process probes and durable record writes never run in the SQLite claim transaction.
      const observations = new Map<string, { runId?: string; inspection: boolean; identity?: string }>();
      for (const path of active) {
        if (ambiguous.has(path)) continue;
        try {
          const observed = readOwner(path, uid);
          const { owner } = observed;
          if (observed.dir.dev !== dev || owner.projectId !== projectId) throw new Error('unbound_place_record');
          const sameBoot = owner.boot === boot;
          const ownerStart = sameBoot ? identity.start(owner.pid) : undefined;
          let pidPresent = false;
          if (sameBoot) {
            try { process.kill(owner.pid, 0); pidPresent = true; }
            catch (error) { pidPresent = (error as NodeJS.ErrnoException).code !== 'ESRCH'; }
          }
          const ownerGone = !sameBoot || (!pidPresent && !ownerStart) || (!!ownerStart && ownerStart !== owner.start);
          const groupPresent = sameBoot && processGroupExists(owner.group?.id);
          const inspection = owner.inspectionRequired === true || (pidPresent && !ownerStart) ||
            (groupPresent && (!owner.group || (this.host.uptime ?? nativeMonotonicSeconds)() >= owner.group.deadline + (ownerGone ? 0 : 6) ||
              identity.start(owner.group.id) !== owner.group.start));
          if (ownerGone && !groupPresent && !inspection) {
            if (retire(path, observed, uid, this.host.beforeRename)) continue;
            throw new Error('verification_place_changed');
          }
          observations.set(path, { runId: owner.runId, inspection, identity: observed.dir.dev + ':' + observed.dir.ino });
        } catch (error) {
          if (!missing(error) || isOccupied(path)) {
            // A lost retirement race may already have a healthy successor.
            try {
              const { owner, dir } = readOwner(path, uid);
              observations.set(path, owner.projectId === projectId && owner.boot === boot &&
                !owner.inspectionRequired && !owner.group && nativeOwnerLive(owner, identity)
                ? { runId: owner.runId, inspection: false, identity: dir.dev + ':' + dir.ino } : { inspection: true });
            } catch { observations.set(path, { inspection: true }); }
          }
        }
      }
      const decision = this.withLiveLimit(projectId, limit => {
        if (!Number.isInteger(limit) || limit < 1 || limit > maxPlaces) throw new Error('invalid_place_limit');
        const occupied = new Map<string, ReturnType<typeof observations.get>>();
        for (const path of active) {
          try {
            if (ambiguous.has(path)) { occupied.set(path, undefined); continue; }
            const dir = lstatSync(path);
            const observation = observations.get(path);
            occupied.set(path, observation?.identity === dir.dev + ':' + dir.ino ? observation : undefined);
          } catch (error) { if (!missing(error)) occupied.set(path, undefined); }
        }
        const free = occupied.size < limit ? active.slice(0, limit).filter(path => !occupied.has(path)) : [];
        if (!binding && free.length) return { kind: 'available' } as const;
        if (binding) {
          for (const path of free) {
            try { mkdirSync(path, { mode: 0o700 }); return { kind: 'claim', path } as const; }
            catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
          }
        }
        const holders = [...occupied.values()];
        return { kind: 'waiting', state: holders.some(holder => holder?.inspection !== false)
          ? 'inspection_required' : 'busy', runIds: Array.from(new Set(holders.flatMap(holder =>
          holder?.runId ? [holder.runId] : []))) } as const;
      });
      if (decision.kind !== 'claim') return decision;
      if (!binding) throw new Error('unbound_place_claim');
      const place = new VerificationPlace(decision.path, { ...binding, generation: randomUUID(), pid: process.pid, boot, start }, uid, this.host.beforeRename);
      try { this.acquired?.({ projectId, runId: binding.runId, occurrenceId: binding.occurrenceId,
        place: Number(basename(dirname(decision.path))) }); }
      catch { /* Telemetry cannot change lease ownership. */ }
      return { kind: 'granted', place };
    } catch { return { kind: 'unavailable' }; }
  }
}

function isOccupied(path: string) {
  try { lstatSync(path); return true; }
  catch (error) { return !missing(error); }
}
