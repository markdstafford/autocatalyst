export const executionPackageName = '@autocatalyst/execution' as const;

export {
  createNoopAgentModelMemoryStore,
  type AgentModelMemoryContinuity,
  type AgentModelMemoryStore,
  type AgentModelMemorySnapshot
} from './agent-model-memory.js';

export { createScratchAgentModelMemoryStore, type ScratchModelMemoryOptions } from './scratch-model-memory.js';

export {
  runtimeSkillsCatalog,
  runtimeSkillsCatalogRoot,
  type RuntimeSkillCatalogEntry
} from './skills/catalog.js';

export {
  SkillCatalogResolutionError,
  validateSkillCatalog,
  resolveCatalogAssetPath,
  resolveSkills,
  type SkillCatalogResolutionErrorCode,
  type ValidateSkillCatalogInput,
  type ValidatedRuntimeSkillCatalogEntry,
  type ResolveSkillsOptions
} from './skills/skill-resolver.js';

export {
  createStepResultContractRegistry,
  createSpecAuthorResultContract,
  createReviewedSpecAuthorResultContract,
  createSpecReviewerResultContract,
  REVIEWED_SPEC_AUTHOR_SCHEMA_ID,
  createPullRequestFinalizeResultContract,
  resolveStepResultContract,
  registerSpecAuthorResultContract,
  registerReviewerResultContract,
  registerImplementerDispositionsResultContract,
  registerPullRequestFinalizeResultContract,
  SPEC_AUTHOR_SCHEMA_ID,
  REVIEWER_RESULT_SCHEMA_ID,
  IMPLEMENTER_DISPOSITIONS_SCHEMA_ID,
  REPAIR_IMPLEMENTER_SCHEMA_ID,
  REPAIR_REVIEWER_SCHEMA_ID,
  PR_FINALIZE_SCHEMA_ID,
  createTestingGuideResultContract,
  createDocsUpdateResultContract,
  SYSTEM_SPEC_AUTHOR_SPECCED_BY,
  stampSpecAuthorResultIdentity,
  type StepResultContractDefinition,
  type StepResultContractRegistry,
  type StepResultContractResolver,
  type StepResultContractResolution,
  type StepResultContractResolutionFailure,
  type SpecAuthorResultContractOptions,
  type PullRequestFinalizeResultContractOptions
} from './result-contracts.js';

export {
  validateStepResult,
  defaultStepResultCorrectionMaxAttempts,
  type ValidateStepResultInput,
  type StepResultValidationOutcome,
  type StepResultValidationSuccess,
  type StepResultValidationFailure,
  type StepResultValidationFailureCode,
  type ResultValidationIssue,
  type ResultToleranceEvent,
  type ResultDegradationPolicy
} from './result-tolerance.js';

export {
  createResultNormalizerRegistry,
  defaultResultNormalizers,
  reviewerResultNormalizer,
  reviewerNullFindingsNormalizer,
  implementerDispositionsNullStripNormalizer,
  prFinalizeNullStripNormalizer,
  createSpecAuthorFrontmatterNormalizer,
  prFinalizeCleanResultNormalizer,
  createFilenameAliasNormalizer,
  createUrlWrappedIdentifierNormalizer,
  type ResultNormalizer,
  type ResultNormalizerInput,
  type ResultNormalizerOutcome,
  type ResultNormalizerRegistry,
  type FilenameAliasNormalizerOptions,
  type UrlWrappedIdentifierNormalizerOptions
} from './result-normalizers.js';

export {
  buildResultCorrectionRequest,
  createNoopResultCorrectionRequester,
  type ResultCorrectionRequester,
  type ResultCorrectionRequest,
  type ResultCorrectionRequestInput
} from './result-correction.js';

export {
  readScratchStepResultFile,
  writeScratchStepResultFile,
  resolveScratchRootCandidatePath,
  type ReadScratchStepResultFileInput,
  type WriteScratchStepResultFileInput,
  type StepResultFileReadOutcome,
  type StepResultFileReadSuccess,
  type StepResultFileReadFailure,
  type StepResultFileErrorCode,
  type StepResultFileWriteErrorCode,
  type StepResultFileWriteOutcome,
  type StepResultFileWriteSuccess,
  type StepResultFileWriteFailure
} from './result-file.js';

export {
  createStructuredAgentResultCapture,
  assertSerializableStructuredResult,
  isReviewedSpecCapture,
  decodeSpecRoleProviderResult,
  decodeTestingGuideOpenAIResult,
  isTestingGuideCapture,
  type StructuredAgentResultCapture,
  type StructuredAgentResultCaptureMechanism,
  type CreateStructuredAgentResultCaptureInput,
  type StructuredAgentResultCaptureResolution,
  type StructuredAgentResultCaptureResolutionSuccess,
  type StructuredAgentResultCaptureResolutionSkipped,
  type StructuredAgentResultCaptureResolutionFailure
} from './structured-result-capture.js';

