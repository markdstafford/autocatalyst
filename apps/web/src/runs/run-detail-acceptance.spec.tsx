import type { FeedbackResponse, Run, TestingGuide, TestingGuideResults } from '@autocatalyst/api-contract';
import { ControlPlaneClientError } from '@autocatalyst/sdk';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect, it, vi } from 'vitest';

import { AcceptanceNavigation } from '../features/acceptance/acceptance-nav.js';
import { RunDetailFooterProvider, useRunDetailFooter } from './run-detail-footer.js';
import { RunDetailHarness } from './run-detail-pane.test-helper.js';
import { makeRun } from './run-fixtures.js';
import { createScriptedDetailClient, serverError } from './scripted-detail-client.js';

const run = { ...makeRun(), currentStep: 'implementation.human_review' };
const guide: TestingGuide = {
  id: 'guide', runId: run.id, revision: 1, createdAt: run.createdAt,
  instructions: '# Setup\n\n```sh\nprintf hello\n```\n\n<script>alert("literal")</script>\n',
  items: [{ id: 'a', text: 'Open settings', expected: 'Settings are shown' }, { id: 'b', text: 'Close settings' }]
};
const working: TestingGuideResults = { guideRevision: 1, state: 'working', outcome: 'inconclusive', items: [] };
const button = () => screen.getByTestId('implementation-gate-decision');
const group = (item: string, mark: string) => screen.getByRole('group', { name: `${item} — result: ${mark}` });
const openAcceptance = () => userEvent.click(screen.getByRole('tab', { name: 'Acceptance' }));

function implementationFeedback(status: FeedbackResponse['status']): FeedbackResponse {
  const author = { id: 'user-1', kind: 'human' as const, tenantId: 'tenant-1' };
  const body = 'Check the setup instructions.';
  return {
    id: `fb-${status}`,
    runId: run.id,
    owner: author,
    tenant: author.tenantId,
    target: 'implementation',
    status,
    title: `Setup feedback (${status})`,
    body,
    thread: [{ id: `comment-${status}`, author, body, createdAt: run.createdAt }],
    createdAt: run.createdAt,
    updatedAt: run.createdAt
  };
}

function Footer() {
  const { content } = useRunDetailFooter();
  return <footer>{content?.kind === 'acceptance' ? <AcceptanceNavigation {...content} /> : null}</footer>;
}

function setup(selected = run, pass: TestingGuideResults | null = working, feedback: readonly FeedbackResponse[] = []) {
  const scripted = createScriptedDetailClient({ run: selected });
  scripted.setGuide(guide);
  scripted.setSpec('ready');
  scripted.setTestResults(pass ?? undefined);
  scripted.setFeedback(feedback);
  const save = vi.spyOn(scripted.client, 'saveTestingGuideResults').mockImplementation(async (_id, patch) => {
    const items = patch.items.map(({ id, outcome, note }) => ({
      id, ...(outcome ? { outcome } : {}), ...(note === null ? {} : { note })
    }));
    const saved = { ...working, guideRevision: patch.guideRevision, items };
    scripted.setTestResults(saved);
    return saved;
  });
  const replaceRun = vi.fn();
  const onUnauthorized = vi.fn();
  const tree = (current: Run) => <RunDetailFooterProvider>
    <RunDetailHarness run={current} visible client={scripted.client} replaceRun={replaceRun}
      onUnauthorized={onUnauthorized} currentPrincipalId="user-1" />
    <Footer />
  </RunDetailFooterProvider>;
  const view = render(tree(selected));
  return { ...scripted, view, save, select: (current: Run) => view.rerender(tree(current)) };
}

