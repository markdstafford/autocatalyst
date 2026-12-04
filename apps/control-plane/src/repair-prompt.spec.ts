import { describe, expect, it } from 'vitest';
import type { RunRoleWorkInput } from '@autocatalyst/core';
import { renderRepairPrompt } from './repair-prompt.js';

describe('renderRepairPrompt', () => {
  const roleInput = {
    role: 'implementer',
    repair: { occurrenceId: 'step-123', candidateSha: 'a'.repeat(40), evidence: {
      cause: { kind: 'ci_failure', checks: [{ id: 'check-123', name: 'Tests', kind: 'check_run', conclusion: 'failure' }] }
    } }
  } as const;

  it('asks for an empty result when there are no feedback IDs', () => {
    const prompt = renderRepairPrompt(roleInput);
    expect(prompt).toContain('Required feedback IDs: []');
    expect(prompt).toContain('Return {"dispositions":[]}');
    expect(prompt).toContain('Repair occurrence IDs and check IDs are not feedback IDs.');
  });

  it.each(['human-feedback-1', 'step-123:r1:f1'])('lists only the required round IDs (%s)', feedbackId => {
    const reviewContext = { requiredDispositions: [{ feedbackId, title: 'Fix this', body: 'Fix the label.', severity: 'blocker' }] } satisfies
      NonNullable<RunRoleWorkInput['reviewContext']>;
    const prompt = renderRepairPrompt({ ...roleInput, reviewContext });
    expect(prompt).toContain(`Required feedback IDs: ["${feedbackId}"]\n`);
    expect(prompt).not.toContain('Return {"dispositions":[]}');
  });
});
