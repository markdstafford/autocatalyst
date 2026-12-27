import { setTimeout as repairDelay } from 'node:timers/promises';
import { abortable } from '@autocatalyst/execution';
import { convergenceCheckpointSchema, verificationShaSchema } from '@autocatalyst/api-contract';
import { buildCumulativeImplementationSummary, buildImplementationSummaryRoundInputs, summarizeChangedPaths } from './implementation-summary.js';
import { readCompletedBuildReview } from './exact-candidate.js';
import { buildPauseBasis, buildPauseContinuation } from './build-pause-verification.js';
import { guardConvergenceFeedback, commitConvergenceEffect, type CommitDispatchResult } from './dispatch-result-commits.js';
import type { SpecConvergenceInput, SpecConvergenceResult } from './spec-convergence.js';
import { createHash, randomUUID } from 'node:crypto';
import { satisfiedReviewNotes } from './review-notes.js';
import type {
  ConvergenceCheckpoint,
  ConvergenceRoundFinding,
  ConvergenceRoundRecord,
  ConvergenceRoundOutcome,
  ConvergenceOutcome,
  Feedback,
  FindingDisposition,
  JsonValue,
  Principal,
  ReviewerFinding,
  ReviewerFindingContext,
  ReviewerResult,
  Run,
  RunStep
} from '@autocatalyst/api-contract';
import { findingDispositionSchema } from '@autocatalyst/api-contract';
import type { ResultCorrectionRequester, ResultNormalizer, ResultNormalizerRegistry } from '@autocatalyst/execution';
import { validateReviewerResult } from './reviewer-result-validation.js';
import type {
  ModelRoutingResolver,
  ModelRoutingResolution
} from './model-routing-resolver.js';
import { ModelRoutingConfigurationError } from './model-routing-resolver.js';
import type { FeedbackRepository, RunStepRepository } from './domain-repositories.js';
import type {
  ReviewedRoleDispatcher,
  ReviewedRoleDispatchResult,
  RunRoleWorkInput,
  RepairSessionFailure
} from './reviewed-role-dispatcher.js';
import { repairResultFailure } from './reviewed-role-dispatcher.js';
import type { RunWorkspaceGitPort } from './run-workspace-git.js';
import { createReviewerFeedback } from './convergence-feedback.js';
import { mergeChangedFiles } from './implementation-summary.js';
import { addressOpenFeedbackForRunTarget } from './feedback-lifecycle.js';
import type { FeedbackLifecycleDependencies } from './feedback-lifecycle.js';
import type { RunStepDefinition, RunStepId } from './run-step-catalog.js';
import type { RunWorkflowDefinition, RunDirective } from './run-workflows.js';
import type { ResolvedStepConvergencePolicy } from './convergence-policy.js';
import { getStepConvergencePolicy } from './convergence-policy.js';
import type { CancelledWorkResult, RunWorkInput, RunWorkResult, WorkspaceContext } from './orchestrator.js';

export function findingSignature(finding: ReviewerFinding): string {
  const normalized = (s: string) => s.trim().toLowerCase().replace(/\s+/g, ' ');
  const bodyHash = createHash('sha256')
    .update(normalized(finding.body))
    .digest('hex')
    .slice(0, 16);
  const anchor = finding.anchor !== undefined ? JSON.stringify(finding.anchor) : '';
  return `${finding.severity}:${normalized(finding.title)}:${bodyHash}:${anchor}`;
}

export function isBlockingFinding(finding: ReviewerFinding, declinedSignatures: readonly string[]): boolean {
  if (finding.severity === 'info') return false;
  const sig = findingSignature(finding);
  return !declinedSignatures.includes(sig);
}

export function computeCurrentBlockingSet(
  findings: readonly ReviewerFinding[],
  declinedSignatures: readonly string[]
): readonly string[] {
  return findings
    .filter(f => isBlockingFinding(f, declinedSignatures))
    .map(f => findingSignature(f));
}

export function detectOscillation(
  previousRounds: readonly ConvergenceRoundRecord[],
  currentBlockingSignatures: readonly string[]
): boolean {
  if (previousRounds.length === 0) return false;

  const lastRound = previousRounds[previousRounds.length - 1];
  if (lastRound === undefined) return false;

  const previousBlockingSignatures = lastRound.findings
    .filter(f => f.blocking)
    .map(f => f.signature);

  const repeatedSignature = currentBlockingSignatures.some(sig => previousBlockingSignatures.includes(sig));
  if (repeatedSignature) return true;

  // Intentionally conservative: escalates even when round N's blockers are entirely new/distinct
  // from round N-1's. False positives pause for a human rather than ship unconverged work.
  if (currentBlockingSignatures.length >= previousBlockingSignatures.length && previousBlockingSignatures.length > 0) {
    return true;
  }

  return false;
}

// ---------------------------------------------------------------------------
// Route resolution for reviewed steps
// ---------------------------------------------------------------------------

export interface ResolvedReviewedRoutes {
  readonly implementerRoute: ModelRoutingResolution;
  readonly reviewerRoute: ModelRoutingResolution;
  readonly routingInfo: {
    readonly distinct: boolean;
    readonly warningCode?: string;
  };
}

export interface ResolveReviewedRoutesInput {
  readonly tenant: string;
  readonly runId?: string;
  readonly step: string;
  readonly routing: ModelRoutingResolver;
  readonly logger?: {
    warn(message: string, details: Record<string, unknown>): void;
  };
}

