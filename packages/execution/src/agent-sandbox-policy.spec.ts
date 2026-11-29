import { describe, expect, it } from 'vitest';

import { agentSandboxRegistryHosts, hasAgentSandboxOptIn, resolveAgentSandboxPolicy } from './agent-sandbox-policy.js';

const off = { network: 'off', allowLocalBinding: false };
const settings = [
  undefined,
  ...(['off', 'registries', 'full'] as const).flatMap(network =>
    [false, true].map(allowLocalBinding => ({ network, allowLocalBinding })))
];

describe('agent sandbox policy', () => {
  it.each(settings.map(setting => ({ setting })))('caps request $setting by explicit role and access mode', ({ setting }) => {
    const expected = setting ?? off;
    const policy = resolveAgentSandboxPolicy(setting, 'implementer', 'write');
    expect(policy).toEqual(expected);
    expect(hasAgentSandboxOptIn(policy)).toBe(expected.network !== 'off' || expected.allowLocalBinding);
    expect(resolveAgentSandboxPolicy(setting, 'implementer', 'read_only')).toEqual(off);
    expect(resolveAgentSandboxPolicy(setting, 'implementer', undefined)).toEqual(off);
    expect(resolveAgentSandboxPolicy(setting, 'reviewer', 'write')).toEqual(off);
    expect(resolveAgentSandboxPolicy(setting, 'unknown', 'write')).toEqual(off);
    expect(resolveAgentSandboxPolicy(setting, undefined, 'write')).toEqual(off);
  });

  it('owns the exact registry destinations with no wildcard or IP entries', () => {
    expect(agentSandboxRegistryHosts).toEqual(['registry.npmjs.org', 'crates.io', 'index.crates.io', 'static.crates.io']);
  });
});
