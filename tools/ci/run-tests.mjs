import { execFileSync, spawn } from 'node:child_process';
import {
  closeSync, createReadStream, createWriteStream, fsyncSync, mkdirSync, openSync, statSync, writeFileSync
} from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { constants } from 'node:os';
import { join } from 'node:path';
import { testExcerpt } from './test-excerpt.mjs';
import { testCommand } from './test-plan.mjs';

function run(command, args, stdout, stderr) {
  return new Promise((resolve, reject) => {
    // A pipe (including tee) can lose buffered output when pinned Nx calls
    // process.exit(). Separate regular files prevent cross-stream line splitting.
    const child = spawn(command, args, {
      env: { ...process.env, NX_TUI: 'false', NX_PREFIX_OUTPUT: 'false' },
      stdio: ['ignore', stdout, stderr]
    });
    child.once('error', reject);
    child.once('close', (code, signal) => resolve({
      status: code ?? (128 + (constants.signals[signal] ?? 0)),
      signal
    }));
  });
}

async function combineStreams(transcript, stdout, stderr) {
  writeFileSync(transcript, '=== Nx stdout ===\n', { flag: 'wx', mode: 0o600 });
  await pipeline(createReadStream(stdout), createWriteStream(transcript, { flags: 'a' }));
  writeFileSync(transcript, '\n=== Nx stderr ===\n', { flag: 'a' });
  await pipeline(createReadStream(stderr), createWriteStream(transcript, { flags: 'a' }));
}

const env = process.env;
let exitStatus;
try {
  const { targets, args } = testCommand(env.GITHUB_JOB);
  const identity = {
    repository: env.GITHUB_REPOSITORY,
    event: env.GITHUB_EVENT_NAME,
    jobKey: env.GITHUB_JOB,
    jobName: env.CI_JOB_NAME,
    runId: env.GITHUB_RUN_ID,
    runAttempt: env.GITHUB_RUN_ATTEMPT,
    headSha: env.CI_EVENT_HEAD_SHA,
    checkoutSha: execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
  };
  if (Object.values(identity).some(value => !value)) throw new Error('Incomplete test identity');

  const directory = join(env.RUNNER_TEMP, 'ci-test-evidence');
  const transcript = join(directory, 'transcript.log');
  mkdirSync(directory, { mode: 0o700 });
  const stdout = join(directory, 'stdout');
  const stderr = join(directory, 'stderr');
  const out = openSync(stdout, 'wx', 0o600);
  let err;
  let result;
  try {
    err = openSync(stderr, 'wx', 0o600);
    result = await run('pnpm', args, out, err);
    exitStatus = result.status;
    fsyncSync(out);
    fsyncSync(err);
  } finally {
    closeSync(out);
    if (err !== undefined) closeSync(err);
  }

  const stdoutSize = statSync(stdout).size;
  let replay = stdoutSize ? stdout : stderr;
  const command = ['pnpm', ...args].join(' ');
  if (exitStatus !== 0) {
    if (stdoutSize + statSync(stderr).size === 0) throw new Error('Empty failure transcript');
    await combineStreams(transcript, stdout, stderr);
    replay = transcript;
    writeFileSync(join(directory, 'manifest.json'), JSON.stringify({
      ...identity, targets, command, exitStatus, signal: result.signal
    }, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  }
  process.stdout.write(await testExcerpt(replay, { targets, command, status: exitStatus }));
  process.exitCode = exitStatus;
} catch {
  console.error('::error::CI test evidence is missing or could not be captured or replayed.');
  // In particular, a replay or manifest failure must not turn a failed command green
  // or replace its original nonzero status.
  process.exitCode = exitStatus || 1;
}
