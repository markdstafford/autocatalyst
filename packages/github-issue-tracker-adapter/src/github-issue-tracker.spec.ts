import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { issueEvidenceBytes } from '@autocatalyst/api-contract';
import type { ReadTrackedIssueInput } from '@autocatalyst/core';
import type { GhExecInput } from './gh-exec.js';
import { GhExecError } from './gh-exec.js';
import { describe, expect, it, vi } from 'vitest';
import { SecretResolutionError } from '@autocatalyst/core';
import { GitHubIssueTracker } from './github-issue-tracker.js';
import type { GitHubIssueTrackerOptions } from './github-issue-tracker.js';

const SENTINEL_TOKEN = 'super-secret-github-token';

const realisticGhOutput = JSON.stringify({
  number: 71,
  title: 'feat: Start a run from an issue reference',
  body: 'Canonical issue body',
  labels: [{ name: 'feature' }, { name: 'backend' }],
  state: 'OPEN',
  url: 'https://github.com/markdstafford/autocatalyst/issues/71'
});

function makeOptions(ghOverride?: Record<string, unknown>): GitHubIssueTrackerOptions {
  return {
    secretResolver: {
      resolveSecret: vi.fn().mockResolvedValue(SENTINEL_TOKEN)
    },
    ghOptions: ghOverride
  };
}

