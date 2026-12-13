import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { projectVerificationSchema } from '@autocatalyst/api-contract';
import { executeVmVerification } from './verification-vm.js';
import { vmExecutorIdentity, type VmQualification } from './verification-vm-qualification.js';

// The agent sandbox denies /bin/ps. Substitute only the OS start token probe;
// Git, the lease files, subprocess pipes and protocol still run for real.
vi.mock('node:child_process', async importOriginal => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return { ...actual, spawnSync: (file: string, args?: string[], options?: object) =>
    file === '/bin/ps' ? { status: 0, stdout: 'fixture-start-token' } : actual.spawnSync(file, args, options) };
});

const fakeLauncher = (reject: boolean) => [
  'const reject = ' + reject + ';',
  'let pending = Buffer.alloc(0), seq = 0;',
  'process.stdout.write("ACVMHEL1");',
  'const send = (nonce, payload) => {',
  '  const bytes = Buffer.from(JSON.stringify({ version: 1, nonce, seq: seq++, ...payload }));',
  '  const size = Buffer.alloc(4); size.writeUInt32BE(bytes.length);',
  '  process.stdout.write(Buffer.concat([size, bytes]));',
  '};',
  'process.stdin.on("data", chunk => {',
  '  pending = Buffer.concat([pending, chunk]);',
  '  while (pending.length >= 4 && pending.length >= 4 + pending.readUInt32BE()) {',
  '    const size = pending.readUInt32BE();',
  '    const frame = JSON.parse(pending.subarray(4, 4 + size));',
  '    pending = pending.subarray(4 + size);',
  '    if (frame.type === "bootstrap") {',
  '      require("fs").writeFileSync(process.argv[2], "bootstrap\\n", { flag: "a" });',
  '      send(frame.nonce, reject ? { type: "reject", code: "guest_input_invalid" } : { type: "ready" });',
  '    } else if (frame.type === "grant") {',
  '      require("fs").writeFileSync(process.argv[2], "grant " + frame.phase + "\\n", { flag: "a" });',
  '      send(frame.nonce, { type: "started", phase: frame.phase });',
  '      send(frame.nonce, { type: "output", phase: frame.phase, data: Buffer.from("TOKEN=private\\nhello").toString("base64") });',
  '      send(frame.nonce, { type: "result", phase: frame.phase, exitCode: 0, intact: true, empty: true });',
  '    } else if (frame.type === "finish") {',
  '      send(frame.nonce, { type: "stopped" }); process.stdin.destroy();',
  '    } else if (frame.type === "stop") { process.stdin.destroy(); }',
  '  }',
  '});'
].join('\n');

it.each(['pass', 'guest rejection', 'stale custody after progress'] as const)(
  'drives the leased host protocol without qualifying a hypervisor: %s', async scenario => {
    const root = await mkdtemp(join(tmpdir(), 'verification-vm-fake-'));
    try {
      const repoRoot = join(root, 'repo');
      const scratch = join(root, 'scratch');
      const trace = join(root, 'trace');
      const launcher = join(root, 'launcher');
      const program = join(root, 'guest.cjs');
      const jobRoot = join(root, 'jobs');
      await Promise.all([repoRoot, scratch, jobRoot].map(path => mkdir(path)));
      const git = (...args: string[]) => execFileSync('/usr/bin/git', args, { cwd: repoRoot, encoding: 'utf8' }).trim();
      git('init', '--quiet', '--template=');
      await writeFile(join(repoRoot, 'tracked'), 'payload');
      git('add', 'tracked');
      git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@local', 'commit', '--quiet', '-m', 'Fixture');
      const candidateSha = git('rev-parse', 'HEAD');
      await writeFile(program, fakeLauncher(scenario === 'guest rejection'));
      const escape = (value: string) => "'" + value.replaceAll("'", "'\\''") + "'";
      await writeFile(launcher, '#!/bin/sh\nexec ' + [process.execPath, program, trace].map(escape).join(' ') + ' 2>' + escape(trace + '.err') + '\n', { mode: 0o700 });
      const artifact = (file: string) => ({ file, digest: 'a'.repeat(64), bytes: 1 });
      const qualification = { root, jobRoot, id: 'fake', digest: 'b'.repeat(64), launcher: artifact('launcher'),
        kernel: artifact('unused'), initrd: artifact('unused'), image: artifact('unused'), policyDigest: 'c'.repeat(64),
        memoryMiB: 1024, cpu: 1, bootSeconds: 10, mediaBytes: 64 * 1024, expandedBytes: 64 * 1024, fileCount: 20
      } as VmQualification;
      const declaration = projectVerificationSchema.parse([{ name: 'Linux', platform: 'linux', command: 'never evaluated on host',
        setup: { command: 'never evaluated on host' } }]);
      const executor = vmExecutorIdentity(qualification, []);
      let owned = true;
      const result = await executeVmVerification({
        repoRoot, candidateSha, occurrenceId: 'test', declaration, signal: new AbortController().signal,
        admission: { repoRoot, candidateSha, projectId: 'fixture', allowHostExecution: false, declaration, executor },
        authorize: async () => owned,
        reportProgress: async () => { if (scenario === 'stale custody after progress') owned = false; }
      }, { current: async () => qualification, staged: async () => [undefined] });
      expect(result, await readFile(trace + '.err', 'utf8').catch(() => 'fake did not exec')).toMatchObject({ executorCleanup: 'vm_stopped' });
      expect(await readFile(trace, 'utf8')).toBe('bootstrap\n' + (scenario === 'pass' ? 'grant setup\ngrant check\n' : ''));
      if (scenario === 'pass') {
        expect(result).toMatchObject({ outcome: 'passed', phases: [
          { status: 'passed', platform: 'linux', tail: '[redacted]\nhello' },
          { status: 'passed', platform: 'linux', tail: '[redacted]\nhello' }
        ] });
      } else {
        expect(result).toMatchObject({ outcome: 'blocked', noLaunch: { code: scenario === 'guest rejection' ? 'guest_input_invalid' : 'stale_policy' },
          phases: [{ status: 'not_run' }, { status: 'not_run' }] });
      }
    } finally { await rm(root, { recursive: true, force: true }); }
  }, 15_000
);
