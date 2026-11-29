import type { RunDocDiffProposal } from '@autocatalyst/api-contract';

export type DocsDiffFile = RunDocDiffProposal['files'][number] & { readonly diff: string };

const encoder = new TextEncoder();
const emptyBlobIds = new Set([
  'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391',
  '473a0f4c3be8a93681a267e3b1e9a7dcda1185436fe141f7749120a303721813'
]);

/** Git C-quotes the complete a/ or b/ path; core.quotePath may leave UTF-8 literal. */
function gitPaths(prefix: string, path: string): string[] {
  const full = prefix + path;
  const quote = (escapeHigh: boolean) => {
    const escapes: Record<string, string> = {
      '\x07': '\\a', '\b': '\\b', '\t': '\\t', '\n': '\\n', '\v': '\\v',
      '\f': '\\f', '\r': '\\r', '"': '\\"', '\\': '\\\\'
    };
    let quoted = false;
    const contents = Array.from(full, char => {
      if (escapes[char] !== undefined) {
        quoted = true;
        return escapes[char];
      }
      const code = char.codePointAt(0)!;
      if (code < 32 || code === 127 || (escapeHigh && code >= 128)) {
        quoted = true;
        return Array.from(encoder.encode(char), byte => '\\' + byte.toString(8).padStart(3, '0')).join('');
      }
      return char;
    }).join('');
    return quoted ? '"' + contents + '"' : contents;
  };
  return [...new Set([quote(true), quote(false)])];
}

/**
 * Recognize exactly the text-only, no-rename Git blocks the host produces.
 * Match both path fields to one manifest entry instead of splitting at spaces.
 * Count hunk lines so a truncated or foreign block never authorizes a mutation.
 */
export function parseDocsDiff({ files, diff }: Pick<RunDocDiffProposal, 'files' | 'diff'>): DocsDiffFile[] | null {
  if (diff === '') return files.length === 0 ? [] : null;
  if (!diff.endsWith('\n')) return null;
  const headerMap = new Map<string, { file: typeof files[number]; old: string; next: string }>();
  const names = new Set<string>();
  for (const file of files) {
    if (names.has(file.path)) return null;
    names.add(file.path);
    const old = gitPaths('a/', file.path);
    const next = gitPaths('b/', file.path);
    for (const [index, a] of old.entries()) {
      const b = next[index];
      if (b === undefined) return null;
      headerMap.set('diff --git ' + a + ' ' + b, { file, old: a, next: b });
    }
  }
  const lines = diff.slice(0, -1).split('\n');
  const blocks = new Map<string, DocsDiffFile>();
  let i = 0;
  const marker = '\\ No newline at end of file';
  while (i < lines.length) {
    const start = i;
    const block = headerMap.get(lines[i++]!);
    if (!block || blocks.has(block.file.path)) return null;
    const operation = block.file.operation;
    if (operation !== 'replace') {
      const mode = operation === 'add' ? 'new file mode ' : 'deleted file mode ';
      if (!['100644', '100755'].some(value => lines[i] === mode + value)) return null;
      i++;
    }
    const index = /^index ([a-f0-9]{40}|[a-f0-9]{64})\.\.([a-f0-9]{40}|[a-f0-9]{64})( 100(?:644|755))?$/u.exec(lines[i++] ?? '');
    if (!index || index[1]!.length !== index[2]!.length ||
        /^0+$/u.test(index[1]!) !== (operation === 'add') ||
        /^0+$/u.test(index[2]!) !== (operation === 'delete') ||
        Boolean(index[3]) !== (operation === 'replace')) return null;
    if (lines[i]?.startsWith('--- ')) {
      const label = (prefix: string, path: string, absent: boolean, line: string | undefined) =>
        absent ? line === prefix + '/dev/null' : line === prefix + path || (!path.startsWith('"') && line === prefix + path + '\t');
      if (!label('--- ', block.old, operation === 'add', lines[i++]) ||
          !label('+++ ', block.next, operation === 'delete', lines[i++])) return null;
      let hunks = 0;
      let changed = false;
      while (lines[i]?.startsWith('@@ ')) {
        const hunk = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@(?: [^\n]*)?$/u.exec(lines[i++]!);
        if (!hunk) return null;
        hunks++;
        let before = Number(hunk[1] ?? 1);
        let after = Number(hunk[2] ?? 1);
        if (!Number.isSafeInteger(before) || !Number.isSafeInteger(after) || before + after === 0 ||
            (operation === 'add' && before !== 0) || (operation === 'delete' && after !== 0)) return null;
        while (before > 0 || after > 0) {
          const prefix = lines[i++]?.[0];
          if (prefix === undefined || ![' ', '-', '+'].includes(prefix)) return null;
          if (prefix !== '+') before--;
          if (prefix !== '-') after--;
          if (prefix !== ' ') changed = true;
          if (before < 0 || after < 0) return null;
          if (lines[i] === marker) i++;
        }
      }
      if (hunks === 0 || !changed) return null;
    } else if (operation === 'replace' || !emptyBlobIds.has(index[operation === 'add' ? 2 : 1]!)) {
      return null;
    }
    blocks.set(block.file.path, { ...block.file, diff: lines.slice(start, i).join('\n') + '\n' });
  }
  return blocks.size === files.length ? files.map(file => blocks.get(file.path)!) : null;
}
