/**
 * RunDetailPane tests: the complementary region, the header, the four-tab model with
 * kept selection, the Summary facts, the empty states, and the no-run / run-gone states.
 */
import { ControlPlaneClientError } from '@autocatalyst/sdk';
import type { Session } from '@autocatalyst/api-contract';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { attempt } from './run-activity.test-helper.js';
import { makePullRequest, makeRun, makeSession } from './run-fixtures.js';
import { RunDetailHarness as RunDetailPane } from './run-detail-pane.test-helper.js';
import { createScriptedDetailClient } from './scripted-detail-client.js';
import {
  ACCEPTANCE_PENDING_STATE,
  SPEC_EMPTY_STATES
} from './run-detail-empty-states.js';

afterEach(() => {
  vi.useRealTimers();
});

function renderPane(run = makeRun({ id: 'run-1', workKind: 'feature' }), sessions: readonly Session[] = []) {
  const scripted = createScriptedDetailClient({ run });
  scripted.setPullRequest(null);
  scripted.setSessions(sessions);
  scripted.setSpec('drafting');
  const replaceRun = vi.fn();
  const onUnauthorized = vi.fn();
  const utils = render(
    <RunDetailPane
      run={run}
      client={scripted.client}
      visible
      replaceRun={replaceRun}
      onUnauthorized={onUnauthorized}
    />
  );
  return { scripted, replaceRun, onUnauthorized, ...utils };
}

describe('RunDetailPane', () => {
  it('exposes a complementary region named "Run detail" carrying the selected run id', () => {
    renderPane(makeRun({ id: 'run-7' }));
    const region = screen.getByRole('complementary', { name: 'Run detail' });
    expect(region.getAttribute('data-pane-run-id')).toBe('run-7');
  });

  it('shows the header and the five tabs in order', () => {
    renderPane(makeRun({ id: 'run-1', issueTitle: 'Add the pane', workKind: 'feature' }));
    expect(screen.getByTestId('pane-run-title').textContent).toBe('Add the pane');
    const tabs = screen.getAllByRole('tab');
    expect(tabs.map((tab) => tab.textContent)).toEqual(['Summary', 'Spec', 'Acceptance', 'Docs', 'Activity']);
  });

  it('shows the Summary facts on the default tab', async () => {
    renderPane();
    const summary = screen.getByTestId('pane-summary');
    await waitFor(() => expect(within(summary).getByTestId('pane-summary-pr').textContent).toBe('—'));
    expect(screen.getByRole('tab', { name: 'Summary' }).getAttribute('aria-selected')).toBe('true');
  });

  it('shows each non-Summary empty state without another stream or workflow read on tab changes', async () => {
    const user = userEvent.setup();
    const { scripted } = renderPane(makeRun({ workKind: 'feature' }));

    await user.click(screen.getByRole('tab', { name: 'Spec' }));
    await waitFor(() =>
      expect(screen.getByTestId('pane-spec-empty').textContent).toContain(SPEC_EMPTY_STATES.drafting.title)
    );

    await user.click(screen.getByRole('tab', { name: 'Acceptance' }));
    expect(screen.getByTestId('pane-acceptance-empty').textContent).toContain(ACCEPTANCE_PENDING_STATE.title);

    await user.click(screen.getByRole('tab', { name: 'Activity' }));
    expect(await screen.findByText('No recorded attempts.')).toBeDefined();
    expect(scripted.counts.subscribe).toBe(1);
    expect(scripted.counts.workflow).toBe(1);
    expect(scripted.counts.sessions).toBe(1);
  });

  it('places recorded sessions under their matching attempt only', async () => {
    const user = userEvent.setup();
    const { scripted } = renderPane(makeRun(), [
      { ...makeSession({ id: 'author' }), round: 1 },
      { ...makeSession({ id: 'reviewer', sequence: 2 }), role: 'reviewer', round: 1 },
      { ...makeSession({ id: 'implementation', sequence: 3 }), step: 'implementation.build' }
    ]);

    scripted.setSteps([attempt('spec.author', 0, 0, 1)]);
    await user.click(screen.getByRole('tab', { name: 'Activity' }));
    await user.click(await screen.findByRole('button', { name: /spec.author Done/ }));
    expect(screen.getByText(/implementer · round 1/)).toBeDefined();
    expect(screen.getByText(/reviewer · round 1/)).toBeDefined();
    expect(screen.queryByText(/round 0/)).toBeNull();
  });

  it('shows the spec no-spec empty state for a non-spec work kind without reading the spec', async () => {
    const scripted = createScriptedDetailClient({ run: makeRun({ id: 'b1', workKind: 'bug' }) });
    scripted.setPullRequest(makePullRequest({ number: 3 }));
    scripted.setSessions([makeSession()]);
    const user = userEvent.setup();
    render(
      <RunDetailPane
        run={makeRun({ id: 'b1', workKind: 'bug' })}
        client={scripted.client}
        visible
        replaceRun={vi.fn()}
        onUnauthorized={vi.fn()}
      />
    );
    await user.click(screen.getByRole('tab', { name: 'Spec' }));
    expect(screen.getByTestId('pane-spec-empty').textContent).toContain(SPEC_EMPTY_STATES.noSpec.title);
    // Let any read settle; the spec read must never have fired.
    await waitFor(() => expect(scripted.counts.getRun).toBe(1));
    expect(scripted.counts.spec).toBe(0);
  });

  it('keeps the selected tab when the selected run changes', async () => {
    const user = userEvent.setup();
    const scripted = createScriptedDetailClient({ run: makeRun({ id: 'run-1', workKind: 'feature' }) });
    scripted.setPullRequest(null);
    scripted.setSessions([makeSession()]);
    const { rerender } = render(
      <RunDetailPane
        run={makeRun({ id: 'run-1', workKind: 'feature' })}
        client={scripted.client}
        visible
        replaceRun={vi.fn()}
        onUnauthorized={vi.fn()}
      />
    );
    await user.click(screen.getByRole('tab', { name: 'Activity' }));
    expect(screen.getByRole('tab', { name: 'Activity' }).getAttribute('aria-selected')).toBe('true');

    // Selecting a different run keeps the pane mounted; the kept tab persists.
    rerender(
      <RunDetailPane
        run={makeRun({ id: 'run-2', workKind: 'enhancement' })}
        client={scripted.client}
        visible
        replaceRun={vi.fn()}
        onUnauthorized={vi.fn()}
      />
    );
    expect(screen.getByRole('tab', { name: 'Activity' }).getAttribute('aria-selected')).toBe('true');
  });

  it('shows the no-run state without a run', () => {
    const scripted = createScriptedDetailClient();
    render(
      <RunDetailPane run={undefined} client={scripted.client} visible replaceRun={vi.fn()} onUnauthorized={vi.fn()} />
    );
    expect(screen.getByTestId('pane-no-run')).toBeDefined();
    expect(screen.queryByRole('tab')).toBeNull();
  });

  it('renders every tab with content or an empty state for each scenario work kind', async () => {
    const user = userEvent.setup();
    for (const workKind of ['feature', 'enhancement', 'bug', 'chore'] as const) {
      const { unmount } = renderPane(makeRun({ id: `run-${workKind}`, workKind }));
      // Summary (default) has the fact list.
      await waitFor(() => expect(screen.getByTestId('pane-summary')).toBeDefined());
      await user.click(screen.getByRole('tab', { name: 'Spec' }));
      expect(screen.getByTestId('pane-spec-empty')).toBeDefined();
      await user.click(screen.getByRole('tab', { name: 'Acceptance' }));
      expect(await screen.findByTestId('pane-acceptance-empty')).toBeDefined();
      await user.click(screen.getByRole('tab', { name: 'Activity' }));
      expect(await screen.findByText('No recorded attempts.')).toBeDefined();
      unmount();
    }
  });
});

