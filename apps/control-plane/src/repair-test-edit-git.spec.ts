import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';
import { recognizedTestEditPathV1 as recognizedTestPath, testEditEvidenceLimits as limits, testEditEvidenceSchema, type TestEditExcerpt } from '@autocatalyst/api-contract';
import type { RepairTestEditComparison } from '@autocatalyst/core';
import { createPublicationGit } from './publication-git.js';
import { captureTestEditEvidence } from './repair-test-edit-git.js';
import { testEditCues } from './repair-test-edit-signals.js';

const exec = promisify(execFile);
async function fixture(test: (input: Awaited<ReturnType<typeof setup>>) => Promise<void>) {
  const root = await mkdtemp(join(tmpdir(), 'repair-test-edit-'));
  try { await test(await setup(root)); }
  finally { await rm(root, { recursive: true, force: true }); }
}

async function setup(root: string) {
  const repo = join(root, 'repo');
  await mkdir(repo);
  const git = async (...args: string[]) => (await exec('git', args, { cwd: repo,
    env: { ...process.env, GIT_AUTHOR_NAME: 'Fixture', GIT_AUTHOR_EMAIL: 'fixture@localhost',
      GIT_COMMITTER_NAME: 'Fixture', GIT_COMMITTER_EMAIL: 'fixture@localhost' } })).stdout.trim();
  await git('init', '-b', 'repair');
  const write = async (path: string, content: string | Buffer) => {
    const file = join(repo, path);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, content);
  };
  const commit = async () => {
    await git('add', '-A');
    await git('commit', '-m', 'fixture');
    return git('rev-parse', 'HEAD');
  };
  const port = createPublicationGit(root);
  const read = async (comparisons: RepairTestEditComparison[]) => {
    const result = await port.captureRepairTestEdits!({
      workspaceRepoRoot: repo, branch: 'repair', repository: 'fixture/repo', base: 'main', remote: '', token: ''
    }, comparisons, AbortSignal.timeout(limits.timeoutMs));
    expect(testEditEvidenceSchema.safeParse(result).success).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(limits.recordBytes);
    return result;
  };
  return { repo, git, write, commit, read };
}

const lines = (side: TestEditExcerpt['side'], ...texts: string[]): TestEditExcerpt[] =>
  texts.map((text, index) => ({ side, line: index + 1, text }));

it('matches only the v1 test paths and same-hunk assertion rules', () => {
  for (const path of ['test/t', 'a/tests/b/t', '__tests__/x', 'spec/foo', 'src/a.test.ts', 'x.spec.js', 'test_queue.py', 'queue_test.py', 'a/queue_test.go', 'test_\n.py']) {
    expect(recognizedTestPath(path), path).toBe(true);
  }
  for (const path of ['tests', 'Tests/t.js', 'src/test-utils.js', 'a.test', 'test-helper.py', 'a_test.txt', 'test_queue.PY', 'test_queue.py\n']) {
    expect(recognizedTestPath(path), path).toBe(false);
  }
  const classify = (before: string[], after: string[]) =>
    testEditCues([[...lines('before', ...before), ...lines('after', ...after)]])[0]!.map(cue => cue.signal);
  expect(classify([' expect \t( item . count ) . toBe ( 0 ); '], ['expect(item.count).toBeLessThan(1)']))
    .toEqual(['possible_loosening']);
  expect(classify(['expect(x).toBe(-1)'], ['expect(x).toBeGreaterThan(-2)']))
    .toEqual(['possible_loosening']);
  for (const change of [
    'expect(x).toBeLessThan(0)', 'expect(x).toBeLessThan(-1)', 'expect(x).toBeGreaterThan(1)',
    'expect(x).toBeGreaterThan(0)', 'expect(y).toBeLessThan(1)', 'expect(x).toBeLessThan(01)',
    'expect(x).toBeLessThan(9007199254740992)', 'expect(x).toBeLessThan(1.0)', 'expect(x).toBe(1)'
  ]) expect(classify(['expect(x).toBe(0)'], [change]), change).toEqual([]);
  expect(classify(['expect(x).toBe(0)', 'expect(x).toBe(1)'], ['expect(x).toBeLessThan(2)'])).toEqual([]);
  expect(classify(['expect(x).toBe(0)'], ['condition changed'])).toEqual(['possible_removal']);
  for (const unsupported of ['expect(x).not.toBe(0)', 'expect(x).resolves.toBe(0)', 'expect(x).rejects.toBe(0)', 'expect(x).not()', 'expect(x).resolves ()', 'expect(x).rejects(0)',
    'expect(x()).toBe(0)', 'expect(x).toBe(f())', '// expect(x).toBe(0)', 'expect(x).toBe(', '0);']) {
    expect(classify([unsupported], []), unsupported).toEqual([]);
  }
  expect(testEditCues([lines('before', 'expect(x).toBe(0)', 'expect(x).toBe(0)'), lines('after', ' expect(x).toBe(0) ')])
    .flat().map(cue => cue.signal)).toEqual(['possible_removal']);
});

