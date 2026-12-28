import { ExactCandidateDecisionConflictError } from './domain-repositories.js';
import { candidateFields, completeExactPrObservation, exactCandidate } from './exact-candidate.js';
import { priorOccurrence, verificationCheckpoint, verificationSatisfied } from './run-verification.js';
import { docsPublicationSchema } from './docs-review.js';
import { randomUUID } from 'node:crypto';
import { checkpointFields, draftReview, latestDraftOperation, runDraftOperation } from './early-draft.js';

import type { ClientRunEvent, JsonValue, NonModelPrincipal, PullRequest, Run, RunStep } from '@autocatalyst/api-contract';

import type {
  DraftPullRequestTransition,
  ConversationRepository,
  ProjectRepository,
  PullRequestRepository,
  RunRepository,
  RunStepRepository,
  RunWorkspaceMetadataRepository,
  TopicRepository
} from './domain-repositories.js';
import type { CodeHostCredential, CodeHostPort, CodeHostPullRequestFacts, CodeHostTarget, ResolveCodeHostCredential } from './code-host.js';
import { CodeHostError, isCodeHostError } from './code-host.js';
import type { CodeHostRegistry } from './code-host-registry.js';
import type { RunEventPublisher } from './run-events.js';
import { buildPullRequestContent, LEGACY_TEXT_PLACEHOLDER_PATTERN } from './pr-content.js';
import {
  mergeChangedFiles,
  readStoredBuildSummary,
  requireCumulativeImplementationSummary,
  summarizeChangedPaths,
  type CumulativeImplementationSummary
} from './implementation-summary.js';
import type { ApplyOrchestratedDirectiveInput, OrchestratedRunResult } from './orchestrator.js';
import type { RunWorkspaceGitPort } from './run-workspace-git.js';
import {
  findPublicationReceipt, fullGitSha, initialPullRequestBase, matchesEarlyDraftRemote, publicationAttestation, publicationEpoch, publicationRefreshLimit,
  resolvePublicationBinding, resolvePublicationProject, type PublicationGitPort, type PublicationPushReceipt, type PublicationWorkspace
} from './pr-publication.js';

// --- Error type ---

export type PullRequestOpenHandlerErrorCode =
  | 'missing_run'
  | 'invalid_step'
  | 'terminal_run'
  | 'missing_topic'
  | 'missing_conversation'
  | 'missing_project'
  | 'missing_code_host_setting'
  | 'missing_credential'
  | 'missing_workspace_metadata'
  | 'missing_pr_finalize_checkpoint'
  | 'missing_implementation_summary'
  | 'code_host_error'
  | 'persistence_failed'
  | 'pull_request_recovery_pr_not_open'
  | 'pull_request_recovery_missing_provider_match'
  | 'pull_request_recovery_unknown_create_outcome'
  | 'pull_request_recovery_ambiguous_branch_match';

export interface PullRequestOpenHandlerErrorOptions {
  readonly details?: Record<string, unknown>;
  readonly cause?: unknown;
}

export class PullRequestOpenHandlerError extends Error {
  readonly code: PullRequestOpenHandlerErrorCode;
  readonly details?: Record<string, unknown>;
  override readonly cause?: unknown;

  constructor(code: PullRequestOpenHandlerErrorCode, message: string, options: PullRequestOpenHandlerErrorOptions = {}) {
    super(message);
    this.name = 'PullRequestOpenHandlerError';
    this.code = code;
    if (options.details !== undefined) this.details = options.details;
    if (options.cause !== undefined) this.cause = options.cause;
  }
}

// --- Dependencies ---

export interface PullRequestOpenHandlerDependencies {
  readonly runs: RunRepository;
  readonly conversations: ConversationRepository;
  readonly topics: TopicRepository;
  readonly projects: ProjectRepository;
  readonly pullRequests: PullRequestRepository;
  readonly runSteps: RunStepRepository;
  readonly runWorkspaceMetadata: RunWorkspaceMetadataRepository;
  readonly codeHosts: CodeHostRegistry;
  readonly checkExactPins?: (head: string, pushed?: true) => Promise<import('@autocatalyst/api-contract').CandidateRefusalCode | undefined>;
  readonly resolveCredential: ResolveCodeHostCredential;
  readonly events: RunEventPublisher;
  readonly withResultCommit?: (
    commit: (apply: PullRequestOpenHandlerDependencies['applyDirective']) => Promise<OrchestratedRunResult>
  ) => Promise<OrchestratedRunResult>;
  readonly applyDirective: (input: ApplyOrchestratedDirectiveInput) => Promise<OrchestratedRunResult>;
  readonly clock: () => string;
  readonly runWorkspaceGit: Pick<RunWorkspaceGitPort, 'getChangedFiles'>;
  readonly publicationGit?: PublicationGitPort;
  readonly requireVerification?: boolean;
  readonly authorizeVerificationWrite?: (verificationStepId: string | undefined, publishSha: string) => Promise<boolean>;
  readonly repairPreparePush?: (intent: Parameters<import('./repair-lane.js').RepairLaneStore['preparePublication']>[1]) => Promise<boolean>;
  readonly repairRecordReceipt?: (receipt: PublicationPushReceipt, checkpoint: JsonValue) => Promise<void>;
  readonly repairTerminal?: (state: 'merged' | 'closed') => Promise<OrchestratedRunResult>;
  readonly draftAwaitConfirmation?: () => Promise<OrchestratedRunResult>;
  readonly repairAwaitConfirmation?: (receipt: PublicationPushReceipt) => Promise<OrchestratedRunResult>;
  readonly repairBinding?: import('./repair-lane.js').RepairEvidence['pr'];
  readonly publicationRemoteOverride?: string;
}

// --- Checkpoint shape ---

export interface PullRequestOpenCheckpoint {
  readonly receipt?: PublicationPushReceipt;
  readonly kind: 'pull_request_open';
  readonly provider: string;
  readonly number: number;
  readonly url: string;
  readonly branch: string;
  readonly idempotent: boolean;
  readonly completedAt: string;
}

// --- Helpers ---

interface ParsedFinalizeCheckpoint {
  readonly reconciledSummary: string | null;
  readonly titleSubject: string | null;
}

function parseFinalizeCheckpoint(value: unknown): ParsedFinalizeCheckpoint | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const v = value as { kind?: unknown; reconciledSummary?: unknown; titleSubject?: unknown };
  if (v.kind !== 'pull_request_finalize') return null;
  return {
    reconciledSummary: typeof v.reconciledSummary === 'string' ? v.reconciledSummary : null,
    titleSubject: typeof v.titleSubject === 'string' ? v.titleSubject : null
  };
}

function extractCumulativeSummary(value: unknown): CumulativeImplementationSummary | null {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return null;
  const v = value as { kind?: unknown; cumulativeSummary?: unknown };
  if (v.kind === 'cumulative_implementation_summary') {
    try {
      return requireCumulativeImplementationSummary(value);
    } catch {
      return null;
    }
  }
  // The implementation.build checkpoint may nest the summary under a key.
  if (typeof v.cumulativeSummary === 'object' && v.cumulativeSummary !== null) {
    return extractCumulativeSummary(v.cumulativeSummary);
  }
  return null;
}

interface ProjectCodeHostBinding {
  readonly target: CodeHostTarget;
  readonly credentialRef: unknown;
  readonly baseBranch: string;
}

function resolveCodeHostBinding(project: {
  readonly codeHostSetting: { readonly provider: string; readonly credentialRef?: unknown } | null;
  readonly hostRepository: { readonly provider: string; readonly owner: string; readonly name: string };
}): ProjectCodeHostBinding | null {
  if (project.codeHostSetting === null) return null;
  if (project.codeHostSetting.credentialRef === undefined) return null;
  return {
    target: {
      provider: project.hostRepository.provider,
      owner: project.hostRepository.owner,
      name: project.hostRepository.name
    },
    credentialRef: project.codeHostSetting.credentialRef,
    // Sensible default until projects carry a configured default branch.
    baseBranch: initialPullRequestBase
  };
}