export { StubRunner, type StubRunnerOptions } from './stub-runner.js';

export {
  runnerProgressToolNameSchema,
  updatePlanToolInputSchema,
  reportProgressToolInputSchema,
  notifyToolInputSchema,
  type RunnerProgressToolName,
  type UpdatePlanToolInput,
  type ReportProgressToolInput,
  type NotifyToolInput
} from './runner-progress-tools.js';

export {
  createExecutionMaterializer,
  type ExecutionMaterializer,
  type ExecutionMaterializerOptions
} from './internal/execution-materializer.js';

export {
  RunnerProtocolError,
  type Runner,
  type RunnerCloseResult,
  type RunnerProtocolErrorCode,
  type RunnerRunInput,
  type RunnerSessionMetadata
} from './runner.js';

export {
  ExecutionMaterializationError,
  type ExecutionMaterializationErrorCode,
  type MaterializedExecutionEnvironment,
  type MaterializedSkillIntent,
  type MaterializedWorkspace
} from './materialized-environment.js';

export {
  agentSandboxRegistryHosts,
  agentSandboxMappingRevision,
  type CandidateAgentSandbox,
  hasAgentSandboxOptIn,
  resolveAgentSandboxPolicy,
  type AgentSandboxAccessMode
} from './agent-sandbox-policy.js';

export {
  sanitizeSecretResolutionCause,
  type ExecutionSecretResolver
} from './secret-resolver.js';

export {
  applyRequestAlteration,
  buildClaudeProcessLaunchEnvironment,
  claudeProviderOwnedEnvironmentVariables,
  defaultMaxRetries,
  defaultRequestTimeoutMs,
  isTransientProviderFailure,
  maximumMaxRetries,
  maximumRequestTimeoutMs,
  PROXY_RETRY_BUDGET_MS,
  ProviderAlterationError,
  redactProcessLaunchConfigForLog,
  redactProviderRequestForLog,
  redactProviderResponseForLog,
  resolveProxyRetryBudget,
  transientHttpStatuses,
  validateHttpHeaderName,
  type AlteredProviderRequest,
  type ClaudeProcessLaunchInput,
  type ClaudeProcessLaunchResult,
  type ProviderAlterationErrorCode,
  type ProviderCapabilityDegradation,
  type ProviderRequest,
  type RedactProcessLaunchConfigInput,
  type RedactProviderRequestInput,
  type RedactProviderResponseInput,
  type RequestAlterationOptions,
  type ResolvedProxyRetryBudget,
  type RetryPolicy
} from './request-alteration.js';

export {
  ProviderConfigurationError,
  CodexSessionError,
  type CodexSessionStage,
  type CodexSessionFailureKind,
  ProviderConnectionError,
  ProviderProtocolError,
  UnsupportedProviderCapabilityError,
  type AgentConnection,
  type AgentConnectionTelemetryContext,
  type AgentProviderAdapter,
  type AgentProviderSession,
  type AgentProviderSessionInput,
  type AgentProviderSessionMetadata,
  type AgentTokenUsage,
  type ProcessLaunchConfig,
  type ProcessLaunchConfigInput,
  type ProviderConfigurationErrorCode,
  type ProviderConnectionErrorCode,
  type ProviderConnectionMechanism,
  type ProviderFetchTransport,
  type ProviderProtocolErrorCode,
  type ResolvedAgentCredentialReference,
  type ResolvedAgentRunnerProfile,
  type RunnerProfileMode,
  type UnsupportedProviderCapabilityErrorCode
} from './agent-provider-adapter.js';

export {
  DirectProviderProtocolError,
  DirectResultValidationError,
  type DirectCallRequest,
  type DirectProviderAdapter,
  type DirectProviderCallInput,
  type DirectProviderCallMetadata,
  type DirectProviderCallResult,
  type DirectProviderProtocolErrorCode,
  type DirectResultValidationConfig,
  type DirectResultValidationOutcome,
  type DirectResultValidationSuccess
} from './direct-provider-adapter.js';

export {
  createAgentConnection,
  type AgentConnectionFactoryOptions,
  type ProviderConnectionLogger,
  type ProviderCredentialResolver
} from './connection.js';

export {
  createAgentOrchestratorRunner,
  type AgentOrchestratorTelemetryEmitter,
  type CreateAgentOrchestratorRunnerOptions
} from './agent-orchestrator-runner.js';

export {
  createDirectOrchestrator,
  type CreateDirectOrchestratorOptions,
  type DirectOrchestrator,
  type DirectOrchestratorCallResult,
  type DirectOrchestratorSessionTelemetry,
  type DirectOrchestratorLogger,
  type DirectOrchestratorTelemetryEmitter
} from './direct-orchestrator.js';

