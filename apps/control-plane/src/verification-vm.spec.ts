import { execFileSync } from 'node:child_process';
import { appendFile, chmod, mkdir, mkdtemp, open, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { projectVerificationSchema } from '@autocatalyst/api-contract';
import { VerificationLease, verificationLeaseName } from './verification-lease.js';
import { executeVmVerification } from './verification-vm.js';
import { vmExecutorIdentity, type VmQualification } from './verification-vm-qualification.js';
import * as vmMedia from './verification-vm-wire.js';

// The agent sandbox denies /bin/ps. Substitute only the OS start token probe;
// Git, the lease files, subprocess pipes and protocol still run for real.
vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, spawnSync: (file: string, args?: string[], options?: object) =>
    file === '/bin/ps' ? { status: 0, stdout: 'fixture-start-token' } : actual.spawnSync(file, args, options) };
});

const outputCap = 32 * 1024 * 1024;
const fakeLauncher = (scenario: string) => String.raw`
const { appendFileSync } = require('node:fs');
const { once } = require('node:events');
const scenario = ${JSON.stringify(scenario)};
const note = line => appendFileSync(process.argv[2], line + '\n');
let pending = Buffer.alloc(0), seq = 0;
if (scenario === 'forced kill') process.on('SIGTERM', () => note('SIGTERM'));
process.stdout.write('ACVMHEL1');

const send = (nonce, payload) => {
  const bytes = Buffer.from(JSON.stringify({ version: 1, nonce, seq: seq++, ...payload }));
  const size = Buffer.alloc(4); size.writeUInt32BE(bytes.length);
  return process.stdout.write(Buffer.concat([size, bytes]));
};

async function flood(nonce, phase) {
  const chunk = Buffer.alloc(36 * 1024, 'x'); // Largest permitted base64 payload.
  for (let left = ${outputCap} + 1; left > 0; left -= chunk.length) {
    const data = chunk.subarray(0, left).toString('base64');
    if (!send(nonce, { type: 'output', phase, data })) await once(process.stdout, 'drain');
  }
}

process.stdin.on('data', chunk => {
  pending = Buffer.concat([pending, chunk]);
  while (pending.length >= 4 && pending.length >= 4 + pending.readUInt32BE()) {
    const size = pending.readUInt32BE();
    const { type, nonce, phase } = JSON.parse(pending.subarray(4, 4 + size));
    pending = pending.subarray(4 + size);
    note(type === 'grant' ? 'grant ' + phase : type);
    if (type === 'bootstrap') {
      send(nonce, scenario === 'guest rejection' ? { type: 'reject', code: 'guest_input_invalid' } : { type: 'ready' });
    } else if (type === 'grant') {
      send(nonce, { type: 'started', phase });
      if (scenario === 'output cap') void flood(nonce, phase);
      else if (scenario !== 'timeout' && scenario !== 'abort') {
        send(nonce, { type: 'output', phase, data: Buffer.from('TOKEN=private\nhello').toString('base64') });
        send(nonce, { type: 'result', phase, exitCode: scenario === 'nonzero exit' ? 7 : 0,
          intact: scenario !== 'damaged checkout', empty: scenario !== 'lingering worker' });
      }
    } else if (type === 'finish') {
      send(nonce, { type: 'stopped' });
      note('stopped');
      if (scenario === 'forced kill') continue;
      process.exitCode = scenario === 'unproved exit' ? 3 : 0;
      process.stdin.destroy();
    } else if (type === 'stop') process.stdin.destroy();
  }
});
`;

const notRun = { status: 'not_run' };
const passed = { status: 'passed', platform: 'linux', tail: '[redacted]\nhello' };
const blocked = (code: string) => ({ outcome: 'blocked', reason: 'verification_executor_unavailable', noLaunch: { code } });
const finished = ['bootstrap', 'grant setup', 'grant check', 'finish', 'stopped'];
const interrupted = ['bootstrap', 'grant setup', 'stop'];
const held = { ...blocked('guest_unhealthy'), hold: true, executorCleanup: 'inspection_required' };

