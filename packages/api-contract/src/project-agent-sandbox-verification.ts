import type { ProjectAgentSandbox } from './project.js';

type VerifiedCombination = Readonly<ProjectAgentSandbox> & {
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
  return entries.find(entry => entry.network === policy.network && entry.allowLocalBinding === policy.allowLocalBinding)?.runtime;
}

export function unverifiedAgentSandboxAdapters(policy: Readonly<ProjectAgentSandbox>): readonly string[] {
  if (policy.network === 'off' && !policy.allowLocalBinding) return [];
  return Object.keys(verifiedCombinations).filter(adapter => verifiedAgentSandboxRuntime(adapter, policy) === undefined);
}
