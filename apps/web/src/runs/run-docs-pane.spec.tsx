import type { FeedbackResponse, Principal, RunDocDiffProposal } from '@autocatalyst/api-contract';
import { ControlPlaneClientError, type ControlPlaneClient } from '@autocatalyst/sdk';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { RunDetailPane } from './run-detail-pane.js';
import { makeRun } from './run-fixtures.js';
import { RunActivityBuffer } from './run-activity-buffer.js';
import { attempt, workflow } from './run-activity.test-helper.js';
import type { RunDetailState } from './use-run-detail.js';

const reviewer = { kind: 'human', id: 'reviewer', tenantId: 'tenant' } satisfies Principal;
const gate = { ...attempt('docs.human_review', 2, 1, null), phase: 'docs' as const };
const paths = ['context-human/spec.md', 'context-human/example.md'];
const run = { ...makeRun({ id: gate.runId, waitingOn: 'human' }), currentStep: gate.step };
const oldId = 'a'.repeat(40);
const newId = 'b'.repeat(40);

function proposal(id = 'p1', text = '<script>literal</script>', gateStepId = gate.id): RunDocDiffProposal {
  return {
    docsReview: { proposalId: id, gateStepId }, producerStepId: 'producer',
    implementationRevision: oldId, reviewBaseRevision: oldId, digest: 'c'.repeat(64),
    files: paths.map(path => ({ path, operation: 'replace' })),
    diff: paths.map(path => [
      'diff --git a/' + path + ' b/' + path, 'index ' + oldId + '..' + newId + ' 100644',
      '--- a/' + path, '+++ b/' + path, '@@ -1 +1 @@', '-old', '+' + text, ''
    ].join('\n')).join('')
  };
}

function comment(id: string, status: FeedbackResponse['status'], originator: Principal = reviewer): FeedbackResponse {
  return {
    id, runId: run.id, tenant: reviewer.tenantId, target: 'docs', owner: reviewer,
    title: id, body: 'A documentation comment', status, createdAt: gate.startedAt, updatedAt: gate.startedAt,
    thread: [
      { id: 'original', author: originator, body: 'A documentation comment', createdAt: gate.startedAt },
      { id: 'response', author: reviewer, body: 'The compaction response', createdAt: gate.startedAt }
    ]
  };
}

function harness(feedback: FeedbackResponse[] = [], principal: Principal | undefined = reviewer) {
  const getRunDocDiffProposal = vi.fn().mockResolvedValue(proposal());
  const listRunFeedback = vi.fn().mockResolvedValue({ feedback });
  const getPrincipal = vi.fn().mockResolvedValue({ principal });
  const replyToRun = vi.fn().mockResolvedValue({});
  const createRunFeedback = vi.fn().mockResolvedValue({});
  const updateRunFeedback = vi.fn().mockResolvedValue({});
  const client = { getRunDocDiffProposal, listRunFeedback, getPrincipal, replyToRun, createRunFeedback, updateRunFeedback } as unknown as ControlPlaneClient;
  const refresh = vi.fn();
  const detail: RunDetailState = {
    pullRequest: { status: 'loading' }, pullRequestCheck: {}, sessions: { status: 'loading' }, spec: { status: 'no-spec' },
    activity: {
      workflow: { pending: false, value: { ...workflow(), phases: [{ id: 'docs', label: 'Docs', steps: ['docs.human_review'] }] } },
      steps: { pending: false, value: [gate] }, buffer: new RunActivityBuffer(), connection: 'attached', replayGap: false
    },
    runGone: false, createSpecComment: vi.fn(), reloadSpec: vi.fn(), replyToGate: vi.fn(), resolveComment: vi.fn(), reopenComment: vi.fn(),
    docsConnection: { client, scope: {}, generation: 1, refresh }
  };
  return { detail, refresh, getRunDocDiffProposal, listRunFeedback, getPrincipal, replyToRun, createRunFeedback, updateRunFeedback };
}

const docs = () => screen.getByRole('tab', { name: 'Docs' });
const pane = () => screen.getByRole('tabpanel', { name: 'Docs' });
const approve = () => screen.getByTestId('docs-gate-decision');

