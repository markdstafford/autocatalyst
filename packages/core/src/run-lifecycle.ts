import type { DraftPullRequestTransition } from './domain-repositories.js';
import type { DocsTransition } from './docs-review.js';
import type { CreateRunInput, DraftReview, JsonValue, NonModelPrincipal, Run, RunStep, TestingGuideResult, TrackedIssue } from '@autocatalyst/api-contract';

import { RunTransitionConflictError, type LifecycleRunStepInput, type TestingGuidePassDecision, type RunRepository } from './domain-repositories.js';
import { deriveRunTerminal, getRunStepDefinition, type RunStepDefinition } from './run-step-catalog.js';
import { nextWorkflowStep, type TransitionErrorCode, type TransitionResult } from './run-transition.js';
import type { RunDirective, RunWorkflowDefinition } from './run-workflows.js';
import { createPinnedRunWorkflowResolver, requestedWorkflowWorkKind, resolveRunWorkflow, type RunWorkflowResolver, type RunWorkflowResolverInput } from './run-workflow-resolver.js';

export type RunLifecycleErrorCode =
  | 'unknown_work_kind'
  | 'unknown_workflow'
  | 'missing_run'
  | 'terminal_run'
  | 'invalid_transition'
  | 'start_persistence_failed'
  | 'source_step_mismatch'
  | 'source_occurrence_mismatch'
  | 'transition_persistence_failed';

export class RunLifecycleError extends Error {
  readonly code: RunLifecycleErrorCode;
  readonly transitionCode?: TransitionErrorCode;
  override readonly cause?: unknown;

  constructor(code: RunLifecycleErrorCode, message: string, options: { transitionCode?: TransitionErrorCode; cause?: unknown } = {}) {
    super(message);
    this.name = 'RunLifecycleError';
    this.code = code;
    if (options.transitionCode !== undefined) {
      this.transitionCode = options.transitionCode;
    }
    if (options.cause !== undefined) {
      this.cause = options.cause;
    }
  }
}

export interface StartRunLifecycleInput {
  readonly beforePersist?: (workflow: RunWorkflowDefinition) => Promise<void>;
  readonly runs: RunRepository;
  readonly workflowResolver?: RunWorkflowResolver;
  readonly run: {
    readonly topicId: string;
    readonly owner: NonModelPrincipal;
    readonly tenant: string;
    readonly workKind: string;
    readonly trackedIssue?: TrackedIssue;
    readonly earlyDraftPullRequest?: Run['earlyDraftPullRequest'];
    readonly testingGuideResult?: TestingGuideResult;
  };
  readonly clock?: () => string;
}

export interface ApplyRunDirectiveInput {
  readonly runs: RunRepository;
  readonly workflowResolver?: RunWorkflowResolver;
  readonly runId: string;
  readonly directive: RunDirective;
  readonly source?: Run;
  readonly sourceRunStepId?: string;
  readonly testingGuideDecision?: TestingGuidePassDecision;
  readonly docsTransition?: DocsTransition;
  readonly checkpointResult?: JsonValue;
  readonly destinationCheckpointResult?: JsonValue;
  readonly reason?: string;
  readonly refreshPublication?: true;
  readonly candidateAcceptance?: import('./domain-repositories.js').ExactCandidateAcceptance;
  readonly exactPrAttachment?: import('./domain-repositories.js').ExactPrAttachment;
  readonly openDraft?: true;
  readonly draftPullRequest?: DraftPullRequestTransition;
  readonly expectedDraftReview?: DraftReview;
  readonly refreshDraftReview?: true;
  readonly verifyPublicationRefresh?: true;
  readonly reopenVerifiedDocs?: true;
  readonly publicationProvenance?: { readonly pullRequestId: string; readonly headSha: string; readonly expectedHeadSha?: string };
  readonly clock?: () => string;
}

