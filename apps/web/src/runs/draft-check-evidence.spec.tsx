import { render, screen } from '@testing-library/react';
import { expect, it } from 'vitest';
import type { DraftReview } from '@autocatalyst/api-contract';
import { DraftCheckEvidence } from './draft-check-evidence.js';

const sha = 'a'.repeat(40);
const replacement = 'b'.repeat(40);
const review: DraftReview = {
  candidateSha: sha, targetSha: 'c'.repeat(40), verificationStepId: 'verify', pullRequestId: 'pr',
  generation: 'guide', requiredCheckNames: ['Tests'],
  ci: { checkedSha: sha, observedAt: '2026-12-12T00:00:00.000Z', generation: 1, state: 'passed',
    checks: [{ name: 'Tests', state: 'success', outcomes: ['success'] }] }
};

it('does not present a stale or unreadable pass as current', () => {
  const { rerender } = render(<DraftCheckEvidence review={review} />);
  expect(screen.getByRole('status').textContent).toContain('Required checks passed');
  rerender(<DraftCheckEvidence review={{ ...review, candidateSha: replacement }} />);
  expect(screen.getByRole('status').textContent).toContain('Waiting for required checks');
  expect(screen.getByLabelText(replacement)).toBeTruthy();
  expect(screen.queryByText(/Required checks passed/u)).toBeNull();
  rerender(<DraftCheckEvidence review={review} invalidated />);
  expect(screen.getByRole('status').textContent).toContain('Cannot verify checks');
  expect(screen.queryByText(/Tests: success/u)).toBeNull();
});

it('distinguishes a filter exclusion, spent budget and unauthorized watching', () => {
  const ci = { ...review.ci!, state: 'failed' as const, checks: [{ name: 'Tests', state: 'non_success' as const, outcomes: ['failure' as const] }] };
  const { rerender } = render(<DraftCheckEvidence review={{ ...review, ci: { ...ci, repair: 'excluded' } }} />);
  expect(screen.getByText(/excluded by the repair filter/u)).toBeTruthy();
  rerender(<DraftCheckEvidence review={{ ...review, ci: { ...ci, repair: 'budget_exhausted' } }} />);
  expect(screen.getByText(/repair budget is used/u)).toBeTruthy();
  rerender(<DraftCheckEvidence review={{ ...review, ci: { ...ci, repair: 'not_requested' } }} />);
  expect(screen.getByText(/authorized operator/u)).toBeTruthy();
});
