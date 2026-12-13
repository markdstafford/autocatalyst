import { describe, expect, it, vi } from 'vitest';
import { projectVerificationSchema } from '@autocatalyst/api-contract';
import { readControlPlaneAppConfig } from './config.js';
import { createDeploymentVerification } from './verification-deployment.js';

const declaration = (platforms: readonly ('linux' | 'darwin' | undefined)[]) => projectVerificationSchema.parse(
  platforms.map((platform, index) => ({ name: 'Entry ' + index, command: 'exit 17', platform })));
const admit = (platforms: readonly ('linux' | 'darwin' | undefined)[], env = {}, allowHostExecution = true) => {
  const { verificationDeployment } = readControlPlaneAppConfig(['--fake-mode'], env);
  const port = createDeploymentVerification(verificationDeployment!, '/usr/bin:/bin', []);
  return port.admit!({ declaration: declaration(platforms), repoRoot: '/missing/repo', projectId: 'project', allowHostExecution });
};
const enrolled = { AUTOCATALYST_VERIFICATION_SANDBOX: 'local_ubuntu_vm' };

describe('verification deployment admission', () => {
  it.each([
    [[undefined], 0, 'guest_platform_not_explicit'],
    [['linux', undefined, 'darwin'], 1, 'guest_platform_not_explicit'],
    [['linux', 'darwin', undefined], 1, 'guest_platform_incompatible']
  ] as const)('reports the first incompatible entry in pin order (%j)', async (platforms, commandIndex, code) => {
    expect(await admit(platforms, enrolled)).toEqual({ kind: 'blocked', reason: 'verification_platform_mismatch',
      noLaunch: { code, commandIndex, name: 'Entry ' + commandIndex } });
  });

  it('blocks missing qualification, disabled enrollment, and inconsistent settings without native fallback', async () => {
    expect(await admit(['linux'], enrolled)).toMatchObject({ noLaunch: { code: 'guest_unavailable' } });
    expect(await admit([undefined], { AUTOCATALYST_VERIFICATION_SANDBOX: 'disabled' })).toMatchObject({
      noLaunch: { code: 'sandbox_disabled' }
    });
    expect(await admit([undefined], { AUTOCATALYST_VERIFICATION_QUALIFICATION_FILE: '/not-configured.json' })).toMatchObject({
      noLaunch: { code: 'sandbox_config_invalid' }
    });
    const config = { sandbox: 'none', hostFallback: 'disabled' } as const;
    const executor = createDeploymentVerification(config, '/usr/bin:/bin', []);
    const authorize = vi.fn(async () => true);
    expect(await executor.execute({ declaration: declaration([undefined]), repoRoot: '/missing/repo',
      candidateSha: 'a'.repeat(40), occurrenceId: 'step', signal: new AbortController().signal, authorize })).toMatchObject({
      outcome: 'blocked', noLaunch: { code: 'host_execution_disabled' }, phases: [{ status: 'not_run' }]
    });
    expect(authorize).not.toHaveBeenCalled();
  });

  it.runIf(process.platform === 'darwin' || process.platform === 'linux')('preserves the dedicated native opt-in, not an implicit opt-in', async () => {
    expect(await admit([undefined])).toMatchObject({ kind: 'eligible', executor: { kind: 'native', platform: process.platform } });
    expect(await admit([undefined], {}, false)).toMatchObject({ noLaunch: { code: 'no_backend' } });
  });

  it.each(['AUTOCATALYST_VERIFICATION_SANDBOX', 'AUTOCATALYST_VERIFICATION_HOST_FALLBACK'])('rejects invalid %s at startup', field => {
    expect(() => readControlPlaneAppConfig(['--fake-mode'], { [field]: 'unknown' })).toThrow(field);
  });
});