export interface RunLifecycleState {
  readonly run: Run;
  readonly workflow: RunWorkflowDefinition;
  readonly step: RunStepDefinition;
  readonly runStep: RunStep;
  readonly transition?: Extract<TransitionResult, { ok: true }>;
}

function now(clock?: () => string): string {
  return clock?.() ?? new Date().toISOString();
}

export function buildEntryRunStep(step: RunStepDefinition, startedAt: string): LifecycleRunStepInput {
  return { phase: step.phase, step: step.id, role: 'none', startedAt, endedAt: null, durationMs: null };
}

export async function requireRunWorkflow(
  input: RunWorkflowResolverInput,
  resolver?: RunWorkflowResolver
): Promise<RunWorkflowDefinition> {
  let checked;
  try {
    checked = await resolveRunWorkflow(input, resolver);
  } catch (cause) {
    throw new RunLifecycleError('unknown_workflow', 'Failed to resolve run workflow.', { cause });
  }
  if (checked === null) {
    throw new RunLifecycleError('unknown_work_kind', `Unknown work kind '${requestedWorkflowWorkKind(input)}'.`);
  }
  return checked.definition;
}

export async function startRunLifecycle(input: StartRunLifecycleInput): Promise<RunLifecycleState> {
  const { topicId, tenant, workKind } = input.run;
  const workflow = await requireRunWorkflow({ kind: 'existing_topic', topicId, tenant, workKind }, input.workflowResolver);
  const firstStep = workflow.steps[0] as string | undefined;
  if (firstStep === undefined) {
    throw new RunLifecycleError('unknown_workflow', `Workflow '${workflow.id}' has no steps.`);
  }
  const step = getRunStepDefinition(firstStep);
  if (step === null) {
    throw new RunLifecycleError('unknown_workflow', `Workflow '${workflow.id}' starts with unknown step '${firstStep}'.`);
  }
  const run: CreateRunInput = {
    topicId: input.run.topicId,
    owner: input.run.owner,
    tenant: input.run.tenant,
    workKind: input.run.workKind,
    currentStep: step.id,
    terminal: deriveRunTerminal(step.id),
    ...(input.run.earlyDraftPullRequest ? { earlyDraftPullRequest: input.run.earlyDraftPullRequest } : {}),
    ...(input.run.trackedIssue === undefined ? {} : { trackedIssue: input.run.trackedIssue }),
    ...(input.run.testingGuideResult === undefined ? {} : { testingGuideResult: input.run.testingGuideResult })
  };
  await input.beforePersist?.(workflow);
  try {
    const recorded = await input.runs.recordRunLifecycleStart({ run, runStep: buildEntryRunStep(step, now(input.clock)),
      ...(workflow.variant === undefined ? {} : { workflowVariant: workflow.variant }) });
    return { run: recorded.run, workflow, step, runStep: recorded.runStep };
  } catch (error) {
    if (error instanceof RunLifecycleError) {
      throw error;
    }
    throw new RunLifecycleError('start_persistence_failed', 'Failed to record run lifecycle start.', { cause: error });
  }
}