async function emitPullRequestOpenedEvent(
  deps: PullRequestOpenHandlerDependencies,
  runId: string,
  tenant: string,
  facts: { readonly url: string; readonly provider: string; readonly number: number; readonly branch: string }
): Promise<void> {
  // Construct a runner_notification event carrying only safe PR facts.
  // Failures are swallowed so event emission never blocks the handler.
  try {
    const event: ClientRunEvent = {
      id: `evt_${randomUUID()}`,
      runId,
      step: 'pr.open',
      importance: 'normal',
      createdAt: deps.clock(),
      type: 'runner_notification',
      notification: {
        severity: 'info',
        message: `Pull request #${facts.number} opened: ${facts.url}`
      }
    };
    await deps.events.append({ scope: { runId, tenant }, event });
  } catch {
    // Swallow — event emission must not break the handler.
  }
}

// --- Helpers ---

function buildRenderableCumulativeSummary(input: {
  readonly cumulativeSummary: CumulativeImplementationSummary;
  readonly diffPaths: readonly string[];
  readonly pinnedDiff: boolean;
}): CumulativeImplementationSummary {
  const changedFiles = mergeChangedFiles(input.pinnedDiff ? [] : input.cumulativeSummary.changedFiles, input.diffPaths);
  const fallbackSummary = summarizeChangedPaths(changedFiles);
  const existingSummary = input.cumulativeSummary.cumulativeSummary.trim();
  const isPlaceholder = LEGACY_TEXT_PLACEHOLDER_PATTERN.test(existingSummary);
  return {
    ...input.cumulativeSummary,
    cumulativeSummary: (existingSummary && !isPlaceholder) ? existingSummary : fallbackSummary,
    changedFiles
  };
}

// --- Handler ---

