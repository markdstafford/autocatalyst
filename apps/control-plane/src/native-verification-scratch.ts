import { constants, type BigIntStats } from 'node:fs';
import { lstat, mkdtemp, open, opendir, realpath, rmdir, unlink } from 'node:fs/promises';
import { join } from 'node:path';

const maxEntries = 1_000_000;
const maxDepth = 128;
const separator = Buffer.from('/');

function sameDirectory(current: BigIntStats, original: BigIntStats) {
  return current.isDirectory() && current.dev === original.dev && current.ino === original.ino;
}

/** Bind cleanup to a directory this invocation created, not to a scratch scan or a worker-supplied path. */
export async function createNativeScratch(scratch: string, kind: 'pack' | 'entry') {
  const parent = await lstat(scratch, { bigint: true });
  if (!parent.isDirectory() || await realpath(scratch) !== scratch) throw new Error('verification_scratch_invalid');
  const path = await mkdtemp(join(scratch, 'verification-' + kind + '-'));
  const original = await lstat(path, { bigint: true });

  return {
    path,
    // Call under the lease only after the worker has stopped. Native execution is
    // trusted: this is not protection against concurrent writers with the service UID.
    async remove(): Promise<boolean> {
      try {
        const uid = process.getuid?.();
        if (uid === undefined || !sameDirectory(await lstat(scratch, { bigint: true }), parent) ||
            await realpath(scratch) !== scratch) return false;
        const top = await lstat(path, { bigint: true });
        if (!sameDirectory(top, original)) return false;

        const owner = BigInt(uid);
        let remaining = maxEntries;
        async function removeDirectory(dir: Buffer, info: BigIntStats, depth: number): Promise<void> {
          if (depth > maxDepth || info.dev !== parent.dev || info.uid !== owner) {
            throw new Error('verification_cleanup_unsafe');
          }
          if ((info.mode & 0o700n) !== 0o700n) {
            // Restore owner access only on the inspected directory, never on files
            // (which could be hard-linked) or on the target of a symbolic link.
            const fd = await open(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
            try {
              const opened = await fd.stat({ bigint: true });
              if (!sameDirectory(opened, info) || opened.uid !== info.uid) throw new Error('verification_cleanup_unsafe');
              await fd.chmod(Number((opened.mode & 0o7777n) | 0o700n));
            } finally { await fd.close(); }
          }

          const names: Buffer[] = [];
          // Keep bytes intact for untracked filenames; do not hold directory
          // descriptors open across recursion or change a directory while listing it.
          // Node supports 'buffer' here, but OpenDirOptions only types text encodings.
          for await (const { name } of await opendir(dir, { encoding: 'buffer' as BufferEncoding })) {
            if (--remaining < 0) throw new Error('verification_cleanup_limit');
            names.push(Buffer.from(name));
          }
          for (const name of names) {
            const child = Buffer.concat([dir, separator, name]);
            const entry = await lstat(child, { bigint: true });
            if (entry.isDirectory()) await removeDirectory(child, entry, depth + 1);
            else await unlink(child);
          }
          await rmdir(dir);
        }

        await removeDirectory(Buffer.from(path), top, 0);
        return true;
      } catch { return false; }
    }
  };
}
