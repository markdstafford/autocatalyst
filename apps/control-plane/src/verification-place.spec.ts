import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { VerificationPlaces, type PlaceAdmission } from './verification-place.js';

const nativeTest = it.runIf(process.platform === 'linux' || process.platform === 'darwin');
const projectId = 'proj_aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const otherId = 'proj_bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const binding = (runId: string, project = projectId) => ({
  projectId: project, runId, occurrenceId: 'step-' + runId, checkout: '/test/checkout'
});
function granted(result: PlaceAdmission) {
  if (result.kind !== 'granted') throw new Error(JSON.stringify(result));
  return result.place;
}

function testRoot() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'places-')));
  const root = join(home, '.autocatalyst-native-verification');
  return { root, identity: { boot: () => 'test-boot', start: (pid: number) => 'test-' + pid }, account: () => ({ homedir: home, uid: userInfo().uid }),
    cleanup: () => rmSync(home, { recursive: true, force: true }) };
}

nativeTest('applies a live limit decrease without revoking the higher numbered grant', () => {
  const fixture = testRoot();
  let limit = 4;
  try {
    const places = new VerificationPlaces((_, claim) => claim(limit), () => undefined, fixture);
    const holders = Array.from({ length: 4 }, (_, i) => granted(places.claim(binding('run-' + (i + 1)))));
    holders.slice(0, 3).forEach(place => place.release(false));
    limit = 2;
    const admitted = granted(places.claim(binding('new')));
    expect(places.claim(binding('waiter'))).toEqual({ kind: 'waiting', state: 'busy', runIds: ['new', 'run-4'] });
    const independent = granted(places.claim(binding('independent', otherId)));
    holders[3]!.release(false);
    expect(places.probe(projectId)).toEqual({ kind: 'available' });
    independent.release(false);
    admitted.release(false);
  } finally { fixture.cleanup(); }
});

nativeTest('holds unreadable records and refuses a symlink root', () => {
  const fixture = testRoot();
  try {
    const places = new VerificationPlaces((_, claim) => claim(1), () => undefined, fixture);
    expect(places.probe(projectId)).toEqual({ kind: 'available' });
    mkdirSync(join(fixture.root, projectId, '1', 'active'), { mode: 0o700 });
    expect(places.claim(binding('waiter'))).toEqual({ kind: 'waiting', state: 'inspection_required', runIds: [] });
    rmSync(fixture.root, { recursive: true });
    symlinkSync(fixture.account().homedir, fixture.root);
    expect(places.probe(projectId)).toEqual({ kind: 'unavailable' });
  } finally { fixture.cleanup(); }
});

nativeTest('keeps a live orphan until its group exits, even at the deadline', async () => {
  const fixture = testRoot();
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
  const exited = once(child, 'exit');
  let now = 1;
  try {
    await once(child, 'spawn');
    const dead = 2_000_000_000;
    const places = () => new VerificationPlaces((_, claim) => claim(1), () => undefined, {
      ...fixture, uptime: () => now,
      identity: { ...fixture.identity, start: pid => pid === dead ? undefined : fixture.identity.start(pid) }
    });
    const place = granted(places().claim(binding('orphan')));
    const id = child.pid!;
    place.recordGroup({ id, start: fixture.identity.start(id), deadline: 10 });
    const record = join(fixture.root, projectId, '1', 'active', 'owner.json');
    const live = JSON.parse(readFileSync(record, 'utf8'));
    now = 16; // Live holders have normal termination grace; they do not free the place.
    expect(places().probe(projectId)).toEqual({ kind: 'waiting', state: 'inspection_required', runIds: ['orphan'] });

    writeFileSync(record, JSON.stringify({ ...live, pid: dead }));
    now = 9;
    expect(places().claim(binding('waiter'))).toEqual({ kind: 'waiting', state: 'busy', runIds: ['orphan'] });
    now = 10;
    expect(places().claim(binding('waiter'))).toEqual({ kind: 'waiting', state: 'inspection_required', runIds: ['orphan'] });

    child.kill();
    await exited;
    granted(places().claim(binding('waiter'))).release(false);
  } finally { child.kill(); await exited; fixture.cleanup(); }
});

