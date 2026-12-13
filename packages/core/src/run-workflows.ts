import type { RunPhase, RunStepId } from './run-step-catalog.js';
import type { StepConvergencePolicy } from './convergence-policy.js';

export type { StepConvergencePolicy } from './convergence-policy.js';

export const runWorkflowIds = ['feature', 'enhancement', 'bug', 'chore', 'file_issue', 'question'] as const;
export type RunWorkflowId = typeof runWorkflowIds[number];
export type RunDirective = 'advance' | 'revise' | 'needs_input' | 'cancel' | 'fail';
type WorkflowTransitionSlots = Readonly<Partial<Record<RunDirective, RunStepId | undefined>>>;
export type WorkflowTransitionTable = Readonly<Partial<Record<RunStepId, WorkflowTransitionSlots | undefined>>>;
export type RunArtifactKind = 'feature_spec' | 'enhancement_spec' | 'bug_triage';

export type RunWorkflowVariant = 'legacy' | 'docs_v1';

export interface RunWorkflowDefinition {
  readonly variant?: RunWorkflowVariant;
  readonly id: RunWorkflowId;
  readonly workKind: string;
  readonly artifactKind?: RunArtifactKind;
  readonly phases: readonly { readonly id: NonNullable<RunPhase>; readonly label: string }[];
  readonly steps: readonly RunStepId[];
  readonly transitions: WorkflowTransitionTable;
  readonly convergence?: Readonly<Partial<Record<RunStepId, StepConvergencePolicy>>>;
}

function advanceTransitions(steps: readonly RunStepId[]): WorkflowTransitionTable {
  return Object.fromEntries(
    steps.slice(0, -1).map((step, index) => [step, { advance: steps[index + 1] }])
  ) as WorkflowTransitionTable;
}

const implementationPath = [
  'implementation.plan', 'implementation.integrate_before_build', 'implementation.build',
  'implementation.integrate', 'implementation.verify', 'implementation.testing_guide', 'implementation.human_review'
] as const satisfies readonly RunStepId[];
const publicationPath = ['pr.integrate', 'pr.verify', 'pr.finalize', 'pr.open', 'pr.human_review', 'done'] as const satisfies readonly RunStepId[];
const featureSteps = ['intake', 'spec.author', 'spec.human_review', ...implementationPath, ...publicationPath] as const;
const bugSteps = ['intake', 'spec.author', ...implementationPath, ...publicationPath] as const;
const choreSteps = ['intake', ...implementationPath, ...publicationPath] as const;
const fileIssueSteps = ['intake', 'spec.author', 'issues.file', 'done'] as const satisfies readonly RunStepId[];
const questionSteps = ['intake', 'question.answer', 'done'] as const satisfies readonly RunStepId[];

const featureAdvanceTransitions = advanceTransitions(featureSteps);
const bugAdvanceTransitions = advanceTransitions(bugSteps);
const choreAdvanceTransitions = advanceTransitions(choreSteps);
const fileIssueAdvanceTransitions = advanceTransitions(fileIssueSteps);

const verificationReentry: WorkflowTransitionTable = {
  'implementation.build': { advance: 'implementation.integrate', needs_input: 'implementation.awaiting_input', revise: 'implementation.integrate_before_build' },
  'implementation.verify': { advance: 'implementation.testing_guide', revise: 'implementation.integrate' },
  'implementation.testing_guide': { advance: 'implementation.human_review', revise: 'implementation.integrate' },
  'pr.verify': { advance: 'pr.finalize', revise: 'pr.integrate' }
};

const featureLikeTransitions: WorkflowTransitionTable = {
  ...featureAdvanceTransitions,
  ...verificationReentry,
  'spec.author': { ...featureAdvanceTransitions['spec.author'], needs_input: 'spec.awaiting_input' },
  'spec.awaiting_input': { advance: 'spec.author' },
  'spec.human_review': { ...featureAdvanceTransitions['spec.human_review'], revise: 'spec.author' },
  'implementation.awaiting_input': { advance: 'implementation.build' },
  'implementation.human_review': { ...featureAdvanceTransitions['implementation.human_review'], revise: 'implementation.integrate_before_build' },
  'pr.finalize': { ...featureAdvanceTransitions['pr.finalize'], revise: 'implementation.human_review' },
  'pr.human_review': { ...featureAdvanceTransitions['pr.human_review'], revise: 'pr.integrate' }
};

const implementationAndPrPhases = [
  { id: 'implementation', label: 'Implementation' },
  { id: 'pr', label: 'Pull request' }
] as const;
const specPhase = { id: 'spec', label: 'Spec' } as const;

