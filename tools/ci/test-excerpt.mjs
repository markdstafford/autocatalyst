import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import { stripVTControlCharacters } from 'node:util';

export const EXCERPT_LIMIT = 16 * 1024;
const LINE_LIMIT = 2000;
const ERROR_CONTEXT_LIMIT = 7200;

function inert(text) {
  return stripVTControlCharacters(text).replace(/\t/g, ' ')
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, '')
    // Legacy Actions commands can also be recognized mid-line.
    .replaceAll('##[', '# #[').replaceAll('::', ': :');
}

function clipLine(text, focus) {
  const bytes = Buffer.from(text);
  if (bytes.length <= LINE_LIMIT) return { text: `| ${text}\n`, clipped: false };

  // Keep a recognizable error even in a very long line (e.g. a serialized value).
  const focusByte = focus === undefined ? bytes.length : Buffer.byteLength(text.slice(0, focus));
  let start = Math.max(0, Math.min(focusByte - 256, bytes.length - LINE_LIMIT));
  let end = Math.min(bytes.length, start + LINE_LIMIT);
  while ((bytes[start] & 0xc0) === 0x80) start++;
  while ((bytes[end] & 0xc0) === 0x80) end--;
  return {
    text: `| ${start ? '…' : ''}${bytes.toString('utf8', start, end)}${end < bytes.length ? '…' : ''}\n`,
    clipped: true
  };
}

function recent(lines, budget) {
  let start = lines.length;
  while (start > 0 && lines[start - 1].size <= budget) {
    budget -= lines[--start].size;
  }
  return lines.slice(start);
}

function errorMatch(line) {
  const assertion = /\b(?:AssertionError|assertion fail(?:ed|ure))\b/i.exec(line);
  if (assertion) return { rank: 3, focus: assertion.index };
  const error = /\b(?:[A-Za-z]*Error|ERROR):\s/.exec(line);
  if (error) return { rank: 2, focus: error.index };
  const failure = /(?:^|\s)(?:FAIL\s+\S|not ok\b)/.exec(line);
  if (failure) return { rank: 1, focus: failure.index };
  return null;
}

export async function testExcerpt(path, { command, targets, status }) {
  const result = status === 0 ? 'passed' : `failed (exit ${status})`;
  const header = `Nx tests ${result}\nTargets: ${clipLine(inert(targets.join(', '))).text}${status === 0 ? '' : `Command: ${clipLine(inert(command)).text}`}`;
  const lines = createInterface({ input: createReadStream(path), crlfDelay: Infinity });
  let tail = [];
  let block = [];
  let blockRemaining = 0;
  let rank = 0;
  let shortened = false;
  for await (const raw of lines) {
    const clean = inert(raw);
    const match = status === 0 ? null : errorMatch(clean);
    const { text, clipped } = clipLine(clean, match?.focus);
    const line = { text, size: Buffer.byteLength(text) };
    if (match && match.rank >= rank) {
      rank = match.rank;
      block = recent(tail.slice(-3), 2000);
      block.push(line);
      blockRemaining = ERROR_CONTEXT_LIMIT - block.reduce((total, item) => total + item.size, 0);
    } else if (blockRemaining >= line.size) {
      block.push(line);
      blockRemaining -= line.size;
    } else {
      blockRemaining = 0;
    }
    tail.push(line);
    const kept = recent(tail, EXCERPT_LIMIT);
    shortened ||= clipped || kept.length !== tail.length;
    tail = kept;
  }

  const join = items => items.map(item => item.text).join('');
  const text = join(tail);
  if (!shortened && Buffer.byteLength(header + text) <= EXCERPT_LIMIT) return header + text;

  const notice = 'Transcript excerpt shortened.\n';
  const diagnostic = block.length ? `Final assertion/error excerpt:\n${join(block)}` : '';
  const prefix = header + notice + diagnostic + 'Transcript tail:\n';
  return prefix + join(recent(tail, EXCERPT_LIMIT - Buffer.byteLength(prefix)));
}
