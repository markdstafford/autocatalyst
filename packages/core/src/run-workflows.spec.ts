import { describe, expect, it } from 'vitest';

import { getRunStepDefinition, isKnownRunStepId } from './run-step-catalog.js';
import {
  getRunWorkflowById,
  getRunWorkflowForWorkKind,
  isKnownRunWorkflowId,
  runWorkflows
} from './run-workflows.js';

const expectedPaths = {
  feature: ['intake', 'spec.author', 'spec.human_review', 'implementation.plan', 'implementation.integrate_before_build', 'implementation.build', 'implementation.integrate', 'implementation.verify', 'implementation.testing_guide', 'implementation.human_review', 'pr.integrate', 'pr.verify', 'pr.finalize', 'pr.open', 'pr.human_review', 'done'],
  enhancement: ['intake', 'spec.author', 'spec.human_review', 'implementation.plan', 'implementation.integrate_before_build', 'implementation.build', 'implementation.integrate', 'implementation.verify', 'implementation.testing_guide', 'implementation.human_review', 'pr.integrate', 'pr.verify', 'pr.finalize', 'pr.open', 'pr.human_review', 'done'],
  bug: ['intake', 'spec.author', 'implementation.plan', 'implementation.integrate_before_build', 'implementation.build', 'implementation.integrate', 'implementation.verify', 'implementation.testing_guide', 'implementation.human_review', 'pr.integrate', 'pr.verify', 'pr.finalize', 'pr.open', 'pr.human_review', 'done'],
  chore: ['intake', 'implementation.plan', 'implementation.integrate_before_build', 'implementation.build', 'implementation.integrate', 'implementation.verify', 'implementation.testing_guide', 'implementation.human_review', 'pr.integrate', 'pr.verify', 'pr.finalize', 'pr.open', 'pr.human_review', 'done'],
  file_issue: ['intake', 'spec.author', 'issues.file', 'done'],
  question: ['intake', 'question.answer', 'done']
} as const;

describe('run workflows', () => {
  it('stores each approved workflow path as separate data', () => {
    expect(Object.keys(runWorkflows)).toEqual(['feature', 'enhancement', 'bug', 'chore', 'file_issue', 'question']);
    for (const [workflowId, steps] of Object.entries(expectedPaths)) {
      expect(runWorkflows[workflowId as keyof typeof runWorkflows].steps).toEqual(steps);
    }
    expect(runWorkflows.feature).not.toBe(runWorkflows.enhancement);
  });

  it.each(['feature', 'enhancement', 'bug', 'chore'] as const)('inserts the one-shot guide and preserves revision edges for %s', kind => {
    const { transitions } = runWorkflows[kind];
    expect(getRunStepDefinition('implementation.testing_guide')).toEqual({
      id: 'implementation.testing_guide', phase: 'implementation', kind: 'work', waitingOn: 'ai', roles: ['implementer']
    });
    expect(transitions['implementation.build']).toEqual({ advance: 'implementation.integrate', needs_input: 'implementation.awaiting_input', revise: 'implementation.integrate_before_build' });
    expect(transitions['implementation.testing_guide']).toEqual({ advance: 'implementation.human_review', revise: 'implementation.integrate' });
    expect(transitions['implementation.human_review']?.revise).toBe('implementation.integrate_before_build');
    expect(transitions['pr.finalize']?.revise).toBe('implementation.human_review');
  });

  it('declares artifact kinds only where approved', () => {
    expect(runWorkflows.feature.artifactKind).toBe('feature_spec');
    expect(runWorkflows.enhancement.artifactKind).toBe('enhancement_spec');
    expect(runWorkflows.bug.artifactKind).toBe('bug_triage');
    expect(runWorkflows.chore.artifactKind).toBeUndefined();
    expect(runWorkflows.file_issue.artifactKind).toBeUndefined();
    expect(runWorkflows.question.artifactKind).toBeUndefined();
  });

  it('exposes lookup helpers for workflow ids and work kinds', () => {
    expect(isKnownRunWorkflowId('feature')).toBe(true);
    expect(isKnownRunWorkflowId('unknown')).toBe(false);
    expect(getRunWorkflowById('bug')?.id).toBe('bug');
    expect(getRunWorkflowById('unknown')).toBeNull();
    expect(getRunWorkflowForWorkKind('file_issue')?.id).toBe('file_issue');
    expect(getRunWorkflowForWorkKind('custom')).toBeNull();
  });

  it('keeps revise and needs_input behavior in workflow transition tables', () => {
    expect(runWorkflows.feature.transitions['spec.human_review']?.revise).toBe('spec.author');
    expect(runWorkflows.feature.transitions['implementation.human_review']?.revise).toBe('implementation.integrate_before_build');
    expect(runWorkflows.feature.transitions['pr.finalize']?.revise).toBe('implementation.human_review');
    expect(runWorkflows.feature.transitions['pr.human_review']?.revise).toBe('pr.integrate');
    expect(runWorkflows.feature.transitions['spec.author']?.needs_input).toBe('spec.awaiting_input');
    expect(runWorkflows.feature.transitions['spec.awaiting_input']?.advance).toBe('spec.author');
    expect(runWorkflows.feature.transitions['implementation.build']?.needs_input).toBe('implementation.awaiting_input');
    expect(runWorkflows.feature.transitions['implementation.awaiting_input']?.advance).toBe('implementation.build');
    expect(runWorkflows.question.transitions['question.answer']?.needs_input).toBeUndefined();
  });

  it('references only catalog steps in paths and transition tables', () => {
    for (const workflow of Object.values(runWorkflows)) {
      for (const step of workflow.steps) {
        expect(isKnownRunStepId(step)).toBe(true);
      }
      for (const [source, directives] of Object.entries(workflow.transitions)) {
        expect(isKnownRunStepId(source)).toBe(true);
        for (const destination of Object.values(directives ?? {})) {
          if (destination !== undefined) expect(isKnownRunStepId(destination)).toBe(true);
        }
      }
    }
  });
});

