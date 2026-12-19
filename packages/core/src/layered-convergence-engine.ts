import { verificationShaSchema } from '@autocatalyst/api-contract';
import { buildPauseContinuation } from './build-pause-verification.js';
import { guardConvergenceFeedback, commitConvergenceEffect } from './dispatch-result-commits.js';
import { runSpecConvergence } from './spec-convergence.js';
import { satisfiedReviewNotes } from './review-notes.js';
import type {
  AltitudeCheckpointRef,
  ConvergenceCheckpoint,
  ConvergenceOutcome,
  ConvergenceRoundFinding,
  ConvergenceRoundOutcome,
  ConvergenceRoundRecord,
  Feedback,
  FindingDisposition,
  ImplementationAltitude,
  JsonValue,
  Principal,
  ReviewerFinding,
  ReviewNote,
  ReviewerFindingContext,
  ReviewerResult
} from '@autocatalyst/api-contract';
import { findingDispositionSchema } from '@autocatalyst/api-contract';
import type { ResultCorrectionRequester, ResultNormalizer, ResultNormalizerRegistry } from '@autocatalyst/execution';
import { validateReviewerResult } from './reviewer-result-validation.js';
import type { ModelRoutingResolver } from './model-routing-resolver.js';
import { FeedbackConcurrentModificationError, type FeedbackRepository, type RunStepRepository } from './domain-repositories.js';
import type {
  ReviewedRoleDispatcher,
  ReviewedRoleDispatchResult,
  ReviewContext
} from './reviewed-role-dispatcher.js';
import type { RunWorkspaceGitPort } from './run-workspace-git.js';
import { createConvergenceFeedback } from './convergence-feedback.js';
import { validateAltitudeContract } from './altitude-contract-validator.js';
import { validateBuildContractPreservation } from './build-contract-preservation.js';
import { mergeChangedFiles } from './implementation-summary.js';
import { filterAltitudeFindings } from './layered-finding-filter.js';
import type { RunStepId } from './run-step-catalog.js';
import type { RunDirective, RunWorkflowDefinition } from './run-workflows.js';
import type { ResolvedStepConvergencePolicy } from './convergence-policy.js';
import { getStepConvergencePolicy, getImplementationAltitudeLadder } from './convergence-policy.js';
import type { RunWorkResult, WorkspaceContext } from './orchestrator.js';
import {
  cancelledConvergence,
  stopConvergenceRound,
  type ReadConvergenceRun,
  type ConvergenceWorkResult,
  findingSignature,
  isBlockingFinding,
  detectOscillation,
  resolveReviewedRoutes,
  ConvergenceEngineConfigurationError,
  type ResolvedReviewedRoutes,
  type ConvergenceEngine,
  type ConvergenceEngineInput,
  type ConvergenceEngineResult
} from './convergence-engine.js';

export interface LayeredConvergenceEngineOptions {
  readonly readRun?: ReadConvergenceRun;
  readonly dispatcher: ReviewedRoleDispatcher;
  readonly git: RunWorkspaceGitPort;
  readonly feedback: FeedbackRepository;
  readonly runSteps: RunStepRepository;
  readonly routing: ModelRoutingResolver;
  readonly getPolicy?: (
    workflow: RunWorkflowDefinition,
    step: RunStepId
  ) => ResolvedStepConvergencePolicy;
  readonly logger?: {
    warn(message: string, details?: unknown): void;
    info?(event: string, fields: Record<string, unknown>): void;
    error?(event: string, fields: Record<string, unknown>): void;
  };
  readonly clock?: () => string;
  readonly idGenerator?: () => string;
  readonly reviewerPrincipal?: Principal;
  /** Called after the first implementer dispatch to pick up workspace context that
   *  became available during provisioning (e.g. chore/bug runs whose workspace is
   *  cloned on-demand rather than resolved from a pre-existing registry entry). */
  readonly workspaceContextRefresher?: (runId: string) => Promise<WorkspaceContext | undefined>;
  readonly reviewerResultCorrectionRequester?: ResultCorrectionRequester;
  readonly reviewerResultMaxCorrectionAttempts?: number;
  readonly reviewerResultNormalizers?: ResultNormalizerRegistry | readonly ResultNormalizer[];
}

function defaultReviewerPrincipal(tenant: string): Principal {
  return { id: 'reviewer', kind: 'model', tenantId: tenant };
}

const ALTITUDE_ALLOWED_WORK: Readonly<Record<ImplementationAltitude, string>> = {
  layout: 'Define module layout and file structure only — no implementations or tests.',
  public_api: 'Define public TypeScript type declarations only — no implementations or tests.',
  private_api: 'Define private TypeScript type declarations only — no implementations or tests.',
  build: 'Implement all functionality and add tests.'
};

const ALTITUDE_FINDING_CATEGORIES: Readonly<Record<ImplementationAltitude, readonly string[]>> = {
  layout: ['layout', 'contract_violation'],
  public_api: ['public_api', 'contract_violation'],
  private_api: ['private_api', 'contract_violation'],
  build: ['layout', 'public_api', 'private_api', 'build', 'contract_violation', 'build_drift']
};

function findingContextFromFeedback(
  feedback: Feedback,
  finding: ReviewerFinding
): ReviewerFindingContext {
  return {
    feedbackId: feedback.id,
    title: finding.title,
    body: finding.body,
    severity: finding.severity,
    ...(finding.externalId !== undefined ? { externalId: finding.externalId } : {}),
    ...(finding.anchor !== undefined ? { anchor: finding.anchor } : {})
  };
}

function buildLayeredCheckpoint(args: {
  readonly step: string;
  readonly maxRounds: number;
  readonly routes: ResolvedReviewedRoutes;
  readonly rounds: readonly ConvergenceRoundRecord[];
  readonly outcome: ConvergenceOutcome;
  readonly openFeedbackIds: readonly string[];
  readonly lastImplementerLastPosition: string | undefined;
  readonly lastReviewerLastPosition: string | undefined;
  readonly depth: ResolvedStepConvergencePolicy['depth'];
  readonly currentAltitude: ImplementationAltitude;
  readonly acceptedCheckpoints: readonly AltitudeCheckpointRef[];
  readonly reworkSourceSha: string | undefined;
}): ConvergenceCheckpoint {
  const routing: ConvergenceCheckpoint['routing'] = {
    distinct: args.routes.routingInfo.distinct,
    ...(args.routes.routingInfo.warningCode !== undefined
      ? { warningCode: args.routes.routingInfo.warningCode as 'role_distinct_unsatisfied' }
      : {})
  };
  const lastPositions: ConvergenceCheckpoint['lastPositions'] = {
    ...(args.lastImplementerLastPosition !== undefined
      ? { implementer: args.lastImplementerLastPosition }
      : {}),
    ...(args.lastReviewerLastPosition !== undefined
      ? { reviewer: args.lastReviewerLastPosition }
      : {})
  };
  return {
    kind: 'convergence_review',
    step: args.step,
    maxRounds: args.maxRounds,
    routing,
    rounds: args.rounds.map((r) => r),
    outcome: args.outcome,
    openFeedbackIds: [...args.openFeedbackIds],
    lastPositions,
    depth: args.depth,
    currentAltitude: args.currentAltitude,
    acceptedCheckpoints: args.acceptedCheckpoints.map((c) => c),
    ...(args.reworkSourceSha ? { reworkSourceSha: args.reworkSourceSha } : {})
  };
}

