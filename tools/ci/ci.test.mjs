import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { createRequire } from 'node:module';
import { test } from 'node:test';
import { EXCERPT_LIMIT, testExcerpt } from './test-excerpt.mjs';
import { assignments, compareTestPlan, testCommand } from './test-plan.mjs';

// Use the YAML parser already installed by the pinned Nx release; no new dependency.
const { parse } = createRequire(import.meta.resolve('nx/package.json'))('yaml');
const workflow = parse(readFileSync(new URL('../../.github/workflows/ci.yml', import.meta.url), 'utf8'));
const checkoutSha = spawnSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim();

function temp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'ci-tool-test-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function assertStatusFunctionLocations(value, path = []) {
  if (value && typeof value === 'object') {
    for (const [key, child] of Object.entries(value)) {
      assertStatusFunctionLocations(child, [...path, key]);
    }
  } else if (typeof value === 'string' && /\$\{\{[^}]*\b(?:always|cancelled|failure|success)\s*\(/i.test(value)) {
    assert.match(path.join('.'), /^jobs\.[^.]+\.(?:steps\.\d+\.)?if$/,
      `Status functions are not allowed at ${path.join('.')}`);
  }
}

test('exact selectors partition the resolved test projects', () => {
  const projects = Object.values(assignments).flat();
  const result = compareTestPlan(projects);
  assert.deepEqual(result, {
    counts: [['control-plane-tests', 1], ['web-tests', 1], ['package-checks', 12]],
    missing: [], unknown: [], duplicates: []
  });
  assert.deepEqual(testCommand('web-tests').targets, ['web:test']);
  assert.throws(() => testCommand('toString'), /nonempty exact/);
});

test('parity reports omissions, extras, and duplicates across and within jobs', () => {
  const projects = Object.values(assignments).flat().concat('unassigned');
  const result = compareTestPlan(projects, { ...assignments, 'web-tests': ['control-plane', 'unknown', 'unknown'] });
  assert.deepEqual(result.missing, ['unassigned', 'web']);
  assert.deepEqual(result.unknown, ['unknown']);
  assert.deepEqual(result.duplicates, [
    ['control-plane', ['control-plane-tests', 'web-tests']],
    ['unknown', ['web-tests', 'web-tests']]
  ]);
  assert.throws(() => compareTestPlan({}), /Nx projects/);
});

function simulateCapture(t, source, job = 'web-tests') {
  const dir = temp(t);
  const fixture = join(dir, 'producer.mjs');
  writeFileSync(fixture, source);
  writeFileSync(join(dir, 'pnpm'), '#!/bin/sh\nexec "$TEST_NODE" "$TEST_FIXTURE" "$@"\n', { mode: 0o700 });
  const env = {
    ...process.env,
    PATH: dir + delimiter + process.env.PATH,
    TEST_NODE: process.execPath,
    TEST_FIXTURE: fixture,
    RUNNER_TEMP: dir,
    GITHUB_REPOSITORY: 'example/neutral',
    GITHUB_EVENT_NAME: 'pull_request',
    GITHUB_JOB: job,
    CI_JOB_NAME: job === 'web-tests' ? 'Web tests' : 'Build, lint, and package tests',
    GITHUB_RUN_ID: '101',
    GITHUB_RUN_ATTEMPT: '2',
    CI_EVENT_HEAD_SHA: 'a'.repeat(40)
  };
  const result = spawnSync(process.execPath, ['tools/ci/run-tests.mjs'], { encoding: 'utf8', env });
  assert.ifError(result.error);
  return { ...result, directory: join(dir, 'ci-test-evidence'), env };
}

test('producer writes to regular files; nonzero exit, full transcript, safe excerpt, and identity survive', t => {
  const result = simulateCapture(t, `
    import { fstatSync, writeSync } from 'node:fs';
    if (!fstatSync(1).isFile() || !fstatSync(2).isFile()) process.exit(42);
    writeSync(1, Array.from({ length: 4096 }, (_, n) => 'line ' + n + '\\n').join('').repeat(3));
    writeSync(2, '\\x1b[31mAssertionError: final diagnostic 😀\\x1b[0m\\r\\x1b[0m::warning::inert ##[error]\\n');
    writeSync(1, 'unrelated trailing output 😀\\n'.repeat(2000));
    process.exit(19);
  `, 'package-checks');
  const transcript = readFileSync(join(result.directory, 'transcript.log'), 'utf8');
  const manifest = JSON.parse(readFileSync(join(result.directory, 'manifest.json')));
  const sequence = Array.from({ length: 4096 }, (_, n) => 'line ' + n + '\n').join('').repeat(3);
  assert.ok(transcript.startsWith('=== Nx stdout ===\n' + sequence));
  assert.match(transcript, /\x1b\[31mAssertionError: final diagnostic 😀/);
  assert.equal(result.status, 19);
  assert.match(result.stdout, /AssertionError: final diagnostic 😀/);
  assert.match(result.stdout, /unrelated trailing output/);
  assert.match(result.stdout, /shortened/);
  assert.doesNotMatch(result.stdout, /::|##\[|\x1b|\r|�/);
  assert.ok(Buffer.byteLength(result.stdout) <= EXCERPT_LIMIT);
  assert.deepEqual(manifest, {
    repository: 'example/neutral', event: 'pull_request', jobKey: 'package-checks',
    jobName: 'Build, lint, and package tests', runId: '101', runAttempt: '2',
    headSha: 'a'.repeat(40), checkoutSha, targets: testCommand('package-checks').targets,
    command: ['pnpm', ...testCommand('package-checks').args].join(' '), exitStatus: 19, signal: null
  });
});

test('success replays the job log without creating a failure manifest', t => {
  const result = simulateCapture(t, 'console.log("neutral passing test output")');
  assert.equal(result.status, 0);
  assert.match(result.stdout, /Nx tests passed[\s\S]*neutral passing test output/);
  assert.equal(statSync(join(result.directory, 'manifest.json'), { throwIfNoEntry: false }), undefined);
});

test('missing transcript emits an error and fails the workflow evidence guard', t => {
  const result = simulateCapture(t, 'process.exit(23)');
  assert.equal(result.status, 23);
  assert.match(result.stderr, /::error::CI test evidence is missing/);
  assert.equal(statSync(join(result.directory, 'manifest.json'), { throwIfNoEntry: false }), undefined);
  const guard = workflow.jobs['control-plane-tests'].steps.find(step => step.id === 'check-evidence');
  const check = spawnSync('bash', ['-c', guard.run], {
    encoding: 'utf8', env: result.env
  });
  assert.equal(check.status, 1);
  assert.match(check.stdout, /::error::Missing CI test evidence/);
});

test('reserves excerpt space for the final assertion even when it is far outside the tail', async t => {
  const path = join(temp(t), 'transcript.log');
  writeFileSync(path, 'AssertionError: old\ncontext before\nAssertionError: final 😀\ncontext after\n' +
    'neutral output 😀\n'.repeat(7000) + 'Error: less specific late error\n');
  const excerpt = await testExcerpt(path, { command: 'pnpm exec nx ...', targets: ['web:test'], status: 1 });
  assert.match(excerpt, /Final assertion\/error excerpt:[\s\S]*context before[\s\S]*AssertionError: final 😀[\s\S]*context after/);
  assert.match(excerpt, /Transcript tail:[\s\S]*less specific late error/);
  assert.ok(Buffer.byteLength(excerpt) <= EXCERPT_LIMIT);
});

test('failing excerpt falls back to the command and tail without a recognized error', async t => {
  const path = join(temp(t), 'transcript.log');
  writeFileSync(path, 'neutral output\n'.repeat(7000) + 'last plain line\n');
  const excerpt = await testExcerpt(path, { command: 'pnpm exec nx ...', targets: ['web:test'], status: 1 });
  assert.match(excerpt, /Command: .*pnpm exec nx/);
  assert.match(excerpt, /Transcript tail:[\s\S]*last plain line/);
  assert.doesNotMatch(excerpt, /Final assertion\/error/);
  assert.ok(Buffer.byteLength(excerpt) <= EXCERPT_LIMIT);
});

test('Actions status functions are only used in supported job and step conditions', () => {
  assertStatusFunctionLocations(workflow);
});

test('Validate is cancellable at the job and verdict step and rejects any non-success verdict', () => {
  const job = workflow.jobs.validate;
  assert.equal(job.name, 'Validate');
  assert.deepEqual(job.needs, ['control-plane-tests', 'web-tests', 'package-checks']);
  assert.equal(job.if, '${{ !cancelled() }}');
  assert.equal(job['continue-on-error'], undefined);
  assert.equal(job.steps.length, 2);
  const [report, reject] = job.steps;
  assert.equal(report.id, 'verdict');
  assert.equal(report.if, '${{ !cancelled() }}');
  assert.deepEqual(report.env, {
    CONTROL_PLANE_RESULT: '${{ needs.control-plane-tests.result }}',
    WEB_RESULT: '${{ needs.web-tests.result }}',
    PACKAGE_RESULT: '${{ needs.package-checks.result }}'
  });
  assert.equal(report['continue-on-error'], undefined);
  assert.equal(reject['continue-on-error'], undefined);
  assert.equal(reject.if, "${{ always() && steps.verdict.outcome != 'success' }}");
  const result = spawnSync('bash', ['-c', reject.run], { encoding: 'utf8' });
  assert.equal(result.status, 1);
  assert.match(result.stdout, /::error::Validation verdict did not succeed/);
});

test('the actual Validate report fails closed on non-success dependency results', () => {
  const script = workflow.jobs.validate.steps[0].run;
  const success = {
    CONTROL_PLANE_RESULT: 'success', WEB_RESULT: 'success', PACKAGE_RESULT: 'success'
  };
  const run = env => spawnSync('bash', ['-c', script], { encoding: 'utf8', env });
  const passing = run(success);
  assert.equal(passing.status, 0);
  assert.equal(passing.stdout, 'control-plane-tests: success\nweb-tests: success\npackage-checks: success\n');
  for (const name of Object.keys(success)) {
    for (const state of ['failure', 'skipped', 'cancelled', 'neutral', '', 'unexpected']) {
      const result = run({ ...success, [name]: state });
      assert.equal(result.status, 1, `${name}: ${state}`);
      assert.match(result.stdout, /::error::Validation requires/);
    }
    const missing = { ...success };
    delete missing[name];
    const result = run(missing);
    assert.equal(result.status, 1, `${name}: missing`);
    assert.match(result.stdout, /::error::Validation requires/);
  }
});
