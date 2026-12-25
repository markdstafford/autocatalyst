import { verificationShaSchema, type JsonValue, type RunStep } from '@autocatalyst/api-contract';
import { z } from 'zod';
import { checkpointFields } from './early-draft.js';

export const settleWindowMs = 30 * 60 * 1000;

const settleSchema = z.object({
  pullRequestId: z.string().min(1), headSha: verificationShaSchema,
  firstObservedAt: z.string().datetime(), deadlineAt: z.string().datetime(), waiting: z.boolean()
}).strict();
type SettleRecord = z.infer<typeof settleSchema>;

export function ciSettleRecord(step: RunStep | null | undefined): SettleRecord | undefined {
  const parsed = settleSchema.safeParse(checkpointFields(step?.checkpointResult)['ciRepairSettle']);
  return parsed.success ? parsed.data : undefined;
}

export function publishedCiGeneration(step: RunStep): number {
  const generation = checkpointFields(step.checkpointResult)['publishedCiGeneration'];
  return typeof generation === 'number' && Number.isSafeInteger(generation) ? generation : 0;
}

export function withoutCiSettleMetadata(checkpoint: JsonValue): JsonValue {
  const fields = checkpointFields(checkpoint);
  if (!Object.hasOwn(fields, 'ciRepairSettle') && !Object.hasOwn(fields, 'publishedCiGeneration') && !Object.hasOwn(fields, 'ciRepairReruns')) return checkpoint;
  const { ciRepairSettle: _settle, publishedCiGeneration: _generation, ciRepairReruns: _reruns, ...rest } = fields;
  return rest;
}

export function stopCiWait(step: RunStep): SettleRecord | undefined {
  const prior = ciSettleRecord(step);
  return prior && { ...prior, waiting: false };
}

export function planCiSettle(input: {
  gate: RunStep; history: readonly RunStep[]; pullRequestId: string; headSha: string; pending: boolean; now: string;
}): SettleRecord {
  const { gate, history, pullRequestId, headSha, pending, now } = input;
  const anchor = [gate, ...history].flatMap(step => {
    if (step.runId !== gate.runId || (step.step !== 'pr.human_review' && step.step !== 'implementation.human_review')) return [];
    const record = ciSettleRecord(step);
    return record?.pullRequestId === pullRequestId && record.headSha === headSha ? [record] : [];
  }).sort((a, b) => Date.parse(a.firstObservedAt) - Date.parse(b.firstObservedAt))[0];
  const deadlineAt = anchor?.deadlineAt ?? new Date(Date.parse(now) + settleWindowMs).toISOString();
  return { pullRequestId, headSha, firstObservedAt: anchor?.firstObservedAt ?? now, deadlineAt,
    waiting: pending && Date.parse(now) < Date.parse(deadlineAt) };
}