describe('GitHubIssueTracker', () => {
  it('reads an issue and normalizes GitHub JSON to TrackedIssue', async () => {
    let capturedArgs: string[] | undefined;
    let capturedToken: string | undefined;

    const options = makeOptions();
    const tracker = new GitHubIssueTracker({
      ...options,
      executeGhFn: async (input) => {
        capturedArgs = [...input.args];
        capturedToken = input.token;
        return { stdout: realisticGhOutput, truncated: false };
      }
    });

    const result = await tracker.read({
      target: {
        provider: 'github',
        repository: { owner: 'markdstafford', name: 'autocatalyst' },
        credentialRef: { id: 'cred_1', purpose: 'issue_tracker' }
      },
      issueNumber: 71
    });

    expect(result.number).toBe(71);
    expect(result.title).toBe('feat: Start a run from an issue reference');
    expect(result.body).toBe('Canonical issue body');
    expect(result.labels).toEqual(['feature', 'backend']);
    expect(result.state).toBe('open'); // normalized from OPEN
    expect(result.url).toBe('https://github.com/markdstafford/autocatalyst/issues/71');

    // Verify correct gh args
    expect(capturedArgs).toContain('71');
    expect(capturedArgs).toContain('--repo');
    expect(capturedArgs).toContain('markdstafford/autocatalyst');

    // Token passed correctly
    expect(capturedToken).toBe(SENTINEL_TOKEN);
  });

  it('maps null body to empty string', async () => {
    const nullBodyOutput = JSON.stringify({
      number: 1, title: 'test', body: null,
      labels: [], state: 'OPEN',
      url: 'https://github.com/o/r/issues/1'
    });

    const tracker = new GitHubIssueTracker({
      secretResolver: { resolveSecret: vi.fn().mockResolvedValue(SENTINEL_TOKEN) },
      executeGhFn: async () => ({ stdout: nullBodyOutput, truncated: false })
    });

    const result = await tracker.read({
      target: { provider: 'github', repository: { owner: 'o', name: 'r' }, credentialRef: { id: 'c', purpose: 'issue_tracker' } },
      issueNumber: 1
    });

    expect(result.body).toBe('');
  });

  it('throws tracker_target_invalid for missing repository', async () => {
    const tracker = new GitHubIssueTracker({
      secretResolver: { resolveSecret: vi.fn() },
      executeGhFn: vi.fn()
    });

    await expect(tracker.read({
      target: { provider: 'github' }, // no repository
      issueNumber: 71
    })).rejects.toMatchObject({ code: 'tracker_target_invalid' });
  });

  it('throws tracker_credential_missing for missing credentialRef', async () => {
    const tracker = new GitHubIssueTracker({
      secretResolver: { resolveSecret: vi.fn() },
      executeGhFn: vi.fn()
    });

    await expect(tracker.read({
      target: { provider: 'github', repository: { owner: 'o', name: 'r' } }, // no credentialRef
      issueNumber: 71
    })).rejects.toMatchObject({ code: 'tracker_credential_missing' });
  });

  it('maps GhExecError auth failure to tracker_auth_failed', async () => {
    const { GhExecError } = await import('./gh-exec.js');
    const tracker = new GitHubIssueTracker({
      secretResolver: { resolveSecret: vi.fn().mockResolvedValue(SENTINEL_TOKEN) },
      executeGhFn: async () => { throw new GhExecError('gh_auth_failed', 'auth failed'); }
    });

    await expect(tracker.read({
      target: { provider: 'github', repository: { owner: 'o', name: 'r' }, credentialRef: { id: 'c', purpose: 'issue_tracker' } },
      issueNumber: 71
    })).rejects.toMatchObject({ code: 'tracker_auth_failed' });
  });

  it('maps GhExecError resource not found to issue_not_found', async () => {
    const { GhExecError } = await import('./gh-exec.js');
    const tracker = new GitHubIssueTracker({
      secretResolver: { resolveSecret: vi.fn().mockResolvedValue(SENTINEL_TOKEN) },
      executeGhFn: async () => { throw new GhExecError('gh_resource_not_found', 'not found'); }
    });

    await expect(tracker.read({
      target: { provider: 'github', repository: { owner: 'o', name: 'r' }, credentialRef: { id: 'c', purpose: 'issue_tracker' } },
      issueNumber: 71
    })).rejects.toMatchObject({ code: 'issue_not_found' });
  });

  it('maps invalid JSON to tracker_response_invalid', async () => {
    const tracker = new GitHubIssueTracker({
      secretResolver: { resolveSecret: vi.fn().mockResolvedValue(SENTINEL_TOKEN) },
      executeGhFn: async () => ({ stdout: 'not json', truncated: false })
    });

    await expect(tracker.read({
      target: { provider: 'github', repository: { owner: 'o', name: 'r' }, credentialRef: { id: 'c', purpose: 'issue_tracker' } },
      issueNumber: 71
    })).rejects.toMatchObject({ code: 'tracker_response_invalid' });
  });

  it('does not leak token in error messages or safe details', async () => {
    const { GhExecError } = await import('./gh-exec.js');
    const tracker = new GitHubIssueTracker({
      secretResolver: { resolveSecret: vi.fn().mockResolvedValue(SENTINEL_TOKEN) },
      executeGhFn: async () => { throw new GhExecError('gh_auth_failed', 'auth error'); }
    });

    try {
      await tracker.read({
        target: { provider: 'github', repository: { owner: 'o', name: 'r' }, credentialRef: { id: 'c', purpose: 'issue_tracker' } },
        issueNumber: 71
      });
      expect.fail('should have thrown');
    } catch (error: unknown) {
      expect(String(error)).not.toContain(SENTINEL_TOKEN);
      const e = error as { safeDetails?: unknown };
      expect(JSON.stringify(e.safeDetails ?? {})).not.toContain(SENTINEL_TOKEN);
    }
  });

  it('maps SecretResolutionError to tracker_credential_missing', async () => {
    const tracker = new GitHubIssueTracker({
      secretResolver: {
        resolveSecret: vi.fn().mockRejectedValue(
          new SecretResolutionError('missing_secret', 'not found', { handle: 'cred_1' })
        )
      },
      executeGhFn: vi.fn()
    });

    await expect(tracker.read({
      target: { provider: 'github', repository: { owner: 'o', name: 'r' }, credentialRef: { id: 'cred_1', purpose: 'issue_tracker' } },
      issueNumber: 71
    })).rejects.toMatchObject({ code: 'tracker_credential_missing' });
  });

  it('does not leak secret handle in error messages or safe details on credential resolution failure', async () => {
    const SENTINEL_HANDLE = 'sentinel-handle-xyz';
    const tracker = new GitHubIssueTracker({
      secretResolver: {
        resolveSecret: vi.fn().mockRejectedValue(
          new SecretResolutionError('missing_secret', 'not found', { handle: SENTINEL_HANDLE })
        )
      },
      executeGhFn: vi.fn()
    });

    try {
      await tracker.read({
        target: { provider: 'github', repository: { owner: 'o', name: 'r' }, credentialRef: { id: SENTINEL_HANDLE, purpose: 'issue_tracker' } },
        issueNumber: 71
      });
      expect.fail('should have thrown');
    } catch (error: unknown) {
      expect(String(error)).not.toContain(SENTINEL_HANDLE);
      const e = error as { safeDetails?: unknown };
      expect(JSON.stringify(e.safeDetails ?? {})).not.toContain(SENTINEL_HANDLE);
    }
  });

  it('maps schema validation failure to tracker_response_invalid', async () => {
    const badOutput = JSON.stringify({
      number: 71,
      // missing title, body, labels, state, url
    });

    const tracker = new GitHubIssueTracker({
      secretResolver: { resolveSecret: vi.fn().mockResolvedValue(SENTINEL_TOKEN) },
      executeGhFn: async () => ({ stdout: badOutput, truncated: false })
    });

    await expect(tracker.read({
      target: { provider: 'github', repository: { owner: 'o', name: 'r' }, credentialRef: { id: 'c', purpose: 'issue_tracker' } },
      issueNumber: 71
    })).rejects.toMatchObject({ code: 'tracker_response_invalid' });
  });

  it('passes explicit --repo owner/name and does not use cwd', async () => {
    let capturedArgs: string[] = [];

    const tracker = new GitHubIssueTracker({
      secretResolver: { resolveSecret: vi.fn().mockResolvedValue(SENTINEL_TOKEN) },
      executeGhFn: async (input) => {
        capturedArgs = [...input.args];
        return { stdout: realisticGhOutput, truncated: false };
      }
    });

    await tracker.read({
      target: { provider: 'github', repository: { owner: 'testowner', name: 'testrepo' }, credentialRef: { id: 'c', purpose: 'issue_tracker' } },
      issueNumber: 42
    });

    expect(capturedArgs).toContain('--repo');
    const repoIdx = capturedArgs.indexOf('--repo');
    expect(capturedArgs[repoIdx + 1]).toBe('testowner/testrepo');
    expect(capturedArgs).toContain('42');
  });
});

