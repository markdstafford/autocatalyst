import { describe, expect, it } from 'vitest';
import { parseDocsDiff } from './docs-diff.js';

const oldHash = 'a'.repeat(40);
const newHash = 'b'.repeat(40);
const nul = '0'.repeat(40);
const emptyBlob = 'e69de29bb2d1d6434b8b29ae775ad8c2e48c5391';

describe('manifest-based documentation diff', () => {
  it('matches spaces, escaped and UTF-8 paths and keeps delimiter-like lines inside hunks', () => {
    const space = 'context-human/contains b/space.md';
    const quoted = 'context-human/café "notes".md';
    const escaped = 'context-human/caf\\303\\251 \\"notes\\".md';
    const removed = 'context-human/old.md';
    const changed = [
      'diff --git a/' + space + ' b/' + space, 'index ' + oldHash + '..' + newHash + ' 100644',
      '--- a/' + space + '\t', '+++ b/' + space + '\t', '@@ -1,2 +1,2 @@',
      ' diff --git a/foo b/foo', '-@@ old', '+<img src=x onerror=alert(1)>', '\\ No newline at end of file', ''
    ].join('\n');
    const added = [
      'diff --git "a/' + escaped + '" "b/' + escaped + '"', 'new file mode 100644', 'index ' + nul + '..' + newHash,
      '--- /dev/null', '+++ "b/' + escaped + '"', '@@ -0,0 +1 @@', '+diff --git a/foo b/foo', ''
    ].join('\n');
    const deleted = [
      'diff --git a/' + removed + ' b/' + removed, 'deleted file mode 100644', 'index ' + oldHash + '..' + nul,
      '--- a/' + removed, '+++ /dev/null', '@@ -1 +0,0 @@', '-old', ''
    ].join('\n');
    const files = [{ path: space, operation: 'replace' }, { path: quoted, operation: 'add' }, { path: removed, operation: 'delete' }] as const;
    expect(parseDocsDiff({ files: [...files], diff: deleted + added + changed })).toEqual([
      { ...files[0], diff: changed }, { ...files[1], diff: added }, { ...files[2], diff: deleted }
    ]);
    expect(parseDocsDiff({ files: [...files], diff: deleted + added.replaceAll(escaped, escaped.replace('\\303\\251', 'é')) + changed }))
      .not.toBeNull();
    expect(parseDocsDiff({ files: [...files], diff: deleted + added + changed.replace('+<img src=x onerror=alert(1)>\n', '') })).toBeNull();
    expect(parseDocsDiff({ files: [...files], diff: added + added + changed })).toBeNull();
    expect(parseDocsDiff({ files: [files[0]], diff: changed + deleted })).toBeNull();
    expect(parseDocsDiff({ files: [files[1]], diff: added.replace('+++ "b/', '+++ "z/') })).toBeNull();
  });

  it('distinguishes legitimate empty proposals or empty files from missing hunks', () => {
    expect(parseDocsDiff({ files: [], diff: '' })).toEqual([]);
    const files = [{ path: 'context-human/empty.md', operation: 'add' as const }];
    const diff = 'diff --git a/context-human/empty.md b/context-human/empty.md\nnew file mode 100644\nindex ' + nul + '..' + emptyBlob + '\n';
    expect(parseDocsDiff({ files, diff })).toEqual([{ ...files[0], diff }]);
    expect(parseDocsDiff({ files, diff: diff.replace(emptyBlob, newHash) })).toBeNull();
    expect(parseDocsDiff({ files, diff: '' })).toBeNull();
  });
});
