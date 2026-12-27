import { projectAgentSandboxSchema, type ProjectAgentSandbox } from '@autocatalyst/api-contract';

import { transientHttpStatuses } from './request-alteration.js';

export const knownFailureReasonCodes = [
  'provider_auth_failed',
  'spec_authoring_failed',
  'issue_read_failed',
  'testing_guide_failed',
  'docs_result_missing',
  'docs_result_invalid',
  'docs_update_failed',
  'spec_review_not_configured',
  'spec_author_result_invalid',
  'spec_review_checkpoint_invalid',
  'spec_review_candidate_changed',
  'structured_result_invalid',
  'structured_result_missing',
  'structured_result_unsupported',
  'tool_policy_unsupported',
  'agent_sandbox_policy_unsupported',
  'auto_dispatch_failed',
  'runner_failed_before_terminal_result',
  'runner_close_failed',
  'workspace_provisioning_failed',
  'result_file_missing',
  'routing_table_missing',
  'routing_table_ambiguous',
  'route_not_found',
  'duplicate_route',
  'profile_not_found',
  'profile_incomplete',
  'route_mode_mismatch',
  'adapter_unavailable',
  'credential_reference_invalid',
  'role_distinct_unsatisfied',
  'mechanism_mismatch',
  'process_launch_failed',
  'codex_session_lost',
  'timeout',
  'non_transient_provider_failure',
  'skill_materialization_failed',
  'schema_validation_failed',
  'transient_provider_failure',
  'transient_provider_session_retries_exhausted',
  'reviewer_result_missing',
  'reviewer_result_invalid',
  'reviewer_feedback_settlement_failed',
  'disposition_missing',
  'disposition_invalid',
  'workflow_escalation_edge_missing',
  'checkpoint_capture_failed',
  'pr_finalize_invalid_result',
  'spec_freeze_failed',
  'candidate_unproved',
  'candidate_changed',
  'publication_unproved',
  'workspace_unavailable',
  'workspace_dirty',
  'workspace_held',
  'target_changed',
  'remote_head_changed',
  'pr_binding_changed',
  'pr_integration_conflict',
  'pr_integration_workspace_unavailable',
  'pr_target_verification_failed',
  'pr_publication_refresh_exhausted',
  'draft_create_not_supported',
  'draft_create_rejected',
  'draft_push_unconfirmed',
  'draft_create_unconfirmed',
  'draft_promotion_unconfirmed',
  'draft_target_changed',
  'draft_target_unavailable',
  'draft_target_refresh_exhausted',
  'draft_binding_changed',
  'draft_candidate_unavailable',
  'draft_provider_unavailable',
  'draft_no_longer_open',
  'draft_head_confirmation_pending',
  'pr_publication_candidate_changed',
  'pr_publication_push_unverified',
  'pull_request_closed_without_merge',
  'run_branch_missing',
  'merge_conflict',
  'repair_blocked',
  'repair_rounds_exhausted',
  'repair_exhausted',
  'repair_session_retries_exhausted',
  'repair_review_required',
  'repair_input_required',
  'verification_target_changed',
  'repair_no_change',
  'repair_execution_failed',
  'repair_workspace_held',
  'repair_workspace_unavailable',
  'repair_remote_changed',
  'repair_interrupted',
  'repair_publication_refresh_exhausted',
  'repair_push_unverified',
  'repair_integration_unavailable',
  'repair_verification_unavailable',
  'verification_failed',
  'verification_rerun_setup_failed',
  'verification_executor_unavailable',
  'verification_workspace_held',
  'verification_workspace_unavailable',
  'verification_binding_unavailable',
  'verification_declaration_corrupt',
  'verification_platform_mismatch',
  'verification_publication_custody_unavailable',
  'verification_target_unavailable',
  'verification_candidate_changed',
  'verification_integration_stale',
  'verification_evidence_unavailable',
  'verification_scratch_unavailable',
  'verification_process_state_unknown',
  'verification_interrupted',
  'verification_timeout',
  'verification_host_lock_unavailable',
  'verification_log_unavailable',
  'verification_checkout_or_log_unavailable',
  'verification_progress_failed',
  'verification_cleanup_failed',
] as const;

