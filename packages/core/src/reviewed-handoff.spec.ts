import { describe, expect, it } from 'vitest';
import { boundedEvidence, buildHandoffEvidence, renderCiDiagnostics, renderReviewedHandoff, type HandoffEvidence } from './reviewed-handoff.js';
import { normalBuildHistory, readBuildHandoffOccurrence } from './implementation-summary.js';
import type { JsonValue, RunStep } from '@autocatalyst/api-contract';
import type { RepairDecision } from './pr-ci-repair.js';

const step = (index: number, checkpointResult: JsonValue, name = 'implementation.build', runId = 'run_1'): RunStep => ({
  id: `s${index}`, runId, step: name, phase: 'implementation', role: 'none',
  // Deliberately disagree with the occurrence order.
  startedAt: new Date(Date.UTC(2026, 10, 30 - index)).toISOString(), endedAt: null, durationMs: null,
  occurrence: { index, attempt: 1 }, checkpointResult
});
const round = (summary: string) => ({
  round: 1, changedFileCount: 1, changedFilePaths: ['file.ts'], findings: [],
  dispositions: [{ feedbackId: 'fb_old', disposition: 'fixed', summary }], outcome: 'converged'
});
const stored = (summary: string, sourceRoundCount = 1) => ({
  kind: 'cumulative_implementation_summary', cumulativeSummary: summary, changedFiles: ['historical.ts'],
  validationSummary: ['old check'], followUps: ['follow next'], nonGoals: [], sourceRoundCount,
  completedAt: '2026-11-01T00:00:00Z'
});

describe('reviewed handoff', () => {
  it.each([false, true])('uses durable normal occurrence history exactly once and keeps the newest prefix (overflow=%s)', overflow => {
    const current = step(12, { rounds: [round("Today's persisted snapshot")] });
    const history = [
      step(1, { rounds: [round('EXCLUDED BEFORE PLAN')] }),
      step(2, null, 'implementation.plan'),
      step(4, { rounds: [round('ALREADY REPRESENTED')], cumulativeSummary: stored('First eligible decision') }),
      step(5, { rounds: [round('EXCLUDED LEGACY REPAIR')] }),
      step(6, { rounds: [round('EXCLUDED LEGACY REPAIR OUTCOME')] }),
      step(7, { rounds: [round('EXCLUDED SHARED REPAIR')], repair: { laneId: 'lane', attempt: 1, position: 'edit' } }),
      step(9, { cumulativeSummary: stored('Second eligible decision token=private-value' + (overflow ? ' ' + '🐈'.repeat(2500) : '')) }),
      step(10, { rounds: [null], cumulativeSummary: { kind: 'cumulative_implementation_summary' } }),
      step(11, { rounds: [round('Third eligible decision')], cumulativeSummary: stored('WRONG SNAPSHOT', 2) }),
      step(11, { rounds: [round('EXCLUDED OTHER RUN')] }, 'implementation.build', 'other_run'),
      current
    ];
    const repair = { runId: current.runId, tenant: 'tenant_1', repairStepId: 's5', outcomeStepId: 's6' } as RepairDecision;
    const eligible = normalBuildHistory(current, history.reverse(), [repair], 'tenant_1');
    expect(eligible.map(item => item.occurrence.index)).toEqual([11, 10, 9, 4]);
    const evidence = buildHandoffEvidence([
      ...eligible.flatMap(item => readBuildHandoffOccurrence(item, false) ?? []),
      readBuildHandoffOccurrence(current, true)!
    ]);
    const text = renderReviewedHandoff({ evidence: [
      ...evidence,
      { id: 'existing', kind: 'finding', current: false, order: 0, text: 'Existing open finding' },
      { id: 'file', kind: 'revision', current: true, order: 99, text: 'Redundant revision evidence' }
    ] });
    expect(text).toMatch(/Existing open finding[\s\S]*Today's persisted snapshot[\s\S]*Third eligible decision[\s\S]*Second eligible decision token=\[redacted\]/);
    expect(text).not.toMatch(/private-value|EXCLUDED|WRONG SNAPSHOT|ALREADY REPRESENTED|�/);
    expect(Buffer.byteLength(text)).toBeLessThanOrEqual(8192);
    if (overflow) {
      expect(text).not.toContain('First eligible decision');
      expect(text).not.toContain('Redundant revision evidence');
      expect(text).toMatch(/\[truncated\]$/);
    } else {
      expect(text.match(/Today's persisted snapshot/g)).toHaveLength(1);
      expect(text.match(/First eligible decision/g)).toHaveLength(1);
      expect(text).toMatch(/First eligible decision[\s\S]*Changed paths: historical.ts[\s\S]*Historical validation: old check[\s\S]*Follow-up: follow next/);
      expect(text).toMatch(/Some prior build work could not be summarized[\s\S]*Redundant revision evidence/);
    }
    expect(readBuildHandoffOccurrence(step(13, { firstBuildConversation: 'fresh' }), true)).toBeUndefined();
  });

  it('excludes required evidence before budgeting, keeping separately identified evidence', () => {
    const common = { current: true, order: 2, feedbackId: 'f' };
    const evidence: HandoffEvidence[] = [
      { ...common, id: 'f', kind: 'finding', text: 'duplicated '.repeat(1000) },
      { ...common, id: 'd1', kind: 'disposition', text: 'duplicated '.repeat(1000) },
      { ...common, id: 'd2', kind: 'disposition', text: 'observed on newer revision' },
      { ...common, id: 'path', kind: 'revision', text: 'lower priority evidence' }
    ];
    const input = { requiredFindingIds: new Set(['f']), requiredDispositions: new Set(['["f","d1"]']) };
    const rendered = renderReviewedHandoff({ ...input, evidence });
    expect(rendered).toContain('observed on newer revision');
    expect(rendered).toContain('lower priority evidence');
    expect(rendered).not.toContain('duplicated');
    expect(rendered).not.toContain('[truncated]');
    expect(renderReviewedHandoff({ ...input, evidence: evidence.reverse() })).toBe(rendered);
  });

  it('accounts for headings and markers without cutting a multibyte character', () => {
    expect(boundedEvidence('H', ['a🐈'], 7)).toBe('H\na🐈');
    const out = boundedEvidence('H', ['🐈'.repeat(100)], 24);
    expect(out).toBe('H\n🐈🐈\n[truncated]');
    expect(Buffer.byteLength(out)).toBeLessThanOrEqual(24);
    expect(Buffer.byteLength(renderReviewedHandoff({
      evidence: [{ id: 'x', kind: 'finding', current: true, order: 0, text: 'a'.repeat(10_000) }]
    }))).toBe(8192);
  });

  it('prioritizes CI summaries, sorts check identities, and caps CI independently', () => {
    const text = renderCiDiagnostics([
      { id: 'two', name: 'B', summary: 'second', excerpts: [{ sequence: 3, text: 'log '.repeat(2000) }] },
      { id: 'one', name: 'A', summary: 'first token=not-for-prompt', excerpts: [
        { sequence: 1, text: 'old' }, { sequence: 2, text: 'newer' }
      ] }
    ]);
    expect(text).toMatch(/A \(one\): first token=\[redacted\][\s\S]*B \(two\): second[\s\S]*newer[\s\S]*old/u);
    expect(text).not.toContain('not-for-prompt');
    expect(text.endsWith('[truncated]')).toBe(true);
    expect(Buffer.byteLength(text)).toBe(4096);
  });
});
