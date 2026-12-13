import type { ProjectAgentSandbox } from './project.js';

/** Bump when native enforcement changes; retire or requalify affected rows. */
export const agentSandboxMappingRevision = 1;

export type VerifiedCombination = Readonly<ProjectAgentSandbox> & {
  readonly mappingRevision: number;
  readonly runtime: string;
  readonly evidence: string;
};

// Release data, not configuration. Add a row only after the operator records
// live evidence for this exact adapter, mapping, and runtime identity.
const verifiedCombinations = {
  'codex-app-server': [],
  'codex-app-server-business': [],
  'claude-agent-sdk': [],
  'claude-agent-sdk-subscription': []
} as const satisfies Record<string, readonly VerifiedCombination[]>;

export function verifiedAgentSandboxRuntime(adapter: string, policy: Readonly<ProjectAgentSandbox>): string | undefined {
  if (!Object.hasOwn(verifiedCombinations, adapter)) return undefined;
  const entries: readonly VerifiedCombination[] = verifiedCombinations[adapter as keyof typeof verifiedCombinations];
  return qualifiedAgentSandboxRuntime(entries, policy);
}

/** Fail closed on ambiguity, even if only one of the matching rows has the active revision. */
export function qualifiedAgentSandboxRuntime(
  entries: readonly VerifiedCombination[], policy: Readonly<ProjectAgentSandbox>,
  activeRevision = agentSandboxMappingRevision
): string | undefined {
  const matches = entries.filter(entry => entry.network === policy.network && entry.allowLocalBinding === policy.allowLocalBinding);
  return matches.length === 1 && matches[0]?.mappingRevision === activeRevision ? matches[0].runtime : undefined;
}

export function agentSandboxQualificationsAreUnique(): boolean {
  return Object.values(verifiedCombinations).every((entries: readonly VerifiedCombination[]) =>
    new Set(entries.map(entry => JSON.stringify([entry.network, entry.allowLocalBinding]))).size === entries.length);
}

export function unverifiedAgentSandboxAdapters(policy: Readonly<ProjectAgentSandbox>): readonly string[] {
  if (policy.network === 'off' && !policy.allowLocalBinding) return [];
  return Object.keys(verifiedCombinations).filter(adapter => verifiedAgentSandboxRuntime(adapter, policy) === undefined);
}