it('recognizes the v1 bypass forms, cancels moves and excludes near misses', () => {
  for (const cue of ['it.skip("test", () => {', ' test . skip ( name, f)', 'describe.skip(x, f)', 'xit(x, f)', 'xtest(x, f)',
    'return', 'return;', 'pause()', 'await pause();', 'await server.pause()', 'a . child . pause( );']) {
    expect(testEditCues([lines('after', cue)])[0]?.[0]?.signal, cue).toBe('possible_bypass');
    expect(testEditCues([lines('before', cue), lines('after', '  ' + cue)]).flat(), cue).toEqual([]);
  }
  for (const noCue of ['sleep()', 'pause(1)', 'await server.pause(1);', 'return true', 'test["skip"](x)',
    'before(() => pause())', '// it.skip(x)', 'test.only(x)', 'xdescribe(x)']) {
    expect(testEditCues([lines('after', noCue)]).flat(), noCue).toEqual([]);
  }
});

it('reads the exact objects, handles literal names and renames, and keeps both sides', () => fixture(async f => {
  await f.write('tests/[literal].ts', 'expect(pending).toBe(0);\nsetup();\n');
  await f.write('queue_test.go', 'before\n');
  await f.write('tests/removed.js', 'expect(count).toBe(0)\n');
  await f.write('src/t.txt', 'not a recognized path\n');
  const parentSha = await f.commit();
  await f.write('tests/[literal].ts', 'expect(pending).toBeLessThan(1);\nsetup();\nawait server.pause();\n');
  await f.write('queue_test.go', 'pause()\n');
  await rename(join(f.repo, 'tests/removed.js'), join(f.repo, 'tests/added.js'));
  const sha = await f.commit();
  await f.write('tests/[literal].ts', 'not the journaled candidate\n');
  const live = await f.commit();
  await f.write('tests/[literal].ts', 'uncommitted\n');
  const record = await f.read([{ round: 1, parentSha, sha }, { round: 1, parentSha, sha }]);
  expect(record).toMatchObject({ coverage: 'complete', ranges: [{ round: 1, parentSha, sha, paths: [
    { path: 'queue_test.go', signalSupport: 'excerpts_only', signals: [],
      excerpts: [{ side: 'before', line: 1, text: 'before' }, { side: 'after', line: 1, text: 'pause()' }] },
    { path: 'tests/[literal].ts', change: 'modified', signals: ['possible_loosening', 'possible_bypass'],
      excerpts: [{ side: 'before', line: 1, text: 'expect(pending).toBe(0);' },
        { side: 'after', line: 1, text: 'expect(pending).toBeLessThan(1);' },
        { side: 'after', line: 3, text: 'await server.pause();' }] },
    { path: 'tests/added.js', change: 'added', signals: [] },
    { path: 'tests/removed.js', change: 'deleted', signals: ['possible_removal'] }
  ] }] });
  expect(await f.git('rev-parse', 'HEAD')).toBe(live);
  expect(await f.git('status', '--porcelain')).toContain('tests/[literal].ts');
  expect(await f.read([{ round: 1, parentSha, sha: live }])).toMatchObject({ coverage: 'unavailable', reasons: ['range_unavailable'] });
}));

