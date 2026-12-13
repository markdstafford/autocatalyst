import { spawn } from 'node:child_process';
import {
  recognizedTestEditPathV1, supportsTestEditSignalsV1, testEditEvidenceLimits as limits, testEditRangeKey, testEditReasonSchema,
  type TestEditEvidence, type TestEditExcerpt, type TestEditPath, type TestEditRange, type TestEditReason
} from '@autocatalyst/api-contract';
import { fullGitSha, redactReviewedEvidence, type RepairTestEditComparison } from '@autocatalyst/core';
import { testEditCues, type ChangedHunk } from './repair-test-edit-signals.js';

type Git = (args: readonly string[]) => Promise<Buffer>;
type BindGit = (read: (args: readonly string[], cwd: string, env: NodeJS.ProcessEnv) => Promise<Buffer>) => Promise<Git>;
const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const jsonBytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value));
const relativePath = (path: string) => path.split('/').every(part => part && part !== '.' && part !== '..');
const controls = (text: string, keepTab: boolean) => text.replace(/[\p{C}\u2028\u2029]/gu, char => keepTab && char === '\t' ? char : ' ');
const mask = (text: string, keepTab: boolean) => redactReviewedEvidence(controls(text, keepTab));
const diffOptions = ['--no-ext-diff', '--no-textconv', '--no-color', '--no-renames', '--no-relative',
  '--ignore-submodules=none', '--diff-algorithm=myers', '--no-indent-heuristic', '--inter-hunk-context=0',
  '-O/dev/null'];

class CaptureGap extends Error {
  constructor(readonly reason: TestEditReason) { super(reason); }
}

/** Share one stdout + stderr allowance across binding, object reads and diffs. */
function boundedGit(signal: AbortSignal) {
  let remaining = limits.gitBytes as number;
  return (args: readonly string[], cwd: string, env: NodeJS.ProcessEnv): Promise<Buffer> => {
    signal.throwIfAborted();
    if (!remaining) throw new CaptureGap('output_limit');
    return new Promise((resolve, reject) => {
      const child = spawn('/usr/bin/git', args, {
        cwd, env: { ...env, LC_ALL: 'C', GIT_ALLOW_PROTOCOL: '', GIT_NO_LAZY_FETCH: '1' },
        stdio: ['ignore', 'pipe', 'pipe']
      });
      const output: Buffer[] = [];
      let stopped = false;
      const stop = (reason: unknown) => {
        if (stopped) return;
        stopped = true;
        child.stdout.destroy();
        child.stderr.destroy();
        child.kill('SIGKILL');
        reject(reason);
      };
      const abort = () => stop(signal.reason);
      signal.addEventListener('abort', abort, { once: true });
      const count = (chunk: Buffer, stdout: boolean) => {
        if (stopped) return;
        remaining = Math.max(-1, remaining - chunk.length);
        if (remaining < 0) {
          remaining = 0;
          stop(new CaptureGap('output_limit'));
        } else if (stdout) output.push(chunk);
      };
      child.stdout.on('data', chunk => count(chunk, true));
      child.stderr.on('data', chunk => count(chunk, false));
      child.on('error', () => stop(new CaptureGap('diff_error')));
      child.once('close', code => {
        signal.removeEventListener('abort', abort);
        if (stopped) return;
        if (code === 0) resolve(Buffer.concat(output));
        else reject(new CaptureGap('diff_error'));
      });
      if (signal.aborted) abort();
    });
  };
}

/** A binding check may include filesystem IO that does not accept AbortSignal. */
async function abortable<T>(signal: AbortSignal, read: () => Promise<T>): Promise<T> {
  signal.throwIfAborted();
  let abort: () => void;
  const canceled = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
  });
  try {
    return await Promise.race([read(), canceled]);
  } finally {
    signal.removeEventListener('abort', abort!);
  }
}

interface FileDelta {
  path: string;
  modes: readonly [string, string];
  objects: readonly [string, string];
  change: TestEditPath['change'];
}
const changes = { A: 'added', M: 'modified', D: 'deleted', T: 'type_changed' } as const;
const rawEntry = /^:([0-7]{6}) ([0-7]{6}) ([a-f0-9]+) ([a-f0-9]+) ([AMDT])$/u;