export async function handlePullRequestOpen(
  runId: string,
  tenant: string,
  deps: PullRequestOpenHandlerDependencies
): Promise<OrchestratedRunResult> {
  // 1. Load and validate the run.
  const run = await deps.runs.findById(runId);
  if (run === null) {
    throw new PullRequestOpenHandlerError('missing_run', `Run '${runId}' does not exist.`);
  }
  if (run.tenant !== tenant) {
    throw new PullRequestOpenHandlerError('missing_run', `Run '${runId}' does not belong to tenant.`);
  }
  if (run.terminal) {
    throw new PullRequestOpenHandlerError('terminal_run', `Run '${runId}' is terminal.`);
  }
  if (run.currentStep !== 'pr.open') {
    throw new PullRequestOpenHandlerError(
      'invalid_step',
      `Expected run at 'pr.open', got '${run.currentStep}'.`,
      { details: { currentStep: run.currentStep } }
    );
  }

  const existingPullRequest = await deps.pullRequests.findByRun(runId);
  if (deps.publicationGit === undefined && existingPullRequest?.state === 'closed') {
    throw new PullRequestOpenHandlerError('pull_request_recovery_pr_not_open', 'The recorded pull request closed without merging.');
  }

  // 2. Resolve project chain (needed for both idempotency refresh path and create path).
  const topic = await deps.topics.findById(run.topicId);
  if (topic === null || topic.tenant !== tenant) {
    throw new PullRequestOpenHandlerError('missing_topic', `Topic '${run.topicId}' does not exist.`);
  }
  const conversation = await deps.conversations.findById(topic.conversationId);
  if (conversation === null || conversation.tenant !== tenant) {
    throw new PullRequestOpenHandlerError('missing_conversation', `Conversation '${topic.conversationId}' does not exist.`);
  }
  const project = await deps.projects.findById(conversation.projectId);
  if (project === null || project.tenant !== tenant) {
    throw new PullRequestOpenHandlerError('missing_project', `Project '${conversation.projectId}' does not exist.`);
  }

  const binding = resolveCodeHostBinding(project);
  if (binding === null || project.codeHostSetting?.provider !== project.hostRepository.provider) {
    throw new PullRequestOpenHandlerError(
      'missing_code_host_setting',
      'Project has no code-host setting or credential reference.',
      { details: { projectId: project.id } }
    );
  }

  let credential: CodeHostCredential;
  try {
    credential = await deps.resolveCredential(binding.credentialRef);
  } catch (cause) {
    throw new PullRequestOpenHandlerError('missing_credential', 'Failed to resolve code-host credential.', { cause });
  }

  let codeHostPort: CodeHostPort;
  try {
    codeHostPort = deps.codeHosts.get(binding.target.provider);
  } catch (cause) {
    if (isCodeHostError(cause)) {
      throw new PullRequestOpenHandlerError('code_host_error', `Unsupported code-host provider (${cause.code}).`, {
        cause,
        details: { code: cause.code }
      });
    }
    throw new PullRequestOpenHandlerError('code_host_error', 'Failed to resolve code-host provider.', {
      cause: cause instanceof Error ? new Error(cause.name) : undefined
    });
  }

  const commitResult = deps.withResultCommit ?? ((commit) => commit(deps.applyDirective));
  const commitOpened = (
    getFacts: () => Promise<Pick<PullRequest, 'provider' | 'number' | 'url' | 'branch'>>,
    idempotent: boolean
  ) => commitResult(async (applyDirective) => {
    const facts = await getFacts();
    await emitPullRequestOpenedEvent(deps, runId, tenant, facts);
    return advanceWithCheckpoint({ ...deps, applyDirective }, run, tenant, {
      kind: 'pull_request_open',
      provider: facts.provider,
      number: facts.number,
      url: facts.url,
      branch: facts.branch,
      idempotent,
      completedAt: deps.clock()
    });
  });

  // 3. Idempotency: if a local PR is already recorded, refresh state from the provider.
  if (deps.publicationGit === undefined && existingPullRequest?.publicationStage === 'draft') {
    throw new PullRequestOpenHandlerError('invalid_step', 'Draft publication requires a guarded workspace.');
  }
  if (deps.publicationGit === undefined && existingPullRequest !== null && existingPullRequest.state === 'open') {
    let providerFacts: CodeHostPullRequestFacts | null = null;
    try {
      providerFacts = await codeHostPort.read({
        target: binding.target,
        number: existingPullRequest.number,
        credential
      });
    } catch {
      // If the refresh fails, fall through using the local snapshot — the run can
      // still advance to pr.human_review and reconciliation will catch up later.
      providerFacts = null;
    }

    const effectiveState = providerFacts?.state ?? existingPullRequest.state;
    if (effectiveState === 'merged' || effectiveState === 'closed') {
      return commitResult(async (applyDirective) => {
        try {
          await deps.pullRequests.updateState({
            runId, tenant, state: effectiveState, updatedAt: deps.clock(), expectedState: 'open'
          });
        } catch {
          // State refresh is best effort; the PR is not open either way.
        }
        const error = new PullRequestOpenHandlerError(
          'pull_request_recovery_pr_not_open',
          `Existing pull request for run '${runId}' is no longer open (state='${effectiveState}').`,
          { details: { state: effectiveState, number: existingPullRequest.number, provider: existingPullRequest.provider } }
        );
        if (deps.withResultCommit === undefined) throw error;
        return applyDirective({ runId, tenant, directive: 'fail', origin: 'system', reason: `pr_open_${error.code}` });
      });
    }

    const facts = providerFacts ?? {
      provider: existingPullRequest.provider,
      number: existingPullRequest.number,
      url: existingPullRequest.url,
      state: existingPullRequest.state,
      branch: existingPullRequest.branch
    };
    return commitOpened(async () => facts, true);
  }

  // 4. Load workspace metadata for repo root and branch.
  const workspaceMeta = await deps.runWorkspaceMetadata.findByRunId(runId);
  if (workspaceMeta === null) {
    throw new PullRequestOpenHandlerError(
      'missing_workspace_metadata',
      `Run '${runId}' has no workspace metadata.`
    );
  }
  const branch = workspaceMeta.workspaceHandle;

  // 5. Load pr.finalize checkpoint and implementation cumulative summary.
  const runSteps = await deps.runSteps.listByRun(runId);
  if (existingPullRequest === null && run.earlyDraftPullRequest &&
      runSteps.some(step => step.step === 'implementation.draft_open' &&
        (checkpointFields(step.checkpointResult)['kind'] === 'draft_opened' ||
        checkpointFields(step.checkpointResult)['draftOperation'] !== undefined))) {
    return deps.applyDirective({ runId, tenant, directive: 'fail', origin: 'system', reason: 'draft_binding_changed' });
  }
  let finalizeStep = [...runSteps]
    .sort((a, b) => b.occurrence.index - a.occurrence.index)
    .find((s) => s.step === 'pr.finalize');
  const ordinaryWorkspace = deps.publicationGit !== undefined
    ? (await resolvePublicationBinding(run, {
        ...deps, resolveCredential: async () => credential
      })).workspace
    : undefined;
  const workspace = ordinaryWorkspace && deps.repairBinding
    ? { ...ordinaryWorkspace, base: deps.repairBinding.base } : ordinaryWorkspace;
  const guard = workspace !== undefined && deps.publicationGit !== undefined
    ? makePublicationGuard(run, runSteps, workspace, deps.publicationGit, deps, commitResult)
    : undefined;
  const liveOpen = runSteps.find(step => step.step === 'pr.open' && step.endedAt === null);
  const openCheckpoint = liveOpen?.checkpointResult as { kind?: string; docsPublication?: unknown } | null;
  const exact = exactCandidate(liveOpen, run);
  if (exact && liveOpen) finalizeStep = priorOccurrence(runSteps, liveOpen);
  let openJournal: JsonValue | null = liveOpen?.checkpointResult ?? null;
  const journal = async (fields: Record<string, JsonValue>) => {
    if (!liveOpen) return;
    const result = await commitResult(async () => ({ run, runStep: await deps.runSteps.updateCheckpoint({
      runId, tenant, runStepId: liveOpen.id, expectedOpen: true, expectedCheckpoint: openJournal,
      checkpointResult: { ...candidateFields(openJournal), ...fields }
    }) }));
    openJournal = result.runStep.checkpointResult;
  };
  const exactStop = (code: string) => deps.applyDirective({
    runId, tenant, ...(liveOpen ? { expectedStepId: liveOpen.id } : {}), directive: 'fail', origin: 'system', reason: code,
    checkpointResult: { ...candidateFields(openJournal), kind: 'exact_candidate_stop', code }
  });
  const lookup = () => codeHostPort.findByBranch({
    target: binding.target, headBranch: branch, baseBranch: binding.baseBranch, credential, unique: true
  });
  if (exact) {
    const attestation = workspace && publicationAttestation(finalizeStep, workspace);
    const verified = runSteps.find(row => row.id === attestation?.verificationStepId);
    const receipt = verificationCheckpoint(verified)?.activity;
    if (existingPullRequest || candidateFields(openJournal)['publicationEffectPending'] ||
        candidateFields(openJournal)['receipt']) return exactStop('publication_unproved');
    if (!guard || !attestation || !deps.checkExactPins || finalizeStep?.step !== 'pr.finalize' ||
        !verified || !finalizeStep || priorOccurrence(runSteps, finalizeStep)?.id !== verified.id ||
        !guard.verificationMatches(attestation) || receipt?.outcome === 'reused' ||
        attestation.reviewedSha !== exact.currentSha || attestation.targetSha !== exact.targetSha ||
        attestation.originalFreezeStepId !== exact.originalFreezeStepId) return exactStop('candidate_unproved');
    if (exact.prPin && attestation.publishSha !== exact.candidateSha) return exactStop('pr_binding_changed');
    const refusal = await deps.checkExactPins(attestation.publishSha);
    if (refusal) return exactStop(refusal);
    await journal({ publicationReadOnly: true });
    if (exact.prPin) {
      const pin = exact.prPin;
      let observed: CodeHostPullRequestFacts | null;
      try { observed = await codeHostPort.read({ target: binding.target, credential, number: pin.number }); }
      catch { return exactStop('publication_unproved'); }
      if (observed && !completeExactPrObservation(observed)) return exactStop('publication_unproved');
      if (!observed || observed.number !== pin.number || observed.url.toLowerCase() !== pin.url.toLowerCase() ||
          observed.draft !== false || !matchesPublication(observed, guard.workspace, exact.candidateSha, 'github')) {
        return exactStop('pr_binding_changed');
      }
      const writePolicy = await guard.verificationWriteAllowed(attestation);
      const recheck = await deps.checkExactPins(attestation.publishSha);
      if (recheck) return exactStop(recheck);
      if (!writePolicy) return exactStop('verification_executor_unavailable');
      try {
        const attached = await commitResult(apply => apply({
          runId, tenant, expectedStepId: guard.stepId, origin: 'system', directive: 'advance',
          exactPrAttachment: { headSha: attestation.publishSha, expectedSourceCheckpoint: openJournal, facts: {
            runId, tenant, owner: run.owner, provider: observed.provider, number: observed.number,
            url: observed.url, branch: observed.branch, state: 'open'
          } },
          destinationCheckpointResult: { confirmedHeadSha: attestation.publishSha },
          checkpointResult: { kind: 'exact_pr_attachment', version: 1,
            exactCandidate: { ...exact, attached: true }, verificationStepId: verified.id,
            finalizationStepId: finalizeStep.id, repository: guard.workspace.repository, base: guard.workspace.base,
            targetSha: attestation.targetSha, headSha: attestation.publishSha,
            provider: observed.provider, number: observed.number, url: observed.url }
        }));
        await emitPullRequestOpenedEvent(deps, run.id, run.tenant, observed);
        return attached;
      } catch (error) {
        let cause: unknown = error;
        while (cause instanceof Error) {
          if (cause instanceof ExactCandidateDecisionConflictError) return exactStop(cause.details.code);
          cause = cause.cause;
        }
        throw error;
      }
    }
  }
  const docsBinding = docsPublicationSchema.safeParse((openCheckpoint?.kind === 'publication_pushed' || openCheckpoint?.kind === 'draft_publication')
    ? openCheckpoint.docsPublication : openCheckpoint);
  const returning = docsBinding.success ? docsBinding.data.pr : undefined;
  const priorReceipt = returning && guard ? runSteps.filter(step => step.step === 'pr.open' && step.endedAt !== null)
    .sort((a, b) => b.occurrence.index - a.occurrence.index)
    .map(step => step.checkpointResult as { docsGateStepId?: string; receipt?: unknown } | null)
    .find(checkpoint => checkpoint?.docsGateStepId === (docsBinding.success ? docsBinding.data.gateStepId : undefined))?.receipt
    : undefined;
  const priorPushedHead = (priorReceipt as { headSha?: string } | undefined)?.headSha;
  const expectedRemoteHead = priorPushedHead && (guard && findPublicationReceipt(runSteps, runId, guard.workspace, priorPushedHead))
    ? priorPushedHead : returning?.head;
  if (returning && !guard) throw new PullRequestOpenHandlerError('invalid_step', 'Guarded return publication is unavailable.');
  if (deps.repairBinding && (!guard || existingPullRequest?.id !== deps.repairBinding.id ||
      branch !== deps.repairBinding.branch || guard.workspace.repository.toLowerCase() !== deps.repairBinding.repository.toLowerCase())) {
    throw new PullRequestOpenHandlerError('invalid_step', 'Repair publication binding changed.');
  }
  if (guard && existingPullRequest?.publicationStage === 'draft') {
    const candidate = publicationAttestation(finalizeStep, guard.workspace);
    if (returning || !existingPullRequest.draft || !candidate || !guard.verificationMatches(candidate)) {
      return guard.stop('pr_publication_candidate_changed', 'attestation_missing', candidate, null);
    }
  } else if (guard !== undefined) {
    if (!returning && existingPullRequest !== null) {
      return updateRecordedPublication({
        run, runSteps, guard, pr: existingPullRequest, deps,
        readProvider: () => codeHostPort.read({ target: binding.target, number: existingPullRequest.number, credential }),
        provider: binding.target.provider
      });
    }
    const candidate = publicationAttestation(finalizeStep, guard.workspace);
    if (!exact && deps.requireVerification && !returning && existingPullRequest === null && candidate && guard.verificationMatches(candidate) &&
        !run.earlyDraftPullRequest && !candidateFields(openJournal)['publicationEffectPending'] &&
        !candidateFields(openJournal)['receipt'] && !publicationEpoch(runSteps).sourcePushed) {
      await journal({ publicationReadOnly: true });
    }
    // A provider-side create can be recovered independently of target drift, but only with an exact receipt.
    const targetSha = await guard.git.readTarget(guard.workspace);
    let prior: CodeHostPullRequestFacts | null;
    try {
      prior = existingPullRequest === null
      ? await (exact ? lookup() : codeHostPort.findByBranch({ target: binding.target, headBranch: branch, baseBranch: binding.baseBranch, credential }))
      : await codeHostPort.read({ target: binding.target, number: existingPullRequest.number, credential });
    } catch (cause) {
      if (exact) return exactStop('publication_unproved');
      if (targetSha === null) return guard.stop('pr_target_verification_failed', 'target_unavailable', candidate, null);
      throw cause;
    }
    if (exact && prior !== null) return exactStop('publication_unproved');
    if (exact && (targetSha !== candidate?.targetSha || await guard.git.readCandidate(guard.workspace) !== candidate?.publishSha)) {
      return exactStop(targetSha === null ? 'publication_unproved' : targetSha !== candidate?.targetSha ? 'target_changed' : 'candidate_changed');
    }
    if (returning) {
      if (existingPullRequest?.id !== returning.id || existingPullRequest.tenant !== run.tenant ||
          existingPullRequest.state !== 'open' || await deps.pullRequests.readPublishedHead?.({ runId, tenant, pullRequestId: returning.id }) !== returning.head ||
          prior?.number !== returning.number || prior.url !== returning.url) {
        return guard.stop('pr_publication_push_unverified', 'push_unverified', candidate, targetSha);
      }
      if (candidate && matchesPublication(prior, guard.workspace, candidate.publishSha, binding.target.provider) &&
          await guard.git.readSource(guard.workspace) === candidate.publishSha) {
        const receipt = { kind: 'publication_push_receipt' as const, runId, repository: guard.workspace.repository,
          branch, headSha: candidate.publishSha };
        if (targetSha === null) return guard.stop('pr_target_verification_failed', 'target_unavailable', candidate, null, receipt);
        if (targetSha !== candidate.targetSha || await guard.git.readCandidate(guard.workspace) !== candidate.publishSha) {
          return guard.refresh(candidate, targetSha, receipt);
        }
        return guard.advance(async () => existingPullRequest, receipt, true);
      }
      if (!expectedRemoteHead || !matchesPublication(prior, guard.workspace, expectedRemoteHead, binding.target.provider) ||
          await guard.git.readSource(guard.workspace) !== expectedRemoteHead) {
        return guard.stop('pr_publication_push_unverified', 'push_unverified', candidate, targetSha);
      }
      if (targetSha === null) return guard.stop('pr_target_verification_failed', 'target_unavailable', candidate, null);
      if (candidate === null || candidate.targetSha !== targetSha || await guard.git.readCandidate(guard.workspace) !== candidate.publishSha) {
        return guard.refresh(candidate, targetSha);
      }
    } else if (prior !== null) {
      if (prior.state !== 'open') throw new PullRequestOpenHandlerError('pull_request_recovery_pr_not_open', 'The existing pull request is no longer open.');
      const receipt = prior.headSha !== undefined ? findPublicationReceipt(runSteps, runId, guard.workspace, prior.headSha) : null;
      if (receipt === null || !matchesPublication(prior, guard.workspace, receipt.headSha, binding.target.provider)) {
        throw new PullRequestOpenHandlerError('pull_request_recovery_missing_provider_match', 'Existing pull request does not match a verified publication receipt.');
      }
      return guard.advance(() => persistPullRequest(deps, runId, run, prior), receipt, true);
    }
    if (targetSha === null) return guard.stop('pr_target_verification_failed', 'target_unavailable', candidate, null);
    if (candidate === null || candidate.targetSha !== targetSha || await guard.git.readCandidate(guard.workspace) !== candidate.publishSha) {
      return guard.refresh(candidate, targetSha);
    }
  }
  if (finalizeStep === undefined) {
    throw new PullRequestOpenHandlerError(
      'missing_pr_finalize_checkpoint',
      `No pr.finalize checkpoint found for run '${runId}'.`
    );
  }
  const finalize = parseFinalizeCheckpoint(finalizeStep.checkpointResult);
  if (finalize === null) {
    throw new PullRequestOpenHandlerError(
      'missing_pr_finalize_checkpoint',
      `pr.finalize checkpoint is malformed for run '${runId}'.`
    );
  }

  const exactBuild = exact && runSteps.find(row => row.id === exact.buildReviewStepId);
  let cumulativeSummary: CumulativeImplementationSummary | null = exactBuild ? readStoredBuildSummary(exactBuild) ?? null : null;
  for (const step of exact ? [] : [...runSteps].reverse()) {
    if (step.step === 'implementation.build') {
      const candidate = extractCumulativeSummary(step.checkpointResult);
      if (candidate !== null) {
        cumulativeSummary = candidate;
        break;
      }
    }
  }
  if (cumulativeSummary === null) {
    throw new PullRequestOpenHandlerError(
      'missing_implementation_summary',
      `No cumulative implementation summary found for run '${runId}'.`
    );
  }

  // 6. Recover final branch diff paths and build renderable summary.
  const candidate = workspace === undefined ? null : publicationAttestation(finalizeStep, workspace);
  const baseRef = candidate?.targetSha ?? (workspaceMeta.provisionedBaseRef?.trim() || binding.baseBranch);
  let diffPaths: readonly string[] = [];
  try {
    const diffEntries = await deps.runWorkspaceGit.getChangedFiles({
      workspaceRepoRoot: workspaceMeta.workspaceRepoRoot,
      baseRef,
      ...(candidate !== null ? { headRef: candidate.publishSha } : {})
    });
    diffPaths = diffEntries.map((entry) => entry.path);
  } catch (cause) {
    if (candidate !== null || (cumulativeSummary.cumulativeSummary.trim().length === 0 && cumulativeSummary.changedFiles.length === 0)) {
      throw new PullRequestOpenHandlerError(
        'missing_implementation_summary',
        `Unable to recover changed files for run '${runId}'.`,
        { cause: cause instanceof Error ? new Error(cause.message) : undefined }
      );
    }
  }
  const renderableSummary = buildRenderableCumulativeSummary({ cumulativeSummary, diffPaths, pinnedDiff: candidate !== null });

  // 7. Build PR content.
  const content = buildPullRequestContent({
    workKind: run.workKind,
    issueUrl: run.trackedIssue?.url ?? null,
    cumulativeSummary: renderableSummary,
    reconciledSummary: finalize.reconciledSummary,
    titleSubject: finalize.titleSubject
  });

  if (existingPullRequest?.publicationStage === 'draft' && existingPullRequest.draft && guard && candidate) {
    const pr = existingPullRequest;
    const prior = latestDraftOperation(runSteps, 'promote', run);
    const approval = [...runSteps].filter(row => row.step === 'implementation.human_review' && row.endedAt !== null)
      .sort((a,b) => b.occurrence.index - a.occurrence.index)[0];
    const review = draftReview(approval);
    if (!review || checkpointFields(approval?.checkpointResult)['draftApproved'] !== true ||
        review.pullRequestId !== pr.id || review.ci?.checkedSha !== review.candidateSha || review.ci?.state !== 'passed') {
      return guard.stop('pr_publication_candidate_changed', 'attestation_missing', candidate, null);
    }
    const transport = await resolvePublicationBinding(run, deps);
    if (!matchesEarlyDraftRemote(transport.target, transport.workspace.remote, deps.publicationRemoteOverride)) {
      return deps.applyDirective({ runId, tenant, expectedStepId: guard.stepId, origin: 'system', directive: 'fail', reason: 'draft_binding_changed' });
    }
    const scope = { runId, tenant, expectedStepId: guard.stepId, origin: 'system' as const };
    const write = (operation: NonNullable<typeof prior>) => ({
      ...checkpointFields(guard.current.checkpointResult), kind: 'draft_publication', draftOperation: operation,
      ...(docsBinding.success ? { docsPublication: docsBinding.data } : {})
    });
    const authorize = async () => {
      const current = await deps.runs.findById(runId);
      const step = await deps.runSteps.findById(guard.stepId);
      const live = await resolvePublicationProject(run, deps).catch(() => null);
      return current?.tenant === tenant && current.currentStep === 'pr.open' && !current.terminal &&
        step?.endedAt === null && !!live &&
        JSON.stringify(live.codeHostSetting) === JSON.stringify(transport.project.codeHostSetting) &&
        JSON.stringify(live.hostRepository) === JSON.stringify(transport.project.hostRepository);
    };
    let journal = guard.current.checkpointResult;
    const outcome = await runDraftOperation({ kind: 'promote', run, step: guard.current, binding: transport, git: guard.git,
      port: codeHostPort, head: candidate.publishSha, target: candidate.targetSha, pr, prior, content, authorize,
      authorizeMutation: () => guard.verificationWriteAllowed(candidate),
      save: async operation => {
        const result = await commitResult(async () => ({ run, runStep: await deps.runSteps.updateCheckpoint({
          runId, tenant, runStepId: guard.stepId, expectedOpen: true, expectedCheckpoint: journal, checkpointResult: write(operation)
        }) }));
        journal = result.runStep.checkpointResult;
      }
    });
    if (outcome.kind === 'target_changed' && (!outcome.operation || outcome.confirmedHead) && !deps.repairBinding) {
      const observed = await guard.git.readTarget(guard.workspace);
      const synced = outcome.confirmedHead
        ? { kind: 'sync' as const, id: pr.id, from: existingPullRequest.draft, headSha: candidate.publishSha } : undefined;
      return observed ? guard.refresh(candidate, observed, undefined, undefined, synced) :
        guard.stop('pr_target_verification_failed', 'target_unavailable', candidate, null);
    }
    if (outcome.kind === 'stopped' && outcome.code === 'draft_head_confirmation_pending') {
      if (deps.draftAwaitConfirmation) return deps.draftAwaitConfirmation();
      return commitResult(async () => ({ run, runStep: await deps.runSteps.findById(guard.stepId) ?? guard.current }));
    }
    if (outcome.kind === 'stopped' && outcome.terminal && deps.repairTerminal) return deps.repairTerminal(outcome.terminal);
    return commitResult(async apply => {
      if (outcome.kind !== 'confirmed') {
        const reason = outcome.kind === 'target_changed' ? 'draft_target_changed' : outcome.code;
        if (outcome.kind === 'stopped' && outcome.terminal) {
          await deps.pullRequests.updateState({ runId, tenant, state: outcome.terminal, expectedState: 'open', updatedAt: deps.clock() });
        }
        return apply({ ...scope, directive: 'fail', reason, checkpointResult: {
          ...(outcome.operation ? write(outcome.operation) : checkpointFields(guard.current.checkpointResult)),
          code: reason, timestamp: deps.clock()
        } });
      }
      if (!await authorize()) return apply({ ...scope, directive: 'fail', reason: 'draft_binding_changed' });
      return apply({ ...scope, directive: 'advance',
        draftPullRequest: { kind: 'promote', id: pr.id, from: existingPullRequest.draft!, headSha: candidate.publishSha },
        destinationCheckpointResult: { confirmedHeadSha: candidate.publishSha,
          ...(candidate.verificationStepId ? { verificationStepId: candidate.verificationStepId } : {}) },
        checkpointResult: { kind: 'pull_request_open', draftOperationComplete: 'promote',
          provider: pr.provider, number: pr.number, url: pr.url, branch: pr.branch, completedAt: deps.clock() }
      });
    });
  }

  if (guard !== undefined && candidate !== null) {
    const currentTarget = await guard.git.readTarget(guard.workspace);
    if (currentTarget === null) return guard.stop('pr_target_verification_failed', 'target_unavailable', candidate, null);
    if (currentTarget !== candidate.targetSha || await guard.git.readCandidate(guard.workspace) !== candidate.publishSha) {
      return guard.refresh(candidate, currentTarget);
    }
    if (!guard.verificationMatches(candidate)) return guard.refresh(candidate, currentTarget);
    if (exact) {
      const refusal = await deps.checkExactPins?.(candidate.publishSha);
      if (refusal) return exactStop(refusal);
    }
    if (!returning && existingPullRequest === null && deps.requireVerification) await journal({ publicationEffectPending: true });
    let exactEffectRefusal: string | undefined;
    const pushed = await guard.git.pushCandidate(guard.workspace, candidate.publishSha, exact ? null : expectedRemoteHead, returning || deps.requireVerification || exact ? async () => {
      if (exact) {
        exactEffectRefusal = await deps.checkExactPins?.(candidate.publishSha);
        if (exactEffectRefusal) return false;
        const absent = await lookup().then(value => value === null, () => false);
        if (!absent) { exactEffectRefusal = 'publication_unproved'; return false; }
      }
      if ((await deps.runs.findLatestOpenRunStep?.({ runId, step: 'pr.open' }))?.id !== guard.stepId) return false;
      if (deps.requireVerification && (await guard.git.readTarget(guard.workspace) !== candidate.targetSha ||
          await guard.git.readCandidate(guard.workspace) !== candidate.publishSha)) return false;
      if (!await guard.verificationWriteAllowed(candidate)) return false;
      if (!returning) return true;
      const facts = await codeHostPort.read({ target: binding.target, number: returning.number, credential });
      return expectedRemoteHead !== undefined && facts?.number === returning.number && facts.url === returning.url &&
        matchesPublication(facts, guard.workspace, expectedRemoteHead, binding.target.provider);
    } : undefined);
    if (exactEffectRefusal) return exactStop(exactEffectRefusal);
    let receipt = findPublicationReceipt(runSteps, runId, guard.workspace, candidate.publishSha);
    if (pushed === 'pushed') {
      receipt = {
        kind: 'publication_push_receipt', runId, repository: guard.workspace.repository,
        branch, headSha: candidate.publishSha
      };
      await guard.recordPush(receipt);
    }
    if (pushed === 'unverified' || receipt === null) {
      if (exact) {
        const refusal = await deps.checkExactPins?.(candidate.publishSha);
        return exactStop(refusal ?? 'publication_unproved');
      }
      return guard.stop('pr_publication_push_unverified', 'push_unverified', candidate, currentTarget, receipt);
    }
    const targetAfterPush = await guard.git.readTarget(guard.workspace);
    if (exact) {
      const refusal = await deps.checkExactPins?.(candidate.publishSha, true);
      if (refusal) return exactStop(refusal);
    } else {
      if (targetAfterPush === null) return guard.stop('pr_target_verification_failed', 'target_unavailable', candidate, null, receipt);
      if (targetAfterPush !== candidate.targetSha || await guard.git.readCandidate(guard.workspace) !== candidate.publishSha) {
        return guard.refresh(candidate, targetAfterPush, receipt);
      }
      if (await guard.git.readSource(guard.workspace) !== candidate.publishSha) {
        return guard.stop('pr_publication_push_unverified', 'push_unverified', candidate, targetAfterPush, receipt);
      }
    }

    if (returning) {
      const facts = await codeHostPort.read({ target: binding.target, number: returning.number, credential });
      if (!existingPullRequest || facts?.number !== returning.number || facts.url !== returning.url ||
          !matchesPublication(facts, guard.workspace, candidate.publishSha, binding.target.provider)) {
        return guard.stop('pr_publication_push_unverified', 'push_unverified', candidate, targetAfterPush, receipt);
      }
      return guard.advance(async () => existingPullRequest, receipt, false);
    }

    if (deps.requireVerification && (await deps.runs.findLatestOpenRunStep?.({ runId, step: 'pr.open' }))?.id !== guard.stepId) {
      throw new PullRequestOpenHandlerError('invalid_step', 'Publication occurrence changed.');
    }
    if (exact) {
      const absent = await lookup().then(value => value === null, () => false);
      if (!absent) return exactStop('publication_unproved');
      const refusal = await deps.checkExactPins?.(candidate.publishSha, true);
      if (refusal) return exactStop(refusal);
      if (!await guard.verificationWriteAllowed(candidate)) return exactStop('verification_executor_unavailable');
    }
    let facts: CodeHostPullRequestFacts | null;
    try {
      facts = await codeHostPort.create({
        target: binding.target, workspaceRepoRoot: workspaceMeta.workspaceRepoRoot, branch,
        baseBranch: binding.baseBranch, content, credential, branchAlreadyPushed: true
      });
    } catch (error) {
      // A newly observed PR is not an attachment after a no-PR admission.
      // Leave the durable push receipt to ordinary receipt-backed recovery.
      if (exact) return exactStop('publication_unproved');
      facts = await codeHostPort.findByBranch({ target: binding.target, headBranch: branch, baseBranch: binding.baseBranch, credential }).catch(() => null);
      if (facts === null) throw error;
    }
    if (!matchesPublication(facts, guard.workspace, receipt.headSha, binding.target.provider)) {
      throw new PullRequestOpenHandlerError('pull_request_recovery_missing_provider_match', 'Provider pull request does not match the published candidate.');
    }
    const opened = facts;
    return guard.advance(() => persistPullRequest(deps, runId, run, opened), receipt, false);
  }

  // 8. findByBranch recovery decision table (before create).
  let providerExisting: CodeHostPullRequestFacts | null = null;
  try {
    providerExisting = await codeHostPort.findByBranch({
      target: binding.target,
      headBranch: branch,
      baseBranch: binding.baseBranch,
      credential
    });
  } catch (cause) {
    if (isCodeHostError(cause) && cause.code === 'ambiguous_branch_match') {
      throw new PullRequestOpenHandlerError(
        'pull_request_recovery_ambiguous_branch_match',
        'Multiple open pull requests match the branch; cannot recover deterministically.',
        { cause, details: { code: cause.code, ...cause.safeDetails } }
      );
    }
    if (isCodeHostError(cause)) {
      throw new PullRequestOpenHandlerError('code_host_error', `Code-host findByBranch failed (${cause.code}).`, {
        cause,
        details: { code: cause.code, ...cause.safeDetails }
      });
    }
    throw new PullRequestOpenHandlerError('code_host_error', 'Code-host findByBranch failed.', {
      cause: cause instanceof Error ? new Error(cause.name) : undefined
    });
  }

  if (providerExisting !== null) {
    if (providerExisting.state === 'merged' || providerExisting.state === 'closed') {
      throw new PullRequestOpenHandlerError(
        'pull_request_recovery_pr_not_open',
        `Branch '${branch}' already has a non-open pull request (state='${providerExisting.state}').`,
        { details: { state: providerExisting.state, number: providerExisting.number, provider: providerExisting.provider } }
      );
    }
    // Open PR found on provider but not yet persisted locally: reuse it.
    return commitOpened(() => persistPullRequest(deps, runId, run, providerExisting), false);
  }

  if (guard && candidate && (!await guard.verificationWriteAllowed(candidate) ||
      await guard.git.readTarget(guard.workspace) !== candidate.targetSha ||
      await guard.git.readCandidate(guard.workspace) !== candidate.publishSha)) {
    return guard.stop('verification_executor_unavailable', 'verification_policy_changed', candidate, candidate.targetSha);
  }

  // 9. Create the PR via the code-host port.
  let facts: CodeHostPullRequestFacts;
  try {
    facts = await codeHostPort.create({
      target: binding.target,
      workspaceRepoRoot: workspaceMeta.workspaceRepoRoot,
      branch,
      baseBranch: binding.baseBranch,
      content,
      credential
    });
  } catch (cause) {
    if (isCodeHostError(cause)) {
      // CodeHostError from create is a clear failure — surface directly without recovery.
      throw new PullRequestOpenHandlerError('code_host_error', `Code-host PR creation failed (${cause.code}).`, {
        cause,
        details: { code: cause.code, ...cause.safeDetails }
      });
    }
    // Unknown error from create: try findByBranch to recover.
    let recovered: CodeHostPullRequestFacts | null = null;
    try {
      recovered = await codeHostPort.findByBranch({
        target: binding.target,
        headBranch: branch,
        baseBranch: binding.baseBranch,
        credential
      });
    } catch {
      recovered = null;
    }
    if (recovered !== null && recovered.state === 'open') {
      const existing = recovered;
      return commitOpened(() => persistPullRequest(deps, runId, run, existing), false);
    }
    throw new PullRequestOpenHandlerError(
      'pull_request_recovery_unknown_create_outcome',
      'Code-host PR creation failed with an unknown error and no matching open PR was found by branch.',
      { cause: cause instanceof Error ? new Error(cause.name) : undefined }
    );
  }

  // Persist and advance together. A local persistence error can trigger a remote
  // lookup, but that lookup must happen after releasing the result-commit lock.
  try {
    return await commitOpened(() => persistPullRequest(deps, runId, run, facts), false);
  } catch (persistError) {
    if (!(persistError instanceof PullRequestOpenHandlerError) || persistError.code !== 'persistence_failed') throw persistError;
    let recovered: CodeHostPullRequestFacts | null = null;
    try {
      recovered = await codeHostPort.findByBranch({
        target: binding.target,
        headBranch: branch,
        baseBranch: binding.baseBranch,
        credential
      });
    } catch {
      recovered = null;
    }
    if (recovered !== null && recovered.state === 'open') {
      const existing = recovered;
      return commitOpened(() => persistPullRequest(deps, runId, run, existing), false);
    }
    throw new PullRequestOpenHandlerError(
      'pull_request_recovery_missing_provider_match',
      'Persistence of the created pull request failed and no matching open PR was found by branch.',
      { cause: persistError.cause }
    );
  }
}

