import type { FeedbackResponse, Run, RunStep, SaveTestingGuideResultsRequest, TestingGuide, TestingGuideResults } from '@autocatalyst/api-contract';
import { ControlPlaneClientError } from '@autocatalyst/sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { makeRun } from '../../runs/run-fixtures.js';
import { notFoundError, serverError } from '../../runs/scripted-detail-client.js';
import { AcceptanceController, ACCEPTANCE_NOTE_SAVE_DELAY_MS, feedbackTitle, IMPLEMENTATION_REVIEW } from './acceptance-state.js';

const run = { ...makeRun(), currentStep: IMPLEMENTATION_REVIEW };
const guide: TestingGuide = { id: 'guide', runId: run.id, revision: 1, instructions: '# Guide', createdAt: run.createdAt,
  items: [{ id: 'a', text: 'First' }, { id: 'b', text: 'Second' }] };
const working: TestingGuideResults = { guideRevision: 1, state: 'working', outcome: 'inconclusive', items: [] };
const steps = (id = 'first'): RunStep[] => [{
  id, runId: run.id, phase: 'implementation', step: IMPLEMENTATION_REVIEW, role: 'implementer',
  startedAt: run.updatedAt, endedAt: null, durationMs: null, occurrence: { index: 1, attempt: 1 }, checkpointResult: null
}];
const failure = (status: number, details: string) => new ControlPlaneClientError(status, {
  error: { code: 'conflict', message: 'Server message.', details: { code: details } }
});
const later = <T>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(yes => { resolve = yes; });
  return { promise, resolve };
};
const settle = async () => { for (let i = 0; i < 20; i++) await Promise.resolve(); };

function fixture(selected: Run = run) {
  const retry = vi.fn();
  const stored = new Map<string, TestingGuideResults['items'][number]>();
  const client = {
    getRunTestingGuide: vi.fn(async () => guide),
    getTestingGuideResults: vi.fn(async () => working),
    createRunFeedback: vi.fn<() => Promise<FeedbackResponse>>(),
    saveTestingGuideResults: vi.fn(async (_id: string, patch: SaveTestingGuideResultsRequest): Promise<TestingGuideResults> => {
      for (const { id, outcome, note } of patch.items) {
        stored.set(id, { id, ...(outcome ? { outcome } : {}), ...(note !== null ? { note } : {}) });
      }
      return { ...working, guideRevision: patch.guideRevision, items: [...stored.values()] };
    })
  };
  const controller = new AcceptanceController(client, selected.id, selected, vi.fn(), retry, vi.fn());
  const read = (current = selected, history: Promise<RunStep[]> = Promise.resolve(steps()),
    feedback: Promise<FeedbackResponse[]> = Promise.resolve([])) =>
    controller.read(controller.invalidate(), Promise.resolve(current), history, feedback);
  const row = (id = 'a') => controller.snapshot().rows.get(id);
  return { controller, client, retry, read, row };
}

afterEach(() => vi.useRealTimers());

