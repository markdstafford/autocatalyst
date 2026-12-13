import type { ProjectAgentSandbox } from '@autocatalyst/api-contract';

/** Exact hosts for npm metadata/tarballs and crates.io API, sparse index, and crate downloads. */
export const agentSandboxRegistryHosts = Object.freeze([
  'registry.npmjs.org', 'crates.io', 'index.crates.io', 'static.crates.io'
] as const);

export type AgentSandboxAccessMode = 'read_only' | 'write';

/** Native launcher handoff; never resolved from model inputs or profile settings. */
export interface CandidateAgentSandbox {
  readonly policy: Readonly<ProjectAgentSandbox>;
  /** Production always supplies the exact qualified runtime; operator probes do not. */
  readonly verifiedRuntime?: string;
}

/** Bump with native mapping changes so retained sessions cannot reuse obsolete rules. */
export const agentSandboxMappingRevision = 1;

const defaultPolicy = Object.freeze({ network: 'off', allowLocalBinding: false } as const);

/** Only an explicitly writable implementer invocation may use a project opt-in. */
export function resolveAgentSandboxPolicy(
  requested: Readonly<ProjectAgentSandbox> | undefined,
  role: string | undefined,
  accessMode: AgentSandboxAccessMode | undefined
): Readonly<ProjectAgentSandbox> {
  return (role === 'implementer' && accessMode === 'write' ? requested : undefined) ?? defaultPolicy;
}

export function hasAgentSandboxOptIn(policy: Readonly<ProjectAgentSandbox>): boolean {
  return policy.network !== 'off' || policy.allowLocalBinding;
}
