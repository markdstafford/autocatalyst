import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { GhExecError, executeGh } from './gh-exec.js';

async function createFakeGh(dir: string, script: string): Promise<string> {
  const scriptPath = join(dir, 'gh');
  await writeFile(scriptPath, `#!/bin/sh\n${script}`, 'utf8');
  await chmod(scriptPath, 0o755);
  return scriptPath;
}

describe('executeGh', () => {
  let tmpDir: string;

  beforeEach(async () => {
    tmpDir = await mkdtemp(join(tmpdir(), 'gh-exec-test-'));
  });

  afterEach(async () => {
    await rm(tmpDir, { recursive: true, force: true });
  });

  it('returns stdout on success and does not include token in result', async () => {
    const fakeJson = JSON.stringify({ number: 71, title: 'test' });
    const ghPath = await createFakeGh(tmpDir, `echo '${fakeJson}'`);

    const result = await executeGh({ args: ['issue', 'view', '71'], token: 'secret-token', executablePath: ghPath });

    expect(result.stdout).toBe(fakeJson + '\n');
    expect(result.stdout).not.toContain('secret-token');
    expect(result.truncated).toBe(false);
  });

  it('sets GH_TOKEN in child environment not in args', async () => {
    const ghPath = await createFakeGh(tmpDir, 'echo "token=$GH_TOKEN"');

    const result = await executeGh({ args: [], token: 'my-secret', executablePath: ghPath });

    expect(result.stdout).toContain('token=my-secret');
  });

  it('maps non-zero exit to GhExecError with safe code', async () => {
    const ghPath = await createFakeGh(tmpDir, 'exit 1');

    await expect(executeGh({ args: [], token: 'tok', executablePath: ghPath })).rejects.toThrow(GhExecError);
  });

  it('does not include token in thrown error', async () => {
    const ghPath = await createFakeGh(tmpDir, 'exit 1');

    try {
      await executeGh({ args: [], token: 'super-secret-token', executablePath: ghPath });
      expect.fail('should have thrown');
    } catch (error) {
      expect(String(error)).not.toContain('super-secret-token');
      expect(JSON.stringify(error)).not.toContain('super-secret-token');
    }
  });

  it('maps missing executable to GhExecError', async () => {
    await expect(executeGh({ args: [], token: 'tok', executablePath: '/nonexistent/gh' })).rejects.toThrow(GhExecError);

    await expect(executeGh({ args: [], token: 'tok', executablePath: '/nonexistent/gh' })).rejects.toMatchObject({
      code: 'gh_not_found'
    });
  });

  it('maps timeout to GhExecError with timeout code', async () => {
    const ghPath = await createFakeGh(tmpDir, 'sleep 10');

    await expect(executeGh({ args: [], token: 'tok', executablePath: ghPath, timeoutMs: 100 })).rejects.toMatchObject({
      code: 'gh_timeout'
    });
  });

  it('allows only the opt-in GraphQL caller to receive validation errors on nonzero exit', async () => {
    const errors = [{ extensions: { code: 'undefinedField', typeName: 'CheckRun', fieldName: 'databaseId' } }];
    const executablePath = await createFakeGh(tmpDir, `echo '${JSON.stringify({ errors, data: 'partial' })}'; exit 1`);
    const input = { args: ['api', 'graphql'], token: 'secret-token', executablePath };
    await expect(executeGh(input)).rejects.toMatchObject({ code: 'gh_error' });
    const result = await executeGh({ ...input, responseMode: 'graphql_validation' });
    expect(JSON.parse(result.stdout)).toEqual({ errors });
  });

  it('classifies only affirmative draft create refusals; duplicates and timeouts stay uncertain', async () => {
    const command = { args: ['pr', 'create', '--draft'], token: 'secret-token', responseMode: 'draft_create' } as const;
    const unsupported = await createFakeGh(tmpDir,
      'echo "pull request create failed: GraphQL: Draft pull requests are not supported in this repository. (createPullRequest)" >&2; exit 1');
    await expect(executeGh({ ...command, executablePath: unsupported })).rejects.toMatchObject({ code: 'gh_draft_not_supported' });
    const rejected = await createFakeGh(tmpDir,
      'echo "pull request create failed: GraphQL: No commits between main and feature/test (createPullRequest)" >&2; exit 1');
    await expect(executeGh({ ...command, executablePath: rejected })).rejects.toMatchObject({ code: 'gh_draft_rejected' });
    const duplicate = await createFakeGh(tmpDir, 'echo "a pull request already exists" >&2; exit 1');
    await expect(executeGh({ ...command, executablePath: duplicate })).rejects.toMatchObject({ code: 'gh_error' });
    const timeout = await createFakeGh(tmpDir, 'exec sleep 10');
    await expect(executeGh({ ...command, executablePath: timeout, timeoutMs: 50 })).rejects.toMatchObject({ code: 'gh_timeout' });
  });

  it.each([
    ['401', '', 'Bad credentials', 'gh_access_denied'],
    ['403', '', 'Resource not accessible by integration', 'gh_access_denied'],
    ['403', '', 'Rerun not permitted at this time', 'gh_request_refused'],
    ['403', 'X-RateLimit-Remaining: 0', 'API rate limit exceeded', 'gh_rate_limited'],
    ['404', '', 'Not Found', 'gh_resource_not_found'],
    ['429', '', 'Slow down', 'gh_rate_limited'],
    ['503', '', 'Unavailable', 'gh_provider_unavailable']
  ])('classifies Actions response %s without carrying its body or headers', async (status, header, message, code) => {
    const executablePath = await createFakeGh(tmpDir,
      `printf "HTTP/2.0 ${status}\\n${header}\\n\\nprivate-response\\n"; echo "gh: ${message} (HTTP ${status})" >&2; exit 1`);
    const result = await executeGh({ args: ['api'], token: 'secret-token', executablePath, responseMode: 'actions_rerun' })
      .catch((error: unknown) => error);
    expect(result).toMatchObject({ code });
    expect(String(result)).not.toContain(message);
    expect(JSON.stringify(result)).not.toContain('private-response');
  });

  it('reports log download denials and overflow without carrying the output', async () => {
    const input = { args: [], token: 'secret-token', responseMode: 'actions_job_log' } as const;
    const denied = await createFakeGh(tmpDir, 'echo "gh: HTTP 403 raw-message" >&2; exit 1');
    const error = await executeGh({ ...input, executablePath: denied }).catch(error => error);
    expect(error).toMatchObject({ code: 'gh_access_denied' });
    expect(String(error)).not.toContain('raw-message');
    await expect(executeGh({ ...input, executablePath: process.execPath,
      args: ['-e', 'process.stdout.write("x".repeat(1_100_000))'] })).rejects.toMatchObject({ code: 'gh_output_too_large' });
  });
});
