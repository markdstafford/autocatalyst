import { createHash } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
import { open } from 'node:fs/promises';
import type { Readable, Writable } from 'node:stream';
import { z } from 'zod';

export const vmBlockSize = 512;
export const vmFrameLimit = 64 * 1024;
export const vmManifestLimit = 32 * 1024;
const mediaHeaderSize = 16;
const magic = Buffer.from('ACVMBLK1');

export type VmJobIdentity = {
  occurrenceId: string;
  entry: number;
  nonce: string;
  candidateSha: string;
  declarationDigest: string;
  qualificationId: string;
};
type Segment = { path: string; digest?: string; length: number };

export async function sealVmMedia(path: string, identity: VmJobIdentity, sources: readonly Segment[], limit: number, signal: AbortSignal) {
  // Offsets are relative to the end of the manifest, with no gaps.
  let offset = 0;
  const segments = [];
  for (const source of sources) {
    signal.throwIfAborted();
    if (!Number.isSafeInteger(source.length) || source.length <= 0 || source.length > limit - offset) throw new Error('input_size');
    const digest = source.digest ?? await hashVmFile(source.path, source.length, signal);
    segments.push({ offset, length: source.length, digest });
    offset += source.length;
  }
  const manifest = Buffer.from(JSON.stringify({ ...identity, segments }));
  const end = mediaHeaderSize + manifest.length + offset;
  const length = Math.ceil(end / vmBlockSize) * vmBlockSize;
  if (manifest.length > vmManifestLimit || length > limit || end > 0xffffffff) throw new Error('input_size');
  const header = Buffer.alloc(mediaHeaderSize);
  magic.copy(header);
  header.writeUInt32BE(manifest.length, 8);
  header.writeUInt32BE(end, 12);
  const whole = createHash('sha256');
  const file = await open(path, 'wx', 0o600);
  const append = async (chunk: Buffer) => {
    whole.update(chunk);
    let remaining = chunk;
    while (remaining.length) {
      const { bytesWritten } = await file.write(remaining);
      if (!bytesWritten) throw new Error('input_write');
      remaining = remaining.subarray(bytesWritten);
    }
  };
  try {
    await append(header);
    await append(manifest);
    for (const [index, source] of sources.entries()) {
      const component = createHash('sha256');
      await visit(source.path, source.length, signal, async chunk => {
        component.update(chunk);
        await append(chunk);
      });
      if (component.digest('hex') !== segments[index]?.digest) throw new Error('input_changed');
    }
    await append(Buffer.alloc(length - end));
    await file.chmod(0o400);
    await file.sync();
    if ((await file.stat()).size !== length) throw new Error('input_size');
  } finally { await file.close(); }
  return { length, digest: whole.digest('hex') };
}

async function visit(path: string, length: number, signal: AbortSignal, consume: (chunk: Buffer) => void | Promise<void>) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size !== length) throw new Error('input_size');
    const stream = createReadStream(path, { fd: file.fd, autoClose: false, signal, end: length - 1 });
    let read = 0;
    for await (const chunk of stream) {
      read += chunk.length;
      await consume(chunk);
    }
    if (read !== length || (await file.stat()).size !== length) throw new Error('input_changed');
  } finally { await file.close(); }
}

export async function hashVmFile(path: string, length: number, signal: AbortSignal = new AbortController().signal) {
  const hash = createHash('sha256');
  await visit(path, length, signal, chunk => { hash.update(chunk); });
  return hash.digest('hex');
}

const envelope = {
  version: z.literal(1), nonce: z.string().uuid(), seq: z.number().int().nonnegative().safe()
};
const phase = z.enum(['setup', 'check']);
const message = z.discriminatedUnion('type', [
  z.object({ ...envelope, type: z.literal('ready') }).strict(),
  z.object({ ...envelope, type: z.literal('reject'), code: z.enum(['guest_input_invalid', 'guest_unhealthy']) }).strict(),
  z.object({ ...envelope, type: z.literal('started'), phase }).strict(),
  z.object({ ...envelope, type: z.literal('output'), phase, data: z.string().min(4).max(48 * 1024) }).strict(),
  z.object({ ...envelope, type: z.literal('result'), phase, exitCode: z.number().int().min(0).max(255),
    intact: z.boolean(), empty: z.boolean() }).strict(),
  z.object({ ...envelope, type: z.literal('stopped') }).strict()
]);

export class VmWire {
  readonly #source: AsyncIterator<Buffer>;
  #pending: Buffer = Buffer.alloc(0);
  #readSeq = 0;
  #writeSeq = 0;
  constructor(readable: Readable, private readonly sink: Writable, private readonly nonce: string) {
    this.#source = readable[Symbol.asyncIterator]();
    sink.on('error', () => undefined);
  }

  async #take(length: number) {
    const out = Buffer.allocUnsafe(length);
    let offset = 0;
    while (offset < length) {
      if (this.#pending.length === 0) {
        const chunk = await this.#source.next();
        if (chunk.done) throw new Error('unexpected_eof');
        this.#pending = chunk.value;
      }
      const count = Math.min(length - offset, this.#pending.length);
      this.#pending.copy(out, offset, 0, count);
      this.#pending = this.#pending.subarray(count);
      offset += count;
    }
    return out;
  }

  async awaitGuestSerial() {
    // A fixed transport greeting (not readiness) prevents writing bootstrap
    // bytes before Linux opens the virtio console and puts its tty in raw mode.
    if (!(await this.#take(8)).equals(Buffer.from('ACVMHEL1'))) throw new Error('guest_serial');
  }

  async read() {
    const length = (await this.#take(4)).readUInt32BE();
    if (!length || length > vmFrameLimit) throw new Error('frame_size');
    const decoded = new TextDecoder('utf-8', { fatal: true }).decode(await this.#take(length));
    const value: unknown = JSON.parse(decoded);
    // The supervisor sends compact ASCII JSON. A round trip rejects duplicate
    // keys and alternate encodings before schema validation.
    if (JSON.stringify(value) !== decoded) throw new Error('frame_encoding');
    const frame = message.parse(value);
    if (frame.nonce !== this.nonce || frame.seq !== this.#readSeq++) throw new Error('frame_identity');
    return frame;
  }

  async expectEnd() {
    if (this.#pending.length || !(await this.#source.next()).done) throw new Error('unexpected_frame');
  }

  async send(body: { type: 'bootstrap' | 'grant' | 'stop' | 'finish' } & Record<string, unknown>) {
    const frame = Buffer.from(JSON.stringify({ ...body, version: 1, seq: this.#writeSeq++, nonce: this.nonce }));
    if (frame.length > vmFrameLimit) throw new Error('frame_size');
    const prefix = Buffer.alloc(4);
    prefix.writeUInt32BE(frame.length);
    await new Promise<void>((resolve, reject) => this.sink.write(Buffer.concat([prefix, frame]), error => error ? reject(error) : resolve()));
  }
}
