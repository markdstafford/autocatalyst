import {
  convergenceCheckpointSchema, type JsonValue, type ReviewerResult, type ReviewNote, type RunStep, type SpecReviewerResult
} from '@autocatalyst/api-contract';

/** Store only the operator-facing fields, and only for approvals. */
export function satisfiedReviewNotes(result: ReviewerResult | SpecReviewerResult): { notes?: ReviewNote[] } {
  if (result.status !== 'satisfied' || !result.findings?.length) return {};
  return { notes: result.findings.map(({ title, body, severity }) => ({ title, body, severity })) };
}

export function projectBuildReviewNotes(step: RunStep): RunStep['reviewNotes'] {
  const fields = checkpointObject(step.checkpointResult);
  const value = step.step === 'implementation.build' ? fields
    : step.step === 'repair' && fields?.['kind'] === 'repair_edit' ? fields['convergence'] : undefined;
  const parsed = convergenceCheckpointSchema.safeParse(value);
  if (!parsed.success || parsed.data.step !== step.step) return undefined;
  const groups = parsed.data.rounds.flatMap(({ altitude, round, notes }) => notes ? [{ altitude, round, notes }] : []);
  return groups.length ? groups : undefined;
}

/** Generic checkpoint projections are shared with transition events. */
export function withoutConvergenceNotes(value: JsonValue | null): JsonValue | null {
  const fields = checkpointObject(value);
  if (!fields) return value;
  if (fields['kind'] === 'repair_edit' && fields['convergence'] !== undefined) {
    return { ...fields, convergence: withoutConvergenceNotes(fields['convergence']) };
  }
  const rounds = fields['rounds'];
  if (fields['kind'] !== 'convergence_review' || !Array.isArray(rounds)) return value;
  return { ...fields, rounds: rounds.map(round => {
    const record = checkpointObject(round);
    if (!record) return round;
    const { notes: _notes, ...rest } = record;
    return rest;
  }) };
}

function checkpointObject(value: JsonValue | null): Record<string, JsonValue> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, JsonValue> : undefined;
}