it('renders safe instructions and selects and focuses results through the footer and overlay when read-only', async () => {
  const pr = { ...run, currentStep: 'pr.human_review' };
  const { save } = setup(pr, { ...working, state: 'final', items: [{ id: 'b', outcome: 'passed', note: 'Kept' }] });
  const user = userEvent.setup();
  const copy = vi.spyOn(navigator.clipboard, 'writeText');
  await openAcceptance();
  expect(await screen.findByRole('heading', { name: 'Setup' })).toBeDefined();
  expect(screen.getByText('<script>alert("literal")</script>')).toBeDefined();
  expect(document.querySelector('script')).toBeNull();
  await user.click(screen.getByRole('button', { name: 'Copy' }));
  expect(copy).toHaveBeenCalledWith('printf hello');
  expect(await screen.findByRole('button', { name: 'Copied' })).toBeDefined();
  expect(screen.getByText('Expected: Settings are shown')).toBeDefined();
  expect(screen.getByText('1 passed, 0 failed, 1 not tried')).toBeDefined();
  expect(within(group('Close settings', 'Pass')).getByRole('button', { name: 'Pass' })).toHaveProperty('disabled', true);
  expect(screen.getByRole('textbox', { name: 'Optional note: Close settings' })).toMatchObject({ disabled: true, value: 'Kept' });

  const footer = within(screen.getByRole('contentinfo'));
  await user.click(footer.getByRole('button', { name: 'Next item' }));
  expect(document.activeElement).toBe(group('Close settings', 'Pass'));
  expect(document.activeElement?.getAttribute('tabindex')).toBe('-1');
  await user.click(footer.getByRole('button', { name: 'Previous item' }));
  expect(document.activeElement).toBe(group('Open settings', 'Not tried'));
  await user.click(footer.getByRole('button', { name: 'Next item' }));

  await user.keyboard('x');
  expect(screen.queryByTestId('acceptance-overlay')).toBeNull();
  const expand = screen.getByRole('button', { name: 'Expand', exact: true });
  await user.click(expand);
  const overlay = within(await screen.findByTestId('acceptance-overlay'));
  expect(overlay.getByText('2 of 2')).toBeDefined();
  await user.click(overlay.getByRole('button', { name: 'Previous item' }));
  expect(document.activeElement).toBe(overlay.getByRole('group', { name: 'Open settings — result: Not tried' }));
  await user.keyboard('{Escape}');
  await waitFor(() => expect(document.activeElement).toBe(expand));
  expect(save).not.toHaveBeenCalled();

  await user.click(screen.getByRole('tab', { name: 'Spec' }));
  await user.keyboard('x');
  expect(await screen.findByTestId('spec-overlay')).toBeDefined();
});

it('preserves loaded content during a refresh, shows read errors and loads the next guide via the stream', async () => {
  const scripted = setup();
  await openAcceptance();
  expect(await screen.findByText('Open settings', { exact: true })).toBeDefined();
  const read = vi.spyOn(scripted.client, 'getTestingGuideResults').mockRejectedValueOnce(serverError());
  scripted.hold();
  await act(async () => scripted.latestStream()?.pushTransition({ id: 'change' }));
  const panel = within(screen.getByRole('tabpanel'));
  expect(panel.getByText('Loading testing guide and results…')).toBeDefined();
  expect(panel.getByText('Open settings', { exact: true })).toBeDefined();
  expect(within(group('Open settings', 'Not tried')).getByRole('button', { name: 'Fail' })).toHaveProperty('disabled', true);
  await act(async () => scripted.release());
  expect((await panel.findByRole('alert')).textContent).toBe('Boom.');
  const revised = { ...guide, revision: 2, items: [{ id: 'b', text: 'Close settings' }, { id: 'c', text: 'Check history' }] };
  scripted.setGuide(revised);
  scripted.setTestResults({ ...working, guideRevision: 2, items: [{ id: 'b', outcome: 'passed' }] });
  await act(async () => scripted.latestStream()?.pushTransition({ id: 'revision' }));
  expect(await panel.findByRole('group', { name: 'Close settings — result: Pass' })).toBeDefined();
  expect(panel.queryByText('Open settings', { exact: true })).toBeNull();
  expect(read).toHaveBeenCalledTimes(2);
});

it.each([
  { label: 'Approve', failed: false, open: false },
  { label: 'Request changes (1)', failed: false, open: true },
  { label: 'Request changes (2)', failed: true, open: true }
])('shows $label with non-open feedback present (failed=$failed, open=$open)', async ({ label, failed, open }) => {
  const feedback = [implementationFeedback('addressed'), implementationFeedback('resolved'), implementationFeedback('wont_fix')];
  if (open) feedback.push(implementationFeedback('open'));
  const pass = failed ? { ...working, items: [{ id: 'a', outcome: 'failed' as const }] } : working;
  setup(run, pass, feedback);

  const decision = await screen.findByTestId('implementation-gate-decision');
  expect(decision.textContent).toBe(label);
  await userEvent.click(decision);
  const popover = within(await screen.findByTestId('implementation-gate-decision-popover'));
  if (open) {
    expect(popover.getByText(failed
      ? '1 failed item; 1 open implementation feedback record.'
      : '0 failed items; 1 open implementation feedback record.')).toBeDefined();
  } else {
    expect(popover.getByText('Approving also confirms 1 of your addressed comments')).toBeDefined();
  }
});