export async function resolveReviewedRoutes(
  input: ResolveReviewedRoutesInput
): Promise<ResolvedReviewedRoutes> {
  const { tenant, runId, step, routing, logger } = input;

  // Attempt distinct resolution first
  try {
    const distinct = await routing.resolveDistinctAgentRoutes({
      tenant,
      ...(runId !== undefined ? { runId } : {}),
      step,
      roles: ['implementer', 'reviewer']
    });

    return {
      implementerRoute: distinct.resolutionsByRole['implementer']!,
      reviewerRoute: distinct.resolutionsByRole['reviewer']!,
      routingInfo: { distinct: true }
    };
  } catch (err) {
    // Only fall back on role_distinct_unsatisfied; re-throw everything else
    if (
      !(err instanceof ModelRoutingConfigurationError) ||
      err.code !== 'role_distinct_unsatisfied'
    ) {
      throw err;
    }

    // Log a sanitized warning — safe fields only, no credentials or raw config
    if (logger !== undefined) {
      const safeDetails = err.safeDetails;
      logger.warn('route_distinct_unsatisfied: falling back to per-role resolution', {
        runId: runId ?? null,
        step,
        roles: ['implementer', 'reviewer'],
        distinctBy: safeDetails?.distinctBy ?? null,
        warningCode: 'role_distinct_unsatisfied'
      });
    }

    // Fall back to resolving each role independently
    const [implementerRoute, reviewerRoute] = await Promise.all([
      routing.resolveAgentRoute({ tenant, ...(runId !== undefined ? { runId } : {}), step, role: 'implementer' }),
      routing.resolveAgentRoute({ tenant, ...(runId !== undefined ? { runId } : {}), step, role: 'reviewer' })
    ]);

    return {
      implementerRoute,
      reviewerRoute,
      routingInfo: { distinct: false, warningCode: 'role_distinct_unsatisfied' }
    };
  }
}

// ---------------------------------------------------------------------------
// Convergence engine
// ---------------------------------------------------------------------------

export class ConvergenceEngineConfigurationError extends Error {
  readonly code: 'missing_roles' | 'unsupported_step';
  constructor(code: 'missing_roles' | 'unsupported_step', message: string) {
    super(message);
    this.name = 'ConvergenceEngineConfigurationError';
    this.code = code;
  }
}

export type ReadConvergenceRun = (scope: { runId: string; tenant: string }) => Promise<Run | null>;

export interface ConvergenceEngineOptions {
  readonly readRun?: ReadConvergenceRun;
  readonly dispatcher: ReviewedRoleDispatcher;
  readonly git: RunWorkspaceGitPort;
  readonly feedback: FeedbackRepository;
  readonly runSteps: RunStepRepository;
  readonly routing: ModelRoutingResolver;
  readonly getPolicy?: (workflow: RunWorkflowDefinition, step: RunStepId) => ResolvedStepConvergencePolicy;
  readonly logger?: { warn(message: string, details?: unknown): void };
  readonly clock?: () => string;
  readonly repairRelaunchSleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly idGenerator?: () => string;
  readonly reviewerPrincipal?: Principal;
  readonly feedbackLifecycle?: FeedbackLifecycleDependencies;
  readonly reviewerResultCorrectionRequester?: ResultCorrectionRequester;
  readonly reviewerResultMaxCorrectionAttempts?: number;
  readonly reviewerResultNormalizers?: ResultNormalizerRegistry | readonly ResultNormalizer[];
}

export interface ConvergenceEngineInput {
  readonly signal?: AbortSignal;
  readonly commitResult?: CommitDispatchResult;
  readonly runId: string;
  readonly run: Run;
  readonly tenant: string;
  readonly runStep: RunStep;
  readonly stepDefinition: RunStepDefinition;
  readonly workflow: RunWorkflowDefinition;
  readonly workspace?: WorkspaceContext;
  readonly humanGuidance?: string;
  readonly recoveryDiagnostics?: string;
  readonly readBuildPauseDiagnostics?: () => Promise<string | undefined>;
  readonly verificationRework?: { readonly branch: string; readonly sourceSha: string };
  readonly repair?: import('./reviewed-role-dispatcher.js').RunRoleWorkInput['repair'];
  readonly readRepairDiff?: (candidateSha: string) => Promise<string>;
  readonly commitRepairRound?: (round: number) => ReturnType<RunWorkspaceGitPort['commitFiles']>;
  readonly recordRepairReview?: (checkpoint: ConvergenceCheckpoint) => Promise<void>;
  readonly priorRepairBlockers?: readonly ReviewerFindingContext[];
  readonly guardRepairLaunch?: (role: RunRoleWorkInput['role']) => Promise<boolean>;
  readonly settleRepairLaunch?: (input: {
    role: RunRoleWorkInput['role']; round: number; retry: number; launchId: string;
    failure?: RepairSessionFailure; sessionId?: string; relaunch: boolean;
  }) => Promise<boolean>;
  readonly ciRepair?: import('./reviewed-role-dispatcher.js').RepairTurnEvidence;
  /** Read the durable handoff immediately before each normal implementer dispatch. */
  readonly readNormalBuildConversation?: () => Promise<NonNullable<
    import('./reviewed-role-dispatcher.js').RunRoleWorkInput['normalBuildConversation']
  >>;
  readonly priorCheckpoint?: ConvergenceCheckpoint;
  /** Host-derived settlement evidence from answered build escalation pauses, not prompt history. */
  readonly resumedReviewerFeedbackIds?: readonly string[];
  /** Historical reviewer findings beyond a human-gate revision; never automatic settlement authority. */
  readonly revisionReviewerFindings?: ReadonlyMap<string, ReviewerFindingContext>;
  readonly retryRevisionSettlement?: ConvergenceCheckpoint;
  readonly pinBuildReview?: (sha: string, reviewAttemptId: string) => Promise<RunWorkInput['publicationReview']>;
  readonly stillOwns?: () => Promise<boolean>;
}

export type ConvergenceEscalationReason = 'max_rounds' | 'oscillation';

export type ConvergenceWorkResult = Exclude<RunWorkResult, CancelledWorkResult>;

export type ConvergenceEngineResult =
  | { readonly cancelled?: never; readonly workResult: ConvergenceWorkResult; readonly checkpointResult: ConvergenceCheckpoint }
  | { readonly cancelled: true; readonly workResult: CancelledWorkResult; readonly checkpointResult?: never };

export const cancelledConvergence = { cancelled: true, workResult: { directive: 'cancelled' } } as const;

export async function stopConvergenceRound(input: ConvergenceEngineInput, laterRound: boolean, readRun?: ReadConvergenceRun): Promise<boolean> {
  if (input.signal?.aborted) return true;
  if (laterRound && readRun) {
    const run = await readRun({ runId: input.runId, tenant: input.tenant });
    if (run === null || run.tenant !== input.tenant || run.terminal) return true;
  }
  return input.signal?.aborted === true;
}