function collectOpenFeedbackIds(
  rounds: readonly ConvergenceRoundRecord[]
): readonly string[] {
  const lastRound = rounds[rounds.length - 1];
  if (lastRound === undefined) return [];
  return lastRound.findings.filter((f) => f.blocking).map((f) => f.feedbackId);
}

type RevisionSettlement = NonNullable<ConvergenceCheckpoint['revisionSettlement']>;

function isBlockingReviewerFeedback(
  item: Feedback | null,
  { runId, tenant }: ConvergenceEngineInput
): item is Feedback & { status: 'open' | 'addressed' } {
  return item !== null && (item.status === 'open' || item.status === 'addressed') &&
    item.runId === runId && item.tenant === tenant && item.target === 'implementation' &&
    item.thread[0]?.author.kind === 'model' && item.thread[0].author.tenantId === tenant;
}

function verifiedRevisionFindings(
  review: NonNullable<ReviewContext['revisionReview']>,
  result: ReviewerResult
): RevisionSettlement['findings'] {
  const verifications = result.verifiedRevisionFindings ?? [];
  const candidates = new Map(review.findings.map(finding => [finding.feedbackId, finding]));
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const { feedbackId } of verifications) {
    if (seen.has(feedbackId)) duplicates.add(feedbackId);
    seen.add(feedbackId);
  }
  const normalize = (value: string) => value.trim().toLowerCase().replace(/\s+/g, ' ');
  return verifications.filter(verification => {
    const original = candidates.get(verification.feedbackId);
    if (!original || duplicates.has(verification.feedbackId) ||
        (verification.verification === 'fixed' && original.disposition?.disposition !== 'fixed')) return false;
    return result.status === 'satisfied' || !result.findings.some(finding =>
      finding.externalId === original.feedbackId ||
      (original.externalId !== undefined && finding.externalId === original.externalId) ||
      normalize(finding.title) === normalize(original.title) ||
      normalize(finding.body) === normalize(original.body)
    );
  });
}

interface AltitudeLoopState {
  startedRound: boolean;
  reworkSourceSha: string | undefined;
  buildPauseCommitSha?: string;
  readonly allRounds: ConvergenceRoundRecord[];
  readonly acceptedCheckpoints: AltitudeCheckpointRef[];
  lastImplementerLastPosition: string | undefined;
  lastReviewerLastPosition: string | undefined;
  reviewerPrincipal: Principal;
  /** Feedback the engine authored from reviewer findings across every altitude. These are
   *  AI-internal convergence artifacts (target: implementation, author: model) and must be
   *  resolved once the engine fully converges, or they would block the human review gate. */
  readonly createdReviewerFeedbackIds: Set<string>;
}

type AltitudeLoopOutcome =
  | { readonly kind: 'accepted'; readonly resolvedWorkspace: WorkspaceContext | undefined; readonly revisionSettlement?: RevisionSettlement;
    readonly revisionNotes?: ReviewNote[] }
  | { readonly kind: 'escalated'; readonly reason: 'max_rounds' | 'oscillation' }
  | { readonly kind: 'failed'; readonly workResult: ConvergenceWorkResult }
  | { readonly kind: 'cancelled' };