describe('Acceptance controller', () => {
  it('queues marks immediately, debounces and flushes notes, deduplicates blur, and clears independently', async () => {
    vi.useFakeTimers();
    const { controller, client, read, row } = fixture();
    await read();
    controller.mark('a', 'passed');
    expect(row()).toMatchObject({ value: { outcome: 'passed', note: null }, saving: true });
    await settle();
    expect(client.saveTestingGuideResults).toHaveBeenLastCalledWith(run.id, {
      guideRevision: 1, items: [{ id: 'a', outcome: 'passed', note: null }]
    });
    expect(row()?.saving).toBe(false);
    controller.note('a', 'one');
    await vi.advanceTimersByTimeAsync(500);
    controller.note('a', 'two');
    await vi.advanceTimersByTimeAsync(ACCEPTANCE_NOTE_SAVE_DELAY_MS - 1);
    expect(client.saveTestingGuideResults).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    controller.flush('a');
    expect(client.saveTestingGuideResults).toHaveBeenCalledTimes(2);
    expect(client.saveTestingGuideResults).toHaveBeenLastCalledWith(run.id, {
      guideRevision: 1, items: [{ id: 'a', outcome: 'passed', note: 'two' }]
    });
    controller.note('a', 'included in mark');
    controller.mark('a', null);
    await vi.advanceTimersByTimeAsync(800);
    expect(client.saveTestingGuideResults).toHaveBeenCalledTimes(3);
    expect(client.saveTestingGuideResults).toHaveBeenLastCalledWith(run.id, {
      guideRevision: 1, items: [{ id: 'a', outcome: null, note: 'included in mark' }]
    });
    controller.note('a', '');
    controller.flush('a');
    await settle();
    expect(client.saveTestingGuideResults).toHaveBeenLastCalledWith(run.id, {
      guideRevision: 1, items: [{ id: 'a', outcome: null, note: null }]
    });
  });

  it('serializes PUTs, layers newer edits over whole snapshots, and sends a reply only after acknowledgements', async () => {
    const { controller, client, read, row } = fixture();
    await read();
    const save = later<TestingGuideResults>();
    client.saveTestingGuideResults.mockReturnValueOnce(save.promise);
    controller.mark('a', 'passed');
    await settle();
    controller.mark('a', 'failed');
    controller.note('b', 'Not attempted');
    const reply = vi.fn(async () => ({ status: 'ok' } as const));
    const confirm = controller.decide('request_changes', reply);
    expect(client.saveTestingGuideResults).toHaveBeenCalledTimes(1);
    expect(reply).not.toHaveBeenCalled();
    expect(row()?.value.outcome).toBe('failed');
    save.resolve({ ...working, items: [{ id: 'a', outcome: 'passed' }] });
    await confirm;
    expect(client.saveTestingGuideResults.mock.calls.map(([, patch]) => patch.items[0])).toEqual([
      { id: 'a', outcome: 'passed', note: null }, { id: 'a', outcome: 'failed', note: null },
      { id: 'b', outcome: null, note: 'Not attempted' }
    ]);
    expect(reply).toHaveBeenCalledWith('request_changes');
    expect(controller.snapshot().atGate).toBe(false);
    // A coalesced refresh can skip the intervening build altogether.
    await read(run, Promise.resolve(steps('second')));
    expect(controller.snapshot().editable).toBe(true);
    expect(controller.snapshot().decision?.failed).toBe(0);
  });

  it('uses the fresh companion field when a note was queued before a refresh', async () => {
    vi.useFakeTimers();
    const { controller, client, read, row } = fixture();
    await read();
    controller.note('a', 'Local note');
    client.getTestingGuideResults.mockResolvedValue({ ...working, items: [{ id: 'a', outcome: 'passed' }] });
    await read();
    expect(row()?.value).toEqual({ id: 'a', outcome: 'passed', note: 'Local note' });
    await vi.advanceTimersByTimeAsync(800);
    expect(client.saveTestingGuideResults).toHaveBeenCalledExactlyOnceWith(run.id, {
      guideRevision: 1, items: [{ id: 'a', outcome: 'passed', note: 'Local note' }]
    });
  });

  it('suspends on a persistent mismatch and reads final results instead of replaying work on a gate conflict', async () => {
    vi.useFakeTimers();
    const { controller, client, read, row, retry } = fixture();
    client.getTestingGuideResults.mockResolvedValueOnce({ ...working, guideRevision: 2 })
      .mockResolvedValueOnce({ ...working, guideRevision: 2 });
    await read();
    expect(controller.snapshot().editable).toBe(false);
    expect(controller.snapshot().readError).toContain('do not match');
    expect(client.getTestingGuideResults).toHaveBeenCalledTimes(2);
    await read();

    controller.note('b', 'Pending');
    client.saveTestingGuideResults.mockRejectedValueOnce(failure(409, 'different_occurrence'));
    controller.mark('a', 'passed');
    await settle();
    expect(retry).toHaveBeenCalledTimes(1);
    const pr = { ...run, currentStep: 'pr.human_review' };
    controller.observeRun(pr);
    client.getTestingGuideResults.mockResolvedValue({ ...working, state: 'final', items: [{ id: 'a', outcome: 'failed' }] });
    await read(pr, Promise.resolve([]));
    await vi.advanceTimersByTimeAsync(800);
    expect(row()?.value.outcome).toBe('failed');
    expect(row('b')?.value.note).toBe(null);
    expect(controller.snapshot().editable).toBe(false);
    expect(client.saveTestingGuideResults).toHaveBeenCalledTimes(1);
  });

  it('does not confirm an action superseded by a save response', async () => {
    const { controller, client, read } = fixture();
    await read();
    client.saveTestingGuideResults.mockResolvedValue({ ...working, items: [{ id: 'b', outcome: 'failed' }] });
    controller.note('a', 'Draft');
    const reply = vi.fn();
    expect((await controller.decide('approve', reply)).status).toBe('error');
    expect(reply).not.toHaveBeenCalled();
    expect(controller.snapshot().decision?.failed).toBe(1);
  });

  it('never rolls back an acknowledged write with an older read, or an occurrence with an old acknowledgement', async () => {
    const { controller, client, read, row } = fixture();
    await read();
    const put = later<TestingGuideResults>();
    const get = later<TestingGuideResults>();
    client.saveTestingGuideResults.mockReturnValueOnce(put.promise);
    client.getTestingGuideResults.mockReturnValueOnce(get.promise);
    controller.mark('a', 'passed');
    await settle();
    const refresh = read();
    await settle();
    put.resolve({ ...working, items: [{ id: 'a', outcome: 'passed' }] });
    await settle();
    get.resolve(working);
    await refresh;
    expect(row()?.value.outcome).toBe('passed');

    const old = later<TestingGuideResults>();
    client.saveTestingGuideResults.mockReturnValueOnce(old.promise);
    controller.mark('a', 'failed');
    await settle();
    await read(run, Promise.resolve(steps('second')));
    old.resolve({ ...working, items: [{ id: 'a', outcome: 'failed' }] });
    await settle();
    expect(row()?.value.outcome).toBe(null);
    expect(controller.snapshot().decision?.failed).toBe(0);
  });

  it('rolls back and retries a rejected row, but retires conflicting or invalid patches', async () => {
    const { controller, client, read, row, retry } = fixture();
    await read();
    client.saveTestingGuideResults.mockRejectedValueOnce(serverError());
    controller.mark('a', 'failed');
    await settle();
    expect(row()).toMatchObject({ value: { outcome: null }, saving: false, error: 'Boom.' });
    controller.retryItem('a');
    await settle();
    expect(row()?.value.outcome).toBe('failed');

    client.saveTestingGuideResults.mockRejectedValueOnce(failure(422, 'invalid_item'));
    controller.mark('a', null);
    await settle();
    expect(row()?.value.outcome).toBe('failed');
    expect(controller.snapshot().writeMessage).toBe('Server message.');
    client.saveTestingGuideResults.mockRejectedValueOnce(failure(409, 'stale_guide_revision'));
    controller.mark('a', 'passed');
    await settle();
    expect(retry).toHaveBeenCalledTimes(1);
    client.getRunTestingGuide.mockResolvedValue({ ...guide, revision: 2 });
    client.getTestingGuideResults.mockResolvedValue({ ...working, guideRevision: 2 });
    await read();
    expect(controller.snapshot().writeMessage).toContain('testing guide was updated');
    expect(row()?.value.outcome).toBe(null);
    expect(client.saveTestingGuideResults).toHaveBeenCalledTimes(4);
  });

  it('ignores obsolete reads, rereads a mismatched pair, and matches older final results by ID', async () => {
    const { controller, client, read, row } = fixture();
    const old = later<TestingGuide>();
    client.getRunTestingGuide.mockReturnValueOnce(old.promise);
    const first = read();
    await settle();
    const next = { ...guide, revision: 2, items: [guide.items[1]!, { id: 'c', text: 'New' }] };
    client.getRunTestingGuide.mockResolvedValue(next);
    client.getTestingGuideResults.mockResolvedValueOnce(working).mockResolvedValue({ ...working, guideRevision: 2 });
    await read();
    expect(client.getRunTestingGuide).toHaveBeenCalledTimes(3);
    old.resolve(guide);
    await first;
    expect(controller.snapshot().guide).toBe(next);
    expect(controller.snapshot().selectedId).toBe('b');

    const pr = { ...run, currentStep: 'pr.human_review' };
    controller.observeRun(pr);
    client.getTestingGuideResults.mockResolvedValue({ ...working, state: 'final',
      items: [{ id: 'a', outcome: 'failed' }, { id: 'b', outcome: 'passed', note: 'Final' }] });
    await read(pr);
    expect(row('b')?.value).toEqual({ id: 'b', outcome: 'passed', note: 'Final' });
    expect(row('c')?.value.outcome).toBe(null);
    expect(controller.snapshot().editable).toBe(false);
  });

  it('classifies missing guides by real history, and never uses an error as evidence of an unreached gate', async () => {
    const question = { ...makeRun({ workKind: 'question' }), currentStep: 'question.answer' };
    const { controller, client, read } = fixture(question);
    client.getRunTestingGuide.mockRejectedValue(notFoundError());
    client.getTestingGuideResults.mockRejectedValue(notFoundError());
    await read(question, Promise.resolve([]));
    expect(controller.snapshot().missing).toBe('pending');
    await read(question, Promise.reject(serverError()));
    expect(controller.snapshot().readError).toBe('Boom.');
    await read(question, Promise.resolve(steps()));
    expect(controller.snapshot().missing).toBe('unavailable');
    await read({ ...question, status: 'done', terminal: true }, Promise.resolve([]));
    expect(controller.snapshot().missing).toBe('unavailable');
  });

  it('cuts only the first line to 120 Unicode code points', () => {
    expect(feedbackTitle(' one ')).toBe('one');
    expect(feedbackTitle('First\r\nSecond')).toBe('First');
    expect(feedbackTitle('First\nSecond')).toBe('First');
    expect(feedbackTitle(' \nSecond')).toBe('');
    expect(feedbackTitle('🌿'.repeat(121))).toBe('🌿'.repeat(120));
  });
});
