import { z } from 'zod';
import { IssueTrackerError } from '@autocatalyst/core';
import type { IssueTrackerPort, ReadTrackedIssueInput } from '@autocatalyst/core';
import type { SecretResolver } from '@autocatalyst/core';
import type { TrackedIssue } from '@autocatalyst/api-contract';
import { trackedIssueSchema } from '@autocatalyst/api-contract';
import { executeGh, GhExecError, MAX_STDOUT_BYTES } from './gh-exec.js';
import type { GhExecInput, GhExecResult } from './gh-exec.js';
import type { IssueTrackerErrorCode } from '@autocatalyst/core';

import { readGitHubIssueComments } from './github-issue-comments.js';

type ExecuteGhFn = (input: GhExecInput) => Promise<GhExecResult>;

export interface GitHubIssueTrackerOptions {
  readonly secretResolver: SecretResolver;
  readonly executeGhFn?: ExecuteGhFn;
  readonly executablePath?: string;
  readonly timeoutMs?: number;
  readonly ghOptions?: Record<string, unknown>;
}

// GitHub raw API response schema
const githubLabelSchema = z.object({ name: z.string() });
const githubIssueResponseSchema = z.object({
  number: z.number().int().min(1),
  title: z.string(),
  body: z.string().nullable().optional(),
  labels: z.array(githubLabelSchema),
  state: z.string(),
  url: z.string().url()
});

function normalizeState(state: string): 'open' | 'closed' | 'unknown' {
  const lower = state.toLowerCase();
  if (lower === 'open') return 'open';
  if (lower === 'closed') return 'closed';
  return 'unknown';
}

function mapGhExecErrorCode(code: string): IssueTrackerErrorCode {
  switch (code) {
    case 'gh_auth_failed': return 'tracker_auth_failed';
    case 'gh_resource_not_found': return 'issue_not_found';
    case 'gh_not_found': return 'tracker_provider_unavailable';
    case 'gh_timeout': return 'tracker_provider_unavailable';
    default: return 'tracker_provider_unavailable';
  }
}

export class GitHubIssueTracker implements IssueTrackerPort {
  readonly #secretResolver: SecretResolver;
  readonly #executeGhFn: ExecuteGhFn;
  readonly #executablePath?: string;
  readonly #timeoutMs?: number;

  constructor(options: GitHubIssueTrackerOptions) {
    this.#secretResolver = options.secretResolver;
    this.#executeGhFn = options.executeGhFn ?? executeGh;
    if (options.executablePath !== undefined) {
      this.#executablePath = options.executablePath;
    }
    if (options.timeoutMs !== undefined) {
      this.#timeoutMs = options.timeoutMs;
    }
  }

  async read(input: ReadTrackedIssueInput): Promise<TrackedIssue> {
    const { target, issueNumber } = input;

    if (!target.repository?.owner || !target.repository?.name) {
      throw new IssueTrackerError('tracker_target_invalid', 'GitHub tracker requires repository owner and name.', {
        safeDetails: { provider: 'github' }
      });
    }

    if (!target.credentialRef) {
      throw new IssueTrackerError('tracker_credential_missing', 'GitHub tracker requires a credential reference.', {
        safeDetails: { provider: 'github' }
      });
    }

    const { owner, name } = target.repository;
    const repo = `${owner}/${name}`;

    // Resolve token immediately before execution
    let token: string;
    try {
      token = await this.#secretResolver.resolveSecret(target.credentialRef.id);
    } catch {
      throw new IssueTrackerError('tracker_credential_missing', 'Failed to resolve GitHub tracker credential.', {
        safeDetails: { provider: 'github' }
      });
    }

    const safeDetails = { provider: 'github', repository: repo, issueNumber };
    const execute = async (args: readonly string[], timeoutMs = this.#timeoutMs) => {
      try {
        return await this.#executeGhFn({
          args, token,
          ...(this.#executablePath !== undefined ? { executablePath: this.#executablePath } : {}),
          ...(timeoutMs !== undefined ? { timeoutMs } : {})
        });
      } catch (error: unknown) {
        throw new IssueTrackerError(
          error instanceof GhExecError ? mapGhExecErrorCode(error.code) : 'tracker_provider_unavailable',
          'GitHub issue read command failed.',
          { safeDetails }
        );
      }
    };
    const { stdout, truncated } = await execute(
      ['issue', 'view', String(issueNumber), '--repo', repo, '--json', 'number,title,body,labels,state,url']
    );
    if (truncated || Buffer.byteLength(stdout) > MAX_STDOUT_BYTES) {
      throw new IssueTrackerError('tracker_response_invalid', 'GitHub issue response exceeded the output limit.', { safeDetails });
    }

    // Parse JSON
    let parsed: unknown;
    try {
      parsed = JSON.parse(stdout);
    } catch {
      throw new IssueTrackerError('tracker_response_invalid', 'GitHub returned invalid JSON.', {
        safeDetails: { provider: 'github', repository: repo, issueNumber }
      });
    }

    // Validate schema
    const ghResult = githubIssueResponseSchema.safeParse(parsed);
    if (!ghResult.success) {
      throw new IssueTrackerError('tracker_response_invalid', 'GitHub response did not match expected schema.', {
        safeDetails: { provider: 'github', repository: repo, issueNumber }
      });
    }

    const gh = ghResult.data;

    // Normalize to TrackedIssue — wrap so any schema failure maps to tracker_response_invalid
    let issue: TrackedIssue;
    try {
      issue = trackedIssueSchema.parse({
        number: gh.number,
        title: gh.title,
        body: gh.body ?? '',
        labels: gh.labels.map(l => l.name),
        state: normalizeState(gh.state),
        url: gh.url
      });
    } catch {
      throw new IssueTrackerError('tracker_response_invalid', 'GitHub response could not be mapped to a tracked issue.', {
        safeDetails: { provider: 'github', repository: repo, issueNumber }
      });
    }

    if (!input.includeComments) return issue;
    const segment = /^(?!\.{1,2}$)[a-z0-9_.-]+$/iu;
    const expectedUrl = 'https://github.com/' + repo + '/issues/' + issueNumber;
    if (!segment.test(owner) || !segment.test(name) || !Number.isSafeInteger(issueNumber) ||
        issue.number !== issueNumber || issue.url.toLowerCase() !== expectedUrl.toLowerCase()) {
      throw new IssueTrackerError('tracker_target_invalid', 'GitHub issue did not match the configured target.', { safeDetails });
    }

    try {
      const endpoint = 'repos/' + owner + '/' + name + '/issues/' + issueNumber + '/comments';
      return { ...issue, commentSnapshot: await readGitHubIssueComments(endpoint, execute, this.#timeoutMs) };
    } catch (error) {
      throw new IssueTrackerError(
        error instanceof IssueTrackerError ? error.code : 'tracker_response_invalid',
        'GitHub issue comments could not be read.',
        { safeDetails }
      );
    }
  }
}
