import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { VerificationLease, verificationLeaseHeld } from './verification-lease.js';

it.each(['missing', 'malformed'])('fails closed when the owner record is %s', async variant => {
  const root = await mkdtemp(join(tmpdir(), 'verification-lease-'));
  const path = join(root, 'lease');
  const record = join(path, 'owner.json');
  try {
    await mkdir(path);
    if (variant === 'malformed') await writeFile(record, '{incomplete');
    expect(verificationLeaseHeld(path)).toBe(true);
    expect(VerificationLease.acquire(path)).toBeUndefined();
    if (variant === 'malformed') expect(await readFile(record, 'utf8')).toBe('{incomplete');
    else await expect(readFile(record)).rejects.toMatchObject({ code: 'ENOENT' });
  } finally { await rm(root, { recursive: true, force: true }); }
});

it('reclaims a stale lease only when both the recorded owner and group are gone', async () => {
  const root = await mkdtemp(join(tmpdir(), 'verification-lease-'));
  const path = join(root, 'lease');
  const record = join(path, 'owner.json');
  try {
    await mkdir(path);
    const vanished = { ownerPid: 2_000_000_000, group: 2_000_000_000,
      acquiredAt: new Date().toISOString(), launchedAt: new Date().toISOString() };
    await writeFile(record, JSON.stringify({ ...vanished, ownerPid: process.pid }));
    expect(VerificationLease.acquire(path)).toBeUndefined();
    await writeFile(record, JSON.stringify(vanished));
    const lease = VerificationLease.acquire(path);
    expect(lease).toBeDefined();
    expect(JSON.parse(await readFile(record, 'utf8'))).toMatchObject({ ownerPid: process.pid });
    expect(verificationLeaseHeld(path)).toBe(true);
    lease!.release();
    expect(verificationLeaseHeld(path)).toBe(false);
  } finally { await rm(root, { recursive: true, force: true }); }
});

it.each(['reused owner PID', 'previous boot'])('reclaims a native record after a %s is proved', async scenario => {
  const root = await mkdtemp(join(tmpdir(), 'verification-native-lease-'));
  const path = join(root, 'lease');
  const identity = { boot: () => 'first-boot', start: () => 'owner-start' };
  const restarted = scenario === 'previous boot' ? { ...identity, boot: () => 'new-boot' }
    : { ...identity, start: () => 'new-start' };
  try {
    expect(VerificationLease.acquire(path, 'verification-step', identity)).toBeDefined();
    const owner = JSON.parse(await readFile(join(path, 'owner.json'), 'utf8'));
    expect(owner).toMatchObject({ ownerPid: process.pid, native: {
      occurrence: 'verification-step', boot: 'first-boot', start: 'owner-start', generation: expect.any(String)
    } });
    expect(verificationLeaseHeld(path, 'verification-step', identity)).toBe(true);
    expect(verificationLeaseHeld(path, 'verification-step', { ...identity, start: () => undefined })).toBe(true);
    expect(verificationLeaseHeld(path, 'verification-step', { ...identity, boot: () => undefined })).toBe(true);
    expect(verificationLeaseHeld(path, 'other-step', restarted)).toBe(true);
    expect(verificationLeaseHeld(path, 'verification-step', restarted)).toBe(false);
    expect(JSON.parse(await readFile(join(path + '.retired-' + owner.native.generation, 'owner.json'), 'utf8'))).toEqual(owner);
  } finally { await rm(root, { recursive: true, force: true }); }
});

it('retains an interrupted VM until the exact launcher stop receipt and dead ownership are established', async () => {
  const root = await mkdtemp(join(tmpdir(), 'verification-vm-lease-'));
  const path = join(root, 'lease');
  const nonce = randomUUID();
  const dead = 2_000_000_000;
  const record = join(path, 'owner.json');
  const stopped = join(path, 'vm-stopped-' + nonce);
  try {
    const jobRoot = join(await realpath(root), 'jobs');
    await mkdir(jobRoot, { mode: 0o700 });
    const lease = VerificationLease.acquire(path)!;
    const job = lease.reserveVmJob(jobRoot, 'reserved');
    const unrelated = join(jobRoot, 'verification-' + randomUUID());
    await mkdir(unrelated);
    await writeFile(join(unrelated, 'keep'), 'unrelated');
    const reserved = JSON.parse(await readFile(record, 'utf8'));
    const journal = { ...reserved, ownerPid: dead, group: dead, inspectionRequired: true,
      vm: { nonce, occurrence: 'reserved', launcherDigest: 'a'.repeat(64), startToken: 'trusted process start' } };
    await writeFile(record, JSON.stringify(journal));
    expect(verificationLeaseHeld(path)).toBe(true);
    await writeFile(stopped, dead + ':' + randomUUID() + '\n');
    expect(verificationLeaseHeld(path)).toBe(true);
    await writeFile(stopped, dead + ':' + nonce + '\n');
    await writeFile(record, JSON.stringify({ ...journal, ownerPid: process.pid }));
    expect(verificationLeaseHeld(path)).toBe(true);
    await writeFile(record, JSON.stringify(journal));
    expect(verificationLeaseHeld(path, 'different-occurrence')).toBe(true);
    await rename(job, job + '-moved');
    await symlink(unrelated, job);
    expect(verificationLeaseHeld(path, 'reserved')).toBe(true);
    await rm(job);
    await mkdir(job, { mode: 0o700 });
    expect(verificationLeaseHeld(path, 'reserved')).toBe(true);
    await rm(job, { recursive: true });
    await rename(job + '-moved', job);
    await symlink(unrelated, join(job, 'outside'));
    await writeFile(join(job, 'system.raw'), 'disposable');
    expect(verificationLeaseHeld(path, 'reserved')).toBe(false);
    expect(await readdir(jobRoot)).toEqual([unrelated.split('/').at(-1)]);
    expect(await readFile(join(unrelated, 'keep'), 'utf8')).toBe('unrelated');
    // The parent could die after removing its storage but before retiring the
    // journal. Repeating reconciliation must not need to discover a new job.
    await mkdir(path);
    await writeFile(record, JSON.stringify(journal));
    await writeFile(stopped, dead + ':' + nonce + '\n');
    expect(verificationLeaseHeld(path, 'reserved')).toBe(false);
  } finally { await rm(root, { recursive: true, force: true }); }
});