it('closes an error-free confirmation when a refreshed failure changes the Request changes count', async () => {
  const user = userEvent.setup();
  const scripted = setup(run, working, [implementationFeedback('open')]);
  const decision = await screen.findByTestId('implementation-gate-decision');
  expect(decision.textContent).toBe('Request changes (1)');
  await user.click(decision);
  const popover = await screen.findByTestId('implementation-gate-decision-popover');
  expect(within(popover).queryByRole('alert')).toBeNull();

  // A refresh changes the count without an outside click dismissing the popover.
  scripted.setTestResults({ ...working, items: [{ id: 'a', outcome: 'failed' }] });
  await act(async () => scripted.latestStream()?.pushTransition({ id: 'result-changed' }));
  await waitFor(() => expect(button().textContent).toBe('Request changes (2)'));
  await waitFor(() => expect(screen.queryByTestId('implementation-gate-decision-popover')).toBeNull());
  expect(scripted.replyCalls).toEqual([]);

  await user.click(button());
  const next = within(await screen.findByTestId('implementation-gate-decision-popover'));
  expect(next.getByText('1 failed item; 1 open implementation feedback record.')).toBeDefined();
  expect(next.getByRole('button', { name: 'Request changes' })).toHaveProperty('disabled', false);
});

it.each(['failed_test_items', 'feedback_gate_blocked'])('keeps a rejected %s confirmation open with a stale Confirm disabled', async code => {
  const user = userEvent.setup();
  const scripted = setup();
  await openAcceptance();
  await user.click(await screen.findByTestId('implementation-gate-decision'));
  const initial = screen.getByTestId('implementation-gate-decision-popover');
  expect(within(initial).getByText(/2 items are Not tried/u)).toBeDefined();
  const original = scripted.client.replyToRun.bind(scripted.client);
  vi.spyOn(scripted.client, 'replyToRun').mockImplementationOnce(async (id, request) => {
    await original(id, request);
    if (code === 'failed_test_items') {
      scripted.setTestResults({ ...working, items: [{ id: 'a', outcome: 'failed' }] });
    } else {
      await scripted.client.createRunFeedback(id, { target: 'implementation', title: 'Another browser', body: 'Revise this.' });
    }
    throw new ControlPlaneClientError(409, { error: { code: 'conflict', message: 'Review has changed on the server.', details: { code } } });
  });
  await user.click(within(initial).getByRole('button', { name: 'Approve' }));
  await waitFor(() => expect(button().textContent).toBe('Request changes (1)'));
  expect(screen.getByRole('alert').textContent).toBe('Review has changed on the server.');
  expect(screen.getByTestId('implementation-gate-decision-confirm')).toHaveProperty('disabled', true);
  expect(scripted.replyCalls).toEqual([{ kind: 'approve' }]);
  await user.keyboard('{Escape}');
  await user.click(button());
  const next = screen.getByTestId('implementation-gate-decision-popover');
  expect(within(next).getByText(code === 'failed_test_items'
    ? /1 failed item; 0 open implementation feedback records/
    : /0 failed items; 1 open implementation feedback record/)).toBeDefined();
  if (code === 'failed_test_items') {
    expect(within(next).getByText('Approve is not available while 1 item is failed. Change their marks or request changes.')).toBeDefined();
  }
});

