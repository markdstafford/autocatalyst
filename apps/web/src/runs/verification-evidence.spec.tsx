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
  expect(screen.getByText('Interrupted')).toBeDefined();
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
  expect(screen.getByText('Fixture · check · Attempt 1 · Not run')).toBeDefined();
  view.rerender(show(activity('skipped')));
  expect(screen.getByText('Not run — no project verification declared')).toBeDefined();
});

it('names native cleanup failure separately from passing commands', () => {
  const step = attempt('implementation.verify', 0, 0, 1);
  render(<VerificationEvidence step={{ ...step, systemActivity: [{
    kind: 'project_verification', key: step.id, placement: 'after_build', timestamp: at(1),
    outcome: 'blocked', reason: 'verification_cleanup_failed',
    phases: [
      { commandIndex: 0, name: 'Fixture', phase: 'setup', status: 'passed' },
      { commandIndex: 0, name: 'Fixture', phase: 'check', status: 'passed' }
    ]
  }] }} />);
  expect(screen.getByText('Blocked')).toBeDefined();
  expect(screen.getByText(/Native verification cleanup failed/u)).toBeDefined();
  expect(screen.getByText('Fixture · setup · Attempt 1 · passed')).toBeDefined();
  expect(screen.getByText('Fixture · check · Attempt 1 · passed')).toBeDefined();
  expect(screen.queryByText(/could not be prepared/u)).toBeNull();
});

it.each([
  ['after_build', 'Blocked', 'guest_platform_not_explicit', 'does not declare a platform'],
  ['after_build', 'Blocked', 'guest_platform_incompatible', 'requires macOS'],
  ['build_pause', 'Unavailable', 'guest_platform_not_explicit', 'does not declare a platform'],
  ['build_pause', 'Unavailable', 'guest_platform_incompatible', 'requires macOS']
] as const)('names the first mismatch for %s: %s (%s)', (placement, headline, code, mismatch) => {
  const step = attempt(placement === 'build_pause' ? 'implementation.build' : 'implementation.verify', 0, 0, 1);
  render(<VerificationEvidence step={{ ...step, systemActivity: [{
    kind: 'project_verification', key: step.id, placement, timestamp: at(1), outcome: 'blocked',
    reason: 'verification_platform_mismatch', noLaunch: { code, commandIndex: 1, name: 'API tests' },
    phases: [
      { commandIndex: 0, name: 'Compatible first entry', phase: 'check', status: 'not_run' },
      { commandIndex: 1, name: 'API tests', phase: 'check', status: 'not_run' },
      { commandIndex: 2, name: 'Later offender', phase: 'check', status: 'not_run' }
    ]
  }] }} />);
  expect(screen.getByText(headline, { exact: true })).toBeDefined();
  expect(screen.getByText(new RegExp('Platform mismatch: ‘API tests’ ' + mismatch, 'u'))).toBeDefined();
  expect(screen.queryByText('Not run — no project verification declared')).toBeNull();
  expect(screen.queryByText(/enable.*fallback/u)).toBeNull();
});

it('keeps executor selection, guest execution, and historical reuse distinct', () => {
  const step = attempt('implementation.verify', 0, 0, 1);
  const selected: VerificationActivity = {
    kind: 'project_verification', key: step.id, placement: 'after_build', timestamp: at(1), outcome: 'running',
    executor: {
      kind: 'local_ubuntu_vm', platform: 'linux', architecture: 'arm64', hostPlatform: 'darwin',
      qualificationId: 'qualified-ubuntu', imageDigest: 'a'.repeat(64), policyDigest: 'b'.repeat(64),
      qualificationDigest: 'c'.repeat(64), stagedInputDigests: []
    }
  };
  const show = (evidence: VerificationActivity) => <VerificationEvidence step={{ ...step, systemActivity: [evidence] }} />;
  const view = render(show(selected));
  expect(screen.getByText('Selected: Ubuntu VM · Linux arm64 · local macOS host')).toBeDefined();
  view.rerender(show({ ...selected, executionMode: 'local_ubuntu_vm', outcome: 'passed', executorCleanup: 'vm_stopped' }));
  expect(screen.getByText('Ubuntu VM · Linux arm64 · local macOS host')).toBeDefined();
  expect(screen.getByText('VM teardown verified by the host.')).toBeDefined();
  const { executor: _executor, ...history } = selected;
  view.rerender(show({ ...history, executionMode: 'reused', outcome: 'reused', reusedFromStepId: 'previous' }));
  expect(screen.getByRole('link', { name: 'Original verification in Activity' }).getAttribute('href')).toBe('#verification-previous');
  expect(screen.queryByText(/Ubuntu VM/u)).toBeNull();
});


it('shows authorized holders and labels attempt history without relabeling a reused pass', () => {
  const step = attempt('implementation.verify', 0, 0, null);
  const evidence: VerificationActivity = { kind: 'project_verification', key: step.id, placement: 'after_build',
    timestamp: at(1), outcome: 'running', waiting: { since: at(1), state: 'inspection_required', runIds: ['holder'] } };
  const show = (activity: VerificationActivity) => <VerificationEvidence step={{ ...step, systemActivity: [activity] }} />;
  const view = render(show(evidence));
  expect(screen.getByText('Waiting to verify')).toBeDefined();
  expect(screen.getByRole('link', { name: 'Run holder' }).getAttribute('href')).toBe('/runs/holder');
  expect(screen.getByRole('link', { name: 'Host procedure' }).getAttribute('href')).toMatch(/#inspect-and-clear-a-native-verification-place$/u);
  const { waiting: _wait, ...running } = evidence;
  const phases: VerificationActivity['phases'] = [
    { commandIndex: 0, phase: 'check', name: 'API', status: 'failed', tail: 'first failed' },
    { commandIndex: 0, phase: 'check', name: 'API', attempt: 2, status: 'passed' }
  ];
  view.rerender(show({ ...running, outcome: 'passed', phases }));
  expect(screen.getByText('Passed after rerun')).toBeDefined();
  expect(screen.getByText('API · check · Attempt 1 · failed')).toBeDefined();
  expect(screen.getByText('API · check · Attempt 2 · passed')).toBeDefined();
  view.rerender(show({ ...running, outcome: 'reused', phases, reusedFromStepId: 'previous' }));
  expect(screen.queryByText('Passed after rerun')).toBeNull();
  expect(screen.getByText('Reused passing verification')).toBeDefined();
});
