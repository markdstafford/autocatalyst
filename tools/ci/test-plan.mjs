import { readFileSync } from 'node:fs';

export const assignments = JSON.parse(readFileSync(new URL('./test-assignments.json', import.meta.url), 'utf8'));

const jobs = ['control-plane-tests', 'web-tests', 'package-checks'];

function validProjects(projects) {
  return Array.isArray(projects) && projects.every(name =>
    typeof name === 'string' && /^[a-z0-9][a-z0-9-]*$/.test(name));
}

export function testCommand(job) {
  const projects = Object.hasOwn(assignments, job) ? assignments[job] : null;
  if (!validProjects(projects) || !projects.length) {
    throw new Error('Expected a known CI job with nonempty exact Nx project selectors');
  }
  // Keep the declared Nx dependencies. The prefixed formatter inserts line breaks
  // at chunk boundaries, which can split an assertion or even a single marker.
  return {
    targets: projects.map(project => `${project}:test`),
    args: ['exec', 'nx', 'run-many', '--target=test', `--projects=${projects.join(',')}`, '--outputStyle=stream-without-prefixes']
  };
}

export function compareTestPlan(resolvedProjects, plan = assignments) {
  if (!Array.isArray(resolvedProjects) || resolvedProjects.some(project => typeof project !== 'string') ||
      new Set(resolvedProjects).size !== resolvedProjects.length) {
    throw new Error('Expected a list of unique Nx projects with test targets');
  }
  if (Object.keys(plan).length !== jobs.length ||
      jobs.some(job => !Object.hasOwn(plan, job) || !validProjects(plan[job]) || !plan[job].length)) {
    throw new Error('Expected nonempty exact Nx project selectors for the three CI work jobs');
  }
  const assigned = new Map();
  const resolved = new Set(resolvedProjects);
  const counts = jobs.map(job => {
    for (const project of plan[job]) {
      if (!assigned.has(project)) assigned.set(project, []);
      assigned.get(project).push(job);
    }
    return [job, plan[job].length];
  });
  return {
    counts,
    missing: resolvedProjects.filter(project => !assigned.has(project)).sort(),
    unknown: [...assigned.keys()].filter(project => !resolved.has(project)).sort(),
    duplicates: [...assigned].filter(([, owners]) => owners.length > 1)
  };
}
