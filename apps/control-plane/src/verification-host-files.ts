import { execFile, spawn, type ChildProcess } from 'node:child_process';
import { constants } from 'node:fs';
import { lstat, realpath } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { sanitizeVerificationOutput } from '@autocatalyst/core';

const exec = promisify(execFile);
export const logLimit = 32 * 1024 * 1024;
export const tailLimit = 8192;
export const noFollow = constants.O_NOFOLLOW;
export const gitEnvironment = {
  PATH: '/usr/bin:/bin', GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1', GIT_ALLOW_PROTOCOL: '', GIT_ATTR_NOSYSTEM: '1', GIT_OPTIONAL_LOCKS: '0'
};
export const gitArgs = ['--no-replace-objects', '-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'core.attributesFile=/dev/null'];

export async function git(cwd: string, ...args: string[]): Promise<Buffer> {
  return (await exec('/usr/bin/git', [...gitArgs, ...args], {
    cwd, env: gitEnvironment, encoding: 'buffer', timeout: 60_000, maxBuffer: 32 * 1024 * 1024
  })).stdout;
}

export function completion(child: ChildProcess) {
  return new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => resolve({ code, signal }));
  });
}

export async function pack(cwd: string, args: string[], input: number | string, output: number | 'ignore', signal: AbortSignal) {
  signal.throwIfAborted();
  const child = spawn('/usr/bin/git', [...gitArgs, ...args], {
    cwd, env: gitEnvironment, stdio: [typeof input === 'number' ? input : 'pipe', output, 'ignore']
  });
  const stop = () => child.kill('SIGKILL');
  const timer = setTimeout(stop, 120_000);
  signal.addEventListener('abort', stop, { once: true });
  try {
    if (typeof input === 'string') {
      child.stdin?.on('error', () => undefined);
      child.stdin?.end(input + '\n');
    }
    if ((await completion(child)).code !== 0) throw new Error('verification_checkout_failed');
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', stop);
  }
}

export async function gitDirectory(repoRoot: string) {
  return realpath((await git(repoRoot, 'rev-parse', '--absolute-git-dir')).toString().trim());
}

export async function scratchFor(repoRoot: string) {
  if (basename(repoRoot) !== 'repo') throw new Error('verification_scratch_invalid');
  const root = await realpath(dirname(repoRoot));
  const scratch = join(root, 'scratch');
  if (!(await lstat(scratch)).isDirectory() || await realpath(scratch) !== scratch) throw new Error('verification_scratch_invalid');
  return scratch;
}

export { sanitizeVerificationOutput } from '@autocatalyst/core';

export function safeTail(tail: Buffer): string {
  const bytes = Buffer.from(sanitizeVerificationOutput(tail.toString('utf8')));
  let start = Math.max(0, bytes.length - tailLimit);
  while (start < bytes.length && (bytes[start]! & 0xc0) === 0x80) start++;
  return bytes.subarray(start).toString('utf8');
}

