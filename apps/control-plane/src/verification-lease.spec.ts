import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { VerificationLease, verificationLeaseHeld } from './verification-lease.js';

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