export type KnownFailureReasonCode = typeof knownFailureReasonCodes[number];

export const knownSafeFailurePhrases = [
  'Runner failed before terminal result.',
  'Execution failed: workspace_provisioning_failed',
  'Execution failed: result_file_missing',
  'Execution failed: result_file_unreadable',
  'Execution failed: result_json_invalid',
  'Execution failed: result_path_outside_scratch_root',
  'Execution failed: result_contract_missing',
  'Execution failed: result_contract_unknown',
  'Execution failed: schema_validation_failed',
  'Execution failed: correction_attempts_exhausted',
  'Execution failed: correction_request_failed',
  'Execution failed: normalizer_failed',
  'Execution failed: direct_port_not_configured',
  'Execution failed: direct_call_failed',
  'Execution failed: unsupported_adapter',
  'Execution failed: missing_candidate',
  'Execution failed: invalid_direct_metadata',
  'Execution failed: structured_result_missing',
  'Execution failed: structured_result_malformed',
  'Execution failed: multiple_structured_candidates',
  'Execution failed: extra_structured_output'
] as const;

export type KnownSafeFailurePhrase = typeof knownSafeFailurePhrases[number];
type AgentSandboxProvider = 'Codex' | 'Claude';
type UnsupportedAgentSandboxReason =
  `${AgentSandboxProvider} cannot enforce agentSandbox (network=${ProjectAgentSandbox['network']}, allowLocalBinding=${boolean}). The agent session did not run tools.`;
export type SanitizedFailureReason = KnownFailureReasonCode | KnownSafeFailurePhrase | UnsupportedAgentSandboxReason;

function sandboxFailureReason(provider: AgentSandboxProvider, policy: Readonly<ProjectAgentSandbox>): UnsupportedAgentSandboxReason {
  return `${provider} cannot enforce agentSandbox (network=${policy.network}, allowLocalBinding=${policy.allowLocalBinding}). The agent session did not run tools.`;
}

const sandboxFailureReasons = new Set<string>(
  (['Codex', 'Claude'] as const).flatMap(provider =>
    projectAgentSandboxSchema.shape.network.options.flatMap(network =>
      [false, true].map(allowLocalBinding => sandboxFailureReason(provider, { network, allowLocalBinding }))))
);

export class AgentSandboxPolicyUnsupportedError extends Error {
  readonly code = 'agent_sandbox_policy_unsupported';
  readonly failureReason: SanitizedFailureReason;

  constructor(provider: AgentSandboxProvider, policy: Readonly<ProjectAgentSandbox>) {
    super('The requested agent sandbox policy could not be enforced.');
    this.name = 'AgentSandboxPolicyUnsupportedError';
    this.failureReason = makeSanitizedFailureReason(sandboxFailureReason(provider, policy)) ?? this.code;
  }
}

const knownFailureReasonCodeSet = new Set<string>(knownFailureReasonCodes);
const knownSafeFailurePhraseSet = new Set<string>(knownSafeFailurePhrases);

const authCodes = new Set([
  'auth_failed',
  'authentication_error',
  'authentication_failed',
  'invalid_api_key',
  'invalid_api_key_error',
  'invalid_auth',
  'invalid_request_error_auth',
  'unauthorized',
  'unauthenticated',
  'permission_denied'
]);

const transientProviderHttpStatuses = new Set(transientHttpStatuses);

const authErrorNames = new Set([
  'AuthenticationError',
  'APIAuthenticationError',
  'UnauthorizedError',
  'PermissionDeniedError',
  'InvalidApiKeyError'
]);

export interface ProviderFailureClassificationInput {
  readonly status?: number;
  readonly statusCode?: number;
  readonly code?: unknown;
  readonly errorName?: unknown;
  readonly providerKind?: string;
}