it('requires explicit reviewed-head confirmation and keeps finding reasons after a refusal', async () => {
  const user = userEvent.setup();
  const run = { ...makeRun({ id: 'run-1' }), currentStep: 'implementation.awaiting_input' };
  const { scripted } = renderPane(run);
  const pause = attempt('implementation.awaiting_input', 2, 2, null);
  scripted.setSteps([{
    ...pause,
    checkpointResult: { pause: { kind: 'convergence_escalation', question: 'How should the build proceed?' } },
    candidateAction: { kind: 'accept_candidate', branch: 'feature/example', candidateSha: 'a'.repeat(40), buildReviewedSha: 'a'.repeat(40),
      buildReviewStepId: 'build', buildReviewRound: 1, proofKind: 'direct', eligibleFindingIds: ['blocker', 'warning'],
      requiredFindingIds: ['blocker'], nonWaivableBlockingFindingIds: [] }
  }]);
  scripted.setReplyError(new ControlPlaneClientError(409, { error: {
    code: 'conflict', message: 'The retained branch changed.', details: { code: 'candidate_changed' }
  } }));
  const submit = await screen.findByRole('button', { name: 'Accept reviewed candidate and verify' });
  const blocker = screen.getByRole('checkbox', { name: /accept without a fix: blocker/i });
  expect((blocker as HTMLInputElement).checked).toBe(false);
  expect(screen.getByRole('button', { name: 'Send guidance' })).toBeDefined();
  expect((submit as HTMLButtonElement).disabled).toBe(true);
  await user.click(blocker);
  const reason = screen.getByRole('textbox', { name: 'Reason for blocker' });
  await user.type(reason, 'Reason for accepting');
  await user.click(screen.getByRole('checkbox', { name: 'Confirm this exact retained head' }));
  await user.click(submit);
  expect(scripted.replyCalls).toEqual([{ kind: 'accept_candidate', pauseStepId: pause.id, candidateSha: 'a'.repeat(40),
    acceptedFindings: [{ feedbackId: 'blocker', reason: 'Reason for accepting' }] }]);
  expect((await screen.findByRole('alert')).textContent).toContain('The retained branch changed.');
  expect((reason as HTMLTextAreaElement).value).toBe('Reason for accepting');
  expect((submit as HTMLButtonElement).disabled).toBe(true);
});