describe('B1 workflow paths', () => {
  it('feature workflow skips docs phase', () => {
    expect(runWorkflows.feature.steps).toEqual([
      'intake', 'spec.author', 'spec.human_review', 'implementation.plan',
      'implementation.integrate_before_build', 'implementation.build', 'implementation.integrate', 'implementation.verify', 'implementation.testing_guide', 'implementation.human_review',
      'pr.integrate', 'pr.verify', 'pr.finalize', 'pr.open', 'pr.human_review', 'done'
    ]);
  });

  it('enhancement workflow matches feature', () => {
    expect(runWorkflows.enhancement.steps).toEqual(runWorkflows.feature.steps);
  });

  it('bug workflow skips docs phase', () => {
    expect(runWorkflows.bug.steps).toEqual([
      'intake', 'spec.author', 'implementation.plan', 'implementation.integrate_before_build', 'implementation.build', 'implementation.integrate', 'implementation.verify', 'implementation.testing_guide',
      'implementation.human_review', 'pr.integrate', 'pr.verify', 'pr.finalize', 'pr.open', 'pr.human_review', 'done'
    ]);
  });

  it('chore workflow skips docs phase', () => {
    expect(runWorkflows.chore.steps).toEqual([
      'intake', 'implementation.plan', 'implementation.integrate_before_build', 'implementation.build', 'implementation.integrate', 'implementation.verify', 'implementation.testing_guide',
      'implementation.human_review', 'pr.integrate', 'pr.verify', 'pr.finalize', 'pr.open', 'pr.human_review', 'done'
    ]);
  });

  it('file_issue workflow has no pr.finalize', () => {
    expect(runWorkflows.file_issue.steps).not.toContain('pr.finalize');
  });

  it('question workflow has no pr.finalize', () => {
    expect(runWorkflows.question.steps).not.toContain('pr.finalize');
  });

  it('feature: implementation.human_review advances to pr.integrate', () => {
    expect(runWorkflows.feature.transitions['implementation.human_review']?.advance).toBe('pr.integrate');
  });

  it('feature: pr.finalize revise returns to implementation.human_review', () => {
    expect(runWorkflows.feature.transitions['pr.finalize']?.revise).toBe('implementation.human_review');
  });

  it('feature: pr.open advances to pr.human_review', () => {
    expect(runWorkflows.feature.transitions['pr.open']?.advance).toBe('pr.human_review');
  });

  it('bug: implementation.human_review advances to pr.integrate', () => {
    expect(runWorkflows.bug.transitions['implementation.human_review']?.advance).toBe('pr.integrate');
  });

  it('chore: implementation.human_review advances to pr.integrate', () => {
    expect(runWorkflows.chore.transitions['implementation.human_review']?.advance).toBe('pr.integrate');
  });
});