// Parse NUL-delimited headers and paths separately. A non-UTF-8 name cannot be
// opened by a JS path string, but must not turn this scan into a clean result.
function enumerate(output: Buffer, conflictPaths: ReadonlySet<string> | undefined,
  reasons: Set<TestEditReason>, checkTime: () => void): FileDelta[] {
  const files: FileDelta[] = [];
  let cursor = 0;
  const field = () => {
    const end = output.indexOf(0, cursor);
    if (end < 0 || end === cursor) throw new CaptureGap('diff_error');
    const value = output.subarray(cursor, end);
    cursor = end + 1;
    return value;
  };
  while (cursor < output.length) {
    checkTime();
    const header = rawEntry.exec(field().toString('latin1'));
    const rawPath = field();
    if (!header || !fullGitSha.safeParse(header[3]).success || !fullGitSha.safeParse(header[4]).success) {
      throw new CaptureGap('diff_error');
    }
    let path: string;
    try { path = utf8.decode(rawPath); }
    catch { reasons.add('unsupported_content'); continue; }
    if (!relativePath(path)) throw new CaptureGap('diff_error');
    if ((!conflictPaths || conflictPaths.has(path)) && recognizedTestEditPathV1(path)) {
      files.push({ path, modes: [header[1]!, header[2]!], objects: [header[3]!, header[4]!],
        change: changes[header[5] as keyof typeof changes] });
    }
  }
  return files.sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)));
}

const ordinary = (mode: string) => mode === '100644' || mode === '100755';
const isMissing = (mode: string) => mode === '000000';

async function readText(git: Git, oid: string): Promise<string> {
  const blob = await git(['cat-file', 'blob', oid]);
  if (blob.includes(0)) throw new CaptureGap('unsupported_content');
  try { return utf8.decode(blob); }
  catch { throw new CaptureGap('unsupported_content'); }
}

const hunkHeader = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/u;
function patchHunks(patch: string, checkTime: () => void): ChangedHunk[] {
  const hunks: ChangedHunk[] = [];
  let hunk: ChangedHunk | undefined;
  let before = 0, after = 0, deleted = 0, added = 0;
  for (const line of patch.split('\n')) {
    checkTime();
    if (line === '' || line === '\\ No newline at end of file') continue;
    const header = hunkHeader.exec(line);
    if (header) {
      if (deleted || added) throw new CaptureGap('diff_error');
      before = Number(header[1]);
      after = Number(header[3]);
      deleted = Number(header[2] ?? 1);
      added = Number(header[4] ?? 1);
      hunks.push(hunk = []);
    } else if (!hunk) {
      if (line.startsWith('Binary files ')) throw new CaptureGap('unsupported_content');
    } else if (line.startsWith('-') && deleted > 0) {
      hunk.push({ side: 'before', line: before++, text: line.slice(1) });
      deleted--;
    } else if (line.startsWith('+') && added > 0) {
      hunk.push({ side: 'after', line: after++, text: line.slice(1) });
      added--;
    } else {
      throw new CaptureGap('diff_error');
    }
  }
  if (!hunks.length || deleted || added) throw new CaptureGap('diff_error');
  return hunks;
}

async function changedHunks(git: Git, file: FileDelta, checkTime: () => void): Promise<ChangedHunk[]> {
  // Refuse symlinks and gitlinks, even if the other side is a regular file.
  if (file.modes.some(mode => !ordinary(mode) && !isMissing(mode))) throw new CaptureGap('unsupported_content');
  const [oldOid, newOid] = file.objects;
  const before = isMissing(file.modes[0]) ? null : await readText(git, oldOid);
  const after = isMissing(file.modes[1]) ? null : newOid === oldOid ? before : await readText(git, newOid);
  if (before === null || after === null) {
    // An addition or deletion is one whole-file hunk, including an unterminated final line.
    const text = before ?? after ?? '';
    const lines = text.split('\n');
    if (lines.at(-1) === '') lines.pop();
    return [lines.map((text, index) => {
      if (index % 1024 === 0) checkTime();
      return { side: before === null ? 'after' : 'before', line: index + 1, text };
    })];
  }
  if (oldOid === newOid) return []; // mode-only change
  // Diff the validated blob pair. This selects exactly the raw entry, even if
  // a literal tree pathspec would also match children on a file/directory swap.
  const patch = await git(['diff', ...diffOptions, '--text', '--patch', '--unified=0', '--output-indicator-new=+',
    '--output-indicator-old=-', oldOid, newOid, '--']);
  return patchHunks(utf8.decode(patch), checkTime);
}

function clip(text: string): string {
  if (Buffer.byteLength(text) <= limits.excerptBytes) return text;
  const marker = ' [truncated]';
  let bytes = limits.excerptBytes - Buffer.byteLength(marker);
  let prefix = '';
  for (const char of text) {
    bytes -= Buffer.byteLength(char);
    if (bytes < 0) break;
    prefix += char;
  }
  return prefix + marker;
}