const enrichedInput: ReadTrackedIssueInput = {
  target: {
    provider: 'github', repository: { owner: 'markdstafford', name: 'autocatalyst' },
    credentialRef: { id: 'cred_1', purpose: 'issue_tracker' }
  },
  issueNumber: 71,
  includeComments: true
};
const comment = (id: number, overrides: Record<string, unknown> = {}) => ({
  id, body: 'Comment ' + id, created_at: '2026-12-12T01:00:00+01:00', user: null, ...overrides
});
const page = (rows: unknown, next = false) => ({
  stdout: 'HTTP/2 200 OK\r\n' +
    (next ? 'lInK: <https://ignored.example/x,a>; rel="next", <https://ignored.example/y>; rel="last"\r\n' : '') +
    '\r\n' + JSON.stringify(rows), truncated: false
});
const view = { stdout: realisticGhOutput, truncated: false };

describe('GitHub issue comment enrichment', () => {
  it('uses explicit authenticated next pages, deduplicates first, filters both bot forms and sorts numeric ties', async () => {
    const executor = vi.fn<(input: GhExecInput) => Promise<typeof view>>()
      .mockResolvedValueOnce(view)
      .mockResolvedValueOnce(page([comment(10), comment(1, { user: { type: 'Bot', login: 'build' } })], true))
      .mockResolvedValueOnce(page([comment(10, { body: 'later duplicate', user: { login: 'revised' } }),
        comment(2, { user: { login: ' Octocat ', type: 'User' } })], true))
      .mockResolvedValueOnce(page([comment(11, { user: { login: 'automation[BOT]' } }),
        comment(15, { created_at: '2026-12-11T00:00:00Z' })]));
    const options = makeOptions();
    const tracker = new GitHubIssueTracker({ ...options, timeoutMs: 400, executeGhFn: executor });
    const data = (await tracker.read(enrichedInput)).commentSnapshot;
    expect(data).toMatchObject({ botsOmitted: 2, commentsOmitted: 0, scanLimited: false });
    expect(data?.comments.map(c => [c.id, c.author, c.createdAt, c.body])).toEqual([
      ['15', null, '2026-12-11T00:00:00.000Z', 'Comment 15'],
      ['2', 'Octocat', '2026-12-12T00:00:00.000Z', 'Comment 2'],
      ['10', null, '2026-12-12T00:00:00.000Z', 'Comment 10']
    ]);
    expect(executor.mock.calls.slice(1).map(([input]) => input)).toEqual([1, 2, 3].map(n => ({
      token: SENTINEL_TOKEN, timeoutMs: 400, args: ['api', '--hostname', 'github.com', '--method', 'GET', '--include',
        'repos/markdstafford/autocatalyst/issues/71/comments?per_page=2&page=' + n]
    })));
    expect(options.secretResolver.resolveSecret).toHaveBeenCalledExactlyOnceWith('cred_1');
  });

  it('accepts two maximally escaped bodies, clips safely and stops at the first entry over the array budget', async () => {
    const heavy = '\x01'.repeat(65_536);
    const first = 'a'.repeat(2043) + '😀' + 'tail'; // the next code point would cross the JSON budget
    const executor = vi.fn(async ({ args }: GhExecInput) => {
      if (args[0] === 'issue') return view;
      const n = Number(args.at(-1)!.split('page=').at(-1));
      if (n === 1) return page([comment(1, { body: heavy }), comment(2, { body: heavy })], true);
      return page([comment(2 * n - 1, { body: first }), comment(2 * n, { body: n < 7 ? first : 'small tail' })], n < 7);
    });
    const snapshot = (await new GitHubIssueTracker({ ...makeOptions(), executeGhFn: executor }).read(enrichedInput)).commentSnapshot!;
    expect(snapshot.comments.map(c => c.id)).toEqual(Array.from({ length: 11 }, (_, i) => String(i + 1)));
    expect(snapshot.commentsOmitted).toBe(3);
    expect(snapshot.comments.every(c => c.bodyTruncated && issueEvidenceBytes(c.body) <= 2048)).toBe(true);
    expect(snapshot.comments[0]?.body).toBe('\x01'.repeat(341));
    expect(snapshot.comments[2]?.body).toBe('a'.repeat(2043));
    expect(issueEvidenceBytes(snapshot.comments)).toBeLessThanOrEqual(24_576);
    expect(issueEvidenceBytes([...snapshot.comments, { ...snapshot.comments.at(-1), id: '12' }])).toBeGreaterThan(24_576);
    expect(issueEvidenceBytes([...snapshot.comments, { ...snapshot.comments.at(-1), id: '14', body: 'small tail' }])).toBeLessThan(24_576);
  });

  it.each([
    ['malformed JSON', { stdout: 'HTTP/2 200 OK\n\nraw-sensitive-stderr', truncated: false }],
    ['too many records', page([comment(1), comment(2), comment(3)])],
    ['invalid comment', page([comment(Number.MAX_SAFE_INTEGER + 1)])],
    ['invalid datetime on a duplicate', page([comment(1, { created_at: 'bad' })])],
    ['truncated flag', { ...page([]), truncated: true }]
  ])('discards a valid earlier page when a later page has %s', async (_name, badPage) => {
    const executor = vi.fn().mockResolvedValueOnce(view).mockResolvedValueOnce(page([comment(1)], true))
      .mockResolvedValueOnce(badPage);
    await expect(new GitHubIssueTracker({ ...makeOptions(), executeGhFn: executor }).read(enrichedInput))
      .rejects.toMatchObject({ code: 'tracker_response_invalid', message: 'GitHub issue comments could not be read.' });
  });

  it('caps the second page by the remaining deadline and rejects a failed command', async () => {
    const now = vi.spyOn(performance, 'now').mockReturnValue(10);
    try {
      const executor = vi.fn(async ({ args }: GhExecInput) => {
        if (args[0] === 'issue') return view;
        if (args.at(-1)?.endsWith('page=1')) {
          now.mockReturnValue(25_010);
          return page([comment(1)], true);
        }
        throw new GhExecError('gh_timeout', 'sensitive timeout text');
      });
      await expect(new GitHubIssueTracker({ ...makeOptions(), executeGhFn: executor }).read(enrichedInput))
        .rejects.toMatchObject({ code: 'tracker_provider_unavailable' });
      expect(executor.mock.calls[2]?.[0].timeoutMs).toBe(5_000);
    } finally {
      now.mockRestore();
    }
  });

  it('fails the read at the actual executeGh subprocess output cap', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'issue-comment-cap-'));
    const binary = join(dir, 'fixture-gh');
    try {
      await writeFile(binary, '#!' + process.execPath + '\n' +
        'if (process.argv[2] === "issue") process.stdout.write(' + JSON.stringify(realisticGhOutput) + ');\n' +
        'else if (process.argv.at(-1).endsWith("page=1")) process.stdout.write(' + JSON.stringify(page([comment(1)], true).stdout) + ');\n' +
        'else process.stdout.write("HTTP/2 200 OK\\n\\n" + "x".repeat(1048577));\n',
      { mode: 0o755 });
      const tracker = new GitHubIssueTracker({ ...makeOptions(), executablePath: binary });
      await expect(tracker.read(enrichedInput)).rejects.toMatchObject({
        code: 'tracker_provider_unavailable', message: 'GitHub issue comments could not be read.'
      });
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