it('distinguishes an empty scan, unsupported entries, redaction and missing objects', () => fixture(async f => {
  await f.write('README', 'base');
  await f.write('tests/link.test.js', 'regular file');
  const base = await f.commit();
  await f.write('README', 'not a test');
  const parentSha = await f.commit();
  await f.write('tests/sk-abcdefgh123456.test.ts', 'token = secret-value\n\u0001await server.pause()\n');
  await f.write('tests/invalid.ts', Buffer.from([0xc3, 0x28]));
  await f.write('tests/image.test.js', Buffer.from([0x32, 0, 0x34]));
  await rm(join(f.repo, 'tests/link.test.js'));
  await symlink('../README', join(f.repo, 'tests/link.test.js'));
  await f.git('add', '-A');
  await f.git('update-index', '--add', '--cacheinfo', '160000', base, 'tests/submodule');
  await f.git('commit', '-m', 'special entries');
  const sha = await f.git('rev-parse', 'HEAD');
  const missing = '1'.repeat(40);
  const record = await f.read([{ round: 3, parentSha: sha, sha: missing }, { round: 1, parentSha: base, sha: parentSha },
    { round: 2, parentSha, sha }]);
  expect(record).toMatchObject({ coverage: 'partial', reasons: ['unsupported_content', 'redacted', 'range_unavailable'], ranges: [
    { coverage: 'complete', paths: [] },
    { coverage: 'partial', paths: [
      { path: 'tests/image.test.js', excerpts: [] }, { path: 'tests/invalid.ts', excerpts: [] },
      { path: 'tests/link.test.js', change: 'type_changed', excerpts: [] },
      { path: 'tests/[redacted].test.ts', signals: [],
        excerpts: [{ text: 'token=[redacted]' }, { text: ' await server.pause()' }] },
      { path: 'tests/submodule', excerpts: [] }
    ] },
    { coverage: 'unavailable', paths: [] }
  ] });
  expect(JSON.stringify(record)).not.toMatch(/secret-value|sk-abcdefgh/u);
}));

it('excludes unrelated target-side edits and refuses signals from a retained merge range', () => fixture(async f => {
  await f.write('tests/shared.ts', 'expect(count).toBe(0)\n');
  const base = await f.commit();
  await f.git('switch', '-c', 'target');
  await f.write('tests/shared.ts', 'expect(count).toBe(1)\n');
  await f.write('tests/target.ts', 'it.skip(x, f)\n');
  const targetSha = await f.commit();
  await f.git('switch', 'repair');
  await f.write('tests/shared.ts', 'expect(count).toBe(2)\n');
  const parentSha = await f.commit();
  expect(parentSha).not.toBe(base);
  await expect(f.git('merge', '--no-commit', 'target')).rejects.toThrow();
  await f.write('tests/shared.ts', 'expect(count).toBeLessThan(3)\nawait server.pause()\n');
  const sha = await f.commit();
  const range = { round: 1, parentSha, sha };
  expect(await f.read([{ ...range, merge: { targetSha, paths: ['tests/shared.ts'] } }])).toMatchObject({
    coverage: 'partial', reasons: ['merge_attribution_uncertain'], ranges: [{ paths: [{ path: 'tests/shared.ts',
      signals: [], excerpts: [{ side: 'before' }, { side: 'after' }, { side: 'after' }] }] }]
  });
  expect(await f.read([{ ...range, merge: { targetSha, paths: ['production.txt'] } }]))
    .toMatchObject({ coverage: 'complete', ranges: [{ paths: [] }] });
  for (const invalid of [range, { ...range, merge: { targetSha: base, paths: ['tests/shared.ts'] } }, { ...range, merge: {} }]) {
    expect(await f.read([invalid])).toMatchObject({ coverage: 'unavailable' });
  }
}));