nativeTest('retains an explicit inspection hold across a boot change', () => {
  const fixture = testRoot();
  try {
    const before = new VerificationPlaces((_, claim) => claim(1), () => undefined, fixture);
    granted(before.claim(binding('held'))).release(true);
    const after = new VerificationPlaces((_, claim) => claim(1), () => undefined, {
      ...fixture, identity: { ...fixture.identity, boot: () => 'next-boot' }
    });
    expect(after.claim(binding('waiter'))).toEqual({ kind: 'waiting', state: 'inspection_required', runIds: ['held'] });
  } finally { fixture.cleanup(); }
});

nativeTest('distinguishes a reused owner PID from an unknown owner identity', async () => {
  const fixture = testRoot();
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  const exited = once(child, 'exit');
  try {
    await once(child, 'spawn');
    const before = new VerificationPlaces((_, claim) => claim(1), () => undefined, fixture);
    granted(before.claim(binding('original')));
    const record = join(fixture.root, projectId, '1', 'active', 'owner.json');
    writeFileSync(record, JSON.stringify({ ...JSON.parse(readFileSync(record, 'utf8')), pid: child.pid }));
    const unknown = new VerificationPlaces((_, claim) => claim(1), () => undefined, {
      ...fixture, identity: { ...fixture.identity, start: pid => pid === child.pid ? undefined : fixture.identity.start(pid) }
    });
    expect(unknown.claim(binding('waiter'))).toEqual({ kind: 'waiting', state: 'inspection_required', runIds: ['original'] });
    granted(before.claim(binding('waiter'))).release(false);
  } finally { child.kill(); await exited; fixture.cleanup(); }
});

nativeTest.each(['release', 'reclaim'])('does not move a successor after a stale %s rename', scenario => {
  const fixture = testRoot();
  let race = false;
  const successor = randomUUID();
  const active = join(fixture.root, projectId, '1', 'active');
  const ownerFile = join(active, 'owner.json');
  try {
    const places = new VerificationPlaces((_, claim) => claim(1), () => undefined, { ...fixture, beforeRename(source, destination) {
      if (!race) return;
      // The first process pauses after revalidating its generation. Let a real
      // second process finish retirement and exclusive claim before it resumes.
      const child = spawnSync(process.execPath, ['-e', `
        const fs = require('node:fs'), path = require('node:path');
        const [active, retired, owner] = process.argv.slice(1);
        fs.renameSync(active, retired);
        fs.mkdirSync(active, { mode: 0o700 });
        fs.writeFileSync(path.join(active, 'owner.json'), owner, { flag: 'wx', mode: 0o600 });
      `, source, destination, JSON.stringify({ ...original, generation: successor, runId: 'successor' })],
      { encoding: 'utf8', timeout: 5000 });
      expect(child.status, child.stderr).toBe(0);
    } });
    const place = granted(places.claim(binding('original')));
    const original = JSON.parse(readFileSync(ownerFile, 'utf8'));
    if (scenario === 'reclaim') writeFileSync(ownerFile, JSON.stringify({ ...original, boot: 'previous-boot' }));
    race = true;
    if (scenario === 'release') expect(() => place.release(false)).toThrow();
    else expect(places.claim(binding('waiter'))).toMatchObject({ kind: 'waiting' });
    expect(JSON.parse(readFileSync(ownerFile, 'utf8')).generation).toBe(successor);
    expect(JSON.parse(readFileSync(join(active, '..', 'retired-' + original.generation, 'owner.json'), 'utf8')).runId).toBe('original');
  } finally { fixture.cleanup(); }
});
