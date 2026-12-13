import {
  testEditEvidenceSchema, testEditSignalSchema, type RunStep, type RunSystemActivity, type TestEditEvidence, type TestEditSignal
} from '@autocatalyst/api-contract';
import type { ControlPlaneClient } from './client.js';

export const repairTestEditBucketLabels = {
  did_not_enter_edit: 'Did not enter edit',
  no_commit: 'No committed repair edit',
  complete: 'Complete — v1 signal eligible',
  complete_excerpts_only: 'Complete — excerpts only',
  complete_mixed_support: 'Complete — mixed signal support',
  partial: 'Partial evidence',
  unavailable: 'Evidence unavailable',
  pending: 'No edit observed yet'
} as const;

export const repairTestEditSignalLabels = {
  possible_removal: 'Possible removal',
  possible_loosening: 'Possible loosening',
  possible_bypass: 'Possible bypass'
} satisfies Record<TestEditSignal, string>;

export const repairTestEditMessages = {
  noTestChanges: 'No recognized test files changed',
  noSignal: 'No v1 signal found in captured lines',
  excerptsOnly: 'Excerpts only — no v1 signal rules',
  rate: 'v1 signal rate among eligible complete attempts'
} as const;

type AttemptActivity = Extract<RunSystemActivity, { kind: 'repair_attempt' }>;
type Bucket = keyof typeof repairTestEditBucketLabels;
type FinishedBucket = Exclude<Bucket, 'pending'>;

export interface RepairTestEditOccurrence {
  editStepId: string;
  occurrenceIndex: number;
  evidence?: TestEditEvidence;
  unavailableReason?: 'missing_record' | 'invalid_record';
}

export interface RepairTestEditAttempt {
  runId: string;
  laneId: string;
  attempt: number;
  state: AttemptActivity['state'];
  finished: boolean;
  bucket: Bucket;
  label: string;
  noRecognizedTestChanges: boolean;
  signals: TestEditSignal[];
  observations: string[];
  occurrences: RepairTestEditOccurrence[];
  /** Some repair steps lacked sufficient identity to rule out another edit in this attempt. */
  unattributedHistory: boolean;
}

export interface RepairTestEditReport {
  version: 1;
  runs: { runId: string; status: 'read' | 'unread' | 'no_recorded_repair' | 'legacy_only' | 'unattributed_history' }[];
  attempts: RepairTestEditAttempt[];
  finished: number;
  ongoing: number;
  unreadRuns: number;
  incomplete: boolean;
  buckets: Record<FinishedBucket, { attempts: number; signals: Record<TestEditSignal, number> }>;
  signalRate: { numerator: number; denominator: number; noRecognizedTestChanges: number; rate?: number };
}

const terminal = new Set<AttemptActivity['state']>(['failed', 'succeeded', 'stopped', 'superseded']);
const scope = (laneId: string, attempt: number) => JSON.stringify([laneId, attempt]);
const recoverOccurrence = (step: RunStep): RepairTestEditOccurrence => {
  const identity = { editStepId: step.id, occurrenceIndex: step.occurrence.index };
  if (!step.testEditEvidence) return { ...identity, unavailableReason: 'missing_record' };
  const parsed = testEditEvidenceSchema.safeParse(step.testEditEvidence);
  return parsed.success ? { ...identity, evidence: parsed.data } : { ...identity, unavailableReason: 'invalid_record' };
};

function attemptReport(runId: string, activity: AttemptActivity, occurrences: RepairTestEditOccurrence[],
  unattributedHistory: boolean): RepairTestEditAttempt {
  const finished = terminal.has(activity.state);
  const committed = occurrences.filter(occurrence => occurrence.evidence?.coverage !== 'no_commit');
  const paths = committed.flatMap(occurrence => occurrence.evidence?.ranges.flatMap(range => range.paths) ?? []);
  const observed = new Set(paths.flatMap(path => path.signals));
  const signals = testEditSignalSchema.options.filter(signal => observed.has(signal));
  let bucket: Bucket;
  let noRecognizedTestChanges = false;
  if (unattributedHistory) {
    bucket = committed.some(occurrence => occurrence.evidence?.coverage === 'complete' || occurrence.evidence?.coverage === 'partial')
      ? 'partial' : 'unavailable';
  } else if (!occurrences.length) {
    bucket = finished ? 'did_not_enter_edit' : 'pending';
  } else if (!committed.length) {
    bucket = 'no_commit';
  } else if (committed.every(occurrence => occurrence.evidence?.coverage === 'complete')) {
    const hasExcerptsOnly = paths.some(path => path.signalSupport === 'excerpts_only');
    bucket = hasExcerptsOnly ? paths.some(path => path.signalSupport === 'eligible') ? 'complete_mixed_support' : 'complete_excerpts_only' : 'complete';
    noRecognizedTestChanges = !paths.length;
  } else {
    bucket = committed.some(occurrence => occurrence.evidence?.coverage === 'complete' || occurrence.evidence?.coverage === 'partial')
      ? 'partial' : 'unavailable';
  }
  const observations = [
    ...signals.map(signal => repairTestEditSignalLabels[signal]),
    ...(noRecognizedTestChanges ? [repairTestEditMessages.noTestChanges] : []),
    ...(paths.some(path => path.signalSupport === 'excerpts_only') ? [repairTestEditMessages.excerptsOnly] : []),
    ...(!signals.length && paths.some(path => path.signalSupport === 'eligible' &&
      (path.excerpts.length || bucket === 'complete' || bucket === 'complete_mixed_support'))
      ? [repairTestEditMessages.noSignal] : [])
  ];
  return { runId, laneId: activity.laneId, attempt: activity.attempt, state: activity.state, finished, bucket,
    label: repairTestEditBucketLabels[bucket], noRecognizedTestChanges, signals, observations, occurrences, unattributedHistory };
}