export function makeSanitizedFailureReason(value: unknown): SanitizedFailureReason | undefined {
  if (typeof value !== 'string') return undefined;
  if (knownFailureReasonCodeSet.has(value)) return value as SanitizedFailureReason;
  if (knownSafeFailurePhraseSet.has(value)) return value as SanitizedFailureReason;
  if (sandboxFailureReasons.has(value)) return value as UnsupportedAgentSandboxReason;
  return undefined;
}

export function normalizeFailureReasonForPublicSurface(value: unknown): SanitizedFailureReason | undefined {
  if (typeof value !== 'string' || value.length === 0) return undefined;
  return makeSanitizedFailureReason(value) ?? 'runner_failed_before_terminal_result';
}

export function formatExecutionFailureReason(code: string): SanitizedFailureReason {
  if (code === 'provider_auth_failed') return 'provider_auth_failed';
  const direct = makeSanitizedFailureReason(code);
  if (direct !== undefined && knownFailureReasonCodeSet.has(direct)) return direct;
  const phrase = `Execution failed: ${code}`;
  return makeSanitizedFailureReason(phrase) ?? 'runner_failed_before_terminal_result';
}

export function classifyProviderFailure(input: ProviderFailureClassificationInput): KnownFailureReasonCode | undefined {
  const status = input.status ?? input.statusCode;
  if (status === 401) return 'provider_auth_failed';
  if (status !== undefined && transientProviderHttpStatuses.has(status)) return 'transient_provider_failure';

  const code = typeof input.code === 'string' ? input.code : undefined;
  if (code !== undefined && authCodes.has(code.toLowerCase())) return 'provider_auth_failed';

  const errorName = typeof input.errorName === 'string' ? input.errorName : undefined;
  if (errorName !== undefined && authErrorNames.has(errorName)) return 'provider_auth_failed';

  return undefined;
}

/**
 * Returns a safe subset of classification inputs for use as safeDetails.
 * Strips code/errorName unless they are in the auth allowlists so that
 * arbitrary SDK-provided strings (tokens, paths, response bodies) cannot
 * reach serialized error objects.
 */
export function filterSafeClassificationDetails(input: ProviderFailureClassificationInput): ProviderFailureClassificationInput {
  const safe: ProviderFailureClassificationInput = {};
  if (typeof input.status === 'number') (safe as Record<string, unknown>)['status'] = input.status;
  if (typeof input.statusCode === 'number') (safe as Record<string, unknown>)['statusCode'] = input.statusCode;
  if (typeof input.providerKind === 'string') (safe as Record<string, unknown>)['providerKind'] = input.providerKind;
  const code = typeof input.code === 'string' ? input.code : undefined;
  if (code !== undefined && authCodes.has(code.toLowerCase())) (safe as Record<string, unknown>)['code'] = code;
  const errorName = typeof input.errorName === 'string' ? input.errorName : undefined;
  if (errorName !== undefined && authErrorNames.has(errorName)) (safe as Record<string, unknown>)['errorName'] = errorName;
  return safe;
}

/**
 * Extracts safe structured properties from an unknown error for use in adapter
 * failure-path log calls. Only allowlisted keys and values reach the log — raw
 * err.name, err.message, response bodies, tokens, and paths are excluded.
 * Route ALL adapter failure logging through this function so no individual
 * field can bypass the allowlist and cause a sentinel regression.
 */
export function buildSafeAdapterFailureLogDetail(
  err: unknown,
  providerKind: string
): ProviderFailureClassificationInput {
  const shaped = err as { status?: unknown; statusCode?: unknown; code?: unknown; name?: unknown };
  const input: ProviderFailureClassificationInput = {
    ...(typeof shaped.status === 'number' ? { status: shaped.status } : {}),
    ...(typeof shaped.statusCode === 'number' ? { statusCode: shaped.statusCode } : {}),
    code: shaped.code,
    errorName: shaped.name,
    providerKind
  };
  return filterSafeClassificationDetails(input);
}
