import { stripVTControlCharacters } from 'node:util';
import { redactReviewedEvidence, type CiJobDiagnostic } from '@autocatalyst/core';

type Excerpt = Pick<Extract<CiJobDiagnostic, { status: 'available' }>, 'source' | 'text' | 'truncated'>;
const bytes = (value: string) => Buffer.byteLength(value, 'utf8');
const marker = '[truncated]';

function clip(text: string, budget: number): string {
  let result = '';
  for (const character of text) {
    budget -= bytes(character);
    if (budget < 0) break;
    result += character;
  }
  return result;
}

function sanitize(log: string, token: string): string {
  const redactToken = (value: string) => token ? value.replaceAll(token, '[redacted]') : value;
  // Strip terminal string controls (OSC, DCS, APC, PM and SOS), including an unterminated suffix.
  // eslint-disable-next-line no-control-regex
  const withoutStrings = redactToken(log).replace(/(?:\x1b[\]PX^_]|[\x90\x98\x9d-\x9f])(?:(?!\x1b\\)[^\x07\x9c])*(?:\x07|\x1b\\|\x9c|$)/gu, '');
  // eslint-disable-next-line no-control-regex
  const plain = stripVTControlCharacters(withoutStrings).replace(/(?:\x1b\[|\x9b)[0-?]*[ -/]*[@-~]|\x1b[ -/]+[0-~]/gu, '')
    .replace(/\r\n?/gu, '\n').replace(/[^\P{C}\n\t]/gu, '');
  const safe = redactToken(plain)
    .replace(/\b(?:proxy[-_])?authorization\b["']?[^\S\n]*[:=][^\n]*(?:\n[ \t]+[^\n]*)*/giu, 'authorization=[redacted]')
    .replace(/\b([a-z\d_-]*(?:api[_-]?key|password|passwd|token|secret|private[_-]?key)[a-z\d_-]*)["']?[^\S\n]*[:=][^\S\n]*(?:"(?:\\.|[^"\\\n])*"?|'(?:\\.|[^'\\\n])*'?|(?:Bearer|Basic|Token)[^\S\n]+[^\s,;]+|[^\s,;]+)/giu, '$1=[redacted]')
    .replace(/https?:\/\/[^\s"'<>?]+\?[^\s"'<>]+/giu, '[redacted URL]');
  return redactReviewedEvidence(safe);
}

const testTitle = /^\s*(?:FAIL\s+\S|(?:×|✗|✖)\s+\S)/u;
const testError = /^\s*(?:→\s+\S|[\w.]*Error\b|(?:Error|Assertion)\s*:|expected\b|Assertion failed\b|Test timed out\b)/iu;

function compactAssertionContext(line: string): string {
  // Vitest can put a large diagnostic object before the actual assertion.
  const boundary = /^\s*→\s+\{/u.test(line) ? line.lastIndexOf('}: expected ') : -1;
  return boundary < 0 ? line : '→ ' + line.slice(boundary + 3);
}

export function selectGitHubJobExcerpt(log: string, token: string, cap: number): Excerpt | undefined {
  const lines = sanitize(log, token).trimEnd().split('\n').map(line =>
    compactAssertionContext(line.replace(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z[ \t]?/u, '')));
  if (!lines.some(line => line.trim())) return undefined;

  const selected = new Set<number>();
  const essential = new Set<number>();
  const windows: { title: number; error: number }[] = [];
  for (let index = 0; index < lines.length; index++) {
    if (!testTitle.test(lines[index]!)) continue;
    for (let next = index + 1; next < Math.min(index + 11, lines.length); next++) {
      if (testTitle.test(lines[next]!)) break;
      if (testError.test(lines[next]!)) {
        windows.push({ title: index, error: next });
        break;
      }
    }
  }
  let source: Excerpt['source'];
  if (windows.length) {
    source = 'failure_block';
    for (const { title, error } of windows) {
      essential.add(title);
      essential.add(error);
      for (let i = Math.max(0, title - 5); i < Math.min(lines.length, error + 11); i++) selected.add(i);
    }
  } else {
    // The runner annotates a failing command with ##[error]. Prefer its last step
    // (starting at the Run group) over unrelated cleanup output at the end.
    let failure = lines.length - 1;
    while (failure >= 0 && !/^\s*##\[error\]/u.test(lines[failure]!)) failure--;
    let step = failure - 1;
    while (step >= 0 && !/^\s*##\[group\]Run\b/u.test(lines[step]!)) step--;
    source = step >= 0 ? 'failed_step_tail' : 'job_tail';
    const end = step >= 0 ? failure + 1 : lines.length;
    for (let i = Math.max(step + 1, end - 20); i < end; i++) selected.add(i);
  }

  const order = [...selected].sort((a, b) => a - b);
  const full = order.map(index => lines[index]).join('\n').trim();
  if (!full) return undefined;
  if (bytes(full) <= cap) return { source, text: full, truncated: false };
  if (cap <= bytes(marker) + 1) return undefined;

  if (!essential.size) {
    // Keep the very end of the selected tail when the byte cap binds.
    // Code point iteration from the end must not split a surrogate pair.
    const ending: string[] = [];
    let remaining = cap - bytes(marker) - 1;
    for (let i = full.length; i > 0 && remaining > 0;) {
      const last = full.charCodeAt(i - 1);
      const start = i - (last >= 0xdc00 && last <= 0xdfff ? 2 : 1);
      const character = full.slice(start, i);
      remaining -= bytes(character);
      if (remaining < 0) break;
      ending.push(character);
      i = start;
    }
    return { source, text: marker + '\n' + ending.reverse().join(''), truncated: true };
  }

  // Keep the first title and error together even when either line alone exceeds the cap.
  // Include later pairs only when both lines fit, before spending bytes on context.
  const kept = new Map<number, string>();
  let remaining = cap - bytes(marker);
  const context = new Set<number>();
  for (const [position, { title, error }] of windows.entries()) {
    const titleLine = lines[title]!.trim();
    const errorLine = lines[error]!.trim();
    const titleText = position === 0 ? clip(titleLine, Math.floor((remaining - 2) / 2)) : titleLine;
    const errorText = position === 0 ? clip(errorLine, remaining - bytes(titleText) - 2) : errorLine;
    const cost = bytes(titleText) + bytes(errorText) + 2;
    if (!titleText || !errorText || cost > remaining) break;
    kept.set(title, titleText);
    kept.set(error, errorText);
    remaining -= cost;
    for (let i = Math.max(0, title - 5); i < Math.min(lines.length, error + 11); i++) context.add(i);
  }
  for (const index of order) {
    if (!context.has(index) || essential.has(index) || remaining <= 1) continue;
    const line = lines[index]!;
    if (bytes(line) + 1 > remaining) continue;
    kept.set(index, line);
    remaining -= bytes(line) + 1;
  }
  if (!kept.size) return undefined;
  return { source, text: [...kept].sort(([a], [b]) => a - b).map(([, line]) => line).join('\n') + '\n' + marker, truncated: true };
}