export interface ConvergenceEngine {
  runSpec?(input: SpecConvergenceInput): Promise<SpecConvergenceResult>;
  run(input: ConvergenceEngineInput): Promise<ConvergenceEngineResult>;
}

function defaultReviewerPrincipal(tenant: string): Principal {
  return { id: 'reviewer', kind: 'model', tenantId: tenant };
}

function declinedSignaturesFromDispositions(
  dispositions: readonly FindingDisposition[],
  findingsByFeedbackId: ReadonlyMap<string, ReviewerFinding>
): readonly string[] {
  const out: string[] = [];
  for (const d of dispositions) {
    if (d.disposition !== 'declined') continue;
    const finding = findingsByFeedbackId.get(d.feedbackId);
    if (finding === undefined) continue;
    out.push(findingSignature(finding));
  }
  return out;
}

function findingContextFromFeedback(feedback: Pick<Feedback, 'id'>, finding: ReviewerFinding): ReviewerFindingContext {
  return {
    feedbackId: feedback.id,
    title: finding.title,
    body: finding.body,
    severity: finding.severity,
    ...(finding.externalId !== undefined ? { externalId: finding.externalId } : {}),
    ...(finding.anchor !== undefined ? { anchor: finding.anchor } : {})
  };
}

export function createConvergenceEngine(options: ConvergenceEngineOptions): ConvergenceEngine {
  const getPolicy = options.getPolicy ?? getStepConvergencePolicy;

  async function runEngine(input: ConvergenceEngineInput): Promise<ConvergenceEngineResult> {
    if (input.signal?.aborted) return cancelledConvergence;
    // ---- Validate step has both roles -------------------------------------
    const roles = input.stepDefinition.roles;
    const hasImplementer = roles.includes('implementer');
    const hasReviewer = roles.includes('reviewer');
    if (!hasImplementer || !hasReviewer) {
      throw new ConvergenceEngineConfigurationError(
        'missing_roles',
        `Step '${input.stepDefinition.id}' must declare both implementer and reviewer roles for convergence.`
      );
    }

    const policy = getPolicy(input.workflow, input.stepDefinition.id);
    const maxRounds = policy.maxRounds;

    // ---- Resolve routes ---------------------------------------------------
    const routes = await resolveReviewedRoutes({
      tenant: input.tenant,
      runId: input.runId,
      step: input.stepDefinition.id,
      routing: options.routing,
      ...(options.logger !== undefined ? { logger: options.logger } : {})
    });

    // ---- State across rounds ----------------------------------------------
    let reviewerPrincipal = options.reviewerPrincipal ?? defaultReviewerPrincipal(input.tenant);
    const rounds: ConvergenceRoundRecord[] = [];
    const accumulatedDeclinedSignatures: string[] = [];
    // Map every persisted finding by feedbackId so future-round dispositions can resolve.
    const findingsByFeedbackId = new Map<string, ReviewerFinding>();
    // Latest round's persisted feedback (used to feed required dispositions next round).
    let lastReviewerFindingContexts: ReviewerFindingContext[] = [];
    let lastBlockingFindingContexts: ReviewerFindingContext[] = [];
    let lastImplementerLastPosition: string | undefined;
    let lastReviewerLastPosition: string | undefined;
    let escalation: ConvergenceEscalationReason | undefined;
    let completed: Pick<ConvergenceCheckpoint, 'completedBuildReview' | 'cumulativeSummary'> = {};
    const basis = buildPauseBasis(input.runStep.checkpointResult);
    let lastHostCommit: { sha: string; round: number } | undefined;

    // ---- Construct feedbackLifecycle deps if possible ----------------------
    const feedback = guardConvergenceFeedback(options.feedback, input.commitResult);
    const feedbackLifecycleDeps: FeedbackLifecycleDependencies | undefined =
      options.idGenerator !== undefined && options.clock !== undefined
        ? { feedback, ids: options.idGenerator, clock: options.clock }
        : options.feedbackLifecycle === undefined ? undefined : {
            ...options.feedbackLifecycle, feedback: options.feedbackLifecycle.feedback === options.feedback
              ? feedback : guardConvergenceFeedback(options.feedbackLifecycle.feedback, input.commitResult)
          };

    // Load open implementation feedback from human revisions to seed round 1 context.
    const humanItems = input.repair?.evidence.cause.kind === 'human_feedback' ? input.repair.evidence.cause.items : [];
    if (input.repair) {
      lastReviewerFindingContexts = [...(input.priorRepairBlockers ?? [])];
      lastBlockingFindingContexts = [...lastReviewerFindingContexts, ...humanItems.map(item => ({
        feedbackId: item.id, title: item.title, body: item.body, severity: 'blocker' as const
      }))];
      for (const finding of lastReviewerFindingContexts) findingsByFeedbackId.set(finding.feedbackId, finding);
    } else if (feedbackLifecycleDeps !== undefined) {
      const openHumanFeedback = await options.feedback.listByRun(input.runId);
      const openImpl = openHumanFeedback.filter(
        fb => fb.target === 'implementation' && fb.status === 'open'
      );
      if (openImpl.length > 0) {
        lastBlockingFindingContexts = openImpl.map(fb => ({
          feedbackId: fb.id,
          title: fb.title,
          body: fb.body,
          severity: 'blocker' as const
        }));
      }
    }

    // The terminal reviewer result was committed before any normal advance or
    // diagnostic pause. Restart closes the same round; it does not start a writer.
    const saved = input.pinBuildReview && readCompletedBuildReview(input.runStep, input.run, true);
    if (saved) {
      const checkpoint = convergenceCheckpointSchema.parse(input.runStep.checkpointResult);
      if (!await input.pinBuildReview?.(saved.candidateSha, saved.attemptId) ||
          (input.stillOwns && !await input.stillOwns())) {
        return { workResult: { directive: 'fail', reason: 'verification_candidate_changed' }, checkpointResult: checkpoint };
      }
      if (checkpoint.outcome === 'converged') {
        if (feedbackLifecycleDeps) await addressOpenFeedbackForRunTarget({
          runId: input.runId, target: 'implementation', actor: input.run.owner,
          body: 'Addressed during implementation revision.'
        }, feedbackLifecycleDeps);
        return { workResult: { directive: 'advance' }, checkpointResult: checkpoint };
      }
      return { workResult: input.workflow.transitions['implementation.build']?.needs_input
        ? { directive: 'needs_input', question: `Convergence escalated: ${checkpoint.outcome}` }
        : { directive: 'fail', reason: 'workflow_escalation_edge_missing' }, checkpointResult: checkpoint };
    }

    let humanGuidance: string | undefined = input.humanGuidance;
    let repairEvidence = input.repair;

    const validateVerdict = (rawResult: unknown) => validateReviewerResult({
      ...(input.signal ? { signal: input.signal } : {}),
      runId: input.runId,
      step: input.stepDefinition.id,
      rawResult,
      ...(options.reviewerResultCorrectionRequester !== undefined
        ? { correctionRequester: options.reviewerResultCorrectionRequester } : {}),
      ...(options.reviewerResultMaxCorrectionAttempts !== undefined
        ? { maxCorrectionAttempts: options.reviewerResultMaxCorrectionAttempts } : {}),
      ...(options.reviewerResultNormalizers !== undefined
        ? { normalizers: options.reviewerResultNormalizers } : {})
    });

    const dispatchRole = async (roleInput: RunRoleWorkInput): Promise<ReviewedRoleDispatchResult> => {
      if (!roleInput.repair || !input.settleRepairLaunch) return options.dispatcher.runRole(roleInput);
      const held = { workResult: { directive: 'fail', reason: 'repair_workspace_held' } } as const;
      for (let retry = 0; ; retry++) {
        if (input.signal?.aborted) return cancelledConvergence;
        if (input.guardRepairLaunch && !await input.guardRepairLaunch(roleInput.role)) return held;
        if (input.signal?.aborted) return cancelledConvergence;
        const launchId = randomUUID();
        let result = await options.dispatcher.runRole({
          ...roleInput, repair: { ...roleInput.repair, launchId }
        });
        if (input.signal?.aborted || result.workResult.directive === 'cancelled') return cancelledConvergence;
        let failure = result.repairSessionFailure;
        if (result.workResult.directive === 'fail') {
          failure ??= repairResultFailure(result.workResult.reason);
        } else if (result.workResult.directive === 'advance') {
          if (roleInput.role === 'reviewer') {
            const raw = result.reviewerResult ?? result.workResult.result;
            const valid = raw === undefined ? { status: 'failed', reason: 'reviewer_result_missing' } as const
              : await validateVerdict(raw);
            if (valid.status === 'failed') failure = repairResultFailure(valid.reason);
            else result = { ...result, reviewerResult: valid.value };
          } else {
            const parsed = (result.dispositions ?? []).map(item => findingDispositionSchema.safeParse(item));
            const required = lastBlockingFindingContexts.map(item => item.feedbackId);
            const ignoreUnsolicited = humanItems.length === 0 && roleInput.round === 1 && required.length === 0;
            const allowed = new Set([...humanItems.map(item => item.id), ...findingsByFeedbackId.keys()]);
            const ids = new Set(parsed.flatMap(item => item.success ? [item.data.feedbackId] : []));
            if (parsed.some(item => !item.success) || (!ignoreUnsolicited && (ids.size !== parsed.length ||
                parsed.some(item => item.success && (!allowed.has(item.data.feedbackId) ||
                  !(item.data.disposition === 'fixed' ? item.data.summary : item.data.reason).trim()))))) {
              failure = repairResultFailure('disposition_invalid');
            } else if (required.some(id => !ids.has(id))) {
              failure = repairResultFailure('disposition_missing');
            }
          }
        }
        const relaunch = !!failure && retry < 2;
        if (!await input.settleRepairLaunch({
          role: roleInput.role, round: roleInput.round, retry, launchId, relaunch,
          ...(failure ? { failure } : {}), ...(result.sessionId ? { sessionId: result.sessionId } : {})
        })) return held;
        if (!failure) return result;
        if (!relaunch) return { ...result, workResult: { directive: 'fail', reason: 'repair_session_retries_exhausted' } };
        if (failure.kind === 'session_lost') {
          const delayMs = retry === 0 ? 5_000 : 30_000;
          options.logger?.warn('Relaunching the repair Codex role.', {
            event: 'codex_session_relaunch', runId: input.runId, runStepId: roleInput.repair.occurrenceId,
            step: roleInput.run.currentStep, role: roleInput.role, round: roleInput.round, retry: retry + 1, delayMs
          });
          try {
            const sleep = options.repairRelaunchSleep;
            if (sleep) await abortable(input.signal, () => sleep(delayMs, input.signal));
            else await repairDelay(delayMs, undefined, { signal: input.signal });
          } catch (error) {
            if (input.signal?.aborted) return cancelledConvergence;
            throw error;
          }
        }
      }
    };

    for (let roundNumber = 1; roundNumber <= maxRounds; roundNumber++) {
      if (await stopConvergenceRound(input, roundNumber > 1, options.readRun)) return cancelledConvergence;
      // 1) Implementer
      const implementerPauseDiagnostics = await input.readBuildPauseDiagnostics?.();
      const implReviewContext = lastBlockingFindingContexts.length > 0 || humanGuidance !== undefined
        ? {
            previousRounds: [...(input.priorCheckpoint?.rounds ?? []), ...rounds],
            previousFindings: lastReviewerFindingContexts,
            requiredDispositions: lastBlockingFindingContexts.map(c => ({
              feedbackId: c.feedbackId,
              title: c.title,
              severity: c.severity,
              body: c.body
            })),
            routingDistinct: routes.routingInfo.distinct,
            ...(humanGuidance !== undefined ? { humanGuidance } : {}),
            ...(implementerPauseDiagnostics ? { buildPauseDiagnostics: implementerPauseDiagnostics } : {}),
            ...(input.recoveryDiagnostics ? { recoveryDiagnostics: input.recoveryDiagnostics } : {})
          }
        : {
            previousRounds: [...(input.priorCheckpoint?.rounds ?? []), ...rounds],
            routingDistinct: routes.routingInfo.distinct,
            ...(implementerPauseDiagnostics ? { buildPauseDiagnostics: implementerPauseDiagnostics } : {}),
            ...(input.recoveryDiagnostics ? { recoveryDiagnostics: input.recoveryDiagnostics } : {})
          };

      if (input.stillOwns && !await input.stillOwns()) throw new Error('repair_claim_retired');
      if (input.signal?.aborted) return cancelledConvergence;
      const normalBuildConversation = await input.readNormalBuildConversation?.();
      if (input.signal?.aborted) return cancelledConvergence;
      const implDispatch: ReviewedRoleDispatchResult = await dispatchRole({
        runId: input.runId,
        run: input.run,
        tenant: input.tenant,
        role: 'implementer',
        ...(normalBuildConversation ? {
          normalBuildConversation: { ...normalBuildConversation, handoffRounds: [...normalBuildConversation.handoffRounds, ...rounds] },
          reviewedOccurrence: { id: input.runStep.id, workflow: input.workflow,
            ...(input.stillOwns ? { stillOwns: input.stillOwns } : {}) }
        } : {}),
        ...(input.signal ? { signal: input.signal } : {}),
        ...(input.ciRepair !== undefined ? { ciRepair: input.ciRepair } : {}),
        ...(repairEvidence ? { repair: repairEvidence } : {}),
        round: roundNumber,
        reviewContext: implReviewContext,
        toolPolicyMode: 'write',
        routeProfileId: routes.implementerRoute.profileId,
        route: routes.implementerRoute
      });

      if (implDispatch.workResult.directive === 'cancelled' || input.signal?.aborted) return cancelledConvergence;
      if (input.stillOwns && !await input.stillOwns()) throw new Error('repair_claim_retired');
      if (input.signal?.aborted) return cancelledConvergence;
      // If implementer asked for input, surface that immediately.
      if (implDispatch.workResult.directive === 'needs_input') {
        let receipt: string | null = null;
        const workspace = input.workspace;
        if (input.ciRepair !== undefined && workspace !== undefined) {
          receipt = (await commitConvergenceEffect(input.commitResult, () => options.git.commitFiles({
            runId: input.runId, workspaceRepoRoot: workspace.workspaceRepoRoot,
            message: 'chore: checkpoint CI repair for guidance', allowEmpty: true
          })))?.commitSha ?? null;
        }
        return {
          workResult: implDispatch.workResult,
          checkpointResult: { ...buildCheckpoint({
            step: input.stepDefinition.id,
            maxRounds,
            routes,
            rounds,
            outcome: 'needs_input',
            openFeedbackIds: collectOpenFeedbackIds(rounds, accumulatedDeclinedSignatures),
            lastImplementerLastPosition: implDispatch.lastPosition ?? lastImplementerLastPosition,
            lastReviewerLastPosition
          }), ...(verificationShaSchema.safeParse(receipt).success ? { buildPauseCommitSha: receipt! } : {}) }
        };
      }
      if (implDispatch.workResult.directive === 'fail') {
        return {
          workResult: implDispatch.workResult,
          checkpointResult: buildCheckpoint({
            step: input.stepDefinition.id,
            maxRounds,
            routes,
            rounds,
            outcome: 'max_rounds',
            openFeedbackIds: collectOpenFeedbackIds(rounds, accumulatedDeclinedSignatures),
            lastImplementerLastPosition: implDispatch.lastPosition ?? lastImplementerLastPosition,
            lastReviewerLastPosition
          })
        };
      }
      lastImplementerLastPosition = implDispatch.lastPosition ?? lastImplementerLastPosition;

      // Validate and track declined dispositions from implementer so they become non-blocking going forward.
      const rawImplDispositions = implDispatch.dispositions ?? [];
      const implDispositions: FindingDisposition[] = [];
      for (const raw of rawImplDispositions) {
        const parsedDisposition = findingDispositionSchema.safeParse(raw);
        if (!parsedDisposition.success) {
          return {
            workResult: { directive: 'fail', reason: 'disposition_invalid' },
            checkpointResult: buildCheckpoint({
              step: input.stepDefinition.id,
              maxRounds,
              routes,
              rounds,
              outcome: 'max_rounds',
              openFeedbackIds: collectOpenFeedbackIds(rounds, accumulatedDeclinedSignatures),
              lastImplementerLastPosition: implDispatch.lastPosition ?? lastImplementerLastPosition,
              lastReviewerLastPosition
            })
          };
        }
        implDispositions.push(parsedDisposition.data);
      }

      // A check or conflict is not feedback. Tolerate well-formed unsolicited
      // dispositions in this one case, without carrying them into review or settlement.
      if (input.repair && input.repair.evidence.cause.kind !== 'human_feedback' &&
          roundNumber === 1 && lastBlockingFindingContexts.length === 0) {
        implDispositions.length = 0;
      }

      // In later rounds, require a disposition for every carried-forward blocking finding.
      if (input.repair) {
        const allowed = new Set([...humanItems.map(item => item.id), ...findingsByFeedbackId.keys()]);
        const ids = new Set(implDispositions.map(disposition => disposition.feedbackId));
        if (ids.size !== implDispositions.length || implDispositions.some(disposition => !allowed.has(disposition.feedbackId) ||
            !(disposition.disposition === 'fixed' ? disposition.summary : disposition.reason).trim())) {
          return { workResult: { directive: 'fail', reason: 'disposition_invalid' },
            checkpointResult: buildCheckpoint({ step: input.stepDefinition.id, maxRounds, routes, rounds,
              outcome: 'max_rounds', openFeedbackIds: [], lastImplementerLastPosition, lastReviewerLastPosition }) };
        }
      }
      if ((roundNumber > 1 || input.repair) && lastBlockingFindingContexts.length > 0) {
        const disposedFeedbackIds = new Set(implDispositions.map(d => d.feedbackId));
        const missing = lastBlockingFindingContexts.filter(c => !disposedFeedbackIds.has(c.feedbackId));
        if (missing.length > 0) {
          return {
            workResult: { directive: 'fail', reason: 'disposition_missing' },
            checkpointResult: buildCheckpoint({
              step: input.stepDefinition.id,
              maxRounds,
              routes,
              rounds,
              outcome: 'max_rounds',
              openFeedbackIds: collectOpenFeedbackIds(rounds, accumulatedDeclinedSignatures),
              lastImplementerLastPosition: implDispatch.lastPosition ?? lastImplementerLastPosition,
              lastReviewerLastPosition
            })
          };
        }
      }

      const newlyDeclined = declinedSignaturesFromDispositions(implDispositions, findingsByFeedbackId);
      for (const sig of newlyDeclined) {
        if (!accumulatedDeclinedSignatures.includes(sig)) accumulatedDeclinedSignatures.push(sig);
      }

      // 2) Commit implementer's changes BEFORE reviewer runs. The repair callback
      // also journals host provenance; test-edit capture is a separate close effect.
      const commitMessage = `convergence(${input.stepDefinition.id}): round ${roundNumber} implementer`;
      const commitResult = await commitConvergenceEffect(input.commitResult, () => input.commitRepairRound ? input.commitRepairRound(roundNumber) : options.git.commitFiles({
        runId: input.runId,
        workspaceRepoRoot: input.workspace?.workspaceRepoRoot ?? '',
        message: commitMessage,
        allowEmpty: true
      })) ?? { commitSha: null, changedFileCount: 0, changedFilePaths: [] };

      // 3) Reviewer (read-only).
      if (input.repair && repairEvidence) {
        const candidateSha = commitResult.commitSha ?? repairEvidence.candidateSha;
        const diff = await input.readRepairDiff?.(candidateSha).catch(() => undefined);
        repairEvidence = { ...input.repair, candidateSha, ...(diff ? { diff } : {}),
          changedPaths: commitResult.changedFilePaths.slice(0, 100) };
      }
      if (input.stillOwns && !await input.stillOwns()) throw new Error('repair_claim_retired');
      if (input.signal?.aborted) return cancelledConvergence;
      const reviewAttemptId = randomUUID();
      const hostCommit = verificationShaSchema.safeParse(commitResult.commitSha);
      if (hostCommit.success) lastHostCommit = { sha: hostCommit.data, round: roundNumber };
      const candidate = hostCommit.success || commitResult.commitSha === null ? lastHostCommit?.sha ?? basis?.sha : undefined;
      const reviewPin = !input.repair && !input.ciRepair && basis && candidate
        ? await input.pinBuildReview?.(candidate, reviewAttemptId) : undefined;
      const reviewerPauseDiagnostics = await input.readBuildPauseDiagnostics?.();
      const reviewDispatch: ReviewedRoleDispatchResult = await dispatchRole({
        runId: input.runId,
        run: input.run,
        tenant: input.tenant,
        role: 'reviewer',
        ...(reviewPin ? { publicationReview: reviewPin } : {}),
        ...(input.signal ? { signal: input.signal } : {}),
        ...(input.ciRepair !== undefined ? { ciRepair: input.ciRepair } : {}),
        ...(repairEvidence ? { repair: repairEvidence } : {}),
        round: roundNumber,
        reviewContext: {
          previousRounds: [...(input.priorCheckpoint?.rounds ?? []), ...rounds],
          routingDistinct: routes.routingInfo.distinct,
          ...(reviewerPauseDiagnostics ? { buildPauseDiagnostics: reviewerPauseDiagnostics } : {}),
          ...(input.humanGuidance && reviewerPauseDiagnostics ? { humanGuidance: input.humanGuidance } : {}),
          ...(input.recoveryDiagnostics ? { recoveryDiagnostics: input.recoveryDiagnostics } : {})
        },
        toolPolicyMode: 'read_only',
        routeProfileId: routes.reviewerRoute.profileId,
        route: routes.reviewerRoute
      });
      if (reviewDispatch.workResult.directive === 'cancelled' || input.signal?.aborted) return cancelledConvergence;
      if (input.stillOwns && !await input.stillOwns()) throw new Error('repair_claim_retired');
      if (input.signal?.aborted) return cancelledConvergence;
      lastReviewerLastPosition = reviewDispatch.lastPosition ?? lastReviewerLastPosition;
      if (reviewDispatch.modelPrincipal !== undefined) {
        reviewerPrincipal = reviewDispatch.modelPrincipal;
      }

      if (reviewDispatch.workResult.directive === 'fail') {
        return {
          workResult: reviewDispatch.workResult,
          checkpointResult: buildCheckpoint({
            step: input.stepDefinition.id,
            maxRounds,
            routes,
            rounds,
            outcome: 'max_rounds',
            openFeedbackIds: collectOpenFeedbackIds(rounds, accumulatedDeclinedSignatures),
            lastImplementerLastPosition,
            lastReviewerLastPosition
          })
        };
      }

      if (reviewDispatch.workResult.directive === 'needs_input') {
        return {
          workResult: reviewDispatch.workResult,
          checkpointResult: { ...buildCheckpoint({
            step: input.stepDefinition.id,
            maxRounds,
            routes,
            rounds,
            outcome: 'needs_input',
            openFeedbackIds: collectOpenFeedbackIds(rounds, accumulatedDeclinedSignatures),
            lastImplementerLastPosition,
            lastReviewerLastPosition
          }), ...(verificationShaSchema.safeParse(commitResult.commitSha).success ? { buildPauseCommitSha: commitResult.commitSha! } : {}) }
        };
      }

      // 4) Validate reviewer result against schema.
      const rawResult = reviewDispatch.reviewerResult
        ?? (reviewDispatch.workResult.directive === 'advance'
          ? (reviewDispatch.workResult.result as unknown)
          : undefined);
      if (rawResult === undefined) {
        return {
          workResult: { directive: 'fail', reason: 'reviewer_result_missing' },
          checkpointResult: buildCheckpoint({
            step: input.stepDefinition.id,
            maxRounds,
            routes,
            rounds,
            outcome: 'max_rounds',
            openFeedbackIds: collectOpenFeedbackIds(rounds, accumulatedDeclinedSignatures),
            lastImplementerLastPosition,
            lastReviewerLastPosition
          })
        };
      }
      const reviewerValidation = input.repair && reviewDispatch.reviewerResult
        ? { status: 'valid', value: reviewDispatch.reviewerResult } as const : await validateVerdict(rawResult);
      if (reviewerValidation.status === 'failed') {
        return {
          workResult: { directive: 'fail', reason: reviewerValidation.reason },
          checkpointResult: buildCheckpoint({
            step: input.stepDefinition.id,
            maxRounds,
            routes,
            rounds,
            outcome: 'max_rounds',
            openFeedbackIds: collectOpenFeedbackIds(rounds, accumulatedDeclinedSignatures),
            lastImplementerLastPosition,
            lastReviewerLastPosition
          })
        };
      }
      const reviewerResult: ReviewerResult = reviewerValidation.value;
      if (input.signal?.aborted) return cancelledConvergence;
      const findings: readonly ReviewerFinding[] = reviewerResult.status === 'findings' ? reviewerResult.findings : [];

      // 5) Persist reviewer findings as Feedback BEFORE convergence decision.
      const scopedIds = findings.map((finding, index) => ({ id: `${input.runStep.id}:r${roundNumber}:f${index + 1}`, finding }));
      const persisted = input.repair ? {
        feedback: scopedIds.map(({ id }) => ({ id })),
        findingsByFeedbackId: Object.fromEntries(scopedIds.map(({ id, finding }) => [id, finding]))
      } : findings.length > 0
        ? await createReviewerFeedback({
            run: input.run,
            step: input.stepDefinition.id,
            reviewerPrincipal,
            findings,
            repository: feedback,
            ...(options.clock !== undefined ? { clock: options.clock } : {}),
            ...(options.idGenerator !== undefined ? { idGenerator: options.idGenerator } : {})
          })
        : { feedback: [] as readonly Feedback[], findingsByFeedbackId: {} as Record<string, ReviewerFinding> };

      // Update findings-by-feedbackId map.
      const roundFindings: ConvergenceRoundFinding[] = [];
      const roundFindingContexts: ReviewerFindingContext[] = [];
      for (const fb of persisted.feedback) {
        const finding = persisted.findingsByFeedbackId[fb.id]!;
        findingsByFeedbackId.set(fb.id, finding);
        const sig = findingSignature(finding);
        const blocking = isBlockingFinding(finding, accumulatedDeclinedSignatures);
        roundFindings.push({
          feedbackId: fb.id,
          title: finding.title,
          body: finding.body,
          severity: finding.severity,
          ...(finding.externalId !== undefined ? { externalId: finding.externalId } : {}),
          ...(finding.anchor !== undefined ? { anchor: finding.anchor } : {}),
          blocking,
          source: 'reviewer',
          signature: sig
        });
        roundFindingContexts.push(findingContextFromFeedback(fb, finding));
      }

      // 6) Compute blocking set from this round's persisted findings.
      const currentBlockingSignatures = roundFindings.filter(f => f.blocking).map(f => f.signature);
      const blockingThisRound = roundFindings.filter(f => f.blocking);
      lastReviewerFindingContexts = roundFindingContexts;
      lastBlockingFindingContexts = blockingThisRound.map(f => {
        const ctx: ReviewerFindingContext = {
          feedbackId: f.feedbackId,
          title: f.title,
          body: f.body,
          severity: f.severity
        };
        return ctx;
      });

      // 7) Decide outcome for this round.
      const noBlocking = currentBlockingSignatures.length === 0;
      let outcome: ConvergenceRoundOutcome;
      if (noBlocking) {
        outcome = 'converged';
      } else if (roundNumber >= maxRounds) {
        outcome = 'max_rounds';
        escalation = 'max_rounds';
      } else if (detectOscillation(rounds, currentBlockingSignatures)) {
        outcome = 'oscillation';
        escalation = 'oscillation';
      } else {
        outcome = 'continue';
      }

      const roundRecord: ConvergenceRoundRecord = {
        round: roundNumber,
        ...(implDispatch.sessionId !== undefined ? { implementerSessionId: implDispatch.sessionId } : {}),
        ...(reviewDispatch.sessionId !== undefined ? { reviewerSessionId: reviewDispatch.sessionId } : {}),
        ...(commitResult.commitSha !== null ? { implementerCommitSha: commitResult.commitSha } : { implementerCommitSha: null }),
        changedFileCount: commitResult.changedFileCount,
        changedFilePaths: mergeChangedFiles(commitResult.changedFilePaths),
        findings: roundFindings,
        dispositions: implDispositions,
        outcome,
        altitude: 'build'
      };
      rounds.push(roundRecord);

      // 8) Persist checkpoint after each reviewer pass.
      const checkpointOutcome: ConvergenceOutcome = noBlocking
        ? 'converged'
        : (escalation ?? 'max_rounds');
      const ownedPin = outcome !== 'continue' && reviewPin && candidate && basis && !input.signal?.aborted &&
        (!input.stillOwns || await input.stillOwns()) && await input.pinBuildReview?.(candidate, reviewAttemptId);
      const requiresPin = !input.repair && !input.ciRepair && basis && input.pinBuildReview;
      if (!requiresPin || (ownedPin && ownedPin.treeSha === reviewPin?.treeSha)) {
        Object.assign(roundRecord, satisfiedReviewNotes(reviewerResult));
      }
      if (ownedPin && candidate && basis && ownedPin.treeSha === reviewPin?.treeSha &&
          persisted.feedback.length === findings.length) {
        const summary = buildCumulativeImplementationSummary({
          rounds: buildImplementationSummaryRoundInputs(rounds),
          completedAt: (options.clock ?? (() => new Date().toISOString()))()
        });
        completed = {
          completedBuildReview: {
            version: 1, runId: input.runId, tenant: input.tenant, buildStepId: input.runStep.id,
            round: roundNumber, candidateSha: candidate, basis, source: lastHostCommit ? 'host_commit' : 'starting_commit',
            ...(lastHostCommit ? { commitRound: lastHostCommit.round } : {}),
            attemptId: reviewAttemptId, role: 'reviewer', verdict: reviewerResult.status,
            findingIds: roundFindings.map(finding => finding.feedbackId),
            ...(reviewDispatch.sessionId ? { sessionId: reviewDispatch.sessionId } : {})
          },
          cumulativeSummary: { ...summary, cumulativeSummary: summary.cumulativeSummary ||
            summarizeChangedPaths(summary.changedFiles) || 'No file changes recorded in these reviewed rounds.' }
        };
      }
      const checkpoint = { ...buildCheckpoint({
        step: input.stepDefinition.id,
        maxRounds,
        routes,
        rounds,
        outcome: checkpointOutcome,
        openFeedbackIds: collectOpenFeedbackIds(rounds, accumulatedDeclinedSignatures),
        lastImplementerLastPosition,
        lastReviewerLastPosition
      }), ...completed };
      if (input.signal?.aborted) return cancelledConvergence;
      if (input.repair && input.recordRepairReview) {
        await input.recordRepairReview(checkpoint);
      } else try {
        await commitConvergenceEffect(input.commitResult, () => options.runSteps.updateCheckpoint({
          runStepId: input.runStep.id,
          runId: input.runId,
          tenant: input.tenant,
          checkpointResult: (input.repair
            ? { kind: 'repair_edit', convergence: checkpoint, candidateSha: repairEvidence?.candidateSha,
              repair: (input.runStep.checkpointResult as { repair?: unknown } | null)?.repair }
            : { ...checkpoint, ...buildPauseContinuation(input.runStep.checkpointResult) }) as unknown as JsonValue
        }));
      } catch (err) {
        if (completed.completedBuildReview) throw err;
        options.logger?.warn('convergence checkpoint persistence failed', {
          runId: input.runId,
          step: input.stepDefinition.id,
          round: roundNumber,
          errorName: err instanceof Error ? err.name : typeof err
        });
      }

      if (input.signal?.aborted) return cancelledConvergence;
      // 9) Decide loop continuation
      if (noBlocking) {
        // Address open human-provided implementation feedback now that convergence succeeded.
        if (!input.repair && feedbackLifecycleDeps !== undefined) {
          await addressOpenFeedbackForRunTarget({
            runId: input.runId,
            target: 'implementation',
            actor: input.run.owner,
            body: 'Addressed during implementation revision.'
          }, feedbackLifecycleDeps);
        }
        return {
          workResult: { directive: 'advance', result: checkpoint as unknown as Readonly<Record<string, unknown>> },
          checkpointResult: checkpoint
        };
      }
      if (escalation !== undefined) {
        break;
      }
      // Clear humanGuidance after round 1 so it is not re-sent to subsequent rounds.
      humanGuidance = undefined;
      // Else continue to next round.
    }

    // Loop exited without converging — escalate.
    const finalOutcome: ConvergenceOutcome = escalation ?? 'max_rounds';
    const checkpoint = { ...buildCheckpoint({
      step: input.stepDefinition.id,
      maxRounds,
      routes,
      rounds,
      outcome: finalOutcome,
      openFeedbackIds: collectOpenFeedbackIds(rounds, accumulatedDeclinedSignatures),
      lastImplementerLastPosition,
      lastReviewerLastPosition
    }), ...completed };

    // Decide directive for escalation: prefer 'needs_input' when the workflow allows it.
    const transitions = input.workflow.transitions as Record<string, Partial<Record<RunDirective, RunStepId>> | undefined>;
    const hasNeedsInputEdge = transitions[input.stepDefinition.id]?.['needs_input'] !== undefined;
    const workResult: RunWorkResult = input.repair ? { directive: 'fail', reason: 'repair_rounds_exhausted' } : hasNeedsInputEdge
      ? { directive: 'needs_input', question: `Convergence escalated: ${finalOutcome}` }
      : { directive: 'fail', reason: 'workflow_escalation_edge_missing' };

    return { workResult, checkpointResult: checkpoint };
  }

  return { async run(input) {
    try { return await runEngine(input); }
    catch (error) {
      if (input.signal?.aborted) return cancelledConvergence;
      throw error;
    }
  } };
}