export async function applyRunDirective(input: ApplyRunDirectiveInput): Promise<RunLifecycleState> {
  const existing = input.source ?? await input.runs.findById(input.runId);
  if (existing === null) {
    throw new RunLifecycleError('missing_run', `Run '${input.runId}' does not exist.`);
  }
  if (existing.terminal) {
    throw new RunLifecycleError('terminal_run', `Run '${input.runId}' is terminal.`);
  }
  const workflow = await requireRunWorkflow({ kind: 'existing_run', run: existing },
    input.workflowResolver ?? createPinnedRunWorkflowResolver(input.runs, false));
  const transition: TransitionResult =
    input.candidateAcceptance && existing.currentStep === 'implementation.awaiting_input' && input.directive === 'advance' &&
      workflow.steps.includes('implementation.integrate')
      ? { ok: true, workflowId: workflow.id, from: 'implementation.awaiting_input', directive: 'advance', to: 'implementation.integrate' }
      : input.openDraft && existing.currentStep === 'implementation.build' && input.directive === 'advance'
      ? { ok: true, workflowId: workflow.id, from: existing.currentStep, directive: 'advance', to: 'implementation.draft_open' }
      : input.refreshDraftReview && input.directive === 'revise' && (existing.currentStep === 'implementation.human_review' || existing.currentStep === 'pr.finalize')
      ? { ok: true, workflowId: workflow.id, from: existing.currentStep, directive: 'revise', to: 'implementation.integrate' }
      : input.reopenVerifiedDocs && existing.currentStep === 'pr.verify' && input.directive === 'advance' &&
      workflow.steps.includes('docs.human_review')
      ? { ok: true, workflowId: workflow.id, from: 'pr.verify', directive: 'advance', to: 'docs.human_review' }
      : input.refreshPublication && (existing.currentStep === 'pr.open' || existing.currentStep === 'pr.finalize') && input.directive === 'revise' &&
      workflow.steps.includes('pr.finalize') && workflow.steps.includes('pr.open')
      ? { ok: true, workflowId: workflow.id, from: existing.currentStep, directive: 'revise', to: input.verifyPublicationRefresh ? 'pr.integrate' : 'pr.finalize' }
      : nextWorkflowStep(workflow, existing.currentStep, input.directive);
  if (!transition.ok) {
    throw new RunLifecycleError('invalid_transition', transition.message, { transitionCode: transition.code });
  }
  const step = getRunStepDefinition(transition.to);
  if (step === null) {
    throw new RunLifecycleError('unknown_workflow', `Transition destination '${transition.to}' is not a known step.`);
  }
  try {
    const sourceRunStep = input.sourceRunStepId === undefined && input.runs.findLatestOpenRunStep
      ? await input.runs.findLatestOpenRunStep({ runId: existing.id, step: existing.currentStep })
      : null;
    const recorded = await input.runs.recordRunStepTransition({
      runId: existing.id,
      expectedStep: existing.currentStep,
      currentStep: step.id,
      terminal: deriveRunTerminal(step.id),
      runStep: buildEntryRunStep(step, now(input.clock)),
      ...(input.sourceRunStepId !== undefined ? { sourceRunStepId: input.sourceRunStepId }
        : sourceRunStep !== null ? { sourceRunStepId: sourceRunStep.id } : {}),
      ...(input.docsTransition === undefined ? {} : { docsTransition: input.docsTransition }),
      ...(input.testingGuideDecision !== undefined ? { testingGuideDecision: input.testingGuideDecision } : {}),
      ...(input.candidateAcceptance ? { candidateAcceptance: input.candidateAcceptance } : {}),
      ...(input.exactPrAttachment ? { exactPrAttachment: input.exactPrAttachment } : {}),
      ...(input.expectedDraftReview ? { expectedDraftReview: input.expectedDraftReview } : {}),
      ...(input.draftPullRequest ? { draftPullRequest: input.draftPullRequest } : {}),
      ...(input.publicationProvenance !== undefined ? { publicationProvenance: input.publicationProvenance } : {}),
      ...(input.checkpointResult !== undefined ? { checkpointResult: input.checkpointResult } : {}),
      ...(input.destinationCheckpointResult !== undefined ? { destinationCheckpointResult: input.destinationCheckpointResult } : {}),
      ...(input.directive === 'fail' && input.reason !== undefined ? { failureReason: input.reason } : {})
    });
    return { run: recorded.run, workflow, step, runStep: recorded.runStep, transition };
  } catch (error) {
    if (error instanceof RunLifecycleError) {
      throw error;
    }
    if (error instanceof RunTransitionConflictError) throw new RunLifecycleError(error.code, error.message, { cause: error });
    throw new RunLifecycleError('transition_persistence_failed', 'Failed to record run lifecycle transition.', { cause: error });
  }
}