export function createLayeredConvergenceEngine(
  options: LayeredConvergenceEngineOptions
): ConvergenceEngine {
  const getPolicy = options.getPolicy ?? getStepConvergencePolicy;
  const clock = options.clock ?? (() => new Date().toISOString());

  // Both open and addressed reviewer findings block approval. Full convergence is their
  // confirmation; human feedback still requires the human gate's separate confirmation.
  const resolveEngineReviewerFeedback = async (
    feedbackIds: Iterable<string>,
    input: ConvergenceEngineInput,
    feedback: FeedbackRepository,
    settlement?: RevisionSettlement
  ): Promise<void> => {
    const { tenant } = input;
    const repair = input.ciRepair !== undefined;
    const systemPrincipal: Principal = { id: 'system', kind: 'system', tenantId: tenant };
    const blocks = (item: Feedback | null): item is Feedback & { status: 'open' | 'addressed' } =>
      repair ? item?.status === 'open' : isBlockingReviewerFeedback(item, input);
    const verified = new Map(settlement?.findings.map(finding => [finding.feedbackId, finding]));
    for (const feedbackId of feedbackIds) {
      try {
        const existing = await feedback.findById(feedbackId);
        if (!blocks(existing)) continue;
        const evidence = verified.get(feedbackId);
        await feedback.updateStatusAndAppendThread({
          feedbackId,
          expectedStatus: existing.status,
          nextStatus: 'resolved',
          threadEntry: {
            id: options.idGenerator?.() ?? `thread_reviewer_resolved_${feedbackId}`,
            author: systemPrincipal,
            body: settlement && evidence
              ? `Resolved by implementation revision ${settlement.candidateSha} (${evidence.verification === 'fixed' ? 'fix verified' : 'no longer applicable'}): ${evidence.reason}`
              : 'Resolved by implementation convergence.',
            createdAt: clock()
          },
          updatedAt: clock()
        });
      } catch (error) {
        // Keep the separate CI repair lifecycle unchanged. For a regular build, only
        // accept a competing status write if it has already removed the blocker.
        if (repair) continue;
        if (error instanceof FeedbackConcurrentModificationError && !blocks(await feedback.findById(feedbackId))) continue;
        throw error;
      }
    }
  };

  async function finishBuild(
    input: ConvergenceEngineInput,
    checkpoint: ConvergenceCheckpoint,
    createdIds: Iterable<string>,
    workspace: WorkspaceContext | undefined,
    revisionNotes?: ReviewNote[]
  ): Promise<ConvergenceEngineResult> {
    if (input.signal?.aborted) return cancelledConvergence;
    if (input.ciRepair !== undefined) {
      await resolveEngineReviewerFeedback(createdIds, input, guardConvergenceFeedback(options.feedback, input.commitResult));
    } else {
      const settlement = checkpoint.revisionSettlement;
      const ids = new Set([...createdIds, ...(input.resumedReviewerFeedbackIds ?? [])]
        .filter(id => !input.revisionReviewerFindings?.has(id)));
      for (const finding of settlement?.findings ?? []) ids.add(finding.feedbackId);
      if (ids.size > 0) {
        try {
          const settled = await commitConvergenceEffect(input.commitResult, async () => {
            if (input.signal?.aborted) return false;
            if (settlement) {
              if (!workspace || await options.git.readCleanHead?.(workspace.workspaceRepoRoot) !== settlement.candidateSha) {
                throw new Error('The verified implementation candidate changed before settlement.');
              }
              const reviewedRound = checkpoint.rounds.at(-1);
              const receipt = reviewedRound && revisionNotes
                ? { ...checkpoint, rounds: [...checkpoint.rounds.slice(0, -1), { ...reviewedRound, notes: revisionNotes }] }
                : checkpoint;
              // The durable receipt precedes any writes. Recovery can replay only on
              // the same candidate, and the status CAS makes each thread entry one-time.
              await options.runSteps.updateCheckpoint({
                runStepId: input.runStep.id, runId: input.runId, tenant: input.tenant,
                checkpointResult: receipt as unknown as JsonValue
              });
              checkpoint = receipt;
            }
            await resolveEngineReviewerFeedback(ids, input, options.feedback, settlement);
            return true;
          });
          if (!settled) return cancelledConvergence;
        } catch (error) {
          options.logger?.warn('layered convergence reviewer feedback settlement failed', {
            runId: input.runId,
            step: input.stepDefinition.id,
            errorName: error instanceof Error ? error.name : typeof error
          });
          return { workResult: { directive: 'fail', reason: 'reviewer_feedback_settlement_failed' }, checkpointResult: checkpoint };
        }
      }
    }
    if (input.signal?.aborted) return cancelledConvergence;
    return { workResult: { directive: 'advance', result: checkpoint as unknown as Readonly<Record<string, unknown>> }, checkpointResult: checkpoint };
  }

  async function runAltitude(params: {
    readonly altitude: ImplementationAltitude;
    readonly maxRounds: number;
    readonly depth: ResolvedStepConvergencePolicy['depth'];
    readonly input: ConvergenceEngineInput;
    readonly routes: ResolvedReviewedRoutes;
    readonly state: AltitudeLoopState;
    /** Open, human-authored implementation feedback to deliver and resolve at this altitude.
     *  Only the build altitude carries entries; other altitudes receive an empty list. */
    readonly humanFeedback: readonly Feedback[];
    readonly revisionFindings: readonly ReviewerFindingContext[];
  }): Promise<AltitudeLoopOutcome> {
    const { altitude, maxRounds, depth, input, routes, state, humanFeedback, revisionFindings } = params;
    const feedback = guardConvergenceFeedback(options.feedback, input.commitResult);

    // May start as undefined for runs whose workspace is provisioned during the first
    // implementer dispatch (e.g. chore/bug runs). Refreshed via workspaceContextRefresher
    // after the first implementer dispatch so subsequent git operations have a valid root.
    let resolvedWorkspace: WorkspaceContext | undefined = input.workspace;

    const altitudeRounds: ConvergenceRoundRecord[] = [];
    const declinedSignatures: string[] = [];
    const findingsByFeedbackId = new Map<string, ReviewerFinding>();
    let lastReviewerFindingContexts: ReviewerFindingContext[] = [];
    let lastBlockingFindingContexts: ReviewerFindingContext[] = [];
    let escalation: 'max_rounds' | 'oscillation' | undefined;
    // Track deterministic key → feedbackId within this altitude to enable deduplication.
    let deterministicFeedbackIdByKey: Readonly<Record<string, string>> = {};
    // Cumulative tracking across rounds within this altitude for deterministic checks.
    // Ensures no-op rounds (commitSha === null) still re-run checks using the last known HEAD.
    let lastHeadSha: string | null = null;
    const altitudeChangedFilesSet = new Set<string>();

    // Human-submitted implementation feedback (e.g. a revise reply at the
    // implementation.human_review gate). It is delivered to the implementer as a required
    // disposition, blocks convergence until the implementer disposes of it, and is marked
    // addressed (keyed to the disposed feedback id) once the altitude converges.
    const humanFeedbackById = new Map<string, Feedback>();
    const activeHumanFeedbackIds = new Set<string>();
    const fixedHumanFeedbackIds = new Set<string>();
    for (const fb of humanFeedback) {
      humanFeedbackById.set(fb.id, fb);
      activeHumanFeedbackIds.add(fb.id);
      // Register a synthetic finding so the round-2+ disposition-required check applies to it.
      findingsByFeedbackId.set(fb.id, {
        title: fb.title,
        body: fb.body,
        severity: 'blocker',
        ...(fb.anchor !== undefined ? { anchor: fb.anchor } : {})
      });
    }
    if (humanFeedback.length > 0) {
      lastReviewerFindingContexts = humanFeedback.map((fb) => ({
        feedbackId: fb.id,
        title: fb.title,
        body: fb.body,
        severity: 'blocker' as const,
        ...(fb.anchor !== undefined ? { anchor: fb.anchor } : {})
      }));
      lastBlockingFindingContexts = humanFeedback.map((fb) => ({
        feedbackId: fb.id,
        title: fb.title,
        body: fb.body,
        severity: 'blocker' as const
      }));
    }

    const addressFixedHumanFeedback = async (): Promise<void> => {
      for (const feedbackId of fixedHumanFeedbackIds) {
        try {
          const existing = await feedback.findById(feedbackId);
          if (existing === null || existing.status !== 'open') continue;
          await feedback.updateStatusAndAppendThread({
            feedbackId,
            expectedStatus: 'open',
            nextStatus: 'addressed',
            threadEntry: {
              id: options.idGenerator?.() ?? `thread_human_addressed_${feedbackId}`,
              author: input.run.owner,
              body: 'Addressed during implementation revision.',
              createdAt: clock()
            },
            updatedAt: clock()
          });
        } catch {
          // Best-effort: failing to address feedback must not crash convergence.
        }
      }
    };

    const cancelled = { kind: 'cancelled' } as const;
    for (let roundNumber = 1; roundNumber <= maxRounds; roundNumber++) {
      if (await stopConvergenceRound(input, state.startedRound, options.readRun)) return cancelled;
      state.startedRound = true;
      if (input.stillOwns && !await input.stillOwns()) throw new Error('repair_claim_retired');
      // 1) Implementer dispatch
      const implementerPauseDiagnostics = await input.readBuildPauseDiagnostics?.();
      const implReviewContext: ReviewContext = {
        previousRounds: [...(input.priorCheckpoint?.rounds ?? []), ...state.allRounds],
        routingDistinct: routes.routingInfo.distinct,
        ...(revisionFindings.length > 0 ? { revisionFindings } : {}),
        ...(implementerPauseDiagnostics ? { buildPauseDiagnostics: implementerPauseDiagnostics } : {}),
        ...(input.recoveryDiagnostics ? { recoveryDiagnostics: input.recoveryDiagnostics } : {}),
        ...(state.allRounds.length === 0 && input.humanGuidance !== undefined
          ? { humanGuidance: input.humanGuidance }
          : {}),
        altitudeContext: {
          altitude,
          altitudeRound: roundNumber,
          acceptedCheckpoints: state.acceptedCheckpoints.map((c) => c),
          allowedWork: ALTITUDE_ALLOWED_WORK[altitude],
          findingCategories: ALTITUDE_FINDING_CATEGORIES[altitude]
        },
        ...(lastBlockingFindingContexts.length > 0
          ? {
              previousFindings: lastReviewerFindingContexts,
              requiredDispositions: lastBlockingFindingContexts.map((c) => ({
                feedbackId: c.feedbackId,
                title: c.title,
                severity: c.severity,
                body: c.body
              }))
            }
          : {})
      };

      if (input.signal?.aborted) return cancelled;
      const normalBuildConversation = await input.readNormalBuildConversation?.();
      if (input.signal?.aborted) return cancelled;
      const implDispatch: ReviewedRoleDispatchResult = await options.dispatcher.runRole({
        runId: input.runId,
        run: input.run,
        tenant: input.tenant,
        role: 'implementer',
        ...(normalBuildConversation ? {
          normalBuildConversation: { ...normalBuildConversation,
            handoffRounds: [...normalBuildConversation.handoffRounds, ...state.allRounds] }
        } : {}),
        ...(input.signal ? { signal: input.signal } : {}),
        reviewedOccurrence: { id: input.runStep.id, workflow: input.workflow,
          ...(input.stillOwns ? { stillOwns: input.stillOwns } : {}) },
        ...(input.ciRepair !== undefined ? { ciRepair: input.ciRepair } : {}),
        round: roundNumber,
        reviewContext: implReviewContext,
        toolPolicyMode: 'write',
        routeProfileId: routes.implementerRoute.profileId,
        route: routes.implementerRoute
      });

      if (implDispatch.workResult.directive === 'cancelled' || input.signal?.aborted) return cancelled;
      if (input.stillOwns && !await input.stillOwns()) throw new Error('repair_claim_retired');
      if (input.signal?.aborted) return cancelled;
      if (implDispatch.workResult.directive === 'needs_input') {
        const workspace = resolvedWorkspace;
        if (input.ciRepair !== undefined && workspace !== undefined) {
          const receipt = await commitConvergenceEffect(input.commitResult, () => options.git.commitFiles({
            runId: input.runId, workspaceRepoRoot: workspace.workspaceRepoRoot,
            message: 'chore: checkpoint CI repair for guidance', allowEmpty: true
          }));
          const sha = verificationShaSchema.safeParse(receipt?.commitSha);
          if (sha.success) state.buildPauseCommitSha = sha.data;
        }
        state.lastImplementerLastPosition =
          implDispatch.lastPosition ?? state.lastImplementerLastPosition;
        return { kind: 'failed', workResult: implDispatch.workResult };
      }
      if (implDispatch.workResult.directive === 'fail') {
        state.lastImplementerLastPosition =
          implDispatch.lastPosition ?? state.lastImplementerLastPosition;
        return { kind: 'failed', workResult: implDispatch.workResult };
      }
      state.lastImplementerLastPosition =
        implDispatch.lastPosition ?? state.lastImplementerLastPosition;

      // Workspace may have been provisioned during the implementer dispatch for runs
      // that clone on-demand (chore/bug). Refresh once so git operations below have a root.
      if (resolvedWorkspace === undefined && options.workspaceContextRefresher !== undefined) {
        resolvedWorkspace = await options.workspaceContextRefresher(input.runId).catch(() => undefined);
      }

      // Validate dispositions
      const rawImplDispositions = implDispatch.dispositions ?? [];
      const implDispositions: FindingDisposition[] = [];
      for (const raw of rawImplDispositions) {
        const parsed = findingDispositionSchema.safeParse(raw);
        if (!parsed.success) {
          return {
            kind: 'failed',
            workResult: { directive: 'fail', reason: 'disposition_invalid' }
          };
        }
        implDispositions.push(parsed.data);
      }

      if (roundNumber > 1 && lastBlockingFindingContexts.length > 0) {
        const disposedFeedbackIds = new Set(implDispositions.map((d) => d.feedbackId));
        // Only reviewer-source findings require dispositions; deterministic findings cannot be declined.
        const requiredContexts = lastBlockingFindingContexts.filter((c) => {
          const finding = findingsByFeedbackId.get(c.feedbackId);
          return finding !== undefined; // reviewer findings are tracked here
        });
        const missing = requiredContexts.filter((c) => !disposedFeedbackIds.has(c.feedbackId));
        if (missing.length > 0) {
          return {
            kind: 'failed',
            workResult: { directive: 'fail', reason: 'disposition_missing' }
          };
        }
      }

      // Track declined signatures (only for reviewer findings)
      for (const d of implDispositions) {
        if (d.disposition !== 'declined') continue;
        const finding = findingsByFeedbackId.get(d.feedbackId);
        if (finding === undefined) continue;
        const sig = findingSignature(finding);
        if (!declinedSignatures.includes(sig)) declinedSignatures.push(sig);
      }

      // A disposition for a human feedback item clears it as a blocker for this and later
      // rounds; a 'fixed' disposition additionally marks the feedback to be addressed on convergence.
      for (const d of implDispositions) {
        if (!humanFeedbackById.has(d.feedbackId)) continue;
        activeHumanFeedbackIds.delete(d.feedbackId);
        if (d.disposition === 'fixed') fixedHumanFeedbackIds.add(d.feedbackId);
      }

      // 2) Commit implementer changes
      const commitMessage = `convergence(${input.stepDefinition.id}): ${altitude} round ${roundNumber} implementer`;
      const rework = input.verificationRework;
      const parent = state.reworkSourceSha;
      const commitResult = await commitConvergenceEffect(input.commitResult, () => options.git.commitFiles({
        runId: input.runId,
        workspaceRepoRoot: resolvedWorkspace?.workspaceRepoRoot ?? '',
        message: commitMessage,
        allowEmpty: true,
        ...(rework && parent ? { verificationRework: {
          branch: rework.branch, parent,
          record: async (candidateSha, applied) => {
            await options.runSteps.updateCheckpoint({
              tenant: input.tenant, runId: input.runId, runStepId: input.runStep.id,
              checkpointResult: {
                ...buildLayeredCheckpoint({
                  step: input.stepDefinition.id, maxRounds, routes, rounds: state.allRounds, outcome: 'max_rounds',
                  openFeedbackIds: collectOpenFeedbackIds(state.allRounds), depth, currentAltitude: altitude,
                  lastImplementerLastPosition: state.lastImplementerLastPosition,
                  lastReviewerLastPosition: state.lastReviewerLastPosition,
                  acceptedCheckpoints: state.acceptedCheckpoints,
                  reworkSourceSha: applied ? candidateSha : parent
                }),
                ...(normalBuildConversation?.forceFresh && state.allRounds.length === 0
                  ? { firstBuildConversation: 'fresh' } : {}),
                ...buildPauseContinuation(input.runStep.checkpointResult),
                ...(!applied ? { preparedReworkSha: candidateSha } : {})
              } as unknown as JsonValue
            });
          }
        } } : {})
      })) ?? { commitSha: null, changedFileCount: 0, changedFilePaths: [] };
      const pauseSha = verificationShaSchema.safeParse(commitResult.commitSha);
      if (pauseSha.success) state.buildPauseCommitSha = pauseSha.data;
      if (rework && commitResult.commitSha) state.reworkSourceSha = commitResult.commitSha;

      // Update cumulative altitude tracking so no-op rounds can re-run deterministic checks.
      if (commitResult.commitSha !== null) {
        lastHeadSha = commitResult.commitSha;
        for (const f of commitResult.changedFilePaths) {
          altitudeChangedFilesSet.add(f);
        }
      }

      // 3) Deterministic findings: altitude contract (early) or build drift (build).
      let deterministicFindings: ConvergenceRoundFinding[] = [];
      if (
        altitude !== 'build' &&
        lastHeadSha !== null &&
        altitudeChangedFilesSet.size > 0 &&
        resolvedWorkspace?.workspaceRepoRoot !== undefined
      ) {
        const repoRoot = resolvedWorkspace!.workspaceRepoRoot;
        const sha = lastHeadSha;
        // Use the cumulative set of files changed across all rounds at this altitude.
        // This ensures no-op rounds still re-check violations from prior rounds.
        const changedFiles = Array.from(altitudeChangedFilesSet);
        const validatorFindings = await validateAltitudeContract({
          altitude: altitude as Exclude<ImplementationAltitude, 'build'>,
          headCommitSha: sha,
          changedFiles,
          readFileAtRef: (path) =>
            options.git.readFileAtRef({ workspaceRepoRoot: repoRoot, ref: sha, path })
        });
        deterministicFindings = validatorFindings;
      }

      // 4) Reviewer dispatch (read-only)
      const candidateSha = revisionFindings.length && resolvedWorkspace
        ? await options.git.readCleanHead?.(resolvedWorkspace.workspaceRepoRoot)
        : undefined;
      const revisionReview = candidateSha && (commitResult.commitSha === null || commitResult.commitSha === candidateSha)
        ? {
            candidateSha,
            findings: revisionFindings.map(finding => {
              const matches = implDispositions.filter(disposition => disposition.feedbackId === finding.feedbackId);
              const disposition = matches.length === 1 ? matches[0] : undefined;
              return {
                ...finding,
                ...(disposition && (disposition.disposition === 'fixed' ? disposition.summary.trim() : disposition.reason.trim())
                  ? { disposition } : {})
              };
            })
          } : undefined;
      if (input.stillOwns && !await input.stillOwns()) throw new Error('repair_claim_retired');
      if (input.signal?.aborted) return cancelled;
      const reviewerPauseDiagnostics = await input.readBuildPauseDiagnostics?.();
      const reviewDispatch: ReviewedRoleDispatchResult = await options.dispatcher.runRole({
        runId: input.runId,
        run: input.run,
        tenant: input.tenant,
        role: 'reviewer',
        ...(input.signal ? { signal: input.signal } : {}),
        reviewedOccurrence: { id: input.runStep.id, workflow: input.workflow,
          ...(input.stillOwns ? { stillOwns: input.stillOwns } : {}) },
        ...(input.ciRepair !== undefined ? { ciRepair: input.ciRepair } : {}),
        round: roundNumber,
        reviewContext: {
          previousRounds: [...(input.priorCheckpoint?.rounds ?? []), ...state.allRounds],
          routingDistinct: routes.routingInfo.distinct,
          ...(revisionReview ? { revisionReview } : {}),
          ...(reviewerPauseDiagnostics ? { buildPauseDiagnostics: reviewerPauseDiagnostics } : {}),
          ...(input.humanGuidance && reviewerPauseDiagnostics ? { humanGuidance: input.humanGuidance } : {}),
          ...(input.recoveryDiagnostics ? { recoveryDiagnostics: input.recoveryDiagnostics } : {}),
          altitudeContext: {
            altitude,
            altitudeRound: roundNumber,
            acceptedCheckpoints: state.acceptedCheckpoints.map((c) => c),
            allowedWork: ALTITUDE_ALLOWED_WORK[altitude],
            findingCategories: ALTITUDE_FINDING_CATEGORIES[altitude]
          }
        },
        toolPolicyMode: 'read_only',
        routeProfileId: routes.reviewerRoute.profileId,
        route: routes.reviewerRoute
      });
      if (reviewDispatch.workResult.directive === 'cancelled' || input.signal?.aborted) return cancelled;
      if (input.stillOwns && !await input.stillOwns()) throw new Error('repair_claim_retired');
      if (input.signal?.aborted) return cancelled;
      state.lastReviewerLastPosition =
        reviewDispatch.lastPosition ?? state.lastReviewerLastPosition;
      if (reviewDispatch.modelPrincipal !== undefined) {
        state.reviewerPrincipal = reviewDispatch.modelPrincipal;
      }

      if (reviewDispatch.workResult.directive === 'fail') {
        return { kind: 'failed', workResult: reviewDispatch.workResult };
      }

      if (reviewDispatch.workResult.directive === 'needs_input') {
        return { kind: 'failed', workResult: reviewDispatch.workResult };
      }

      // Validate reviewer result
      const rawResult =
        reviewDispatch.reviewerResult ??
        (reviewDispatch.workResult.directive === 'advance'
          ? (reviewDispatch.workResult.result as unknown)
          : undefined);
      if (rawResult === undefined) {
        return {
          kind: 'failed',
          workResult: { directive: 'fail', reason: 'reviewer_result_missing' }
        };
      }
      const reviewerValidation = await validateReviewerResult({
        ...(input.signal ? { signal: input.signal } : {}),
        runId: input.runId,
        step: input.stepDefinition.id,
        rawResult,
        ...(options.reviewerResultCorrectionRequester !== undefined
          ? { correctionRequester: options.reviewerResultCorrectionRequester }
          : {}),
        ...(options.reviewerResultMaxCorrectionAttempts !== undefined
          ? { maxCorrectionAttempts: options.reviewerResultMaxCorrectionAttempts }
          : {}),
        ...(options.reviewerResultNormalizers !== undefined
          ? { normalizers: options.reviewerResultNormalizers }
          : {})
      });
      if (reviewerValidation.status === 'failed') {
        return {
          kind: 'failed',
          workResult: { directive: 'fail', reason: reviewerValidation.reason }
        };
      }
      const reviewerResult: ReviewerResult = reviewerValidation.value;
      if (input.signal?.aborted) return cancelled;
      const reviewerFindings: readonly ReviewerFinding[] =
        reviewerResult.status === 'findings' ? reviewerResult.findings : [];

      // 5) Build drift check at build altitude before convergence
      if (
        altitude === 'build' &&
        state.acceptedCheckpoints.length > 0 &&
        lastHeadSha !== null &&
        resolvedWorkspace?.workspaceRepoRoot !== undefined
      ) {
        const repoRoot = resolvedWorkspace!.workspaceRepoRoot;
        const sha = lastHeadSha;
        const driftFindings = await validateBuildContractPreservation({
          workspaceRepoRoot: repoRoot,
          buildCommitSha: sha,
          acceptedCheckpoints: state.acceptedCheckpoints,
          readFileAtRef: (i) =>
            options.git.readFileAtRef({ workspaceRepoRoot: repoRoot, ref: i.ref, path: i.path }),
          listFilesAtRef: (i) =>
            options.git.listFilesAtRef({ workspaceRepoRoot: repoRoot, ref: i.ref })
        });
        deterministicFindings = [...deterministicFindings, ...driftFindings];
      }

      // 6) Persist reviewer findings as feedback
      const persistedReviewer =
        reviewerFindings.length > 0
          ? await createConvergenceFeedback({
              run: input.run,
              step: input.stepDefinition.id,
              altitude,
              round: roundNumber,
              reviewerPrincipal: state.reviewerPrincipal,
              findings: reviewerFindings.map(
                (f) =>
                  ({
                    feedbackId: 'pending',
                    title: f.title,
                    body: f.body,
                    severity: f.severity,
                    ...(f.externalId !== undefined ? { externalId: f.externalId } : {}),
                    ...(f.anchor !== undefined ? { anchor: f.anchor } : {}),
                    blocking: true,
                    signature: findingSignature(f),
                    source: 'reviewer',
                    altitude
                  }) as ConvergenceRoundFinding
              ),
              repository: feedback,
              ...(options.clock !== undefined ? { clock: options.clock } : {}),
              ...(options.idGenerator !== undefined ? { idGenerator: options.idGenerator } : {})
            })
          : { feedback: [] as readonly Feedback[], updatedFindings: [] as readonly ConvergenceRoundFinding[], deterministicFeedbackIdByKey: {} as Record<string, string> };

      // Map persisted feedback back to original reviewer findings by sequence order.
      const persistedReviewerFindings: ConvergenceRoundFinding[] = [];
      const roundFindingContexts: ReviewerFindingContext[] = [];
      for (let i = 0; i < persistedReviewer.updatedFindings.length; i++) {
        const fb = persistedReviewer.feedback[i]!;
        const originalFinding = reviewerFindings[i]!;
        findingsByFeedbackId.set(fb.id, originalFinding);
        state.createdReviewerFeedbackIds.add(fb.id);
        const sig = findingSignature(originalFinding);
        const blocking = isBlockingFinding(originalFinding, declinedSignatures);
        persistedReviewerFindings.push({
          feedbackId: fb.id,
          title: originalFinding.title,
          body: originalFinding.body,
          severity: originalFinding.severity,
          ...(originalFinding.externalId !== undefined ? { externalId: originalFinding.externalId } : {}),
          ...(originalFinding.anchor !== undefined ? { anchor: originalFinding.anchor } : {}),
          blocking,
          signature: sig,
          source: 'reviewer',
          altitude
        });
        roundFindingContexts.push(findingContextFromFeedback(fb, originalFinding));
      }

      // 7) Persist deterministic findings as feedback (separate call so authoring uses system principal).
      // Pass deduplication state so re-emitted keys reuse existing feedback and stale keys are resolved.
      const persistedDeterministic =
        deterministicFindings.length > 0 || Object.keys(deterministicFeedbackIdByKey).length > 0
          ? await createConvergenceFeedback({
              run: input.run,
              step: input.stepDefinition.id,
              altitude,
              round: roundNumber,
              findings: deterministicFindings,
              repository: feedback,
              deterministicFeedbackIdByKey,
              ...(options.clock !== undefined ? { clock: options.clock } : {}),
              ...(options.idGenerator !== undefined ? { idGenerator: options.idGenerator } : {})
            })
          : { feedback: [] as readonly Feedback[], updatedFindings: [] as readonly ConvergenceRoundFinding[], deterministicFeedbackIdByKey: {} as Record<string, string> };

      // Update deduplication state for next round.
      deterministicFeedbackIdByKey = persistedDeterministic.deterministicFeedbackIdByKey;

      const persistedDeterministicFindings: ConvergenceRoundFinding[] = [
        ...persistedDeterministic.updatedFindings
      ];

      // 8) Combine and filter by altitude scope. Human feedback that the implementer has not yet
      //    disposed of remains a blocker so the round cannot converge while it is open and unaddressed.
      const activeHumanFindings: ConvergenceRoundFinding[] = humanFeedback
        .filter((fb) => activeHumanFeedbackIds.has(fb.id))
        .map((fb) => ({
          feedbackId: fb.id,
          title: fb.title,
          body: fb.body,
          severity: 'blocker',
          ...(fb.anchor !== undefined ? { anchor: fb.anchor } : {}),
          blocking: true,
          signature: `human:${fb.id}`,
          altitude
        }));
      const combined: ConvergenceRoundFinding[] = [
        ...persistedReviewerFindings,
        ...persistedDeterministicFindings,
        ...activeHumanFindings
      ];
      const filtered = filterAltitudeFindings({ altitude, findings: combined });

      // 9) Decide outcome
      const currentBlockingSignatures = filtered
        .filter((f) => f.blocking)
        .map((f) => f.signature);
      const noBlocking = currentBlockingSignatures.length === 0;

      let outcome: ConvergenceRoundOutcome;
      if (noBlocking) {
        outcome = 'converged';
      } else if (roundNumber >= maxRounds) {
        outcome = 'max_rounds';
        escalation = 'max_rounds';
      } else if (detectOscillation(altitudeRounds, currentBlockingSignatures)) {
        outcome = 'oscillation';
        escalation = 'oscillation';
      } else {
        outcome = 'continue';
      }

      const roundRecord: ConvergenceRoundRecord = {
        round: roundNumber,
        ...(implDispatch.sessionId !== undefined
          ? { implementerSessionId: implDispatch.sessionId }
          : {}),
        ...(reviewDispatch.sessionId !== undefined
          ? { reviewerSessionId: reviewDispatch.sessionId }
          : {}),
        ...(commitResult.commitSha !== null
          ? { implementerCommitSha: commitResult.commitSha }
          : { implementerCommitSha: null }),
        changedFileCount: commitResult.changedFileCount,
        changedFilePaths: mergeChangedFiles(commitResult.changedFilePaths),
        findings: filtered,
        dispositions: implDispositions,
        outcome,
        altitude
      };

      const verifications = noBlocking && revisionReview ? verifiedRevisionFindings(revisionReview, reviewerResult) : [];
      const revisionSettlement = revisionReview && verifications.length > 0
        ? { candidateSha: revisionReview.candidateSha, findings: verifications } : undefined;
      const notes = satisfiedReviewNotes(reviewerResult);
      // Defer notes on a settlement receipt until its existing candidate check.
      if (notes.notes && !revisionSettlement && (!revisionReview || (resolvedWorkspace &&
        await options.git.readCleanHead?.(resolvedWorkspace.workspaceRepoRoot).catch(() => null) === revisionReview.candidateSha))) {
        Object.assign(roundRecord, notes);
      }
      altitudeRounds.push(roundRecord);
      state.allRounds.push(roundRecord);

      lastReviewerFindingContexts = roundFindingContexts;
      lastBlockingFindingContexts = filtered
        .filter((f) => f.blocking)
        .map((f) => {
          const ctx: ReviewerFindingContext = {
            feedbackId: f.feedbackId,
            title: f.title,
            body: f.body,
            severity: f.severity
          };
          return ctx;
        });

      // Persist a snapshot checkpoint after each round.
      const snapshotOutcome: ConvergenceOutcome = noBlocking
        ? 'converged'
        : (escalation ?? 'max_rounds');
      const snapshot = buildLayeredCheckpoint({
        step: input.stepDefinition.id,
        maxRounds,
        routes,
        rounds: state.allRounds,
        outcome: snapshotOutcome,
        openFeedbackIds: collectOpenFeedbackIds(state.allRounds),
        lastImplementerLastPosition: state.lastImplementerLastPosition,
        lastReviewerLastPosition: state.lastReviewerLastPosition,
        depth,
        currentAltitude: altitude,
        acceptedCheckpoints: state.acceptedCheckpoints,
        reworkSourceSha: state.reworkSourceSha
      });
      if (input.signal?.aborted) return cancelled;
      try {
        await commitConvergenceEffect(input.commitResult, () => options.runSteps.updateCheckpoint({
          runStepId: input.runStep.id,
          runId: input.runId,
          tenant: input.tenant,
          checkpointResult: { ...snapshot, ...buildPauseContinuation(input.runStep.checkpointResult) } as unknown as JsonValue
        }));
      } catch (err) {
        options.logger?.warn('layered convergence checkpoint persistence failed', {
          runId: input.runId,
          step: input.stepDefinition.id,
          altitude,
          round: roundNumber,
          errorName: err instanceof Error ? err.name : typeof err
        });
      }

      if (input.signal?.aborted) return cancelled;
      if (noBlocking) {
        await addressFixedHumanFeedback();
        return { kind: 'accepted', resolvedWorkspace,
          ...(revisionSettlement ? { revisionSettlement, ...(notes.notes ? { revisionNotes: notes.notes } : {}) } : {})
        };
      }
      if (escalation !== undefined) return { kind: 'escalated', reason: escalation };
    }

    return { kind: 'escalated', reason: escalation ?? 'max_rounds' };
  }

  async function runEngine(input: ConvergenceEngineInput): Promise<ConvergenceEngineResult> {
    if (input.signal?.aborted) return cancelledConvergence;
    const roles = input.stepDefinition.roles;
    if (!roles.includes('implementer') || !roles.includes('reviewer')) {
      throw new ConvergenceEngineConfigurationError(
        'missing_roles',
        `Step '${input.stepDefinition.id}' must declare both implementer and reviewer roles for convergence.`
      );
    }

    const configuredPolicy = getPolicy(input.workflow, input.stepDefinition.id);
    const policy = input.ciRepair !== undefined ? { ...configuredPolicy, depth: 'build_only' as const } : configuredPolicy;
    const maxRounds = policy.maxRounds;
    const ladder = getImplementationAltitudeLadder(policy);
    const finalAltitude = ladder[ladder.length - 1]!;

    const routes = await resolveReviewedRoutes({
      tenant: input.tenant,
      runId: input.runId,
      step: input.stepDefinition.id,
      routing: options.routing,
      ...(options.logger !== undefined ? { logger: options.logger } : {})
    });

    const state: AltitudeLoopState = {
      startedRound: false,
      reworkSourceSha: input.verificationRework?.sourceSha,
      allRounds: [],
      acceptedCheckpoints: [],
      lastImplementerLastPosition: undefined,
      lastReviewerLastPosition: undefined,
      reviewerPrincipal: options.reviewerPrincipal ?? defaultReviewerPrincipal(input.tenant),
      createdReviewerFeedbackIds: new Set<string>()
    };

    let currentAltitude: ImplementationAltitude = ladder[0]!;
    let finalWorkspace = input.workspace;
    let revisionSettlement: RevisionSettlement | undefined;
    let revisionNotes: ReviewNote[] | undefined;

    // Load open, human-authored implementation feedback once. A human revise reply at the
    // implementation.human_review gate persists such a record (target: implementation, status:
    // open); it must be delivered to the implementer and resolved by the build altitude rather
    // than silently ignored. Reviewer/system feedback (non-human authors) is excluded.
    let openHumanImplFeedback: readonly Feedback[] = [];
    const revisionFindings: ReviewerFindingContext[] = [];
    try {
      const allFeedback = await options.feedback.listByRun(input.runId);
      openHumanImplFeedback = input.ciRepair !== undefined ? [] : allFeedback.filter(
        (fb) =>
          fb.target === 'implementation' &&
          fb.status === 'open' &&
          fb.thread[0]?.author.kind === 'human'
      );
      if (!input.ciRepair) {
        for (const item of allFeedback) {
          const historical = input.revisionReviewerFindings?.get(item.id);
          if (historical && isBlockingReviewerFeedback(item, input)) {
            const { feedbackId, severity, externalId } = historical;
            revisionFindings.push({
              feedbackId, severity, title: item.title, body: item.body,
              ...(externalId !== undefined ? { externalId } : {}),
              ...(item.anchor !== undefined ? { anchor: item.anchor } : {})
            });
          }
        }
      }
    } catch (err) {
      if (!input.ciRepair && input.revisionReviewerFindings?.size) throw err;
      options.logger?.warn('layered convergence open-feedback load failed', {
        runId: input.runId,
        errorName: err instanceof Error ? err.name : typeof err
      });
    }

    const retry = input.retryRevisionSettlement;
    if (!input.ciRepair && retry?.outcome === 'converged' && retry.revisionSettlement && input.workspace &&
        openHumanImplFeedback.length === 0 &&
        retry.revisionSettlement.findings.every(finding => input.revisionReviewerFindings?.has(finding.feedbackId)) &&
        await options.git.readCleanHead?.(input.workspace.workspaceRepoRoot) === retry.revisionSettlement.candidateSha) {
      const createdIds = retry.rounds.flatMap(round => round.findings
        .filter(finding => finding.source === 'reviewer').map(finding => finding.feedbackId));
      // The settlement receipt is replayable, but the notes belong to the prior occurrence.
      return finishBuild(input, { ...retry, rounds: retry.rounds.map(({ notes: _notes, ...round }) => round) }, createdIds, input.workspace);
    }

    for (const altitude of ladder) {
      currentAltitude = altitude;

      const altResult = await runAltitude({
        altitude,
        maxRounds,
        depth: policy.depth,
        input,
        routes,
        state,
        humanFeedback: altitude === 'build' ? openHumanImplFeedback : [],
        revisionFindings: altitude === 'build' ? revisionFindings : []
      });

      if (altResult.kind === 'cancelled' || input.signal?.aborted) return cancelledConvergence;
      if (altResult.kind === 'failed') {
        const checkpoint = buildLayeredCheckpoint({
          step: input.stepDefinition.id,
          maxRounds,
          routes,
          rounds: state.allRounds,
          outcome: altResult.workResult.directive === 'needs_input' ? 'needs_input' : 'max_rounds',
          openFeedbackIds: collectOpenFeedbackIds(state.allRounds),
          lastImplementerLastPosition: state.lastImplementerLastPosition,
          lastReviewerLastPosition: state.lastReviewerLastPosition,
          depth: policy.depth,
          currentAltitude,
          acceptedCheckpoints: state.acceptedCheckpoints,
          reworkSourceSha: state.reworkSourceSha
        });
        return { workResult: altResult.workResult, checkpointResult: { ...checkpoint,
          ...(state.buildPauseCommitSha ? { buildPauseCommitSha: state.buildPauseCommitSha } : {}) } };
      }

      if (altResult.kind === 'escalated') {
        const finalOutcome: ConvergenceOutcome = altResult.reason;
        const checkpoint = buildLayeredCheckpoint({
          step: input.stepDefinition.id,
          maxRounds,
          routes,
          rounds: state.allRounds,
          outcome: finalOutcome,
          openFeedbackIds: collectOpenFeedbackIds(state.allRounds),
          lastImplementerLastPosition: state.lastImplementerLastPosition,
          lastReviewerLastPosition: state.lastReviewerLastPosition,
          depth: policy.depth,
          currentAltitude,
          acceptedCheckpoints: state.acceptedCheckpoints,
          reworkSourceSha: state.reworkSourceSha
        });
        const transitions = input.workflow.transitions as Record<
          string,
          Partial<Record<RunDirective, RunStepId>> | undefined
        >;
        const hasNeedsInputEdge =
          transitions[input.stepDefinition.id]?.['needs_input'] !== undefined;
        const workResult: RunWorkResult = hasNeedsInputEdge
          ? {
              directive: 'needs_input',
              question: `Convergence escalated at ${altitude}: ${finalOutcome}`
            }
          : { directive: 'fail', reason: 'workflow_escalation_edge_missing' };
        return { workResult, checkpointResult: checkpoint };
      }

      finalWorkspace = altResult.resolvedWorkspace;
      revisionSettlement = altResult.revisionSettlement;
      revisionNotes = altResult.revisionNotes;
      // Accepted at this altitude. If not the final altitude, capture a checkpoint ref.
      if (altitude !== finalAltitude) {
        // Find the last non-null implementerCommitSha from rounds at the current altitude.
        // A no-op accepting round has commitSha === null, so we must look back to the
        // most recent round that actually committed something.
        const altitudeRoundsForCurrent = state.allRounds.filter(r => r.altitude === altitude);
        const lastCommitSha = altitudeRoundsForCurrent.slice().reverse().find(r => r.implementerCommitSha != null)?.implementerCommitSha ?? null;
        const altWorkspace = altResult.resolvedWorkspace;
        if (
          lastCommitSha !== null &&
          altWorkspace?.workspaceRepoRoot !== undefined
        ) {
          try {
            const refResult = await commitConvergenceEffect(input.commitResult, () => options.git.captureCheckpointRef({
              runId: input.runId,
              workspaceRepoRoot: altWorkspace.workspaceRepoRoot,
              altitude: altitude as Exclude<ImplementationAltitude, 'build'>,
              commitSha: lastCommitSha
            }));
            if (refResult === undefined) continue;
            state.acceptedCheckpoints.push({
              altitude: altitude as Exclude<ImplementationAltitude, 'build'>,
              ref: refResult.ref,
              commitSha: refResult.commitSha,
              acceptedAt: options.clock?.() ?? new Date().toISOString()
            });
          } catch (err) {
            options.logger?.warn('layered convergence checkpoint ref capture failed', {
              runId: input.runId,
              altitude,
              errorName: err instanceof Error ? err.name : typeof err
            });
            const checkpoint = buildLayeredCheckpoint({
              step: input.stepDefinition.id,
              maxRounds,
              routes,
              rounds: state.allRounds,
              outcome: 'needs_input',
              openFeedbackIds: collectOpenFeedbackIds(state.allRounds),
              lastImplementerLastPosition: state.lastImplementerLastPosition,
              lastReviewerLastPosition: state.lastReviewerLastPosition,
              depth: policy.depth,
              currentAltitude: altitude,
              acceptedCheckpoints: state.acceptedCheckpoints,
              reworkSourceSha: state.reworkSourceSha
            });
            const transitions = input.workflow.transitions as Record<
              string,
              Partial<Record<RunDirective, RunStepId>> | undefined
            >;
            const hasNeedsInputEdge =
              transitions[input.stepDefinition.id]?.['needs_input'] !== undefined;
            const workResult: RunWorkResult = hasNeedsInputEdge
              ? { directive: 'needs_input', question: 'Checkpoint capture failed' }
              : { directive: 'fail', reason: 'checkpoint_capture_failed' };
            return { workResult, checkpointResult: checkpoint };
          }
        }
      }
    }

    if (input.signal?.aborted) return cancelledConvergence;
    const checkpoint = buildLayeredCheckpoint({
      step: input.stepDefinition.id,
      maxRounds,
      routes,
      rounds: state.allRounds,
      outcome: 'converged',
      openFeedbackIds: collectOpenFeedbackIds(state.allRounds),
      lastImplementerLastPosition: state.lastImplementerLastPosition,
      lastReviewerLastPosition: state.lastReviewerLastPosition,
      depth: policy.depth,
      currentAltitude,
      acceptedCheckpoints: state.acceptedCheckpoints,
      reworkSourceSha: state.reworkSourceSha
    });
    return finishBuild(input, revisionSettlement ? { ...checkpoint, revisionSettlement } : checkpoint,
      state.createdReviewerFeedbackIds, finalWorkspace, revisionNotes);
  }

  return {
    async run(input) {
      try { return await runEngine(input); }
      catch (error) {
        if (input.signal?.aborted) return cancelledConvergence;
        throw error;
      }
    },
    runSpec: input => runSpecConvergence(input, options)
  };
}

