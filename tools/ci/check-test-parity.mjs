import { execFileSync } from 'node:child_process';
import { compareTestPlan } from './test-plan.mjs';

try {
  // 'show projects --with-target' queries the resolved project graph (including inferred targets).
  const projects = JSON.parse(execFileSync('pnpm', ['exec', 'nx', 'show', 'projects', '--with-target', 'test', '--json'], {
    encoding: 'utf8',
    env: { ...process.env, NX_DAEMON: 'false' },
    stdio: ['ignore', 'pipe', 'inherit']
  }));
  const { counts, missing, unknown, duplicates } = compareTestPlan(projects);
  const total = counts.reduce((sum, [, count]) => sum + count, 0);
  console.log(`Nx test targets: ${counts.map(([job, count]) => `${job}=${count}`).join(' + ')} = ${total} assigned; ${projects.length} resolved`);
  if (missing.length) console.error('Missing:', JSON.stringify(missing.map(project => `${project}:test`)));
  if (unknown.length) console.error('Unknown:', JSON.stringify(unknown.map(project => `${project}:test`)));
  for (const [project, owners] of duplicates) {
    console.error(`Duplicated: ${project}:test (${owners.join(', ')})`);
  }
  if (missing.length || unknown.length || duplicates.length) process.exitCode = 1;
} catch (error) {
  console.error('Could not check CI test target parity:', error.message);
  process.exitCode = 1;
}
