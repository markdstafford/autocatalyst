// Hosted qualification only. Copy temporarily into one selected project's src/.
import { expect, test } from 'vitest';

test('reports a neutral transcript marker', () => {
  const markers = Array.from({ length: 4096 }, (_, n) =>
    `CI_TRANSCRIPT_${String(n).padStart(4, '0')}: ${'x'.repeat(48)}`).join('\n');
  console.log(markers);
  console.error('CI_TRANSCRIPT_STDERR');
  expect(1, 'CI_TRANSCRIPT_FINAL_ASSERTION').toBe(2);
});