interface Retention { paths: number; excerpts: number; json: number }

function retainHunks(path: TestEditPath, hunks: ChangedHunk[], budget: Retention, reasons: Set<TestEditReason>,
  attributed: boolean, checkTime: () => void) {
  if (!budget.excerpts || budget.json <= 0) {
    if (hunks.some(hunk => hunk.length)) reasons.add('excerpt_limit');
    return;
  }
  const safe = new Map<TestEditExcerpt, TestEditExcerpt>();
  const full = new Set<TestEditExcerpt>();
  let redacted = false;
  for (const hunk of hunks) for (const line of hunk) {
    checkTime();
    const masked = mask(line.text, true);
    const text = clip(masked);
    if (masked !== line.text) redacted = true;
    else if (text === masked) full.add(line);
    if (text !== masked) reasons.add('excerpt_limit');
    safe.set(line, { ...line, text });
  }
  if (redacted) reasons.add('redacted');
  const cues = attributed && !redacted ? testEditCues(hunks) : hunks.map(() => []);
  const order = hunks.map((hunk, index) => ({ hunk, cues: cues[index]!.filter(cue => cue.lines.every(line => full.has(line))) }))
    .sort((a, b) => Number(b.cues.length > 0) - Number(a.cues.length > 0));
  const signals = new Set<TestEditPath['signals'][number]>();
  // Reserve the maximum space a path's labels could occupy before retaining text.
  const signalReserve = jsonBytes(['possible_removal', 'possible_loosening', 'possible_bypass']) - 2;
  const signalBudget = budget.json >= signalReserve;
  if (signalBudget) budget.json -= signalReserve;
  for (const { hunk, cues } of order) {
    checkTime();
    const kept = new Set<TestEditExcerpt>();
    const keep = (lines: readonly TestEditExcerpt[]): boolean => {
      const missing = lines.filter(line => !kept.has(line));
      const bytes = missing.reduce((sum, line) => sum + jsonBytes(safe.get(line)!) + 1, 0);
      if (bytes > budget.json || missing.length > budget.excerpts) return false;
      for (const line of missing) kept.add(line);
      budget.excerpts -= missing.length;
      budget.json -= bytes;
      return true;
    };
    if (signalBudget) for (const cue of cues) {
      if (keep(cue.lines)) signals.add(cue.signal);
    }
    const before = hunk.filter(line => line.side === 'before' && !kept.has(line));
    const after = hunk.filter(line => line.side === 'after' && !kept.has(line));
    for (let index = 0; budget.excerpts && budget.json > 0 && index < Math.max(before.length, after.length); index++) {
      checkTime();
      const pair = [before[index], after[index]].filter(line => line !== undefined);
      if (!keep(pair)) for (const line of pair) keep([line]);
    }
    if (kept.size < hunk.length) reasons.add('excerpt_limit');
    if (signalBudget) for (const cue of cues) {
      if (cue.lines.every(line => kept.has(line))) signals.add(cue.signal);
    }
    for (const line of hunk) if (kept.has(line)) path.excerpts.push(safe.get(line)!);
  }
  path.signals = [...signals];
  if (signalBudget) budget.json += signalReserve - (jsonBytes(path.signals) - 2);
  else if (order.some(item => item.cues.length)) reasons.add('excerpt_limit');
}

async function validateParents(git: Git, range: RepairTestEditComparison) {
  const ids = [range.sha, range.parentSha, ...(range.merge ? [range.merge.targetSha] : [])];
  for (const id of ids) {
    if (!id || !fullGitSha.safeParse(id).success ||
        (await git(['rev-parse', '--verify', '--end-of-options', id + '^{commit}'])).toString('latin1') !== id + '\n') {
      throw new CaptureGap('range_unavailable');
    }
  }
  // Read the literal parent headers, not traversal output (which can honor grafts).
  const commit = (await git(['cat-file', 'commit', range.sha])).toString('latin1');
  const headersEnd = commit.indexOf('\n\n');
  const parents = commit.slice(0, headersEnd).split('\n').filter(line => line.startsWith('parent ')).map(line => line.slice(7));
  if (headersEnd < 0 || parents.join(' ') !== ids.slice(1).join(' ')) throw new CaptureGap('range_unavailable');
}

