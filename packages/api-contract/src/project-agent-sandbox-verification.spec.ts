import { describe, expect, it } from 'vitest';
import {
  agentSandboxMappingRevision, agentSandboxQualificationsAreUnique, qualifiedAgentSandboxRuntime,
  unverifiedAgentSandboxAdapters, type VerifiedCombination
} from './project-agent-sandbox-verification.js';

describe('sandbox release qualifications', () => {
  const policy = { network: 'off', allowLocalBinding: true } as const;
  const fixture: VerifiedCombination = { ...policy, mappingRevision: agentSandboxMappingRevision,
    runtime: 'codex:0.171.0:darwin:arm64', evidence: 'fixture only' };

  it('requires an unambiguous exact policy at the active mapping revision', () => {
    expect(agentSandboxQualificationsAreUnique()).toBe(true);
    expect(qualifiedAgentSandboxRuntime([fixture], policy)).toBe(fixture.runtime);
    expect(qualifiedAgentSandboxRuntime([fixture], policy, agentSandboxMappingRevision + 1)).toBeUndefined();
    const { mappingRevision: _revision, ...unversioned } = fixture;
    expect(qualifiedAgentSandboxRuntime([unversioned as VerifiedCombination], policy)).toBeUndefined();
    expect(qualifiedAgentSandboxRuntime([fixture, { ...fixture, mappingRevision: agentSandboxMappingRevision - 1 }], policy)).toBeUndefined();
    expect(qualifiedAgentSandboxRuntime([fixture], { ...policy, allowLocalBinding: false })).toBeUndefined();
  });

  it('does not qualify a native runtime from scripted evidence', () => {
    expect(unverifiedAgentSandboxAdapters(policy)).toEqual([
      'codex-app-server', 'codex-app-server-business', 'claude-agent-sdk', 'claude-agent-sdk-subscription'
    ]);
    expect(unverifiedAgentSandboxAdapters({ ...policy, allowLocalBinding: false })).toEqual([]);
  });
});

