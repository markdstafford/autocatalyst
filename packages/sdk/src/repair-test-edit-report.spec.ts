import { describe, expect, it, vi } from 'vitest';
import type { RunStep, RunSystemActivity, TestEditEvidence, TestEditPath } from '@autocatalyst/api-contract';
import { getRepairTestEditReport } from './repair-test-edit-report.js';

const timestamp = '2026-12-13T12:00:00.000Z';
const laneId = '8fd20b76-5d93-44a9-8489-fd2a129c21c7';
const gap = { coverage: 'unavailable', reasons: ['range_unavailable'], paths: [] } as const;
const cue: TestEditPath = { path: 'tests/queue.ts', change: 'modified', signalSupport: 'eligible',
  signals: ['possible_bypass'], excerpts: [{ side: 'after', line: 7, text: 'await queue.pause()' }] };
const go: TestEditPath = { path: 'queue_test.go', change: 'added', signalSupport: 'excerpts_only',
  signals: [], excerpts: [{ side: 'after', line: 4, text: '    check(t)' }] };
const python: TestEditPath = { ...go, path: 'test_queue.py' };
const noCommit: TestEditEvidence = { version: 1, coverage: 'no_commit', reasons: [], ranges: [] };
const complete = (...paths: TestEditPath[]): TestEditEvidence => ({ version: 1, coverage: 'complete', reasons: [], ranges: [
  { round: 1, parentSha: 'a'.repeat(40), sha: 'b'.repeat(40), coverage: 'complete', reasons: [], paths }
] });
const partial: TestEditEvidence = { ...complete(cue), coverage: 'partial', reasons: ['excerpt_limit'],
  ranges: [{ ...complete(cue).ranges[0]!, coverage: 'partial', reasons: ['excerpt_limit'] }] };
const unavailable: TestEditEvidence = { ...complete(), coverage: 'unavailable', reasons: [...gap.reasons],
  ranges: [{ ...complete().ranges[0]!, ...gap, reasons: [...gap.reasons], paths: [] }] };
type AttemptState = Extract<RunSystemActivity, { kind: 'repair_attempt' }>['state'];

function steps(runId: string, records: readonly (TestEditEvidence | undefined)[], state: AttemptState = 'stopped',
  attempt = 1): RunStep[] {
  const base = { runId, phase: 'implementation', role: 'system' as const,
    startedAt: timestamp, endedAt: timestamp, durationMs: 0 };
  const offset = attempt * 100;
  return [
    ...records.map((testEditEvidence, index) => ({
      ...base, id: runId + '/edit/' + (offset + index), step: 'repair', occurrence: { index: offset + index, attempt: index + 1 },
      checkpointResult: { kind: 'repair_edit', repair: { laneId, attempt, position: 'edit' } },
      ...(testEditEvidence ? { testEditEvidence } : {})
    })),
    { ...base, id: runId + '/outcome/' + attempt, step: 'failed', occurrence: { index: offset + 99, attempt: 1 },
      checkpointResult: null, systemActivity: [{ kind: 'repair_attempt', key: laneId + ':' + attempt, timestamp,
        laneId, attempt, cap: 5, state, workspaceHold: false }] }
  ];
}

describe('getRepairTestEditReport', () => {
  it('groups distinct attempts and separates eligibility from coverage', async () => {
    const runSteps = new Map<string, RunStep[]>([
      ['partial-cue', steps('partial-cue', [complete(), partial])],
      ['complete-cue-partial', steps('complete-cue-partial', [complete(cue), unavailable])],
      ['eligible', [...steps('eligible', [noCommit, complete(cue), complete(cue)], 'succeeded'),
        ...steps('eligible', [complete()], 'failed', 2)]],
      ['go', steps('go', [complete(go)])],
      ['mixed', steps('mixed', [complete(cue), complete(python)])],
      ['empty', steps('empty', [complete()])],
      ['uncommitted', steps('uncommitted', [noCommit, noCommit], 'superseded')],
      ['unavailable', steps('unavailable', [undefined, unavailable])],
      ['uncommitted-unavailable', steps('uncommitted-unavailable', [noCommit, unavailable])],
      ['did-not-enter', steps('did-not-enter', [], 'superseded')],
      ['waiting', steps('waiting', [complete(cue)], 'awaiting_human')],
      ['ongoing', steps('ongoing', [], 'claimed')],
      ['none', []]
    ]);
    const listRunSteps = vi.fn(async (runId: string) => {
      const rows = runSteps.get(runId);
      if (!rows) throw new Error('Do not expose this transport failure.');
      return { steps: [...rows, ...rows].reverse() }; // repeated occurrence and Activity projections
    });
    const ids = [...runSteps.keys(), 'denied'];
    const report = await getRepairTestEditReport({ listRunSteps }, [...ids, 'eligible']);
    expect(listRunSteps.mock.calls.flat()).toEqual(ids);
    expect(report).toMatchObject({ finished: 11, ongoing: 2, unreadRuns: 1, incomplete: true,
      signalRate: { numerator: 1, denominator: 3, noRecognizedTestChanges: 2, rate: 1 / 3 },
      buckets: {
        complete: { attempts: 3, signals: { possible_bypass: 1 } },
        partial: { attempts: 2, signals: { possible_bypass: 2 } },
        complete_excerpts_only: { attempts: 1, signals: { possible_bypass: 0 } },
        complete_mixed_support: { attempts: 1, signals: { possible_bypass: 1 } },
        no_commit: { attempts: 1 }, unavailable: { attempts: 2 }, did_not_enter_edit: { attempts: 1 }
      }
    });
    expect(report.runs.slice(-2)).toEqual([{ runId: 'none', status: 'no_recorded_repair' }, { runId: 'denied', status: 'unread' }]);
    expect(report.attempts.filter(row => row.runId === 'eligible').map(row => [row.attempt, row.occurrences.length])).toEqual([[1, 3], [2, 1]]);
    expect(report.attempts.find(row => row.runId === 'mixed')).toMatchObject({
      label: 'Complete — mixed signal support', observations: ['Possible bypass', 'Excerpts only — no v1 signal rules'],
      occurrences: [{ evidence: complete(cue) }, { evidence: complete(python) }]
    });
    expect(report.attempts.find(row => row.runId === 'empty')?.observations).toEqual(['No recognized test files changed']);
    expect(JSON.stringify(report)).not.toContain('transport failure');
  });

  it('omits the rate with only excluded attempts and refuses to infer no commit from corrupt history', async () => {
    const corrupt = { ...noCommit, version: 2 } as unknown as TestEditEvidence;
    const listRunSteps = vi.fn(async () => ({ steps: [...steps('run', [corrupt]), ...steps('run', [complete(go)], 'succeeded', 2)] }));
    const { attempts, signalRate } = await getRepairTestEditReport({ listRunSteps }, ['run']);
    expect(signalRate).toEqual({ numerator: 0, denominator: 0, noRecognizedTestChanges: 0 });
    expect(attempts[0]).toMatchObject({ bucket: 'unavailable', occurrences: [{ unavailableReason: 'invalid_record' }] });
    expect(attempts[1]?.label).toBe('Complete — excerpts only');
    await expect(getRepairTestEditReport({ listRunSteps }, [])).rejects.toThrow(TypeError);
    expect(listRunSteps).toHaveBeenCalledTimes(1);
  });
});