export async function captureTestEditEvidence(
  comparisons: readonly RepairTestEditComparison[], signal: AbortSignal, bind: BindGit
): Promise<TestEditEvidence> {
  const deadline = performance.now() + limits.timeoutMs;
  const checkTime = () => {
    if (signal.aborted || performance.now() >= deadline) throw new CaptureGap('capture_timeout');
  };
  const ordered = [...new Map(comparisons.map(range => [testEditRangeKey(range), range])).values()].sort((a, b) => a.round - b.round);
  const ranges: TestEditRange[] = ordered.map(({ round, parentSha, sha }) => ({
    round, parentSha, sha, coverage: 'unavailable', reasons: [], paths: []
  }));
  // Reserve space for every range identity and all possible omission markers.
  const allReasons = testEditReasonSchema.options;
  const overhead = jsonBytes({ version: 1, coverage: 'unavailable', reasons: allReasons,
    ranges: ranges.map(range => ({ ...range, reasons: allReasons })) });
  const budget = { paths: limits.paths, excerpts: limits.excerpts, json: limits.recordBytes - overhead } as Retention;
  if (budget.json < 0) return { version: 1, coverage: 'unavailable', reasons: ['excerpt_limit'], ranges: [] };
  const gap = (error: unknown, fallback: TestEditReason): TestEditReason =>
    signal.aborted ? 'capture_timeout' : error instanceof CaptureGap && error.reason !== 'diff_error' ? error.reason : fallback;
  let git: Git;
  try {
    const bound = await abortable(signal, () => bind(boundedGit(signal)));
    git = args => { checkTime(); return abortable(signal, () => bound(args)); };
  } catch (error) {
    const reason = gap(error, 'range_unavailable');
    for (const range of ranges) range.reasons = [reason];
    return { version: 1, coverage: 'unavailable', reasons: [reason], ranges };
  }
  for (const [index, range] of ranges.entries()) {
    const comparison = ordered[index]!;
    const reasons = new Set<TestEditReason>();
    let mergeScanned = false;
    let fallback: TestEditReason = 'range_unavailable';
    try {
      await validateParents(git, comparison);
      const scopes = comparison.merge?.paths;
      if (comparison.merge && (!scopes?.length || scopes.length > 100 ||
        scopes.some(path => !relativePath(path) || /[\uFFFD\p{C}]/u.test(path)) || new Set(scopes).size !== scopes.length)) {
        throw new CaptureGap('range_unavailable');
      }
      const conflictPaths = scopes && new Set(scopes.filter(recognizedTestEditPathV1));
      fallback = 'diff_error';
      const files = conflictPaths?.size === 0 ? [] : enumerate(await git(['--literal-pathspecs', 'diff',
        ...diffOptions, '--raw', '-z', '--abbrev=64', range.parentSha, range.sha, '--', ...(conflictPaths ?? [])]), conflictPaths, reasons, checkTime);
      if (conflictPaths?.size) {
        reasons.add('merge_attribution_uncertain');
        mergeScanned = reasons.size === 1;
      }
      for (const file of files) {
        checkTime();
        if (!budget.paths) { reasons.add('path_limit'); break; }
        const display = mask(file.path, false);
        if (display !== file.path) reasons.add('redacted');
        if (!relativePath(display)) continue;
        const path: TestEditPath = { path: display, change: file.change,
          signalSupport: supportsTestEditSignalsV1(file.path) ? 'eligible' : 'excerpts_only', signals: [], excerpts: [] };
        const cost = jsonBytes(path) + 1;
        if (cost > budget.json) { reasons.add('excerpt_limit'); continue; }
        budget.json -= cost;
        budget.paths--;
        range.paths.push(path);
        try {
          const hunks = await changedHunks(git, file, checkTime);
          retainHunks(path, hunks, budget, reasons,
            !comparison.merge && display === file.path && path.signalSupport === 'eligible', checkTime);
        } catch (error) {
          const reason = gap(error, 'diff_error');
          reasons.add(reason);
          if (reason === 'capture_timeout' || reason === 'output_limit') break;
        }
      }
    } catch (error) {
      reasons.add(gap(error, fallback));
    }
    range.reasons = [...reasons];
    range.coverage = reasons.size ? range.paths.length || mergeScanned ? 'partial' : 'unavailable' : 'complete';
  }
  const reasons = [...new Set(ranges.flatMap(range => range.reasons))];
  return { version: 1, reasons, ranges, coverage: !reasons.length ? 'complete'
    : ranges.some(range => range.coverage !== 'unavailable') ? 'partial' : 'unavailable' };
}
