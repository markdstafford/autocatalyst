import type { CiRerunCorrespondence, CodeHostCiRerun, RequiredCheckEvidence } from '@autocatalyst/core';
import { GhExecError, type GhExecResult } from '@autocatalyst/github-issue-tracker-adapter';
import { actionsFailure, positiveId, type ActionsCheckLookup, type ActionsRollupCheck } from './github-required-checks.js';

type Row = Record<string, unknown>;
const object = (value: unknown): Row => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('actions_evidence_invalid');
  return value as Row;
};

export function githubCiRerun(input: {
  repo: string; head: string;
  selected: readonly ActionsRollupCheck[]; history: readonly ActionsRollupCheck[];
  read: (args: readonly string[], deadlineMs: number, write?: true) => Promise<GhExecResult>;
  stillOpen: (deadlineMs: number) => Promise<boolean>;
  collect: (checks: readonly RequiredCheckEvidence[], lookups: ReadonlyMap<string, ActionsCheckLookup>,
    deadlineMs: number, verifiedAttempt: { runId: string; attempt: number }) => ReturnType<NonNullable<import('@autocatalyst/core').CodeHostCiObservation['collectJobDiagnostics']>>;
}): CodeHostCiRerun {
  const base = `/repos/${input.repo}/actions/runs`;
  const prefix = `https://api.github.com/repos/${input.repo.toLowerCase()}/check-runs/`;
  const currentFailures = input.selected.filter(check => actionsFailure(check));
  let authorizedRun: string | undefined;
  const api = (path: string) => ['api', path, '--hostname', 'github.com'];
  const read = async (path: string, deadline: number) => {
    const result = await input.read(api(path), deadline);
    if (result.truncated) throw new Error('actions_evidence_incomplete');
    return object(JSON.parse(result.stdout));
  };
  const workflow = async (id: string, deadline: number) => {
    if (!/^[1-9]\d{0,15}$/u.test(id)) throw new Error('actions_run_invalid');
    const run = await read(`${base}/${id}`, deadline);
    const repo = object(run['repository'])['full_name'];
    const status = run['status'];
    const attempt = positiveId(run['run_attempt']);
    if (!attempt || positiveId(run['id']) !== id || run['head_sha'] !== input.head ||
        typeof repo !== 'string' || repo.toLowerCase() !== input.repo.toLowerCase() ||
        typeof status !== 'string' || !['completed', 'queued', 'in_progress', 'requested', 'waiting', 'pending'].includes(status)) {
      throw new Error('actions_run_unverified');
    }
    return { execution: { id, attempt: Number(attempt) }, completed: status === 'completed' };
  };
  const list = async (id: string, attempt: number, deadline: number) => {
    const jobs = new Map<string, Row>();
    const urls = new Set<string>();
    let count: number | undefined;
    for (let page = 1; page <= 2; page++) {
      const listing = await read(`${base}/${id}/attempts/${attempt}/jobs?per_page=100&page=${page}`, deadline);
      const total = listing['total_count'], rows = listing['jobs'];
      if (typeof total !== 'number' || !Number.isInteger(total) || total < 0 || total > 200 ||
          (count !== undefined && count !== total) || !Array.isArray(rows) || rows.length !== Math.min(100, total - jobs.size)) {
        throw new Error('actions_listing_incomplete');
      }
      count = total;
      for (const raw of rows) {
        const job = object(raw);
        const key = positiveId(job['id']);
        const url = job['check_run_url'];
        const jobAttempt = job['run_attempt'];
        // Failed-jobs reruns can carry results forward. Keep them in the
        // complete listing without treating them as executions of this attempt.
        if (!key || jobs.has(key) || positiveId(job['run_id']) !== id ||
            typeof jobAttempt !== 'number' || !Number.isSafeInteger(jobAttempt) || jobAttempt < 1 || jobAttempt > attempt ||
            job['head_sha'] !== input.head || typeof job['name'] !== 'string' ||
            typeof url !== 'string' || !url.toLowerCase().startsWith(prefix) ||
            !/^[1-9]\d{0,15}$/u.test(url.slice(prefix.length)) || urls.has(url.toLowerCase())) {
          throw new Error('actions_job_unverified');
        }
        jobs.set(key, job);
        urls.add(url.toLowerCase());
      }
      if (jobs.size === total) return [...jobs.values()];
    }
    throw new Error('actions_listing_incomplete');
  };
  const match = (jobs: readonly Row[], check: ActionsRollupCheck, attempt: number) => jobs.find(job =>
    job['run_attempt'] === attempt && check.lookup && String(job['check_run_url']).toLowerCase() === prefix + check.lookup.checkRunId);
  return {
    async inspect({ deadlineMs, execution, firstFailures }) {
      authorizedRun = undefined;
      const unsupported = (reason: 'ineligible_check' | 'multiple_workflows' | 'execution_unverified' | 'already_rerun') =>
        ({ status: 'unsupported', reason } as const);
      try {
        if (!execution && currentFailures.some(check => !['FAILURE', 'TIMED_OUT'].includes(check.value) || check.kind !== 'check_run')) {
          return unsupported('ineligible_check');
        }
        if (!execution && currentFailures.some(check => !check.lookup)) return unsupported('execution_unverified');
        const recorded = new Set(firstFailures.map(check => check.id));
        const failedRuns = new Set(currentFailures.flatMap(check => check.lookup ? [check.lookup.workflowRunId] : []));
        if (!execution && failedRuns.size > 1) return unsupported('multiple_workflows');
        const trackedRuns = input.history.filter(check => recorded.has(check.id) && check.lookup)
          .map(check => check.lookup!.workflowRunId);
        const selectedRuns = new Set([...failedRuns, ...trackedRuns,
          ...input.selected.flatMap(check => check.lookup ? [check.lookup.workflowRunId] : [])]);
        if (!execution && (selectedRuns.size === 0 || selectedRuns.size > 20)) return unsupported('execution_unverified');
        const candidates = execution ? [await workflow(execution.id, deadlineMs)] : [];
        if (!execution) for (const id of selectedRuns) candidates.push(await workflow(id, deadlineMs));
        const advanced = candidates.filter(candidate => candidate.execution.attempt > 1);
        if (!execution && advanced.length > 1) return unsupported('already_rerun');
        const latest = execution ? candidates[0] : advanced[0] ??
          candidates.find(candidate => failedRuns.has(candidate.execution.id) || trackedRuns.includes(candidate.execution.id));
        if (!latest) return unsupported('execution_unverified');
        const id = latest.execution.id;
        const attempt = latest.execution.attempt;
        const baseline = execution?.attempt ?? 1;
        if (attempt < baseline) return { status: 'unavailable' };
        const originals = await list(id, baseline, deadlineMs);
        const successors = attempt > baseline ? await list(id, attempt, deadlineMs) : [];
        const earlier = new Map<number, Awaited<ReturnType<typeof list>>>();
        const successorLists = async () => {
          for (let n = attempt - 1; n >= Math.max(baseline + 1, attempt - 4); n--) {
            if (!earlier.has(n)) earlier.set(n, await list(id, n, deadlineMs));
          }
          return [...earlier.entries()];
        };
        const checks: CiRerunCorrespondence[] = [];
        const lookups = new Map<string, ActionsCheckLookup>();
        const matched = new Set<string>();
        const prior = new Map(firstFailures.map(check => [check.id, check]));
        const history = new Map(input.history.map(check => [check.id, check]));
        for (const ref of execution?.references ?? []) {
          const original = prior.get(ref.checkId);
          if (history.has(ref.checkId) || original?.kind !== 'check_run') continue;
          const parsed: unknown = JSON.parse(ref.value);
          if (!Array.isArray(parsed) || typeof parsed[0] !== 'string' || typeof parsed[1] !== 'string' ||
              !/^[1-9]\d{0,15}$/u.test(parsed[1])) continue;
          history.set(ref.checkId, { id: ref.checkId, key: parsed[0], name: original.name, time: 0,
            required: false, kind: 'check_run', value: original.conclusion.toUpperCase(),
            lookup: { workflowRunId: id, checkRunId: parsed[1] } });
        }
        const verified = [...history.values()].filter(check => {
          const job = check.lookup?.workflowRunId === id && match(originals, check, baseline);
          return job && ['FAILURE', 'TIMED_OUT'].includes(check.value) &&
            job['status'] === 'completed' && job['conclusion'] === check.value.toLowerCase();
        }).sort((a, b) => a.id.localeCompare(b.id));
        if (attempt === baseline && !currentFailures.every(check => verified.includes(check))) return unsupported('execution_unverified');
        for (const check of verified) {
          if (matched.has(check.key)) return unsupported('execution_unverified');
          matched.add(check.key);
          const original = actionsFailure(check)!;
          const next = input.selected.find(item => item.key === check.key);
          const oldJob = match(originals, check, baseline)!;
          const uniqueName = (jobs: readonly Row[]) => jobs.filter(job => job['name'] === oldJob['name']);
          const originalUnique = uniqueName(originals).length === 1;
          if (!execution && attempt === baseline && !originalUnique) return unsupported('execution_unverified');
          const isReplacement = next && next.id !== check.id;
          let nextJob = isReplacement ? match(successors, next, attempt) : undefined;
          let matchedList = successors;
          if (originalUnique && isReplacement && !nextJob && attempt > baseline + 1) {
            // Another manual attempt may carry forward this exact result.
            // An earlier result must be terminal; it cannot prove work is pending now.
            for (const [n, listing] of await successorLists()) {
              const job = match(listing, next, n);
              if (job?.['status'] === 'completed') { nextJob = job; matchedList = listing; break; }
            }
          }
          // Exact check-run membership on both attempts plus the rollup's
          // app/workflow/group scope: display names alone never join evidence.
          const missing = originalUnique && attempt > baseline && !latest.completed && !next &&
            attempt - baseline <= 5 && uniqueName(successors).length === 0 &&
            (await successorLists()).every(([, listing]) => uniqueName(listing).length === 0);
          const successor = originalUnique && next && nextJob && nextJob['name'] === oldJob['name'] && uniqueName(matchedList).length === 1
            ? next.value === 'PENDING' && nextJob['status'] !== 'completed' ? 'pending'
              : nextJob['status'] !== 'completed' || nextJob['conclusion'] !== next.value.toLowerCase() ? 'other'
              : next.value === 'SUCCESS' ? 'success' : actionsFailure(next) ? 'failure' : 'other'
            : missing ? 'not_reported' : next?.id === check.id ? 'unrefreshed' : 'other';
          checks.push({ original, successor, ...(nextJob && next ? { successorId: next.id } : {}) });
          lookups.set(original.id, check.lookup!);
        }
        if (!checks.length || attempt > baseline && firstFailures.length > 0 &&
            (execution ? !firstFailures.every(check => lookups.has(check.id))
              : !firstFailures.some(check => lookups.has(check.id)))) return unsupported(attempt > baseline ? 'already_rerun' : 'execution_unverified');
        const confirmed = await workflow(id, deadlineMs);
        if (confirmed.execution.attempt !== attempt || confirmed.completed !== latest.completed) return { status: 'unavailable' };
        if (!execution && attempt === 1 && latest.completed && currentFailures.length) authorizedRun = id;
        return { status: 'verified', ...latest, baseline, checks, execution: { ...latest.execution,
          references: verified.map(check => ({ checkId: check.id, value: JSON.stringify([check.key, check.lookup!.checkRunId]) })) },
          collectOriginalDiagnostics: cutoff => input.collect(checks.slice(0, 20).map(item => item.original), lookups, cutoff, { runId: id, attempt: baseline }) };
      } catch {
        return { status: 'unavailable' };
      }
    },
    async request({ deadlineMs, execution, stillAuthorized }) {
      if (authorizedRun !== execution.id || execution.attempt !== 1) return { status: 'stale' };
      authorizedRun = undefined;
      try {
        if (!await input.stillOpen(deadlineMs)) return { status: 'stale' };
        const latest = await workflow(execution.id, deadlineMs);
        if (latest.execution.attempt > execution.attempt) return { status: 'stale', advanced: latest.execution };
        if (!latest.completed || latest.execution.attempt !== execution.attempt || !await stillAuthorized() ||
            Date.now() >= deadlineMs) return { status: 'stale' };
      } catch {
        return { status: 'stale' };
      }
      try {
        const result = await input.read([...api(`${base}/${execution.id}/rerun-failed-jobs`), '--method', 'POST', '--include'], deadlineMs, true);
        return { status: !result.truncated && /^HTTP\/[^ ]+ 201\b/u.test(result.stdout) ? 'accepted' : 'delivery_unknown' };
      } catch (error) {
        const code = error instanceof GhExecError ? error.code : undefined;
        const reason = code === 'gh_rate_limited' ? 'rate_limited'
          : code === 'gh_access_denied' || code === 'gh_auth_failed' ? 'access_denied'
          : code === 'gh_resource_not_found' ? 'resource_unavailable'
          : code === 'gh_request_refused' ? 'request_refused' : undefined;
        return reason ? { status: 'refused', reason } : { status: 'delivery_unknown' };
      }
    }
  };
}
