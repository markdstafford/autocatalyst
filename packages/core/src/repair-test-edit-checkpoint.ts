import { z } from 'zod';
import {
  testEditEvidenceSchema, testEditRangeKey, type JsonValue, type RunStep, type TestEditEvidence
} from '@autocatalyst/api-contract';
import { repairHostCommitSchema, repairOccurrence, type RepairHostCommit } from './repair-lane.js';

const journalSchema = z.array(repairHostCommitSchema);
export const noCommittedRepairEdit = { version: 1, coverage: 'no_commit', reasons: [], ranges: [] } satisfies TestEditEvidence;

export function validatedTestEditEvidence(raw: unknown, hostCommits: readonly RepairHostCommit[]): TestEditEvidence | undefined {
  const parsed = testEditEvidenceSchema.safeParse(raw);
  if (!parsed.success) return undefined;
  const record = parsed.data;
  const expected = new Set(hostCommits.map(testEditRangeKey));
  if (record.coverage === 'no_commit') return expected.size === 0 ? record : undefined;
  if (record.coverage === 'unavailable' && record.ranges.length === 0) return record;
  return record.ranges.length === expected.size && record.ranges.every(range => expected.has(testEditRangeKey(range)))
    ? record : undefined;
}

export function withoutTestEditEvidence(checkpoint: JsonValue): JsonValue {
  if (!checkpoint || typeof checkpoint !== 'object' || Array.isArray(checkpoint) || !('testEditEvidence' in checkpoint)) return checkpoint;
  const { testEditEvidence: _private, ...publicFields } = checkpoint;
  return publicFields;
}

export function projectTestEditEvidence(step: RunStep): TestEditEvidence | undefined {
  const checkpoint = step.checkpointResult as { kind?: unknown; hostCommits?: unknown; testEditEvidence?: unknown } | null;
  if (step.step !== 'repair' || step.endedAt === null || repairOccurrence(step)?.position !== 'edit' ||
      checkpoint?.kind !== 'repair_edit' || checkpoint.testEditEvidence === undefined) return undefined;
  const journal = journalSchema.safeParse(checkpoint.hostCommits);
  return journal.success ? validatedTestEditEvidence(checkpoint.testEditEvidence, journal.data) : undefined;
}