describe('Docs review in run detail', () => {
  it('renders the full diff literally and keeps the Docs tab without leaking a prior review', async () => {
    const user = userEvent.setup();
    const { detail, getRunDocDiffProposal } = harness();
    const view = render(<RunDetailPane run={{ ...run, tenant: reviewer.tenantId }} detail={detail} />);
    await user.click(docs());
    const first = await screen.findByLabelText('Diff for ' + paths[0]);
    expect(first.textContent).toContain('+<script>literal</script>');
    expect(first.querySelector('script')).toBeNull();
    await user.click(screen.getByRole('button', { name: 'Changed · ' + paths[1] }));
    expect(screen.getByLabelText('Diff for ' + paths[1])).toBeDefined();
    for (const kind of ['feature', 'question', 'file_issue']) {
      view.rerender(<RunDetailPane run={makeRun({ id: 'run-' + kind, workKind: kind })}
        detail={{ ...detail, activity: { ...detail.activity, workflow: { pending: false, value: workflow() } } }} />);
      expect(docs().getAttribute('aria-selected')).toBe('true');
      expect(pane().textContent).toContain("This run's workflow has no documentation review.");
      expect(pane().querySelector('pre')).toBeNull();
      expect(screen.queryByTestId('docs-gate-decision')).toBeNull();
    }
    expect(getRunDocDiffProposal).toHaveBeenCalledTimes(1);
  });

  it('invalidates confirmation on replacement and reconciles server-supplied blockers', async () => {
    const user = userEvent.setup();
    const { detail, getRunDocDiffProposal, listRunFeedback, replyToRun, refresh } = harness();
    const live = { ...run, tenant: reviewer.tenantId };
    const view = render(<RunDetailPane run={live} detail={detail} />);
    await user.click(docs());
    await user.click(await screen.findByTestId('docs-gate-decision'));
    expect(screen.getByTestId('docs-gate-decision-confirm')).toBeDefined();
    const replacement = { ...gate, id: 'replacement' };
    getRunDocDiffProposal.mockResolvedValue(proposal('p2', 'Revised text', replacement.id));
    view.rerender(<RunDetailPane run={live} detail={{ ...detail, activity: { ...detail.activity,
      steps: { pending: false, value: [replacement] } } }} />);
    await screen.findByText(/Revised text/u);
    expect(screen.queryByTestId('docs-gate-decision-confirm')).toBeNull();
    expect(replyToRun).not.toHaveBeenCalled();

    replyToRun.mockRejectedValueOnce(new ControlPlaneClientError(409, {
      error: { code: 'feedback_gate_blocked', message: 'Not allowed', details: { blockingFeedbackIds: ['Another comment'] } }
    }));
    listRunFeedback.mockResolvedValue({ feedback: [comment('Another comment', 'addressed', { ...reviewer, id: 'other' })] });
    await user.click(approve());
    await user.click(screen.getByTestId('docs-gate-decision-confirm'));
    await screen.findByText(/refused approval/u);
    await screen.findByText(/Blocks approval/u);
    expect(screen.queryByTestId('docs-gate-decision-confirm')).toBeNull();
    expect(screen.queryByTestId('docs-gate-decision')).toBeNull();
    expect(refresh).toHaveBeenCalled();
    expect(replyToRun).toHaveBeenCalledExactlyOnceWith(run.id, { kind: 'approve', docsReview: { proposalId: 'p2', gateStepId: 'replacement' } });
  });

  it('posts a proposal-bound comment without submitting a gate reply', async () => {
    const user = userEvent.setup();
    const { detail, createRunFeedback, listRunFeedback, replyToRun } = harness();
    render(<RunDetailPane run={{ ...run, tenant: reviewer.tenantId }} detail={detail} />);
    await user.click(docs());
    await user.click(await screen.findByRole('button', { name: 'Add comment' }));
    await user.type(screen.getByLabelText('Documentation comment title'), 'Clarify scope');
    await user.type(screen.getByLabelText('Documentation comment', { exact: true }), 'Adjust the overview');
    listRunFeedback.mockResolvedValue({ feedback: [comment('Clarify scope', 'open')] });
    await user.click(screen.getByRole('button', { name: 'Post comment' }));
    await waitFor(() => expect(approve().textContent).toBe('Request changes (1)'));
    expect(createRunFeedback).toHaveBeenCalledExactlyOnceWith(run.id, {
      target: 'docs', docsReview: proposal().docsReview, title: 'Clarify scope', body: 'Adjust the overview'
    });
    expect(replyToRun).not.toHaveBeenCalled();
  });

  it('uses the thread originator kind, id and tenant; shows addressed, resolved and declined feedback', async () => {
    const user = userEvent.setup();
    const own = comment('My addressed comment', 'addressed');
    const declined = comment('My declined comment', 'wont_fix');
    const resolved = comment('Resolved comment', 'resolved');
    const other = comment('An addressed model finding', 'addressed', { ...reviewer, kind: 'model' });
    const { detail, listRunFeedback, updateRunFeedback, replyToRun } = harness([own, declined, resolved, other]);
    render(<RunDetailPane run={{ ...run, tenant: reviewer.tenantId }} detail={detail} />);
    await user.click(docs());
    await screen.findByText('An addressed model finding');
    expect(screen.getAllByText('The compaction response')).toHaveLength(4);
    expect(screen.queryByTestId('docs-gate-decision')).toBeNull();
    const confirm = screen.getByRole('button', { name: 'Confirm comment' });
    listRunFeedback.mockResolvedValueOnce({ feedback: [declined, resolved] });
    await user.click(confirm);
    await screen.findByTestId('docs-gate-decision');
    expect(updateRunFeedback).toHaveBeenCalledExactlyOnceWith(run.id, own.id, { status: 'resolved', docsReview: proposal().docsReview });
    expect(replyToRun).not.toHaveBeenCalled();

    await user.click(screen.getByRole('button', { name: 'Reopen' }));
    const reopen = screen.getByRole('button', { name: 'Reopen and request revision' });
    expect(reopen).toHaveProperty('disabled', true);
    await user.type(screen.getByLabelText('Reason for reopening'), 'This is still needed.');
    await user.click(reopen);
    expect(updateRunFeedback).toHaveBeenLastCalledWith(run.id, declined.id, {
      status: 'open', body: 'This is still needed.', docsReview: proposal().docsReview
    });
  });

  it('does not mutate with an unknown principal or partial diff, or label a held empty diff as skipped', async () => {
    const user = userEvent.setup();
    const { detail, getPrincipal, getRunDocDiffProposal, createRunFeedback } = harness([comment('Still open', 'open')]);
    getPrincipal.mockRejectedValue(new Error('unavailable'));
    getRunDocDiffProposal.mockResolvedValue({ ...proposal(), files: [], diff: '' });
    const live = { ...run, tenant: reviewer.tenantId };
    const view = render(<RunDetailPane run={live} detail={detail} />);
    await user.click(docs());
    await screen.findByText(/Open feedback still needs revision/u);
    expect(pane().textContent).not.toContain('Skipped');
    expect(screen.queryByTestId('docs-gate-decision')).toBeNull();
    expect(screen.getByRole('button', { name: 'Add comment' })).toHaveProperty('disabled', true);
    expect(createRunFeedback).not.toHaveBeenCalled();
    getPrincipal.mockResolvedValue({ principal: reviewer });
    getRunDocDiffProposal.mockResolvedValue({ ...proposal(), diff: 'partial' });
    view.rerender(<RunDetailPane run={live} detail={{ ...detail, activity: { ...detail.activity, connection: 'reconnecting' } }} />);
    await screen.findByText(/complete documentation diff could not be displayed/u);
    expect(screen.queryByTestId('docs-gate-decision')).toBeNull();
  });

  it.each(['stale_docs_base', 'docs_apply_pending'] as const)('does not offer decisions while the live read reports %s', async (code) => {
    const user = userEvent.setup();
    const { detail, getRunDocDiffProposal, replyToRun } = harness();
    getRunDocDiffProposal.mockRejectedValue(new ControlPlaneClientError(409, { error: { code, message: 'held' } }));
    render(<RunDetailPane run={{ ...run, tenant: reviewer.tenantId }} detail={detail} />);
    await user.click(docs());
    await screen.findByRole('alert');
    expect(pane().textContent).toMatch(/restore the exact review base|reconcile the pending apply/u);
    expect(screen.queryByTestId('docs-gate-decision')).toBeNull();
    expect(replyToRun).not.toHaveBeenCalled();
    getRunDocDiffProposal.mockResolvedValue(proposal());
    await user.click(screen.getByRole('button', { name: 'Retry' }));
    await screen.findByTestId('docs-gate-decision');
  });
});
