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
