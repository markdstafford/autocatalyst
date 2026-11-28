import { describe, expect, it } from 'vitest';

import { fontStack, normalizeFontFamily } from './fonts.js';
import { validatePreferences } from './preferences.js';

describe('font names', () => {
  it.each([
    [' \t\n ', ''],
    ['  Courier  New  ', 'Courier  New'],
    ['Éditor-字 ٣', 'Éditor-字 ٣'],
    ['𐐀'.repeat(64), '𐐀'.repeat(64)],
    ['a'.repeat(64), 'a'.repeat(64)]
  ])('normalizes %j without changing its spelling', (input, expected) => {
    expect(normalizeFontFamily(input)).toBe(expected);
  });

  it.each(['𐐀'.repeat(65), 'a'.repeat(65), 'a;b', 'a"b', "a'b", 'a{b}', 'a\tb', 'a\nb', 'a\u00a0b', 42])(
    'rejects %j',
    (input) => expect(normalizeFontFamily(input)).toBeUndefined()
  );

  it.each(['inter', 'system', 'fira-code', 'system-mono'])('treats %s as a literal family', (name) => {
    expect(validatePreferences({ bodyFont: name, monoFont: name })).toMatchObject({ bodyFont: name, monoFont: name });
    expect(fontStack('bodyFont', name)).toBe(`"${name}", "Inter Variable", ui-sans-serif, system-ui, sans-serif`);
    expect(fontStack('monoFont', name)).toBe(`"${name}", "Fira Code", ui-monospace, monospace`);
  });

  it('falls back independently for malformed persisted fonts', () => {
    expect(validatePreferences({ bodyFont: 42, monoFont: '  Courier New ' }))
      .toMatchObject({ bodyFont: '', monoFont: 'Courier New' });
    expect(validatePreferences({ bodyFont: 'Georgia', monoFont: 'a;b' }))
      .toMatchObject({ bodyFont: 'Georgia', monoFont: '' });
  });
});
