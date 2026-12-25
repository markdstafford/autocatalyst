import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export type GhExecErrorCode =
  | 'gh_not_found'
  | 'gh_auth_failed'
  | 'gh_resource_not_found'
  | 'gh_provider_unavailable'
  | 'gh_timeout'
  | 'gh_access_denied'
  | 'gh_output_too_large'
  | 'gh_draft_not_supported'
  | 'gh_draft_rejected'
  | 'gh_rate_limited'
  | 'gh_request_refused'
  | 'gh_error';

export interface GhExecInput {
  readonly args: readonly string[];
  readonly token: string;
  readonly executablePath?: string;
  readonly timeoutMs?: number;
  /** Opt-in handling for bounded GitHub API errors; ordinary callers retain the default behavior. */
  readonly responseMode?: 'graphql_validation' | 'actions_job_log' | 'draft_create' | 'actions_rerun';
}

export interface GhExecResult {
  readonly stdout: string;
  readonly truncated: boolean;
}

export const MAX_STDOUT_BYTES = 1_048_576; // 1 MB

export class GhExecError extends Error {
  readonly code: GhExecErrorCode;
  readonly safeDetails?: Record<string, unknown>;

  constructor(code: GhExecErrorCode, message: string, safeDetails?: Record<string, unknown>) {
    super(message);
    this.name = 'GhExecError';
    this.code = code;
    if (safeDetails !== undefined) {
      this.safeDetails = safeDetails;
    }
  }
}

export async function executeGh(input: GhExecInput): Promise<GhExecResult> {
  const { args, token, executablePath = 'gh', timeoutMs = 30_000 } = input;

  try {
    // Minimal child environment — only runtime vars gh needs, not the full control-plane env.
    const childEnv: Record<string, string> = { GH_TOKEN: token };
    for (const key of ['PATH', 'HOME', 'USERPROFILE', 'SYSTEMROOT', 'TEMP', 'TMP']) {
      const val = process.env[key];
      if (val !== undefined) childEnv[key] = val;
    }

    const { stdout } = await execFileAsync(executablePath, [...args], {
      env: childEnv,
      timeout: timeoutMs,
      killSignal: 'SIGKILL',
      maxBuffer: MAX_STDOUT_BYTES + 1,
      shell: false
    });

    const truncated = Buffer.byteLength(stdout) > MAX_STDOUT_BYTES;
    return {
      stdout: truncated ? stdout.slice(0, MAX_STDOUT_BYTES) : stdout,
      truncated
    };
  } catch (error: unknown) {
    const nodeError = error as Omit<NodeJS.ErrnoException, 'code'> & {
      killed?: boolean;
      code?: string | number;
      stdout?: string;
      stderr?: string;
    };

    // Check for timeout
    if (nodeError.killed === true || nodeError.code === 'ETIMEDOUT') {
      throw new GhExecError('gh_timeout', 'gh command timed out.');
    }

    // Check for missing executable
    if (nodeError.code === 'ENOENT') {
      throw new GhExecError('gh_not_found', 'gh executable not found.');
    }

    if (input.responseMode === 'actions_job_log' && nodeError.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') {
      throw new GhExecError('gh_output_too_large', 'GitHub job log exceeded its output bound.');
    }
    if (input.responseMode === 'graphql_validation' && nodeError.code === 1 && nodeError.stdout &&
        Buffer.byteLength(nodeError.stdout) <= MAX_STDOUT_BYTES) {
      // gh prints GraphQL validation errors to stdout before exiting nonzero.
      // Return only errors (never partial data); the caller allowlists its specific optional fields.
      try {
        const response = JSON.parse(nodeError.stdout);
        if (Array.isArray(response?.errors) && response.errors.length > 0) {
          return { stdout: JSON.stringify({ errors: response.errors }), truncated: false };
        }
      } catch { /* Not a GraphQL error response. */ }
    }

    // For non-zero exits, check stderr for known patterns (but don't include raw stderr in error)
    const rawStderr = nodeError.stderr ?? '';
    if (input.responseMode === 'actions_rerun') {
      const status = /(?:^|\n)HTTP\/[^ \r\n]+ (\d{3})\b/u.exec(nodeError.stdout ?? '')?.[1]
        ?? /^gh: [^\r\n]* \(HTTP (\d{3})\)\s*$/mu.exec(rawStderr)?.[1];
      const rateLimited = /^(?:x-ratelimit-remaining: 0|retry-after: \d+)\s*$/imu.test(nodeError.stdout ?? '') ||
        /^gh: (?:API rate limit exceeded|You have exceeded a secondary rate limit)\b/imu.test(rawStderr);
      const permissionDenied = /^gh: (?:Resource not accessible by (?:integration|personal access token)|Bad credentials|Requires authentication) \(HTTP (?:401|403)\)\s*$/imu.test(rawStderr);
      const code = status === '429' || (status === '403' && rateLimited) ? 'gh_rate_limited'
        : status === '401' || (status === '403' && permissionDenied) ? 'gh_access_denied'
        : status === '404' ? 'gh_resource_not_found' : /^4\d\d$/u.test(status ?? '') && status !== '408' ? 'gh_request_refused'
        : 'gh_provider_unavailable';
      throw new GhExecError(code, 'GitHub rerun request did not return acceptance.');
    }

    if (input.responseMode === 'actions_job_log' && /\bHTTP (?:401|403)\b/u.test(rawStderr)) {
      throw new GhExecError('gh_access_denied', 'GitHub job log access denied.');
    }

    if (input.responseMode === 'draft_create' && nodeError.code === 1) {
      // Only affirmative GitHub createPullRequest refusals prove no create. A
      // transport error, duplicate, timeout or unrecognized message does not.
      if (/^pull request create failed: GraphQL: (?:Draft pull requests are not supported (?:in|for|on) this repository|Draft pull requests are not supported in this repository's plan)\.? \(createPullRequest\)$/imu.test(rawStderr)) {
        throw new GhExecError('gh_draft_not_supported', 'This repository does not support draft pull requests.');
      }
      if (/^pull request create failed: GraphQL: (?:No commits between [^\r\n]+|Resource not accessible by integration) \(createPullRequest\)$/imu.test(rawStderr)) {
        throw new GhExecError('gh_draft_rejected', 'GitHub rejected draft creation.');
      }
    }

    // Auth failure patterns
    if (
      rawStderr.includes('authentication') ||
      rawStderr.includes('401') ||
      rawStderr.includes('credentials')
    ) {
      throw new GhExecError('gh_auth_failed', 'gh authentication failed.');
    }

    // Not found patterns
    if (
      rawStderr.includes('not found') ||
      rawStderr.includes('404') ||
      rawStderr.includes('Could not resolve')
    ) {
      throw new GhExecError('gh_resource_not_found', 'gh resource not found.');
    }

    // Default non-zero exit
    throw new GhExecError('gh_error', 'gh command failed with non-zero exit.');
  }
}