export const runWorkflows: Readonly<Record<RunWorkflowId, RunWorkflowDefinition>> = {
  feature: {
    id: 'feature', workKind: 'feature', artifactKind: 'feature_spec',
    phases: [specPhase, ...implementationAndPrPhases], steps: featureSteps, transitions: featureLikeTransitions
  },
  enhancement: {
    id: 'enhancement', workKind: 'enhancement', artifactKind: 'enhancement_spec',
    phases: [specPhase, ...implementationAndPrPhases], steps: featureSteps, transitions: featureLikeTransitions
  },
  bug: {
    id: 'bug', workKind: 'bug', artifactKind: 'bug_triage',
    phases: [{ id: 'spec', label: 'Triage' }, ...implementationAndPrPhases], steps: bugSteps,
    transitions: {
      ...bugAdvanceTransitions,
      ...verificationReentry,
      'spec.author': { ...bugAdvanceTransitions['spec.author'], needs_input: 'spec.awaiting_input' },
      'spec.awaiting_input': { advance: 'spec.author' },
      'implementation.awaiting_input': { advance: 'implementation.build' },
      'implementation.human_review': { ...bugAdvanceTransitions['implementation.human_review'], revise: 'implementation.integrate_before_build' },
      'pr.finalize': { ...bugAdvanceTransitions['pr.finalize'], revise: 'implementation.human_review' },
      'pr.human_review': { ...bugAdvanceTransitions['pr.human_review'], revise: 'pr.integrate' }
    }
  },
  chore: {
    id: 'chore', workKind: 'chore', phases: implementationAndPrPhases, steps: choreSteps,
    transitions: {
      ...choreAdvanceTransitions,
      ...verificationReentry,
      'implementation.awaiting_input': { advance: 'implementation.build' },
      'implementation.human_review': { ...choreAdvanceTransitions['implementation.human_review'], revise: 'implementation.integrate_before_build' },
      'pr.finalize': { ...choreAdvanceTransitions['pr.finalize'], revise: 'implementation.human_review' },
      'pr.human_review': { ...choreAdvanceTransitions['pr.human_review'], revise: 'pr.integrate' }
    }
  },
  file_issue: {
    id: 'file_issue', workKind: 'file_issue', phases: [specPhase], steps: fileIssueSteps,
    transitions: {
      ...fileIssueAdvanceTransitions,
      'spec.author': { ...fileIssueAdvanceTransitions['spec.author'], needs_input: 'spec.awaiting_input' },
      'spec.awaiting_input': { advance: 'spec.author' }
    }
  },
  question: { id: 'question', workKind: 'question', phases: [], steps: questionSteps, transitions: advanceTransitions(questionSteps) }
};

export function withEarlyDraftStep(workflow: RunWorkflowDefinition): RunWorkflowDefinition {
  if (!workflow.steps.includes('implementation.build')) return workflow;
  return { ...workflow, transitions: {
    ...workflow.transitions,
    'implementation.draft_open': { advance: 'implementation.integrate' }
  } };
}

export function supportsDocsWorkflow(workKind: string): boolean {
  return ['feature', 'enhancement', 'bug', 'chore'].includes(workKind);
}

function withDocs(legacy: RunWorkflowDefinition): RunWorkflowDefinition {
  return {
    ...legacy,
    variant: 'docs_v1',
    phases: legacy.phases.flatMap(phase => phase.id === 'pr' ? [{ id: 'docs' as const, label: 'Docs' }, phase] : [phase]),
    steps: legacy.steps.flatMap(step => step === 'pr.integrate' ? ['docs.update', 'docs.human_review', step] as const : [step]),
    transitions: {
      ...legacy.transitions,
      'implementation.human_review': { ...legacy.transitions['implementation.human_review'], advance: 'docs.update' },
      'docs.update': { advance: 'docs.human_review' },
      'docs.human_review': { advance: 'pr.integrate', revise: 'docs.update' },
      'pr.human_review': { ...legacy.transitions['pr.human_review'], revise: 'implementation.integrate_before_build' }
    }
  };
}

const docsWorkflows = new Map(Object.values(runWorkflows)
  .filter(workflow => supportsDocsWorkflow(workflow.workKind))
  .map(workflow => [workflow.workKind, withDocs(workflow)]));

const knownRunWorkflowIds = new Set<string>(runWorkflowIds);

export function isKnownRunWorkflowId(workflowId: string): workflowId is RunWorkflowId {
  return knownRunWorkflowIds.has(workflowId);
}

export function getRunWorkflowById(workflowId: string): RunWorkflowDefinition | null {
  if (!isKnownRunWorkflowId(workflowId)) {
    return null;
  }
  return runWorkflows[workflowId];
}

export function getRunWorkflowForWorkKind(workKind: string, variant: RunWorkflowVariant = 'legacy'): RunWorkflowDefinition | null {
  if (variant === 'docs_v1') return docsWorkflows.get(workKind) ?? null;
  return Object.values(runWorkflows).find((workflow) => workflow.workKind === workKind) ?? null;
}
