import type { TestEditExcerpt, TestEditSignal } from '@autocatalyst/api-contract';

export type ChangedHunk = TestEditExcerpt[];
export interface SignalCue {
  signal: TestEditSignal;
  lines: readonly TestEditExcerpt[];
}

const identifier = '[A-Za-z_$][A-Za-z0-9_$]*';
const chain = identifier + '(?:[ \t]*\\.[ \t]*' + identifier + ')*';
const assertion = new RegExp('^expect[ \t]*\\([ \t]*(' + chain + ')[ \t]*\\)[ \t]*\\.[ \t]*(?!(?:not|resolves|rejects)[ \t]*\\()(' + identifier + ')[ \t]*\\(([^()]*)\\)[ \t]*;?$', 'u');
const skip = /^(?:(?:it|test|describe)[ \t]*\.[ \t]*skip|xit|xtest)[ \t]*\(/u;
const pause = new RegExp('^(?:await[ \t]+)?(?:' + chain + '[ \t]*\\.[ \t]*)?pause[ \t]*\\([ \t]*\\)[ \t]*;?$', 'u');
function horizontalTrim(line: string): string {
  let start = 0, end = line.length;
  while (line[start] === ' ' || line[start] === '\t') start++;
  while (end > start && (line[end - 1] === ' ' || line[end - 1] === '\t')) end--;
  return line.slice(start, end);
}
const isBypass = (line: string) => skip.test(line) || /^return[ \t]*;?$/u.test(line) || pause.test(line);

function unmatched(hunks: readonly ChangedHunk[], accepts: (text: string) => boolean): Set<TestEditExcerpt> {
  const before = new Map<string, TestEditExcerpt[]>();
  const after: { text: string; line: TestEditExcerpt }[] = [];
  for (const hunk of hunks) for (const line of hunk) {
    const text = horizontalTrim(line.text);
    if (!accepts(text)) continue;
    if (line.side === 'after') after.push({ text, line });
    else {
      let matches = before.get(text);
      if (!matches) before.set(text, matches = []);
      matches.push(line);
    }
  }
  const remaining = new Set<TestEditExcerpt>();
  for (const { text, line } of after) {
    if (!before.get(text)?.pop()) remaining.add(line);
  }
  for (const matches of before.values()) for (const line of matches) remaining.add(line);
  return remaining;
}

function integer(text: string): number | undefined {
  const literal = horizontalTrim(text);
  const value = Number(literal);
  return /^-?(?:0|[1-9][0-9]*)$/u.test(literal) && Number.isSafeInteger(value) ? value : undefined;
}

function loosens(before: TestEditExcerpt, after: TestEditExcerpt): boolean {
  const [, subject, matcher, arg] = assertion.exec(horizontalTrim(before.text))!;
  const [, newSubject, next, newArg] = assertion.exec(horizontalTrim(after.text))!;
  if (matcher !== 'toBe' || subject!.replace(/[ \t]/gu, '') !== newSubject!.replace(/[ \t]/gu, '')) return false;
  const n = integer(arg!);
  const m = integer(newArg!);
  return n !== undefined && m !== undefined && ((next === 'toBeLessThan' && n < m) || (next === 'toBeGreaterThan' && n > m));
}

/** Call only with the full safe changed sides of one file in one range. */
export function testEditCues(hunks: readonly ChangedHunk[]): SignalCue[][] {
  const assertions = unmatched(hunks, text => assertion.test(text));
  const bypasses = unmatched(hunks, isBypass);
  return hunks.map(hunk => {
    const cues: SignalCue[] = [];
    const before = hunk.filter(line => line.side === 'before' && assertions.has(line));
    const after = hunk.filter(line => line.side === 'after' && assertions.has(line));
    if (!after.length) {
      for (const line of before) cues.push({ signal: 'possible_removal', lines: [line] });
    } else if (before.length === 1 && after.length === 1 && loosens(before[0]!, after[0]!)) {
      cues.push({ signal: 'possible_loosening', lines: [before[0]!, after[0]!] });
    }
    for (const line of hunk) if (line.side === 'after' && bypasses.has(line)) cues.push({ signal: 'possible_bypass', lines: [line] });
    return cues;
  });
}
