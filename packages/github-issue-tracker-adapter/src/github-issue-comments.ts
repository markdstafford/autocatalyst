import { performance } from 'node:perf_hooks';
import { z } from 'zod';
import {
  ISSUE_COMMENT_ARRAY_BYTES,
  ISSUE_COMMENT_BODY_BYTES,
  ISSUE_COMMENT_COUNT_LIMIT,
  ISSUE_COMMENT_SCAN_LIMIT,
  issueCommentSnapshotSchema,
  issueEvidenceBytes,
  type IssueCommentSnapshot
} from '@autocatalyst/api-contract';
import { IssueTrackerError } from '@autocatalyst/core';
import { MAX_STDOUT_BYTES, type GhExecResult } from './gh-exec.js';

const PAGE_SIZE = 2;
const PAGE_LIMIT = ISSUE_COMMENT_SCAN_LIMIT / PAGE_SIZE;
const DEADLINE_MS = 30_000;

const pageSchema = z.array(z.object({
  id: z.number().int().positive().safe(),
  body: z.string(),
  created_at: z.string().datetime({ offset: true })
    .refine(timestamp => Number.isFinite(Date.parse(timestamp)))
    .transform(timestamp => new Date(timestamp).toISOString()),
  user: z.object({
    login: z.string().trim().min(1).nullable().optional(),
    type: z.string().optional()
  }).nullable().optional()
})).max(PAGE_SIZE);

function invalidPage(): IssueTrackerError {
  return new IssueTrackerError('tracker_response_invalid', 'GitHub returned an invalid issue comment page.');
}

function hasNextLink(value: string): boolean {
  const link = /\s*<[^<>]*>\s*/uy;
  const parameter = /\s*;\s*([\w*-]+)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^\s;,]+))\s*/uy;
  let offset = 0;
  let next = false;
  do {
    link.lastIndex = offset;
    if (!link.exec(value)) throw invalidPage();
    offset = link.lastIndex;
    while (value[offset] === ';') {
      parameter.lastIndex = offset;
      const parsed = parameter.exec(value);
      if (!parsed) throw invalidPage();
      offset = parameter.lastIndex;
      if (parsed[1]?.toLowerCase() === 'rel' &&
          (parsed[2] ?? parsed[3] ?? '').toLowerCase().split(/\s+/u).includes('next')) next = true;
    }
    if (offset === value.length) return next;
    if (value[offset] !== ',') throw invalidPage();
    offset += 1;
  } while (offset < value.length);
  throw invalidPage();
}

function readPage(result: GhExecResult) {
  if (result.truncated || Buffer.byteLength(result.stdout) > MAX_STDOUT_BYTES) throw invalidPage();
  const boundary = /\r?\n\r?\n/u.exec(result.stdout);
  if (!boundary) throw invalidPage();
  const [status, ...headers] = result.stdout.slice(0, boundary.index).split(/\r?\n/u);
  if (!status || !/^HTTP\/\d+(?:\.\d+)? 200(?: |$)/u.test(status)) throw invalidPage();

  let next = false;
  for (const header of headers) {
    const colon = header.indexOf(':');
    if (colon < 1) throw invalidPage();
    if (header.slice(0, colon).toLowerCase() !== 'link') continue;
    // Parse the relation but never use the URL for another request.
    next = hasNextLink(header.slice(colon + 1)) || next;
  }

  try {
    return {
      records: pageSchema.parse(JSON.parse(result.stdout.slice(boundary.index + boundary[0].length))),
      next
    };
  } catch {
    throw invalidPage();
  }
}

function clipBody(body: string): { body: string; bodyTruncated: boolean } {
  let bytes = 2; // JSON quotes
  let end = 0;
  for (const char of body) {
    bytes += issueEvidenceBytes(char) - 2;
    if (bytes > ISSUE_COMMENT_BODY_BYTES) break;
    end += char.length;
  }
  return { body: body.slice(0, end), bodyTruncated: end < body.length };
}

export async function readGitHubIssueComments(
  endpoint: string,
  execute: (args: readonly string[], timeoutMs: number) => Promise<GhExecResult>,
  configuredTimeoutMs?: number
): Promise<IssueCommentSnapshot> {
  const deadline = performance.now() + DEADLINE_MS;
  const callCap = configuredTimeoutMs !== undefined && configuredTimeoutMs > 0
    ? Math.min(configuredTimeoutMs, DEADLINE_MS) : DEADLINE_MS;
  const remaining = () => {
    const time = Math.floor(deadline - performance.now());
    if (time <= 0) {
      throw new IssueTrackerError('tracker_provider_unavailable', 'GitHub issue comment read timed out.');
    }
    return time;
  };
  const observed = new Map<number, z.infer<typeof pageSchema>[number]>();
  let next = false;
  for (let page = 1; page <= PAGE_LIMIT; page += 1) {
    const result = await execute(
      ['api', '--hostname', 'github.com', '--method', 'GET', '--include', endpoint + '?per_page=2&page=' + page],
      Math.min(remaining(), callCap)
    );
    const parsed = readPage(result);
    remaining();
    for (const record of parsed.records) if (!observed.has(record.id)) observed.set(record.id, record);
    next = parsed.next;
    if (!next) break;
  }
  const eligible = [...observed.values()].filter(record =>
    record.user?.type !== 'Bot' && !/\[bot\]$/iu.test(record.user?.login ?? ''));
  const comments: IssueCommentSnapshot['comments'] = [];
  const ordered = eligible.sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at) || a.id - b.id);
  for (const record of ordered.slice(0, ISSUE_COMMENT_COUNT_LIMIT)) {
    const candidate = {
      id: String(record.id), author: record.user?.login ?? null, createdAt: record.created_at, ...clipBody(record.body)
    };
    if (issueEvidenceBytes([...comments, candidate]) > ISSUE_COMMENT_ARRAY_BYTES) break;
    comments.push(candidate);
  }
  remaining();
  const snapshot = issueCommentSnapshotSchema.safeParse({
    readAt: new Date().toISOString(),
    comments,
    botsOmitted: observed.size - eligible.length,
    commentsOmitted: eligible.length - comments.length,
    scanLimited: next
  });
  if (!snapshot.success) throw invalidPage();
  return snapshot.data;
}
