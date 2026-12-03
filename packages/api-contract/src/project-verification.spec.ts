import { expect, it } from 'vitest';
import { updateProjectRequestSchema } from './project.js';
import { projectVerificationSchema } from './project-verification.js';

it('normalizes defaults and check names without rewriting shell text', () => {
  const parsed = projectVerificationSchema.parse([{ name: '  Build  ', command: '  make build ', setup: { command: 'make deps' } }]);
  expect(parsed).toEqual([{ name: 'Build', command: '  make build ', timeoutSeconds: 900,
    setup: { command: 'make deps', timeoutSeconds: 300 } }]);
});

it('rejects invalid declarations and distinguishes clearing from omission', () => {
  for (const input of [[], [{ name: 'a', command: 'true' }, { name: ' a ', command: 'true' }],
    [{ name: 'a', command: ' \n ' }], [{ name: 'a', command: 'echo\0' }], [{ name: 'a', command: 'ls', setup: { command: 'ls', extra: 1 } }]]) {
    expect(projectVerificationSchema.safeParse(input).success).toBe(false);
  }
  expect(updateProjectRequestSchema.parse({ verification: null })).toEqual({ verification: null });
  expect(updateProjectRequestSchema.parse({ allowUnsandboxedHostVerification: false })).toEqual({ allowUnsandboxedHostVerification: false });
  expect(updateProjectRequestSchema.safeParse({ allowUnsandboxedHostVerification: null }).success).toBe(false);
});

it('allows twenty checks with default setup and check timeouts', () => {
  const entries = Array.from({ length: 20 }, (_, i) => ({ name: 'check ' + i, command: 'true', setup: { command: 'true' } }));
  expect(projectVerificationSchema.parse(entries)).toHaveLength(20);
});
