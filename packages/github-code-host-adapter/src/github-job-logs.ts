import {
  CI_JOB_EXCERPT_BYTES, CI_LANE_EXCERPT_BYTES, unavailableCiJob,
  type CiJobDiagnostic, type CiJobDiagnosticReason, type RequiredCheckEvidence
} from '@autocatalyst/core';
import { GhExecError, MAX_STDOUT_BYTES, type GhExecResult } from '@autocatalyst/github-issue-tracker-adapter';
import { positiveId, type ActionsCheckLookup } from './github-required-checks.js';
import { selectGitHubJobExcerpt } from './github-job-excerpt.js';

type Stage = 'workflow_metadata' | 'attempt_listing' | 'job_download';
export interface GitHubJobLogMeasurement {
  readonly stage: Stage;
  readonly elapsedMs: number;
  readonly callCount: 1;
  readonly responseBytes: number;
  readonly outcome: 'read' | CiJobDiagnosticReason;
}

interface CollectInput {
  readonly repo: string;
  readonly head: string;
  readonly token: string;
  readonly checks: readonly RequiredCheckEvidence[];
  readonly lookups: ReadonlyMap<string, ActionsCheckLookup>;
  readonly deadlineMs: number;
  readonly verifiedAttempt?: { readonly runId: string; readonly attempt: number };
  readonly read: (args: readonly string[], remainingMs: number, jobLog: boolean) => Promise<GhExecResult>;
  readonly measure?: (result: GitHubJobLogMeasurement) => void;
}

const maxAttempts = 5;
const jobsPerPage = 100;
const maxJobPages = 2;

class LogUnavailable extends Error {
  constructor(readonly reason: CiJobDiagnosticReason) { super(reason); }
}

function unavailable(error: unknown, fallback: CiJobDiagnosticReason): CiJobDiagnosticReason {
  if (error instanceof LogUnavailable) return error.reason;
  if (error instanceof GhExecError) {
    if (error.code === 'gh_timeout') return 'collection_timeout';
    if (error.code === 'gh_auth_failed' || error.code === 'gh_access_denied') return 'access_denied';
    if (error.code === 'gh_output_too_large') return 'input_too_large';
  }
  return fallback;
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new LogUnavailable('no_verified_match');
  return value as Record<string, unknown>;
}

function memoize<K, V>(cache: Map<K, Promise<V>>, key: K, read: () => Promise<V>): Promise<V> {
  const prior = cache.get(key);
  if (prior) return prior;
  const pending = read();
  cache.set(key, pending);
  return pending;
}

