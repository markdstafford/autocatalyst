import type { NativeProcessIdentity, VerificationPlaces } from './verification-place.js';
import { admitNativeVerification, unstartedPhases, type VerificationAdmission, type VerificationExecutionPort } from '@autocatalyst/core';
import type { VerificationNoLaunch } from '@autocatalyst/api-contract';
import type { VerificationDeploymentConfig } from './config.js';
import { createNativeVerification } from './native-verification.js';
import { executeVmVerification } from './verification-vm.js';
import { VmQualificationPolicy, vmExecutorIdentity } from './verification-vm-qualification.js';

function unavailable(code: Exclude<VerificationNoLaunch, { name: string }>['code']): Extract<VerificationAdmission, { kind: 'blocked' }> {
  return { kind: 'blocked', reason: 'verification_executor_unavailable', noLaunch: { code } };
}

export function createDeploymentVerification(config: VerificationDeploymentConfig, toolchainPath: string, roots: readonly string[],
  warn?: Parameters<typeof createNativeVerification>[1], places?: VerificationPlaces, identity?: NativeProcessIdentity,
  sleep?: Parameters<typeof createNativeVerification>[4]) {
  const native = createNativeVerification(toolchainPath, warn, places, identity, sleep);
  const policy = config.sandbox === 'local_ubuntu_vm' ? new VmQualificationPolicy(config.qualificationFile, roots) : undefined;
  const admit: NonNullable<VerificationExecutionPort['admit']> = async input => {
    if (config.sandbox === 'disabled') return unavailable('sandbox_disabled');
    if (policy) {
      const index = input.declaration.findIndex(entry => entry.platform !== 'linux');
      if (index !== -1) {
        const entry = input.declaration[index]!;
        return { kind: 'blocked', reason: 'verification_platform_mismatch', noLaunch: {
          code: entry.platform === undefined ? 'guest_platform_not_explicit' : 'guest_platform_incompatible',
          commandIndex: index, name: entry.name
        } };
      }
      const qualification = await policy.current();
      if (typeof qualification === 'string') return unavailable(qualification);
      const staged = await policy.staged(input, qualification).catch(() => undefined);
      if (!staged) return unavailable('staging_unavailable');
      return { kind: 'eligible', executor: vmExecutorIdentity(qualification, staged) };
    }
    if (config.qualificationFile !== undefined) return unavailable('sandbox_config_invalid');
    if (config.hostFallback === 'disabled') return unavailable('host_execution_disabled');
    return native.platform === 'darwin' || native.platform === 'linux'
      ? admitNativeVerification(native.platform, input) : unavailable('no_backend');
  };

  const executor: VerificationExecutionPort = {
    ...native, platform: policy ? 'linux' : native.platform, admit,
    async execute(input) {
      // Enforce enrollment again at the execution boundary, not just in the
      // orchestrator. Native logs and existing leases remain readable in every mode.
      if (policy) return executeVmVerification(input, policy);
      if (config.sandbox === 'disabled' || config.qualificationFile !== undefined || config.hostFallback === 'disabled') {
        return { outcome: 'blocked', reason: 'verification_executor_unavailable', phases: unstartedPhases(input.declaration),
          noLaunch: { code: config.sandbox === 'disabled' ? 'sandbox_disabled' : config.qualificationFile !== undefined
            ? 'sandbox_config_invalid' : 'host_execution_disabled' } };
      }
      return native.execute(input);
    }
  };
  return executor;
}