it('keeps recovery guidance on refusal and submits Verify for the displayed occurrence', async () => {
  const user = userEvent.setup();
  const { scripted } = renderPane({ ...makeRun({ id: 'run-1' }), currentStep: 'implementation.awaiting_input' });
  const step = attempt('implementation.awaiting_input', 3, 3, null);
  const candidateSha = 'a'.repeat(40);
  scripted.setSteps([{ ...step, repairRecovery: { phase: 'decision', reason: 'ci_recheck_unresolved',
    pauseStepId: step.id, candidateSha, headSha: candidateSha, targetSha: 'b'.repeat(40),
    actions: ['verify_current_branch', 'guidance', 'cancel'], rerunSpent: true, attempt: 1,
    guidanceBasis: { kind: 'ci', stepId: 'failed-ci', candidateSha, checks: [{ name: 'Tests', output: 'Check failed' }] }
  } }]);
  scripted.setReplyError(new ControlPlaneClientError(409, { error: {
    code: 'conflict', message: 'The target branch could not be checked.', details: { code: 'target_unavailable' }
  } }));
  const verify = await screen.findByRole('button', { name: 'Check CI again' });
  expect(screen.getByText('Earlier completed failure available for repair')).toBeDefined();
  expect(screen.getByText(/No automatic rerun remains/)).toBeDefined();
  const guidance = screen.getByRole('textbox', { name: 'Repair guidance' });
  await user.type(guidance, 'Keep this text');
  await user.click(verify);
  expect((await screen.findByRole('alert')).textContent).toContain('The target branch could not be checked.');
  expect((guidance as HTMLTextAreaElement).value).toBe('Keep this text');
  expect(scripted.replyCalls).toEqual([{ kind: 'verify_current_branch', pauseStepId: step.id }]);
  expect(screen.queryByRole('button', { name: /approve|accept reviewed/i })).toBeNull();
  await user.click(screen.getByRole('button', { name: 'Send to repair' }));
  expect(scripted.replyCalls.at(-1)).toEqual({ kind: 'guidance', pauseStepId: step.id, body: 'Keep this text' });
});

it('offers a host recheck when a timeout retains earlier CI evidence', async () => {
  const { scripted } = renderPane({ ...makeRun({ id: 'run-1' }), currentStep: 'implementation.awaiting_input' });
  const step = attempt('implementation.awaiting_input', 3, 3, null);
  const candidateSha = 'a'.repeat(40);
  scripted.setSteps([{ ...step, repairRecovery: { phase: 'decision', reason: 'verification_timeout',
    pauseStepId: step.id, candidateSha, headSha: candidateSha, targetSha: 'b'.repeat(40),
    actions: ['verify_current_branch', 'guidance', 'cancel'], rerunSpent: true,
    evidence: { kind: 'host', stepId: 'recheck', candidateSha },
    guidanceBasis: { kind: 'ci', stepId: 'failed-ci', candidateSha, checks: [{ name: 'Tests' }] }
  } }]);
  expect(await screen.findByRole('button', { name: 'Verify current branch' })).toBeDefined();
  expect(screen.queryByRole('button', { name: 'Check CI again' })).toBeNull();
  expect(screen.queryByText(/No automatic rerun remains/)).toBeNull();
  expect(screen.getByText('Earlier completed failure available for repair')).toBeDefined();
  expect(screen.getByRole('button', { name: 'Send to repair' })).toBeDefined();
});

it('renders a reloaded provider wait without reply shortcuts', async () => {
  const { scripted } = renderPane({ ...makeRun({ id: 'run-1', waitingOn: 'system' }), currentStep: 'implementation.awaiting_input' });
  const step = attempt('implementation.awaiting_input', 3, 3, null);
  scripted.setSteps([{ ...step, repairRecovery: { phase: 'ci_check_pending', reason: 'repair_no_change',
    pauseStepId: step.id, candidateSha: 'a'.repeat(40), headSha: 'a'.repeat(40), targetSha: 'b'.repeat(40),
    actions: ['cancel'], deadlineAt: '2026-12-26T15:30:00.000Z', rerunSpent: true
  } }]);
  expect(await screen.findByText('Waiting for CI')).toBeDefined();
  expect(screen.getByText('2026-12-26T15:30:00.000Z')).toBeDefined();
  expect(screen.queryByRole('button', { name: /verify|check CI again|send to repair|approve/i })).toBeNull();
});