it('submits the exact feedback body, preserves failed or newer drafts, and counts the saved record', async () => {
  const scripted = setup();
  const write = scripted.client.createRunFeedback.bind(scripted.client);
  const create = vi.spyOn(scripted.client, 'createRunFeedback').mockRejectedValueOnce(serverError());
  await openAcceptance();
  const field = await screen.findByRole('textbox', { name: 'General feedback' });
  const add = screen.getByRole('button', { name: 'Add feedback' });
  expect(add).toHaveProperty('disabled', true);
  fireEvent.change(field, { target: { value: '\nNot a title' } });
  fireEvent.keyDown(field, { key: 'Enter', ctrlKey: true });
  expect(screen.getByRole('alert').textContent).toBe('Start the feedback on the first line.');
  fireEvent.change(field, { target: { value: 'Clarify setup\nMention settings.' } });
  fireEvent.keyDown(field, { key: 'Enter', metaKey: true });
  expect((await screen.findByRole('alert')).textContent).toBe('Boom.');
  expect(field).toHaveProperty('value', 'Clarify setup\nMention settings.');

  // A delayed success must not erase a draft typed after submission.
  let release!: () => void;
  const hold = new Promise<void>(resolve => { release = resolve; });
  const fresh = vi.fn(async () => {
    await hold;
    return write(run.id, { target: 'implementation', title: 'Clarify setup', body: 'Clarify setup\nMention settings.' });
  });
  create.mockImplementationOnce(fresh);
  fireEvent.keyDown(field, { key: 'Enter', ctrlKey: true });
  fireEvent.change(field, { target: { value: 'A new draft' } });
  await act(async () => release());
  expect(create.mock.calls[0]?.[1]).toEqual({ target: 'implementation', title: 'Clarify setup', body: 'Clarify setup\nMention settings.' });
  expect(field).toHaveProperty('value', 'A new draft');
  expect(button().textContent).toBe('Request changes (1)');
  expect(screen.getByText('Clarify setup', { exact: true })).toBeDefined();
});

it('renders an unanswered, disabled guide when no final pass exists', async () => {
  setup({ ...run, currentStep: 'pr.human_review' }, null);
  await openAcceptance();
  const unchecked = await screen.findByRole('group', { name: 'Open settings — result: Not tried' });
  expect(within(unchecked).getByRole('button', { name: 'Not tried' })).toMatchObject({ disabled: true });
  expect(screen.getByRole('textbox', { name: 'Optional note: Open settings' })).toMatchObject({ disabled: true, value: '' });
  expect(screen.queryByRole('button', { name: 'Add feedback' })).toBeNull();
});

it('shares the editable view, suppresses document shortcuts in text entry or dialogs, and closes the inner confirmation first', async () => {
  const user = userEvent.setup();
  const { save } = setup();
  await openAcceptance();
  const first = await screen.findByRole('group', { name: 'Open settings — result: Not tried' });
  fireEvent.keyDown(first, { key: '2', shiftKey: true });
  fireEvent.keyDown(first, { key: '2', ctrlKey: true });
  expect(save).not.toHaveBeenCalled();
  await user.keyboard('{Shift>}j{/Shift}');
  const next = group('Close settings', 'Not tried');
  expect(document.activeElement).toBe(next);
  await user.keyboard('2');
  expect(save).toHaveBeenCalledTimes(1);
  expect(group('Close settings', 'Fail')).toBe(next);
  const input = screen.getByRole('textbox', { name: 'Optional note: Close settings' });
  await user.type(input, '2');
  expect(input).toHaveProperty('value', '2');
  expect(save).toHaveBeenCalledTimes(1);
  await user.tab();
  await waitFor(() => expect(save).toHaveBeenCalledTimes(2));

  const expand = screen.getByRole('button', { name: 'Expand', exact: true });
  await user.click(expand);
  const dialog = within(await screen.findByTestId('acceptance-overlay'));
  await user.keyboard('1');
  expect(save).toHaveBeenCalledTimes(2);
  await user.click(dialog.getByTestId('implementation-gate-decision'));
  expect(dialog.getByTestId('implementation-gate-decision-popover')).toBeDefined();
  await user.keyboard('{Escape}');
  expect(screen.getByTestId('acceptance-overlay')).toBeDefined();
  await waitFor(() => expect(dialog.queryByTestId('implementation-gate-decision-popover')).toBeNull());
  const failed = within(dialog.getByRole('group', { name: 'Close settings — result: Fail' }));
  await user.click(failed.getByRole('button', { name: 'Pass' }));
  await user.keyboard('{Escape}');
  await waitFor(() => expect(document.activeElement).toBe(expand));
  expect(group('Close settings', 'Pass')).toBeDefined();
  expect(screen.getByRole('textbox', { name: 'Optional note: Close settings' })).toHaveProperty('value', '2');
});