it.each([
  { scenario: 'pass', trace: finished, expected: { outcome: 'passed', phases: [passed, passed] } },
  { scenario: 'guest rejection', trace: ['bootstrap', 'stop'],
    expected: { ...blocked('guest_input_invalid'), phases: [notRun, notRun] } },
  { scenario: 'stale custody after progress', trace: ['bootstrap', 'stop'],
    expected: { ...blocked('stale_policy'), phases: [notRun, notRun] } },
  { scenario: 'lingering worker', trace: interrupted,
    expected: { ...blocked('guest_unhealthy'), phases: [{ status: 'canceled' }, notRun] } },
  { scenario: 'damaged checkout', trace: interrupted,
    expected: { ...blocked('guest_input_invalid'), phases: [{ status: 'canceled' }, notRun] } },
  { scenario: 'nonzero exit', trace: ['bootstrap', 'grant setup', 'finish', 'stopped'],
    expected: { outcome: 'failed', phases: [{ status: 'failed', exitCode: 7 }, notRun] } },
  { scenario: 'timeout', trace: interrupted, expected: { outcome: 'failed',
    phases: [{ status: 'failed', exitCode: null, termination: 'timeout', partial: false }, notRun] } },
  { scenario: 'output cap', trace: interrupted, expected: { outcome: 'failed',
    phases: [{ status: 'failed', exitCode: null, termination: 'output_limit', partial: true }, notRun] } },
  { scenario: 'abort', trace: interrupted, expected: { outcome: 'canceled', hold: false } },
  { scenario: 'unproved exit', trace: finished, expected: held },
  { scenario: 'forced kill', trace: [...finished, 'SIGTERM'], expected: held },
  { scenario: 'sealed size mismatch', trace: [], expected: { ...blocked('guest_input_invalid'), phases: [notRun, notRun] } },
  { scenario: 'sealed digest mismatch', trace: [], expected: { ...blocked('guest_input_invalid'), phases: [notRun, notRun] } }
])('settles the leased host protocol: $scenario', async ({ scenario, trace: expectedTrace, expected }) => {
  const root = await mkdtemp(join(tmpdir(), 'verification-vm-fake-'));
  const launch = vi.spyOn(VerificationLease.prototype, 'launchVm');
  const shouldHold = 'hold' in expected && expected.hold;
  try {
    const repoRoot = join(root, 'repo');
    const scratch = join(root, 'scratch');
    const trace = join(root, 'trace');
    const launcher = join(root, 'launcher');
    const program = join(root, 'guest.cjs');
    const jobRoot = join(root, 'jobs');
    await Promise.all([repoRoot, scratch, jobRoot].map(path => mkdir(path, { mode: 0o700 })));
    const git = (...args: string[]) => execFileSync('/usr/bin/git', args, { cwd: repoRoot, encoding: 'utf8' }).trim();
    git('init', '--quiet', '--template=');
    await writeFile(join(repoRoot, 'tracked'), 'payload');
    git('add', 'tracked');
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@local', 'commit', '--quiet', '-m', 'Fixture');
    const candidateSha = git('rev-parse', 'HEAD');
    await writeFile(program, fakeLauncher(scenario));
    const escape = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
    await writeFile(launcher, '#!/bin/sh\nexec ' + [process.execPath, program, trace].map(escape).join(' ') + ' 2>' + escape(trace + '.err') + '\n', { mode: 0o700 });
    const artifact = (file: string) => ({ file, digest: 'a'.repeat(64), bytes: 1 });
    const qualification = { root, jobRoot: await realpath(jobRoot), id: 'fake', digest: 'b'.repeat(64), launcher: artifact('launcher'),
      kernel: artifact('unused'), initrd: artifact('unused'), image: artifact('unused'), policyDigest: 'c'.repeat(64),
      memoryMiB: 1024, cpu: 1, bootSeconds: 10, mediaBytes: 64 * 1024, expandedBytes: 64 * 1024, fileCount: 20
    } as VmQualification;
    const declaration = projectVerificationSchema.parse([{ name: 'Linux', platform: 'linux', command: 'never evaluated on host',
      setup: { command: 'never evaluated on host', timeoutSeconds: scenario === 'timeout' ? 1 : 300 } }]);
    const executor = vmExecutorIdentity(qualification, []);
    const controller = new AbortController();
    let owned = true;
    let mediaChanged = false;

    const sealVmMedia = vmMedia.sealVmMedia;
    const seal = expectedTrace.length ? undefined : vi.spyOn(vmMedia, 'sealVmMedia').mockImplementationOnce(async (...args) => {
      const media = await sealVmMedia(...args);
      const [path] = args;
      // Change the actual read-only file after sealing, without updating its expected identity.
      await chmod(path, 0o600);
      if (scenario === 'sealed size mismatch') await appendFile(path, 'x');
      else {
        const file = await open(path, 'r+');
        try { await file.write(Buffer.from('x'), 0, 1, media.length - 1); } // Replace one padding byte.
        finally { await file.close(); }
      }
      await chmod(path, 0o400);
      mediaChanged = true;
      return media;
    });
    const result = await executeVmVerification({
      repoRoot, candidateSha, occurrenceId: 'test', declaration, signal: controller.signal,
      admission: { repoRoot, candidateSha, projectId: 'fixture', allowHostExecution: false, declaration, executor },
      authorize: async () => owned,
      reportProgress: async phases => {
        if (scenario === 'stale custody after progress') owned = false;
        if (scenario === 'abort' && phases.some(phase => phase.status === 'running')) controller.abort();
      }
    }, { current: async () => qualification, staged: async () => [undefined] }).finally(() => seal?.mockRestore());

    expect(result, await readFile(trace + '.err', 'utf8').catch(() => 'fake did not exec')).toMatchObject(expected);
    if (expected.outcome !== 'blocked') {
      expect(result).not.toHaveProperty('reason');
      expect(result).not.toHaveProperty('noLaunch');
    }
    expect(launch).toHaveBeenCalledTimes(expectedTrace.length ? 1 : 0);
    if (expectedTrace.length) {
      expect((await readFile(trace, 'utf8')).trimEnd().split('\n')).toEqual(expectedTrace);
      expect(result.executorCleanup).toBe(shouldHold ? 'inspection_required' : 'vm_stopped');
    } else {
      expect(mediaChanged).toBe(true);
      expect(result).not.toHaveProperty('executorCleanup');
    }

    if (scenario === 'output cap') {
      expect((await stat(join(scratch, 'verification-' + result.phases[0]!.logKey + '.log'))).size).toBe(outputCap);
    }
    if (scenario === 'forced kill') {
      const child = launch.mock.results[0]?.value;
      await vi.waitFor(() => expect(child?.signalCode).toBe('SIGKILL'));
    }
    const leaseRecord = join(repoRoot, '.git', verificationLeaseName, 'owner.json');
    if (shouldHold) {
      expect(JSON.parse(await readFile(leaseRecord, 'utf8'))).toMatchObject({
        inspectionRequired: true, vm: { occurrence: 'test' }, vmJob: { occurrence: 'test' }
      });
      expect(await readdir(jobRoot)).toHaveLength(1);
    } else {
      expect(result.hold).not.toBe(true);
      await expect(stat(leaseRecord)).rejects.toMatchObject({ code: 'ENOENT' });
      expect(await readdir(jobRoot)).toEqual([]);
    }
  } finally {
    launch.mockRestore();
    await rm(root, { recursive: true, force: true });
  }
}, 25_000);