export {
  getAgentProviderAdapterKey,
  createAgentRunnerFactory,
  type AgentProviderAdapterRegistry,
  type AgentProfileResolution,
  type AgentRunnerFactoryInput,
  type AgentRunnerFactory,
  type CreateAgentRunnerFactoryOptions
} from './runner-dispatch.js';

export {
  getDirectProviderAdapterKey,
  createDirectProviderAdapterRegistry,
  createDirectCallFactory,
  type DirectProviderAdapterRegistry,
  type DirectProfileResolution,
  type DirectCallFactoryInput,
  type DirectCallFactory,
  type CreateDirectCallFactoryOptions
} from './direct-runner-dispatch.js';

export {
  cancellationTerminal,
  createExecutionEntryPoint,
  PreTerminalRunnerFailure,
  type CreateExecutionEntryPointOptions,
  type ExecutionEntryPoint,
  type ExecutionEntryPointInput
} from './execution-entry-point.js';

export type {
  ExecutionResultValidationConfig,
  ExecutionResultValidationResolver,
  NoExecutionResultValidationConfig,
  ScratchFileExecutionResultValidationConfig
} from './execution-entry-point.js';

export {
  executionTerminalResultEventSchema,
  executionBoundaryEventSchema,
  validateExecutionBoundaryEvent,
  validateExecutionBoundaryEventStream,
  type ExecutionTerminalResultEvent,
  type ExecutionBoundaryEvent
} from './execution-boundary-events.js';

export {
  WorkspaceProvisioningError,
  WorkspacePruneError,
  WorkspaceTeardownError,
  provisionWorkspace,
  pruneWorkspacePath,
  redactWorkspaceDiagnostic,
  summarizeWorkspaceCause,
  teardownWorkspace
} from './workspace.js';
export type {
  ExistingWorkspaceBehavior,
  ImplementingWorkspaceRunKind,
  PruneWorkspacePathRequest,
  ProvisionWorkspaceRequest,
  ProvisionWorkspaceResult,
  WorkspaceMaterializationBase,
  WorkspaceProvisioningOutcome,
  TeardownWorkspaceRequest,
  WorkspaceBranchAction,
  WorkspaceBranchResult,
  WorkspaceCheckpointAction,
  WorkspaceCheckpointResult,
  WorkspaceErrorCauseSummary,
  WorkspacePruneErrorCode,
  WorkspacePruneErrorContext,
  WorkspacePruneMode,
  WorkspacePruneResult,
  WorkspacePruneStatus,
  WorkspacePrunePurpose,
  WorkspaceProvisioningErrorCauseSummary,
  WorkspaceProvisioningErrorCode,
  WorkspaceProvisioningErrorContext,
  WorkspaceProvisioningRoots,
  WorkspaceProvisioningShape,
  WorkspaceRunKind,
  WorkspaceTeardownErrorCode,
  WorkspaceTeardownErrorContext,
  WorkspaceTeardownOutcome,
  WorkspaceTeardownPruneResult,
  WorkspaceTeardownResult,
  WorkspaceTerminalStep
} from './workspace.js';

export {
  AgentSandboxPolicyUnsupportedError,
  buildSafeAdapterFailureLogDetail,
  classifyProviderFailure,
  filterSafeClassificationDetails,
  formatExecutionFailureReason,
  knownFailureReasonCodes,
  knownSafeFailurePhrases,
  makeSanitizedFailureReason,
  normalizeFailureReasonForPublicSurface,
  type KnownFailureReasonCode,
  type KnownSafeFailurePhrase,
  type ProviderFailureClassificationInput,
  type SanitizedFailureReason
} from './failure-reasons.js';

export {
  ClassifiedProviderFailureError,
  isClassifiedProviderFailureError
} from './errors.js';

export {
  ProviderSchemaProjectionError,
  projectStepResultSchemaForProvider,
  type ProviderSchemaProjectionTarget,
  type ProviderStructuredOutputSchema,
  type ProviderSchemaProjection
} from './provider-schema-projection.js';

export {
  createLoopbackProxy,
  type LoopbackProxyHandle,
  type LoopbackProxyOptions,
  type ProxyUpstreamFailureOutcome,
  type ProxyUpstreamFailureRecord
} from './loopback-proxy.js';

export {
  anthropicUsageTokens, compactUsageGroups, normalizeOpenAIResponse, normalizeSessionUsage,
  openAIUsageTokens, usageBillingKey, usageCount, usageGroup, usageRecord, type NativeUsageAnomaly
} from './usage-normalization.js';

export * from './native-conversation.js';
export {
  acquireNativeHistoryLease, releaseNativeHistoryLease, nativeHistoryLeaseOwner,
  createPrivateConversationScope, privateConversationScopePath, privateConversationDirectory,
  type WorkspaceConversationWriter
} from './internal/workspace-conversation-custody.js';
export { createWorkspaceLifecycle } from './workspace.js';

export { abortable } from './abortable.js';