it('bounds paths and changed lines and retains full cue lines before ordinary excerpts', () => fixture(async f => {
  await f.write('README', 'base');
  const parentSha = await f.commit();
  // Lots of text comes before the cue's separate hunk.
  await f.write('00.test.ts', 'anchor\nanchor\n');
  const baseline = await f.commit();
  await f.write('00.test.ts', 'setup()\n'.repeat(128) + 'anchor\nanchor\npause()\n' + '🙂'.repeat(150) + '\n');
  for (let i = 0; i < 50; i++) await f.write('tests/' + String(i).padStart(2, '0') + '.txt', '');
  const sha = await f.commit();
  expect(parentSha).not.toBe(baseline);
  const record = await f.read([{ round: 1, parentSha: baseline, sha }]);
  expect(record.coverage).toBe('partial');
  expect(record.reasons).toContain('path_limit');
  expect(record.reasons).toContain('excerpt_limit');
  const range = record.ranges[0]!;
  expect(range.paths).toHaveLength(limits.paths);
  expect(range.paths[0]?.signals).toEqual(['possible_bypass']);
  expect(range.paths[0]?.excerpts).toHaveLength(limits.excerpts);
  const clipped = range.paths[0]?.excerpts.find(excerpt => excerpt.text.endsWith('[truncated]'));
  expect(clipped?.text).toMatch(/^🙂+ \[truncated\]$/u);
  expect(Buffer.byteLength(clipped!.text)).toBeLessThanOrEqual(limits.excerptBytes);
}));

it('does not label a cue unless all of its supporting lines survive in full', () => fixture(async f => {
  await f.write('truncated.test.ts', 'expect(x).toBe(' + 'a'.repeat(600) + ')\n');
  const parentSha = await f.commit();
  await f.write('truncated.test.ts', 'it.skip(' + 'b'.repeat(600) + ')\n');
  const sha = await f.commit();
  const record = await f.read([{ round: 1, parentSha, sha }]);
  expect(record).toMatchObject({ coverage: 'partial', reasons: ['excerpt_limit'], ranges: [{ paths: [
    { signals: [], excerpts: [{ side: 'before', text: expect.stringContaining('[truncated]') },
      { side: 'after', text: expect.stringContaining('[truncated]') }] }
  ] }] });
}));

it('preserves a completed range across the cumulative output cap and caps serialized evidence', () => fixture(async f => {
  await f.write('README', 'base');
  const base = await f.commit();
  await f.write('sizes.test.ts', Array.from({ length: limits.excerpts }, (_, i) => 'x'.repeat(490) + i).join('\n'));
  const parentSha = await f.commit();
  await f.write('large.test.ts', 'x'.repeat(limits.gitBytes + 1));
  const sha = await f.commit();
  const record = await f.read([{ round: 1, parentSha: base, sha: parentSha }, { round: 2, parentSha, sha }]);
  expect(record).toMatchObject({ coverage: 'partial', reasons: ['excerpt_limit', 'output_limit'], ranges: [
    { coverage: 'partial', reasons: ['excerpt_limit'] }, { coverage: 'partial', reasons: ['output_limit'] }
  ] });
  const retained = record.ranges[0]?.paths[0]?.excerpts ?? [];
  expect(retained.length).toBeGreaterThan(80);
  expect(retained.length).toBeLessThan(limits.excerpts);
  expect(retained.every(line => !line.text.includes('[truncated]'))).toBe(true);
}));

it('keeps a finished range if a later read times out; a denied binding cannot look empty', async () => {
  const first = { round: 1, parentSha: 'a'.repeat(40), sha: 'b'.repeat(40) };
  const next = { round: 2, parentSha: first.sha, sha: 'c'.repeat(40) };
  const controller = new AbortController();
  const capture = captureTestEditEvidence([first, next], controller.signal, async () => async args => {
    if (args[0] === 'rev-parse' && args[3] === next.sha + '^{commit}') {
      controller.abort();
      return new Promise<Buffer>(() => undefined);
    }
    if (args[0] === 'rev-parse') return Buffer.from(args[3]!.replace('^{commit}', '') + '\n');
    if (args[0] === 'cat-file') return Buffer.from('parent ' + first.parentSha + '\n\nmessage');
    return Buffer.alloc(0);
  });
  await expect(capture).resolves.toMatchObject({ coverage: 'partial', ranges: [
    { coverage: 'complete' }, { coverage: 'unavailable', reasons: ['capture_timeout'] }
  ] });
  await expect(captureTestEditEvidence([first], new AbortController().signal, async () => {
    throw new Error('private git configuration');
  })).resolves.toMatchObject({ coverage: 'unavailable', reasons: ['range_unavailable'] });
});
