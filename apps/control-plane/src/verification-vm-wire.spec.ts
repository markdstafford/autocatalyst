import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { expect, it } from 'vitest';
import { sealVmMedia, VmWire, vmFrameLimit } from './verification-vm-wire.js';

const digest = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');

it('seals deterministic padding and exact offset/length and digest bindings; never emits oversized media', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'verification-wire-'));
  try {
    const pack = join(directory, 'pack');
    const declaration = join(directory, 'declaration');
    await writeFile(pack, 'snapshot');
    await writeFile(declaration, '[]');
    const identity = { occurrenceId: 'verify', entry: 1, nonce: randomUUID(), candidateSha: 'a'.repeat(40),
      declarationDigest: digest('[]'), qualificationId: 'q1' };
    const segments = [{ path: pack, length: 8 }, { path: declaration, length: 2, digest: identity.declarationDigest }];
    const signal = new AbortController().signal;
    const path = join(directory, 'media');
    const metadata = await sealVmMedia(path, identity, segments, 512, signal);
    const bytes = await readFile(path);
    const start = 16 + bytes.readUInt32BE(8);
    const end = bytes.readUInt32BE(12);
    expect(metadata).toEqual({ length: 512, digest: digest(bytes) });
    expect(JSON.parse(bytes.subarray(16, start).toString())).toEqual({ ...identity, segments: [
      { length: 8, offset: 0, digest: digest('snapshot') }, { length: 2, offset: 8, digest: digest('[]') }
    ] });
    expect(bytes.subarray(start, end).toString()).toBe('snapshot[]');
    expect(bytes.subarray(end)).toEqual(Buffer.alloc(512 - end));
    await expect(sealVmMedia(join(directory, 'oversized'), identity, segments, 511, signal)).rejects.toThrow('input_size');
    await expect(readFile(join(directory, 'oversized'))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(sealVmMedia(join(directory, 'changed'), identity, [
      { ...segments[0]!, digest: digest('different snapshot') }, segments[1]!
    ], 512, signal)).rejects.toThrow('input_changed');
  } finally { await rm(directory, { recursive: true, force: true }); }
});

function frame(body: object) {
  const bytes = Buffer.from(JSON.stringify(body));
  const length = Buffer.alloc(4);
  length.writeUInt32BE(bytes.length);
  return Buffer.concat([length, bytes]);
}

it('rejects a duplicate readiness, a different nonce, and oversized or unknown frames', async () => {
  const nonce = randomUUID();
  const ready = { version: 1, nonce, seq: 0, type: 'ready' };
  const stream = new PassThrough();
  const wire = new VmWire(stream, new PassThrough(), nonce);
  const valid = frame(ready);
  stream.write(valid.subarray(0, 2));
  stream.write(valid.subarray(2));
  stream.end(valid);
  await expect(wire.read()).resolves.toEqual(ready);
  await expect(wire.read()).rejects.toThrow('frame_identity');

  const oversized = Buffer.alloc(4);
  oversized.writeUInt32BE(vmFrameLimit + 1);
  for (const invalid of [oversized, frame({ ...ready, nonce: randomUUID() }),
    frame({ ...ready, type: 'grant' }), frame({ ...ready, seq: 2 }), frame({ ...ready, shell: 'spoof' })]) {
    const source = new PassThrough();
    source.end(invalid);
    await expect(new VmWire(source, new PassThrough(), nonce).read()).rejects.toThrow();
  }
});
