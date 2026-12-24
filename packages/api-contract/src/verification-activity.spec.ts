import { expect, it } from 'vitest';
import { verificationActivitySchema, verificationLogQuerySchema } from './verification-activity.js';

it('keeps distinct attempts and treats a legacy row as attempt one for uniqueness', () => {
  const phase = { commandIndex: 0, name: 'check', phase: 'check', status: 'failed' };
  const activity = { kind: 'project_verification', key: 'step', timestamp: '2026-12-24T00:00:00Z',
    placement: 'after_build', outcome: 'blocked' };
  const newer = { ...phase, attempt: 3, status: 'interrupted', partial: true };
  expect(verificationActivitySchema.parse({ ...activity, phases: [phase, newer] }).phases).toEqual([phase, newer]);
  expect(verificationActivitySchema.safeParse({ ...activity, phases: [phase, { ...phase, attempt: 1 }] }).success).toBe(false);
});

it('uses attempt one for old URLs and accepts only positive safe decimal integers', () => {
  expect(verificationLogQuerySchema.parse({})).toEqual({ phase: 'check', attempt: '1' });
  expect(verificationLogQuerySchema.parse({ phase: 'setup', attempt: '2' })).toEqual({ phase: 'setup', attempt: '2' });
  for (const attempt of ['0', '-2', '2e0', '2.0', ' 2', '9007199254740992', ['2', '3']]) {
    expect(verificationLogQuerySchema.safeParse({ attempt }).success).toBe(false);
  }
});