export async function collectGitHubJobLogs(input: CollectInput): Promise<CiJobDiagnostic[]> {
  const base = `/repos/${input.repo}/actions`;
  const runs = new Map<string, Promise<number>>();
  const attempts = new Map<string, Promise<Record<string, unknown>[]>>();
  const checkRunPrefix = `https://api.github.com/repos/${input.repo.toLowerCase()}/check-runs/`;
  let textBudget = CI_LANE_EXCERPT_BYTES;

  const checkDeadline = () => {
    const remaining = input.deadlineMs - Date.now();
    if (remaining <= 0) throw new LogUnavailable('collection_timeout');
    return remaining;
  };

  async function read(stage: Stage, endpoint: string): Promise<string> {
    const remaining = checkDeadline();
    const started = Date.now();
    const jobLog = stage === 'job_download';
    let responseBytes = 0;
    let outcome: GitHubJobLogMeasurement['outcome'] = 'read';
    try {
      const result = await input.read(['api', endpoint, '--hostname', 'github.com',
        ...(jobLog ? ['--allow-escape-sequences'] : [])], remaining, jobLog);
      responseBytes = Buffer.byteLength(result.stdout, 'utf8');
      if (result.truncated || responseBytes > MAX_STDOUT_BYTES) throw new LogUnavailable('input_too_large');
      checkDeadline();
      return result.stdout;
    } catch (error) {
      outcome = unavailable(error, jobLog ? 'download_unavailable' : 'no_verified_match');
      throw new LogUnavailable(outcome);
    } finally {
      input.measure?.({ stage, elapsedMs: Math.max(0, Date.now() - started), callCount: 1, responseBytes, outcome });
    }
  }

  function currentAttempt(runId: string): Promise<number> {
    return memoize(runs, runId, async () => {
      const run = object(JSON.parse(await read('workflow_metadata', `${base}/runs/${runId}`)));
      const attempt = positiveId(run['run_attempt']);
      const repo = object(run['repository'])['full_name'];
      if (!attempt || positiveId(run['id']) !== runId || run['head_sha'] !== input.head ||
          typeof repo !== 'string' || repo.toLowerCase() !== input.repo.toLowerCase()) throw new LogUnavailable('no_verified_match');
      return Number(attempt);
    });
  }

  function listJobs(runId: string, attempt: number): Promise<Record<string, unknown>[]> {
    return memoize(attempts, `${runId}:${attempt}`, async () => {
      const jobs = new Map<string, Record<string, unknown>>();
      let expected: number | undefined;
      for (let page = 1; page <= maxJobPages; page++) {
        const listing = object(JSON.parse(await read('attempt_listing',
          `${base}/runs/${runId}/attempts/${attempt}/jobs?per_page=${jobsPerPage}&page=${page}`)));
        const total = listing['total_count'];
        const rows = listing['jobs'];
        if (typeof total !== 'number' || !Number.isSafeInteger(total) || total < 0 || total > jobsPerPage * maxJobPages ||
            (expected !== undefined && total !== expected) || !Array.isArray(rows) ||
            rows.length !== Math.min(jobsPerPage, total - jobs.size)) throw new LogUnavailable('no_verified_match');
        expected = total;
        for (const row of rows) {
          const job = object(row);
          const id = positiveId(job['id']);
          if (!id || jobs.has(id)) throw new LogUnavailable('no_verified_match');
          jobs.set(id, job);
        }
        if (jobs.size === total) return [...jobs.values()];
      }
      throw new LogUnavailable('no_verified_match');
    });
  }

  async function collect(check: RequiredCheckEvidence): Promise<CiJobDiagnostic> {
    const lookup = input.lookups.get(check.id);
    if (!lookup || check.kind !== 'check_run') return unavailableCiJob(check.id, 'unsupported_source');
    if (textBudget <= Buffer.byteLength('[truncated]\n', 'utf8')) return unavailableCiJob(check.id, 'excerpt_budget_exhausted');
    let fallback: CiJobDiagnosticReason = 'no_verified_match';
    try {
      checkDeadline();
      if (input.verifiedAttempt && lookup.workflowRunId !== input.verifiedAttempt.runId) {
        return unavailableCiJob(check.id, 'no_verified_match');
      }
      // Rerun inspection has already verified repository/head/run facts. For
      // first-attempt evidence read only the bound listing, never a newer log.
      const latest = input.verifiedAttempt?.attempt ?? await currentAttempt(lookup.workflowRunId);
      const earliest = input.verifiedAttempt?.attempt ?? Math.max(1, latest - maxAttempts + 1);
      for (let attempt = latest; attempt >= earliest; attempt--) {
        const jobs = await listJobs(lookup.workflowRunId, attempt);
        const matches = jobs.filter(job => typeof job['check_run_url'] === 'string' &&
          job['check_run_url'].toLowerCase() === checkRunPrefix + lookup.checkRunId);
        if (matches.length === 0) continue;
        const job = matches[0]!;
        if (matches.length !== 1 || positiveId(job['run_id']) !== lookup.workflowRunId ||
            job['run_attempt'] !== attempt || job['head_sha'] !== input.head ||
            job['status'] !== 'completed' || job['conclusion'] !== check.conclusion) break;

        // The URL in the listing is identity evidence only. gh owns the log endpoint's redirect.
        const jobId = positiveId(job['id'])!;
        fallback = 'download_unavailable';
        const raw = await read('job_download', `${base}/jobs/${jobId}/logs`);
        const excerpt = selectGitHubJobExcerpt(raw, input.token, Math.min(textBudget, CI_JOB_EXCERPT_BYTES));
        checkDeadline();
        if (!excerpt) return unavailableCiJob(check.id, 'empty_log');
        textBudget -= Buffer.byteLength(excerpt.text, 'utf8');
        return { status: 'available', checkId: check.id, jobId, workflowRunId: lookup.workflowRunId, runAttempt: attempt, ...excerpt };
      }
    } catch (error) {
      return unavailableCiJob(check.id, unavailable(error, fallback));
    }
    return unavailableCiJob(check.id, 'no_verified_match');
  }

  const records: CiJobDiagnostic[] = [];
  for (const check of input.checks) records.push(await collect(check));
  return records;
}