function buildCheckpoint(args: {
  readonly step: string;
  readonly maxRounds: number;
  readonly routes: ResolvedReviewedRoutes;
  readonly rounds: readonly ConvergenceRoundRecord[];
  readonly outcome: ConvergenceOutcome;
  readonly openFeedbackIds: readonly string[];
  readonly lastImplementerLastPosition: string | undefined;
  readonly lastReviewerLastPosition: string | undefined;
}): ConvergenceCheckpoint {
  const routing: ConvergenceCheckpoint['routing'] = {
    distinct: args.routes.routingInfo.distinct,
    ...(args.routes.routingInfo.warningCode !== undefined
      ? { warningCode: args.routes.routingInfo.warningCode as 'role_distinct_unsatisfied' }
      : {})
  };
  const lastPositions: ConvergenceCheckpoint['lastPositions'] = {
    ...(args.lastImplementerLastPosition !== undefined ? { implementer: args.lastImplementerLastPosition } : {}),
    ...(args.lastReviewerLastPosition !== undefined ? { reviewer: args.lastReviewerLastPosition } : {})
  };
  return {
    kind: 'convergence_review',
    step: args.step,
    maxRounds: args.maxRounds,
    routing,
    rounds: args.rounds.map(r => r),
    outcome: args.outcome,
    openFeedbackIds: [...args.openFeedbackIds],
    lastPositions
  };
}

function collectOpenFeedbackIds(
  rounds: readonly ConvergenceRoundRecord[],
  declinedSignatures: readonly string[]
): readonly string[] {
  // Only report findings that are still blocking in the last reviewer pass.
  // Earlier rounds' blockers that were fixed by a later implementer are not open.
  const lastRound = rounds[rounds.length - 1];
  if (lastRound === undefined) return [];
  const declined = new Set(declinedSignatures);
  return lastRound.findings
    .filter(f => f.severity !== 'info' && !declined.has(f.signature))
    .map(f => f.feedbackId);
}
