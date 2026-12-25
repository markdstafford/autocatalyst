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

it('does not substitute wait guidance for unavailable, mismatched, specific, or historical evidence', () => {
  const ciWait = { kind: 'repair_ci_settling' as const, key: 'wait', headSha: sha,
    timestamp: review.ci!.observedAt, deadlineAt: '2026-12-12T00:30:00.000Z' };
  const failed: DraftReview = { ...review, ci: { ...review.ci!, state: 'failed', repair: 'not_requested' } };
  const { rerender } = render(<DraftCheckEvidence review={failed} ciWait={{ ...ciWait, headSha: replacement }} />);
  expect(screen.getByText(/authorized operator/u)).toBeTruthy();
  rerender(<DraftCheckEvidence review={failed} ciWait={ciWait} invalidated />);
  expect(screen.getByText(/Restore read access/u)).toBeTruthy();
  expect(screen.queryByText(/Automatic repair is waiting/u)).toBeNull();
  rerender(<DraftCheckEvidence review={failed} ciWait={ciWait} repairUnavailable />);
  expect(screen.getByText(/Required checks did not pass/u)).toBeTruthy();
  expect(screen.getByText(/Restore read access/u)).toBeTruthy();
  expect(screen.queryByText(/Automatic repair is waiting/u)).toBeNull();
  rerender(<DraftCheckEvidence review={{ ...failed, ci: { ...failed.ci!, repair: 'disabled' } }} ciWait={ciWait} />);
  expect(screen.getByText(/Automatic repair is off/u)).toBeTruthy();
  rerender(<DraftCheckEvidence review={failed} ciWait={ciWait} historical coverage="ticker_disabled" />);
  expect(screen.getByText(/Historical CI · Required checks did not pass/u)).toBeTruthy();
  expect(screen.queryByText(/Automatic repair is waiting|request batch reconciliation|watching is off/u)).toBeNull();
});

it('shows the same live rerun message without changing the draft check result', () => {
  const missing: DraftReview = { ...review, ci: { ...review.ci!, state: 'waiting',
    checks: [{ name: 'Tests', state: 'missing', outcomes: [] }] } };
  const ciWait = { kind: 'repair_ci_rerun' as const, state: 'running' as const, source: 'host_observed' as const,
    key: 'ci-rerun', headSha: sha, timestamp: review.ci!.observedAt, deadlineAt: '2026-12-12T00:30:00.000Z', firstFailures: [] };
  const { rerender } = render(<DraftCheckEvidence review={missing} ciWait={ciWait} coverage="ticker_disabled" />);
  expect(screen.getByText(/CI rerun in progress/u)).toBeTruthy();
  expect(screen.getByText(/Rerun observed on the code host/u)).toBeTruthy();
  expect(screen.getByText(/Tests: Not reported/u)).toBeTruthy();
  expect(screen.queryByText(/request batch reconciliation/u)).toBeNull();
  rerender(<DraftCheckEvidence review={missing} ciWait={ciWait} historical />);
  expect(screen.queryByText(/CI rerun in progress/u)).toBeNull();
});
