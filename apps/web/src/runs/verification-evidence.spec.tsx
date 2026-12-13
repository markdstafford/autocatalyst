import { render, screen } from '@testing-library/react';
import type { VerificationActivity } from '@autocatalyst/api-contract';
import { expect, it } from 'vitest';
import { at, attempt } from './run-activity.test-helper.js';
import { gateVerification, VerificationEvidence } from './verification-evidence.js';

it('renders the occurrence attached to the gate, not the newest verification', () => {
  const evidence = (outcome: VerificationActivity['outcome'], reason?: string): VerificationActivity => ({
    kind: 'project_verification', key: 'verify', placement: 'after_build', outcome, timestamp: at(1),
    ...(reason ? { reason } : {})
  });
  const earlier = { ...attempt('implementation.verify', 0, 0, 1), systemActivity: [evidence('skipped')] };
  const later = { ...attempt('implementation.verify', 1, 1, 2),
    systemActivity: [evidence('blocked', 'verification_workspace_held')] };
  const gate = { ...attempt('implementation.human_review', 2, 2, null), verificationStepId: earlier.id };

  expect(gateVerification([earlier, later, gate])).toBe(earlier);
  expect(gateVerification([earlier, later, attempt('implementation.human_review', 2, 2, null)])).toBeUndefined();
  const view = render(<VerificationEvidence step={earlier} />);
  expect(screen.getByText('Not run — no project verification declared')).toBeDefined();
  view.rerender(<VerificationEvidence step={later} />);
  expect(screen.getByText('The workspace is held. Follow the host inspection procedure before using Resume.')).toBeDefined();
  expect(screen.getByRole('link', { name: 'Host inspection procedure' }).getAttribute('href')).toMatch(/#release-a-held-workspace$/u);
  expect(screen.queryByText(/verification_workspace_held/)).toBeNull();
});

it('distinguishes unavailable pause verification from a failed phase and a valid skip', () => {
  const step = attempt('implementation.build', 0, 0, 1);
  const activity = (outcome: VerificationActivity['outcome'], extra: Partial<VerificationActivity> = {}): VerificationActivity => ({
    kind: 'project_verification', key: step.id, placement: 'build_pause', timestamp: at(1), outcome, ...extra
  });
  const show = (evidence: VerificationActivity) => <VerificationEvidence step={{ ...step, systemActivity: [evidence] }} />;
  const view = render(show(activity('blocked', { reason: 'verification_interrupted' })));
  expect(screen.getByText('Build pause verification')).toBeDefined();
  expect(screen.getByText('Unavailable')).toBeDefined();
  expect(screen.getByText('Verification was interrupted. No current result was recorded.')).toBeDefined();
  view.rerender(show(activity('blocked', { reason: 'verification_executor_unavailable' })));
  expect(screen.getByText('No eligible verification executor was available on this deployment. You can still answer the build question.')).toBeDefined();
  expect(screen.queryByText(/enable unsandboxed host verification/u)).toBeNull();
  view.rerender(show(activity('failed', { phases: [
    { commandIndex: 0, name: 'Fixture', phase: 'setup', status: 'failed', platform: 'linux', exitCode: 17, tail: 'setup diagnostic' },
    { commandIndex: 0, name: 'Fixture', phase: 'check', status: 'not_run' }
  ] })));
  expect(screen.getByText('Failed')).toBeDefined();
  expect(screen.getByText('setup diagnostic')).toBeDefined();
  expect(screen.getByText('Fixture · check · Not run')).toBeDefined();
  view.rerender(show(activity('skipped')));
  expect(screen.getByText('Not run — no project verification declared')).toBeDefined();
});
