import { execFile } from 'node:child_process';
import fs, { chmod, link, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, symlink, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { expect, it, vi } from 'vitest';
import { projectVerificationSchema } from '@autocatalyst/api-contract';
import { createNativeVerification } from './native-verification.js';
import { renderRepairPrompt } from './repair-prompt.js';
import { createControlPlaneServer } from './server.js';
import { VerificationLease, verificationLeaseName } from './verification-lease.js';

const exec = promisify(execFile);
const nativeTest = it.runIf(process.platform === 'darwin' || process.platform === 'linux');
const identity = { boot: () => 'test-boot', start: (pid: number) => 'test-' + pid };
const executor = createNativeVerification(process.env['PATH'] ?? '/usr/bin:/bin', undefined, undefined, identity);

async function fixture(root: string, name: string) {
  const run = join(root, name);
  const repoRoot = join(run, 'repo');
  const scratch = join(run, 'scratch');
  await mkdir(repoRoot, { recursive: true });
  await mkdir(scratch);
  const git = (...args: string[]) => exec('/usr/bin/git', args, { cwd: repoRoot, env: {
    PATH: '/usr/bin:/bin', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
    GIT_COMMITTER_NAME: 'Test', GIT_AUTHOR_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@localhost', GIT_AUTHOR_EMAIL: 'test@localhost'
  } });
  await git('init', '-q', '--template=');
  await writeFile(join(repoRoot, 'tracked.txt'), 'original\n');
  await git('add', '--', 'tracked.txt');
  await git('commit', '-qm', 'fixture');
  const candidateSha = (await git('rev-parse', 'HEAD')).stdout.trim();
  await writeFile(join(repoRoot, 'tracked.txt'), 'dirty live checkout\n');
  return { repoRoot, scratch, candidateSha, occurrenceId: name, git };
}

nativeTest('checks committed bytes and shares generated outputs only with the paired phase', async () => {
  const root = await mkdtemp(join(tmpdir(), 'verification-test-'));
  try {
    const input = await fixture(root, 'run');
    const result = await executor.execute({
      ...input, signal: new AbortController().signal, authorize: async () => true,
      declaration: projectVerificationSchema.parse([
        { name: 'first', setup: { command: 'printf marker > "$HOME/state"; printf generated > ./generated' },
          command: 'test "$(cat tracked.txt)" = original && test "$(cat "$HOME/state")" = marker && cat generated' },
        { name: 'second', command: 'test ! -e "$HOME/state" && test ! -e ./generated && printf clean' }
      ])
    });
    expect(result.outcome).toBe('passed');
    expect(result.phases.map(phase => phase.status)).toEqual(['passed', 'passed', 'passed']);
    const key = result.phases[1]!.logKey!;
    expect((await executor.readLog(input.repoRoot, key))?.toString()).toBe('generated');
    const path = join(input.scratch, 'verification-' + key + '.log');
    await unlink(path);
    await symlink(join(input.repoRoot, 'tracked.txt'), path);
    expect(await executor.readLog(input.repoRoot, key)).toBeNull();
  } finally { await rm(root, { recursive: true, force: true }); }
});

nativeTest.each(['once', 'persistent', 'failed check', 'replaced'] as const)(
  'bounds late cache writes during native cleanup (%s)', async scenario => {
    const root = await mkdtemp(join(tmpdir(), 'verification-test-'));
    const rmdir = fs.rmdir;
    let attempts = 0;
    const fault = vi.spyOn(fs, 'rmdir').mockImplementation(async path => {
      const dir = String(path);
      if (dir.endsWith('/late-output') && (++attempts === 1 || scenario === 'persistent')) {
        await writeFile(join(dir, 'late'), 'cache');
        if (scenario === 'replaced') {
          await rename(dir, join(root, 'original'));
          await mkdir(dir);
          await writeFile(join(dir, 'sentinel'), 'replacement');
        }
      }
      await rmdir(path);
    });
    try {
      const input = await fixture(root, 'run');
      const warn = vi.fn();
      const native = createNativeVerification('/usr/bin:/bin', warn, undefined, identity);
      const result = await native.execute({ ...input, signal: new AbortController().signal, authorize: async () => true,
        declaration: projectVerificationSchema.parse([{ name: 'Fixture',
          setup: { command: 'mkdir late-output && test "$NX_DAEMON" = false' },
          command: scenario === 'failed check' ? 'printf failed; exit 1' : 'printf checked'
        }]), reportProgress: async () => undefined });
      const failed = scenario === 'failed check';
      expect(result.phases[1]).toMatchObject({ status: failed ? 'failed' : 'passed', exitCode: failed ? 1 : 0 });
      expect((await native.readLog(input.repoRoot, result.phases[1]!.logKey!))?.toString()).toBe(failed ? 'failed' : 'checked');
      await expect(stat(join(input.repoRoot, '.git', verificationLeaseName))).rejects.toMatchObject({ code: 'ENOENT' });
      const residue = (await readdir(input.scratch)).filter(name => name.startsWith('verification-entry-'));
      if (scenario === 'persistent' || scenario === 'replaced') {
        expect(result).toMatchObject({ outcome: 'blocked', reason: 'verification_cleanup_failed' });
        expect(attempts).toBe(scenario === 'persistent' ? 4 : 1);
        expect(warn).toHaveBeenCalledWith({ occurrenceId: 'run', stage: 'entry',
          code: scenario === 'persistent' ? 'ENOTEMPTY' : 'unknown' });
        if (scenario === 'replaced') {
          expect(await readFile(join(input.scratch, residue[0]!, 'checkout', 'late-output', 'sentinel'), 'utf8')).toBe('replacement');
        }
      } else {
        expect(attempts).toBe(failed ? 3 : 2);
        if (failed) expect(result.phases[3]).toMatchObject({ attempt: 2, status: 'failed', exitCode: 1 });
        expect(result.outcome).toBe(failed ? 'failed' : 'passed');
        expect(residue).toEqual([]);
        expect(warn).not.toHaveBeenCalled();
      }
    } finally { fault.mockRestore(); await rm(root, { recursive: true, force: true }); }
  }
);

nativeTest('distinguishes final progress failure without disclosing exception data', async () => {
  const root = await mkdtemp(join(tmpdir(), 'verification-test-'));
  try {
    const input = await fixture(root, 'run');
    const warn = vi.fn();
    const native = createNativeVerification('/usr/bin:/bin', warn, undefined, identity);
    const result = await native.execute({ ...input, signal: new AbortController().signal, authorize: async () => true,
      declaration: projectVerificationSchema.parse([{ name: 'Fixture', command: 'printf checked' }]),
      reportProgress: async phases => {
        if (phases[0]?.status === 'passed') throw Object.assign(new Error(root), { code: 'SQLITE_BUSY' });
      } });
    expect(result).toMatchObject({ outcome: 'blocked', reason: 'verification_progress_failed', phases: [{ status: 'passed' }] });
    expect(warn.mock.calls).toEqual([[{ occurrenceId: 'run', stage: 'progress', code: 'SQLITE_BUSY' }]]);
    expect(await readdir(input.scratch)).toEqual(['verification-' + result.phases[0]!.logKey + '.log']);
    await expect(stat(join(input.repoRoot, '.git', verificationLeaseName))).rejects.toMatchObject({ code: 'ENOENT' });
  } finally { await rm(root, { recursive: true, force: true }); }
});

nativeTest('cleans up read-only output without touching retained logs, live files or symlink targets', async () => {
  const root = await mkdtemp(join(tmpdir(), 'verification-test-'));
  try {
    const input = await fixture(root, 'run');
    const external = join(root, 'external');
    await mkdir(external);
    const sentinel = join(external, 'sentinel');
    await writeFile(sentinel, 'outside', { mode: 0o400 });
    await chmod(external, 0o555);
    try {
      const result = await executor.execute({
        ...input, signal: new AbortController().signal, authorize: async () => true,
        declaration: projectVerificationSchema.parse([{ name: 'Read-only output',
          setup: { command: 'mkdir -p output/nested && printf generated > output/nested/file && chmod 0555 output/nested output && printf prepared' },
          command: 'cat output/nested/file'
        }]),
        reportProgress: async phases => {
          if (phases[1]?.status !== 'passed') return;
          const entry = (await readdir(input.scratch)).find(name => name.startsWith('verification-entry-'))!;
          await symlink(external, join(input.scratch, entry, 'outside'));
          await link(sentinel, join(input.scratch, entry, 'linked-file'));
        }
      });
      expect(result).toMatchObject({ outcome: 'passed', phases: [{ status: 'passed' }, { status: 'passed' }] });
      const keys = result.phases.map(phase => phase.logKey!);
      expect((await readdir(input.scratch)).sort()).toEqual(keys.map(key => 'verification-' + key + '.log').sort());
      const logs = await Promise.all(keys.map(key => executor.readLog(input.repoRoot, key)));
      expect(logs.map(log => log?.toString())).toEqual(['prepared', 'generated']);
      await expect(stat(join(input.repoRoot, '.git', verificationLeaseName))).rejects.toMatchObject({ code: 'ENOENT' });
      expect((await input.git('rev-parse', 'HEAD')).stdout.trim()).toBe(input.candidateSha);
      expect(await readFile(join(input.repoRoot, 'tracked.txt'), 'utf8')).toBe('dirty live checkout\n');
      expect(await readFile(sentinel, 'utf8')).toBe('outside');
      expect((await stat(external)).mode & 0o777).toBe(0o555);
      expect((await stat(sentinel)).mode & 0o777).toBe(0o400);
    } finally {
      await chmod(external, 0o700);
      // On a regression the generated directories may still be read-only.
      for (const name of await readdir(input.scratch)) {
        if (!name.startsWith('verification-entry-')) continue;
        const output = join(input.scratch, name, 'checkout', 'output');
        await chmod(output, 0o700).catch(() => undefined);
        await chmod(join(output, 'nested'), 0o700).catch(() => undefined);
      }
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});

nativeTest.each(['entry', 'pack', 'canceled'] as const)('settles a replaced %s scope without losing phase evidence', async scenario => {
  const root = await mkdtemp(join(tmpdir(), 'verification-test-'));
  const controller = new AbortController();
  try {
    const input = await fixture(root, 'run');
    const external = join(root, 'external');
    await mkdir(external);
    const sentinel = join(external, 'sentinel');
    await writeFile(sentinel, 'outside');
    const result = await executor.execute({
      ...input, signal: controller.signal, authorize: async () => true,
      declaration: projectVerificationSchema.parse([{ name: 'Fixture', setup: { command: 'printf prepared' }, command: 'printf checked' }]),
      reportProgress: async phases => {
        if (phases[1]?.status !== 'passed') return;
        const prefix = scenario === 'pack' ? 'verification-pack-' : 'verification-entry-';
        const scope = join(input.scratch, (await readdir(input.scratch)).find(name => name.startsWith(prefix))!);
        await rename(scope, join(root, 'moved-scope'));
        await symlink(external, scope);
        if (scenario === 'canceled') controller.abort();
      }
    });
    expect(result).toMatchObject({
      ...(scenario === 'canceled' ? { outcome: 'canceled' } : { outcome: 'blocked', reason: 'verification_cleanup_failed' }),
      phases: [{ status: 'passed', tail: 'prepared' }, { status: 'passed', tail: 'checked' }]
    });
    expect((await executor.readLog(input.repoRoot, result.phases[1]!.logKey!))?.toString()).toBe('checked');
    expect(await readFile(sentinel, 'utf8')).toBe('outside');
    await expect(stat(join(input.repoRoot, '.git', verificationLeaseName))).rejects.toMatchObject({ code: 'ENOENT' });
  } finally { await rm(root, { recursive: true, force: true }); }
});

nativeTest.each(['lease release', 'unproved stop'] as const)('does not pass after %s', async scenario => {
  const root = await mkdtemp(join(tmpdir(), 'verification-test-'));
  const fault = scenario === 'lease release'
    ? vi.spyOn(VerificationLease.prototype, 'release').mockImplementationOnce(() => { throw new Error(root); })
    : vi.spyOn(VerificationLease.prototype, 'groupIsLive').mockReturnValueOnce(true);
  try {
    const input = await fixture(root, 'run');
    const result = await executor.execute({
      ...input, signal: new AbortController().signal, authorize: async () => true,
      declaration: projectVerificationSchema.parse([{ name: 'Fixture', command: 'printf checked' }])
    });
    expect(result).toMatchObject({
      outcome: 'blocked',
      reason: scenario === 'lease release' ? 'verification_cleanup_failed' : 'verification_process_state_unknown',
      hold: true,
      phases: [{ status: 'passed', tail: 'checked' }]
    });
    expect(fault).toHaveBeenCalledTimes(1);
    expect(await executor.workspaceHeld!(input.repoRoot)).toBe(true);
    expect((await readdir(input.scratch)).some(name => name.startsWith('verification-entry-'))).toBe(scenario === 'unproved stop');
  } finally { fault.mockRestore(); await rm(root, { recursive: true, force: true }); }
});

nativeTest('renders the retained diagnostic before the native verification tail', async () => {
  const root = await mkdtemp(join(tmpdir(), 'verification-test-'));
  try {
    const input = await fixture(root, 'run');
    const filler = 'repeated output\n';
    // Keep the fixture ordered within one pipe so the diagnostic precedes the filler.
    const command = "printf 'AssertionError: startup failed\\nTOKEN=secret-value\\n' >&2; i=0; " +
      "while [ $i -lt 1300 ]; do printf 'repeated output\\n'; i=$((i+1)); done >&2; exit 4";
    const result = await executor.execute({ ...input, signal: new AbortController().signal, authorize: async () => true,
      declaration: projectVerificationSchema.parse([{ name: 'Repair test', command }]) });
    expect(result.outcome).toBe('failed');
    const phase = result.phases[0]!;
    expect(phase).toMatchObject({ status: 'failed', exitCode: 4 });
    expect(phase.tail).not.toContain('startup failed');
    const output = (await executor.readLog(input.repoRoot, phase.logKey!))?.toString('utf8');
    expect(Buffer.byteLength(output ?? '')).toBeGreaterThan(20 * 1024);
    const prompt = renderRepairPrompt({ role: 'implementer', repair: {
      occurrenceId: 'edit', candidateSha: input.candidateSha,
      evidence: { cause: { kind: 'pr_conflict', targetSha: 'b'.repeat(40) } },
      promptEvidence: { localLogs: [{ source: 'original', occurrenceId: input.occurrenceId, testedSha: input.candidateSha,
        command, phase, ...(output ? { output } : {}) }] }
    } });
    const block = prompt.slice(prompt.indexOf('Local verification logs'));
    expect(block).toContain('AssertionError: startup failed');
    expect(block).toContain(JSON.stringify(filler.repeat(1300)).slice(1));
    expect(block).not.toContain('secret-value');
  } finally { await rm(root, { recursive: true, force: true }); }
});

nativeTest('fails a clean exit with tracked mutation and keeps later phases unopened', async () => {
  const root = await mkdtemp(join(tmpdir(), 'verification-test-'));
  try {
    const input = await fixture(root, 'run');
    const result = await executor.execute({
      ...input, signal: new AbortController().signal, authorize: async () => true,
      declaration: projectVerificationSchema.parse([{ name: 'mutation', setup: {
        command: 'printf "TOKEN=not-for-tails\n" >&2; echo edited > tracked.txt'
      }, command: 'exit 88' }])
    });
    expect(result.outcome).toBe('failed');
    expect(result.phases).toMatchObject([
      { status: 'failed', phase: 'setup', exitCode: 0, termination: 'tracked_mutation', tail: '[redacted]\n' },
      { status: 'not_run', phase: 'check' }
    ]);
    expect(result.phases[1]?.logKey).toBeUndefined();
  } finally { await rm(root, { recursive: true, force: true }); }
});

nativeTest.each(['submodule', 'transformed'] as const)('names the checkout prerequisite for a %s candidate', async reason => {
  const root = await mkdtemp(join(tmpdir(), 'verification-test-'));
  try {
    const input = await fixture(root, 'run');
    await input.git('restore', 'tracked.txt');
    if (reason === 'submodule') {
      await input.git('update-index', '--add', '--cacheinfo', '160000,' + input.candidateSha + ',module');
    } else {
      await writeFile(join(input.repoRoot, '.gitattributes'), '*.txt eol=crlf\n');
      await input.git('add', '--', '.gitattributes');
    }
    await input.git('commit', '-qm', 'unsupported checkout');
    const candidateSha = (await input.git('rev-parse', 'HEAD')).stdout.trim();
    const result = await executor.execute({
      ...input, candidateSha, signal: new AbortController().signal, authorize: async () => true,
      declaration: projectVerificationSchema.parse([{ name: 'never started', command: 'exit 43' }])
    });
    expect(result).toMatchObject({ outcome: 'blocked', reason: 'verification_checkout_' + reason,
      phases: [{ status: 'not_run' }] });
  } finally { await rm(root, { recursive: true, force: true }); }
});

nativeTest('runs twenty entries with default timeouts and no aggregate admission limit', async () => {
  const root = await mkdtemp(join(tmpdir(), 'verification-test-'));
  try {
    const input = await fixture(root, 'run');
    const result = await executor.execute({
      ...input, signal: new AbortController().signal, authorize: async () => true,
      declaration: projectVerificationSchema.parse(Array.from({ length: 20 }, (_, i) => ({
        name: 'check ' + i, setup: { command: 'touch ready' }, command: 'test -f ready'
      })))
    });
    expect(result.outcome).toBe('passed');
    expect(result.phases).toHaveLength(40);
    expect(result.phases.every(phase => phase.status === 'passed')).toBe(true);
  } finally { await rm(root, { recursive: true, force: true }); }
}, 30_000);

nativeTest('times out a phase with an attached grandchild and never certifies a pass', async () => {
  const root = await mkdtemp(join(tmpdir(), 'verification-test-'));
  try {
    const input = await fixture(root, 'run');
    const heartbeat = join(root, 'heartbeat');
    const worker = 'trap "" TERM HUP; while test -d "$1"; do echo alive >> "$2"; /bin/sleep 0.05; done';
    const result = await executor.execute({
      ...input, signal: new AbortController().signal, authorize: async () => true,
      declaration: projectVerificationSchema.parse([{ name: 'timeout', timeoutSeconds: 1,
        command: "/bin/sh -c '" + worker + "' heartbeat " + JSON.stringify(root) + ' ' + JSON.stringify(heartbeat) + ' & wait' }])
    });
    expect(result).toMatchObject({ outcome: 'blocked', reason: 'verification_timeout', phases: [{ status: 'failed', termination: 'timeout', partial: true }] });
    const stoppedAt = await readFile(heartbeat, 'utf8');
    expect(stoppedAt.split('alive').length).toBeGreaterThan(2);
    await delay(300);
    expect(await readFile(heartbeat, 'utf8')).toBe(stoppedAt);
  } finally { await rm(root, { recursive: true, force: true }); }
}, 15_000);

it.runIf(process.env['AUTOCATALYST_VERIFY_LOOPBACK_FIXTURE'] === '1')('overlaps two projects with port-zero listeners on a running native control plane', async () => {
  const root = await mkdtemp(join(tmpdir(), 'verification-test-'));
  const app = await createControlPlaneServer({
    databasePath: join(root, 'verification.sqlite'), bearerToken: 'fixture-token',
    masterSecret: Buffer.alloc(32, 1).toString('base64'),
    resolvePrincipal: () => ({ kind: 'human', id: 'operator', tenantId: 'test' })
  });
  try {
    await app.listen({ host: '127.0.0.1', port: 0 });
    const script = [
      'const http = require("node:http"), fs = require("node:fs/promises");',
      'const [root, name, other] = process.argv.slice(1);',
      'const marker = "same-name";',
      'const server = http.createServer((_, res) => res.end(name));',
      'server.listen({ host: "127.0.0.1", port: 0 }, async () => {',
      '  for (const key of ["HOME", "TMPDIR", "XDG_CACHE_HOME"]) await fs.writeFile(process.env[key] + "/" + marker, name, { flag: "wx" });',
      '  const port = server.address().port;',
      '  await fs.writeFile(root + "/" + name + ".ready", String(port));',
      '  let peer;',
      '  while (!peer) { try { peer = await fs.readFile(root + "/" + other + ".ready", "utf8"); } catch { await new Promise(r => setTimeout(r, 20)); } }',
      '  if (Number(peer) === port) throw new Error("endpoint contention");',
      '  const response = await fetch("http://127.0.0.1:" + port).then(r => r.text());',
      '  if (response !== name) throw new Error("wrong listener");',
      '  await fs.writeFile(root + "/" + name + ".checked", response);',
      '  while (!await fs.stat(root + "/" + other + ".checked").catch(() => null)) await new Promise(r => setTimeout(r, 20));',
      '  for (const key of ["HOME", "TMPDIR", "XDG_CACHE_HOME"]) if (await fs.readFile(process.env[key] + "/" + marker, "utf8") !== name) throw new Error("private state changed");',
      '  console.log(name, port); server.close();',
      '});'
    ].join('\n');
    const run = async (name: string, other: string) => {
      const command = [process.execPath, '-e', script, root, name, other].map(value =>
        "'" + value.replaceAll("'", "'\\''") + "'").join(' ');
      const registered = await app.inject({ method: 'POST', url: '/v1/projects', headers: { authorization: 'Bearer fixture-token' },
        payload: { displayName: name, hostRepository: { provider: 'github', owner: 'fixtures', name },
          repoUrl: 'https://example.test/' + name, allowUnsandboxedHostVerification: true,
          verification: [{ name: 'Service check', command, timeoutSeconds: 15 }] } });
      expect(registered.statusCode).toBe(201);
      const project = registered.json();
      return executor.execute({ ...await fixture(root, name), signal: new AbortController().signal,
        authorize: async () => project.allowUnsandboxedHostVerification, declaration: projectVerificationSchema.parse(project.verification) });
    };
    const [first, second] = await Promise.all([run('first', 'second'), run('second', 'first')]);
    expect([first.outcome, second.outcome]).toEqual(['passed', 'passed']);
    expect(first.phases[0]?.tail).toMatch(/^first [0-9]+/u);
    expect(second.phases[0]?.tail).toMatch(/^second [0-9]+/u);
  } finally { await app.close(); await rm(root, { recursive: true, force: true }); }
}, 30_000);

nativeTest('cancels a started setup without launching its check', async () => {
  const root = await mkdtemp(join(tmpdir(), 'verification-test-'));
  const controller = new AbortController();
  try {
    const input = await fixture(root, 'run');
    const result = await executor.execute({
      ...input, signal: controller.signal, authorize: async () => true,
      reportProgress: async phases => {
        if (phases[0]?.status === 'running') setTimeout(() => controller.abort(), 100);
      },
      declaration: projectVerificationSchema.parse([{ name: 'Cancel setup',
        setup: { command: 'sleep 60 & wait' }, command: 'exit 88' }])
    });
    expect(result).toMatchObject({ outcome: 'canceled', phases: [
      { phase: 'setup', status: 'canceled', termination: 'canceled' },
      { phase: 'check', status: 'not_run' }
    ] });
  } finally { await rm(root, { recursive: true, force: true }); }
}, 15_000);

nativeTest('blocks missing opt-in and mismatched platform without starting commands', async () => {
  const input = {
    repoRoot: '/not-needed', candidateSha: 'a'.repeat(40), occurrenceId: 'denied', signal: new AbortController().signal,
    declaration: projectVerificationSchema.parse([{ name: 'Must not launch', command: 'exit 88',
      platform: process.platform === 'linux' ? 'darwin' : 'linux' }])
  };
  await expect(executor.execute({ ...input, authorize: async () => false })).resolves.toMatchObject({
    outcome: 'blocked', reason: 'verification_executor_unavailable', phases: [{ status: 'not_run' }]
  });
  await expect(executor.execute({ ...input, authorize: async () => true })).resolves.toMatchObject({
    outcome: 'blocked', reason: 'verification_platform_mismatch', phases: [{ status: 'not_run' }]
  });
});

nativeTest('rechecks host permission before starting a later phase', async () => {
  const root = await mkdtemp(join(tmpdir(), 'verification-test-'));
  try {
    const input = await fixture(root, 'run');
    let reads = 0;
    const result = await executor.execute({
      ...input, signal: new AbortController().signal, authorize: async () => ++reads <= 4,
      declaration: projectVerificationSchema.parse([{ name: 'revoked', setup: { command: 'true' }, command: 'exit 88' }])
    });
    expect(result).toMatchObject({ outcome: 'blocked', reason: 'verification_executor_unavailable',
      phases: [{ phase: 'setup', status: 'passed' }, { phase: 'check', status: 'not_run' }] });
  } finally { await rm(root, { recursive: true, force: true }); }
});


nativeTest.each(['passes', 'times out'])('retains the initial result when the rerun %s', async outcome => {
  const root = await mkdtemp(join(tmpdir(), 'verification-rerun-'));
  try {
    const input = await fixture(root, 'rerun');
    const ready = join(root, 'rerun-ready');
    const reserveRerun = vi.fn(async () => { await writeFile(ready, 'reserved'); });
    const result = await executor.execute({ ...input, signal: new AbortController().signal, authorize: async () => true,
      declaration: projectVerificationSchema.parse([{ name: 'Check', setup: { command: 'touch fresh' }, timeoutSeconds: 1,
        command: 'test -f fresh && test ! -f "$HOME/state" && test ! -f generated || exit 31; ' +
          'if test -f ' + JSON.stringify(ready) + '; then printf rerun; ' +
          (outcome === 'passes' ? 'exit 0' : 'while :; do :; done') +
          '; fi; touch "$HOME/state" generated; printf "failed test: initial"; exit 7'
      }]), reserveRerun });
    expect(reserveRerun).toHaveBeenCalledTimes(1);
    expect(result.phases.map(phase => [phase.phase, phase.attempt ?? 1, phase.status])).toEqual([
      ['setup', 1, 'passed'], ['check', 1, 'failed'], ['setup', 2, 'passed'],
      ['check', 2, outcome === 'passes' ? 'passed' : 'failed']
    ]);
    expect(result.outcome).toBe(outcome === 'passes' ? 'passed' : 'blocked');
    if (outcome === 'times out') {
      expect(result).toMatchObject({ reason: 'verification_timeout' });
      expect(result.phases[3]).toMatchObject({ termination: 'timeout', partial: true });
    }
    const logs = await Promise.all([1, 3].map(i => executor.readLog(input.repoRoot, result.phases[i]!.logKey!)));
    expect(logs.map(log => log?.toString())).toEqual(['failed test: initial', 'rerun']);
  } finally { await rm(root, { recursive: true, force: true }); }
}, 15_000);

nativeTest('never reruns a first timeout even when its output looks like a test failure', async () => {
  const root = await mkdtemp(join(tmpdir(), 'verification-timeout-'));
  try {
    const input = await fixture(root, 'timeout');
    const reserveRerun = vi.fn();
    const result = await executor.execute({ ...input, signal: new AbortController().signal, authorize: async () => true,
      declaration: projectVerificationSchema.parse([{ name: 'Check', timeoutSeconds: 1,
        command: 'printf "failed test"; while :; do :; done' }]), reserveRerun });
    expect(result).toMatchObject({ outcome: 'blocked', reason: 'verification_timeout',
      phases: [{ status: 'failed', tail: 'failed test', partial: true }] });
    expect(reserveRerun).not.toHaveBeenCalled();
  } finally { await rm(root, { recursive: true, force: true }); }
}, 15_000);

nativeTest.each(['recover', 'exhaust', 'cancel', 'unsafe'] as const)('keeps one reserved rerun when setup must %s', async scenario => {
  const root = await mkdtemp(join(tmpdir(), 'verification-setup-retry-'));
  try {
    const input = await fixture(root, 'run');
    const setupTrace = join(root, 'setup');
    const checkTrace = join(root, 'check');
    const controller = new AbortController();
    const reserveRerun = vi.fn();
    const warn = vi.fn();
    const sleep = vi.fn(async (_ms: number, signal: AbortSignal) => {
      expect((await readdir(input.scratch)).filter(name => name.startsWith('verification-entry'))).toEqual([]);
      if (scenario === 'cancel') controller.abort();
      signal.throwIfAborted();
    });
    const native = createNativeVerification('/usr/bin:/bin', warn, undefined, identity, sleep);
    const setup = [
      'test ! -e "$HOME/marker" && test ! -e ./generated || exit 9',
      'touch "$HOME/marker" ./generated',
      'printf "%s\\n" "$HOME" >> ' + JSON.stringify(setupTrace),
      'n=$(wc -l < ' + JSON.stringify(setupTrace) + ')',
      'test "$n" -eq 1 && exit 0',
      ...(scenario === 'recover' ? ['test "$n" -ge 4 && exit 0'] : []),
      ...(scenario === 'unsafe' ? ['printf changed > tracked.txt'] : []),
      'printf private-setup-sentinel; exit 7'
    ].join('; ');
    const result = await native.execute({
      ...input, runId: 'run-fixture', signal: controller.signal, authorize: async () => true, reserveRerun,
      declaration: projectVerificationSchema.parse([{ name: 'check', setup: { command: setup },
        command: 'test -f ./generated && test -f "$HOME/marker" || exit 8; echo check >> ' +
          JSON.stringify(checkTrace) + '; test "$(wc -l < ' + JSON.stringify(checkTrace) + ')" -gt 1' }])
    });
    expect(reserveRerun).toHaveBeenCalledTimes(1);
    expect(sleep.mock.calls.map(([ms]) => ms)).toEqual(scenario === 'unsafe' ? [] : scenario === 'cancel' ? [30_000] : [30_000, 120_000]);
    const homes = (await readFile(setupTrace, 'utf8')).trim().split('\n');
    expect(new Set(homes).size).toBe(homes.length);
    expect(homes).toHaveLength(scenario === 'cancel' || scenario === 'unsafe' ? 2 : 4);
    expect((await readFile(checkTrace, 'utf8')).trim().split('\n')).toHaveLength(scenario === 'recover' ? 2 : 1);
    expect(result.phases.filter(phase => phase.attempt === 2).map(phase => phase.status))
      .toEqual(scenario === 'recover' ? ['passed', 'passed'] : ['failed', 'not_run']);
    if (scenario === 'exhaust') {
      expect(result).toMatchObject({ outcome: 'blocked', reason: 'verification_rerun_setup_failed' });
      const setup = result.phases.find(phase => phase.attempt === 2 && phase.phase === 'setup');
      expect((await native.readLog(input.repoRoot, setup!.logKey!))?.toString()).toBe('private-setup-sentinel');
      expect(warn.mock.calls.map(([row]) => row.retry)).toEqual([0, 1, 2]);
    } else expect(result.outcome).toBe(scenario === 'recover' ? 'passed' : scenario === 'cancel' ? 'canceled' : 'blocked');
    expect(JSON.stringify(warn.mock.calls)).not.toContain('private-setup-sentinel');
  } finally { await rm(root, { recursive: true, force: true }); }
});
