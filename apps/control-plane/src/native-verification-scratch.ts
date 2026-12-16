import { constants, type BigIntStats } from 'node:fs';
import fs, { lstat, mkdtemp, open, opendir, realpath, unlink } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { join } from 'node:path';

const backoff = [25, 75, 200];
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
    async remove(): Promise<void> {
      const uid = process.getuid?.();
      if (uid === undefined) throw new Error('verification_cleanup_unsafe');
      const owner = BigInt(uid);
      let remaining = maxEntries;
      let retries = 0;
      const ancestors: { dir: Buffer; info: BigIntStats }[] = [];
      async function validateScope() {
        if (!sameDirectory(await lstat(scratch, { bigint: true }), parent) || await realpath(scratch) !== scratch) {
          throw new Error('verification_cleanup_unsafe');
        }
        for (const { dir, info } of ancestors) {
          const current = await lstat(dir, { bigint: true });
          if (!sameDirectory(current, info) || current.uid !== owner) throw new Error('verification_cleanup_unsafe');
        }
      }

      async function removeDirectory(dir: Buffer, info: BigIntStats): Promise<void> {
        if (ancestors.length > maxDepth || info.dev !== parent.dev || info.uid !== owner) {
          throw new Error('verification_cleanup_unsafe');
        }
        ancestors.push({ dir, info });
        try {
          if (ancestors.length === 1) await validateScope();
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

          // A cache writer may add a child between enumeration and rmdir.
          // Re-read only that directory. Both budgets apply across the whole scope.
          for (;;) {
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
              if (entry.isDirectory()) await removeDirectory(child, entry);
              else await unlink(child);
            }
            try {
              await fs.rmdir(dir);
              return;
            } catch (error) {
              const code = (error as NodeJS.ErrnoException).code;
              const wait = backoff[retries];
              if (wait === undefined || (code !== 'ENOTEMPTY' && code !== 'EBUSY' && code !== 'EEXIST')) throw error;
              retries++;
              await delay(wait);
              await validateScope();
            }
          }
        } finally { ancestors.pop(); }
      }
      await removeDirectory(Buffer.from(path), original);
    }
  };
}