export function matchesPublication(facts: CodeHostPullRequestFacts, workspace: PublicationWorkspace, headSha: string, provider: string): boolean {
  if (facts.provider !== provider || facts.state !== 'open' || facts.branch !== workspace.branch || facts.baseBranch !== workspace.base ||
      facts.headSha !== headSha || facts.headRepository?.toLowerCase() !== workspace.repository.toLowerCase() ||
      !Number.isSafeInteger(facts.number) || facts.number < 1) return false;
  if (provider !== 'github') return false;
  return facts.url.toLowerCase() === `https://github.com/${workspace.repository}/pull/${facts.number}`.toLowerCase();
}

type PriorPublication = { readonly pullRequestId: string; readonly headSha: string };

async function updateRecordedPublication(input: {
  readonly run: Run;
  readonly runSteps: readonly RunStep[];
  readonly guard: ReturnType<typeof makePublicationGuard>;
  readonly pr: PullRequest;
  readonly provider: string;
  readonly readProvider: () => Promise<CodeHostPullRequestFacts | null>;
  readonly deps: PullRequestOpenHandlerDependencies;
}): Promise<OrchestratedRunResult> {
  const { run, runSteps, guard, pr, provider, readProvider, deps } = input;
  const { git, workspace } = guard;
  const candidate = publicationAttestation(guard.finalize, workspace);
  const readMarker = () => deps.pullRequests.readPublishedHead?.({ runId: run.id, tenant: run.tenant, pullRequestId: pr.id });
  const observe = () => readProvider().catch(() => null);
  const matches = (facts: CodeHostPullRequestFacts | null, head: string) =>
    facts !== null && facts.number === pr.number && facts.url === pr.url &&
    matchesPublication(facts, workspace, head, provider);
  let pending: PublicationPushReceipt | null = null;
  const stop = (observed: string | null, priorPublication?: PriorPublication, targetUnavailable = false) => guard.stop(
    targetUnavailable ? 'pr_target_verification_failed' : 'pr_publication_push_unverified',
    targetUnavailable ? 'target_unavailable' : 'push_unverified', candidate, observed, pending, priorPublication
  );
  if (pr.runId !== run.id || pr.tenant !== run.tenant || pr.state !== 'open' || pr.provider !== provider ||
      pr.branch !== workspace.branch) return stop(null);

  const storedHead = await readMarker();
  const parsedHead = fullGitSha.safeParse(storedHead);
  if (!parsedHead.success) {
    // A create can have been recorded just before an interrupted initial gate commit.
    // With no previous review gate, an exact initial push receipt can still recover that create.
    if (storedHead === null && candidate !== null && !runSteps.some(step => step.step === 'pr.human_review')) {
      const initialSteps = runSteps.filter(step => {
        const checkpoint = step.checkpointResult as { kind?: string; priorPublication?: unknown } | null;
        return step.occurrence.index <= guard.current.occurrence.index && checkpoint?.priorPublication === undefined &&
          (checkpoint?.kind === 'publication_pushed' || checkpoint?.kind === 'publication_stop');
      });
      const receipt = findPublicationReceipt(initialSteps, run.id, workspace, candidate.publishSha);
      if (receipt !== null && matches(await observe(), receipt.headSha) && await git.readSource(workspace) === receipt.headSha) {
        return guard.advance(async () => pr, receipt, true);
      }
    }
    return stop(null);
  }
  const marker = parsedHead.data;
  if (deps.repairBinding && marker !== deps.repairBinding.headSha) return stop(null);

  // A verified push may be ahead of the marker after a refresh or an interrupted confirmation.
  // Limit this exception to receipts for this PR and this exact prior marker.
  const priorPublication = { pullRequestId: pr.id, headSha: marker };
  for (const step of [...runSteps].sort((a, b) => b.occurrence.index - a.occurrence.index)) {
    if (step.occurrence.index > guard.current.occurrence.index || (deps.repairBinding && step.id !== guard.current.id)) continue;
    const checkpoint = step.checkpointResult as { priorPublication?: PriorPublication; receipt?: PublicationPushReceipt } | null;
    if (checkpoint?.priorPublication?.pullRequestId !== pr.id || checkpoint.priorPublication.headSha !== marker ||
        typeof checkpoint.receipt?.headSha !== 'string') continue;
    pending = findPublicationReceipt([step], run.id, workspace, checkpoint.receipt.headSha);
    if (pending !== null) break;
  }
  const expectedSource = pending?.headSha ?? marker;
  const terminal = (facts: CodeHostPullRequestFacts | null) => facts && facts.state !== 'open' &&
    facts.provider === provider && facts.number === pr.number && facts.url === pr.url ? facts.state : null;
  const observed = await observe();
  const terminalBeforePush = terminal(observed);
  if (terminalBeforePush && deps.repairTerminal) return deps.repairTerminal(terminalBeforePush);
  if (deps.repairAwaitConfirmation && pending && (observed === null || matches(observed, marker))) {
    return deps.repairAwaitConfirmation(pending);
  }
  if (!matches(observed, expectedSource) || await git.readSource(workspace) !== expectedSource) return stop(null, priorPublication);
  if (deps.repairBinding && pending && candidate?.publishSha === pending.headSha && guard.verificationMatches(candidate) &&
      await git.readCandidate(workspace) === pending.headSha) return guard.advance(async () => pr, pending, true, marker);
  const targetSha = await git.readTarget(workspace);
  if (targetSha === null) return stop(null, priorPublication, true);
  if (candidate === null || candidate.targetSha !== targetSha || await git.readCandidate(workspace) !== candidate.publishSha) {
    return guard.refresh(candidate, targetSha, pending, priorPublication);
  }
  if (deps.repairBinding && !guard.verificationMatches(candidate)) return guard.refresh(candidate, targetSha, pending, priorPublication);
  if (candidate.publishSha === expectedSource) {
    if (deps.repairBinding && !pending) return guard.advanceUnchanged(pr, marker);
    const receipt = pending ?? { kind: 'publication_push_receipt', runId: run.id, repository: workspace.repository,
      branch: workspace.branch, headSha: marker };
    return guard.advance(async () => pr, receipt, true, marker);
  }

  if (deps.repairBinding && await git.isAncestor?.(workspace, expectedSource, candidate.publishSha) !== true) return stop(targetSha, priorPublication);
  if (!guard.verificationMatches(candidate)) return guard.refresh(candidate, targetSha, pending, priorPublication);
  if (deps.repairPreparePush && !await deps.repairPreparePush({ expectedHeadSha: expectedSource, attestation: candidate })) {
    return stop(targetSha, priorPublication);
  }
  const pushed = await git.pushCandidate(workspace, candidate.publishSha, expectedSource, async () => {
    if (deps.requireVerification && (await git.readTarget(workspace) !== candidate.targetSha ||
        await git.readCandidate(workspace) !== candidate.publishSha)) return false;
    return matches(await observe(), expectedSource) && await readMarker() === marker &&
      (await deps.runs.findLatestOpenRunStep?.({ runId: run.id, step: 'pr.open' }))?.id === guard.stepId;
  });
  if (pushed !== 'pushed') return stop(targetSha, priorPublication);

  pending = { kind: 'publication_push_receipt', runId: run.id, repository: workspace.repository,
    branch: workspace.branch, headSha: candidate.publishSha };
  await guard.recordPush(pending, priorPublication);
  const confirmed = await observe();
  const terminalAfterPush = terminal(confirmed);
  if (terminalAfterPush && deps.repairTerminal) return deps.repairTerminal(terminalAfterPush);
  if (deps.repairBinding) {
    if (matches(confirmed, pending.headSha) && await git.readSource(workspace) === pending.headSha) {
      return guard.advance(async () => pr, pending, false, marker);
    }
    if (deps.repairAwaitConfirmation && (confirmed === null || matches(confirmed, marker))) return deps.repairAwaitConfirmation(pending);
    return stop(null, priorPublication);
  }
  const targetAfterPush = await git.readTarget(workspace);
  if (targetAfterPush === null) return stop(null, priorPublication, true);
  if (targetAfterPush !== candidate.targetSha || await git.readCandidate(workspace) !== candidate.publishSha) {
    return guard.refresh(candidate, targetAfterPush, pending, priorPublication);
  }
  if (!matches(confirmed, pending.headSha) || await git.readSource(workspace) !== pending.headSha) {
    return stop(targetAfterPush, priorPublication);
  }
  return guard.advance(async () => pr, pending, false, marker);
}