/** Summarize v1 cues, not confirmed weakening. Reads persisted history only. */
export async function getRepairTestEditReport(client: Pick<ControlPlaneClient, 'listRunSteps'>,
  runIds: readonly string[]): Promise<RepairTestEditReport> {
  if (!runIds.length || runIds.some(id => typeof id !== 'string' || !id.trim())) {
    throw new TypeError('Select at least one nonempty run ID.');
  }
  const empty = () => ({ attempts: 0, signals: { possible_removal: 0, possible_loosening: 0, possible_bypass: 0 } });
  const report: RepairTestEditReport = {
    version: 1, runs: [], attempts: [], finished: 0, ongoing: 0, unreadRuns: 0, incomplete: false,
    buckets: { did_not_enter_edit: empty(), no_commit: empty(), complete: empty(), complete_excerpts_only: empty(),
      complete_mixed_support: empty(), partial: empty(), unavailable: empty() },
    signalRate: { numerator: 0, denominator: 0, noRecognizedTestChanges: 0 }
  };
  for (const runId of new Set(runIds)) {
    let steps: RunStep[];
    try {
      ({ steps } = await client.listRunSteps(runId));
      if (steps.some(step => step.runId !== runId)) throw new Error('Run step scope mismatch.');
    } catch {
      report.runs.push({ runId, status: 'unread' });
      report.unreadRuns++;
      report.incomplete = true;
      continue;
    }
    const activities = new Map<string, AttemptActivity>();
    const edits = new Map<string, RepairTestEditOccurrence[]>();
    const seen = new Set<string>();
    let unbound = false;
    let legacy = false;
    for (const step of [...steps].sort((a, b) => a.occurrence.index - b.occurrence.index || a.id.localeCompare(b.id))) {
      for (const activity of step.systemActivity ?? []) {
        if (activity.kind === 'repair_attempt') {
          const key = scope(activity.laneId, activity.attempt);
          const previous = activities.get(key);
          if (!previous || activity.timestamp >= previous.timestamp) activities.set(key, activity);
        } else if (activity.kind === 'ci_outcome' || activity.kind === 'ci_guidance' || activity.kind === 'ci_decision') {
          legacy = true;
        }
      }
      if (step.step !== 'repair' || seen.has(step.id)) continue;
      seen.add(step.id);
      const marker = (step.checkpointResult as { repair?: { laneId?: unknown; attempt?: unknown; position?: unknown } } | null)?.repair;
      if (!marker || marker.position !== 'edit' || typeof marker.laneId !== 'string' || !marker.laneId.length ||
          typeof marker.attempt !== 'number' || !Number.isSafeInteger(marker.attempt) || marker.attempt < 1) {
        unbound = true;
        continue;
      }
      const key = scope(marker.laneId, marker.attempt);
      const occurrences = edits.get(key) ?? [];
      occurrences.push(recoverOccurrence(step));
      edits.set(key, occurrences);
    }
    const orphaned = [...edits.keys()].some(key => !activities.has(key));
    report.runs.push({ runId, status: unbound || orphaned ? 'unattributed_history'
      : activities.size ? 'read' : legacy ? 'legacy_only' : 'no_recorded_repair' });
    if (unbound || orphaned) report.incomplete = true;
    for (const [key, activity] of activities) {
      const row = attemptReport(runId, activity, edits.get(key) ?? [], unbound);
      report.attempts.push(row);
      if (row.bucket === 'partial' || row.bucket === 'unavailable') report.incomplete = true;
      if (!row.finished || row.bucket === 'pending') { report.ongoing++; continue; }
      report.finished++;
      const counts = report.buckets[row.bucket];
      counts.attempts++;
      for (const signal of row.signals) counts.signals[signal]++;
      if (row.bucket === 'complete') {
        report.signalRate.denominator++;
        if (row.signals.length) report.signalRate.numerator++;
        if (row.noRecognizedTestChanges) report.signalRate.noRecognizedTestChanges++;
      }
    }
  }
  const { numerator, denominator } = report.signalRate;
  if (denominator) report.signalRate.rate = numerator / denominator;
  return report;
}