function makePublicationGuard(
  run: Run, steps: readonly RunStep[], workspace: PublicationWorkspace,
  git: PublicationGitPort, deps: PullRequestOpenHandlerDependencies,
  commitResult: NonNullable<PullRequestOpenHandlerDependencies['withResultCommit']>
) {
  const current = steps.find(step => step.step === 'pr.open' && step.endedAt === null);
  if (current === undefined) throw new PullRequestOpenHandlerError('invalid_step', 'Missing current publication occurrence.');
  const checkpoint = current.checkpointResult as { kind?: string; docsPublication?: unknown; repair?: JsonValue; verificationStepId?: string } | null;
  const docsBinding = docsPublicationSchema.safeParse((checkpoint?.kind === 'publication_pushed' || checkpoint?.kind === 'draft_publication') ? checkpoint.docsPublication : checkpoint);
  const finalize = exactCandidate(current, run) ? priorOccurrence(steps, current) : [...steps].filter(step => step.step === 'pr.finalize' && step.endedAt !== null && step.occurrence.index < current.occurrence.index)
    .sort((a, b) => b.occurrence.index - a.occurrence.index)[0];
  const finalizationEvidence = finalize?.checkpointResult as { kind?: string; refreshSourceSha?: string } | null;
  const epoch = publicationEpoch(steps);
  const stop = (
    code: string, safeReason: string, candidate: ReturnType<typeof publicationAttestation>,
    observedTargetSha: string | null, receipt: PublicationPushReceipt | null = null, priorPublication?: PriorPublication,
    synced?: DraftPullRequestTransition
  ) => deps.applyDirective({
    runId: run.id, tenant: run.tenant, expectedStepId: current.id, origin: 'system',
    ...(code === 'pr_publication_refreshed'
      ? { directive: 'revise', refreshPublication: true,
          ...(docsBinding.success ? { destinationCheckpointResult: { kind: 'docs_publication_refresh', docsPublication: docsBinding.data,
            refreshSourceSha: candidate?.publishSha ?? finalizationEvidence?.refreshSourceSha ?? null } } :
            candidate?.publishSha || finalizationEvidence?.refreshSourceSha ? {
              destinationCheckpointResult: { kind: 'publication_verification_refresh',
                refreshSourceSha: (candidate?.publishSha ?? finalizationEvidence?.refreshSourceSha)! }
            } : {}) }
      : { directive: 'fail', reason: code }),
    ...(synced ? { draftPullRequest: synced } : {}),
    checkpointResult: {
      kind: 'publication_stop', code, safeReason, timestamp: deps.clock(), base: workspace.base,
      repository: workspace.repository, branch: workspace.branch, reviewedSha: candidate?.reviewedSha ?? null,
      targetSha: candidate?.targetSha ?? null, observedTargetSha, publishSha: candidate?.publishSha ?? null,
      refreshCount: epoch.count + (code === 'pr_publication_refreshed' ? 1 : 0),
      sourcePushed: epoch.sourcePushed || receipt !== null,
      ...(synced ? { draftOperationComplete: 'promote' } : {}),
      ...(receipt !== null ? { receipt } : {}),
      ...(receipt !== null && priorPublication !== undefined ? { priorPublication } : {}),
      ...(docsBinding.success ? { docsGateStepId: docsBinding.data.gateStepId } : {})
    }
  });
  function verificationGuardMatches(candidate: NonNullable<ReturnType<typeof publicationAttestation>>) {
    if (!deps.requireVerification) return true;
    const receipt = steps.find(step => step.id === candidate.verificationStepId &&
      step.runId === run.id && step.step === 'pr.verify' && step.endedAt !== null &&
      step.occurrence.index < (finalize?.occurrence.index ?? -1));
    const activity = verificationCheckpoint(receipt)?.activity;
    return verificationSatisfied(activity) && activity?.placement === 'pr_finalization' &&
      activity.repository === candidate.repository && activity.base === candidate.base && activity.branch === candidate.branch &&
      activity.targetSha === candidate.targetSha && activity.candidateSha === candidate.reviewedSha;
  }
  return {
    stepId: current.id, current, finalize, workspace, git, stop,
    verificationMatches: verificationGuardMatches,
    async verificationWriteAllowed(candidate: NonNullable<ReturnType<typeof publicationAttestation>>) {
      return !deps.authorizeVerificationWrite ||
        (verificationGuardMatches(candidate) && await deps.authorizeVerificationWrite(candidate.verificationStepId, candidate.publishSha));
    },
    async recordPush(receipt: PublicationPushReceipt, priorPublication?: PriorPublication) {
      // A cancellation may have closed this occurrence during the push.
      const proof = exactCandidate(current, run);
      const payload = { kind: 'publication_pushed', receipt,
        ...(proof ? { exactCandidate: proof, publicationEffectPending: true } : {}),
        ...(checkpoint?.repair ? { repair: checkpoint.repair } : {}),
        ...(checkpoint?.verificationStepId ? { verificationStepId: checkpoint.verificationStepId } : {}),
        ...(priorPublication !== undefined ? { priorPublication } : {}),
        ...(docsBinding.success ? { docsPublication: docsBinding.data } : {}) };
      if (deps.repairRecordReceipt) return deps.repairRecordReceipt(receipt, payload);
      const writeReceipt = () => deps.runSteps.updateCheckpoint({
        runId: run.id, tenant: run.tenant, runStepId: current.id, checkpointResult: payload
      });
      if (deps.withResultCommit === undefined) {
        await writeReceipt();
      } else {
        await deps.withResultCommit(async () => ({ run, runStep: await writeReceipt() }));
      }
    },
    refresh: (candidate: ReturnType<typeof publicationAttestation>, observed: string, receipt?: PublicationPushReceipt | null,
      priorPublication?: PriorPublication, synced?: DraftPullRequestTransition) =>
      stop(epoch.count < publicationRefreshLimit ? 'pr_publication_refreshed' : 'pr_publication_refresh_exhausted',
        candidate === null ? 'attestation_missing' : candidate.targetSha !== observed ? 'target_changed' : 'candidate_changed',
        candidate, observed, receipt, priorPublication, synced),
    advanceUnchanged(pr: PullRequest, headSha: string) {
      return commitResult(applyDirective => applyDirective({
        runId: run.id, tenant: run.tenant, expectedStepId: current.id, origin: 'system', directive: 'advance',
        publicationProvenance: { pullRequestId: pr.id, expectedHeadSha: headSha, headSha },
        checkpointResult: { kind: 'pull_request_open', provider: pr.provider, number: pr.number, url: pr.url,
          branch: pr.branch, idempotent: true, completedAt: deps.clock(), verifiedNoChange: true }
      }));
    },
    advance(getPullRequest: () => Promise<PullRequest>, receipt: PublicationPushReceipt, idempotent: boolean,
      expectedHeadSha = docsBinding.success ? docsBinding.data.pr?.head : undefined) {
      return commitResult(async (applyDirective) => {
        const pr = await getPullRequest();
        await emitPullRequestOpenedEvent(deps, run.id, run.tenant, pr);
        return applyDirective({
          runId: run.id, tenant: run.tenant, expectedStepId: current.id, origin: 'system', directive: 'advance',
          publicationProvenance: { pullRequestId: pr.id, headSha: receipt.headSha,
            ...(expectedHeadSha !== undefined ? { expectedHeadSha } : {}) },
          checkpointResult: {
            kind: 'pull_request_open', provider: pr.provider, number: pr.number, url: pr.url,
            branch: pr.branch, idempotent, completedAt: deps.clock(), receipt
          }
        });
      });
    }
  };
}

async function persistPullRequest(
  deps: PullRequestOpenHandlerDependencies,
  runId: string,
  run: Run,
  facts: CodeHostPullRequestFacts
): Promise<PullRequest> {
  try {
    return await deps.pullRequests.create({
      runId,
      owner: run.owner as NonModelPrincipal,
      tenant: run.tenant,
      provider: facts.provider,
      number: facts.number,
      url: facts.url,
      state: facts.state,
      branch: facts.branch
    });
  } catch (cause) {
    throw new PullRequestOpenHandlerError('persistence_failed', 'Failed to persist pull-request record.', { cause });
  }
}

async function advanceWithCheckpoint(
  deps: PullRequestOpenHandlerDependencies,
  _run: Run,
  tenant: string,
  checkpoint: PullRequestOpenCheckpoint
): Promise<OrchestratedRunResult> {
  return deps.applyDirective({
    runId: _run.id,
    tenant,
    directive: 'advance',
    origin: 'system',
    checkpointResult: checkpoint as unknown as JsonValue
  });
}

// Re-export the CodeHostError surface so callers can match on safe error codes.
export { CodeHostError };
