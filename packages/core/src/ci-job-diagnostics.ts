import { z } from 'zod';
import { redactReviewedEvidence } from './reviewed-handoff.js';
import type { RequiredCheckEvidence } from './code-host.js';

export const CI_JOB_EXCERPT_BYTES = 2048;
export const CI_LANE_EXCERPT_BYTES = 8192;

const decimalId = z.string().regex(/^[1-9][0-9]{0,15}$/u).refine(value => Number.isSafeInteger(Number(value)));
export const ciJobDiagnosticReasonSchema = z.enum([
  'unsupported_source', 'no_verified_match', 'access_denied', 'download_unavailable',
  'empty_log', 'input_too_large', 'collection_timeout', 'collection_budget_exhausted', 'excerpt_budget_exhausted'
]);
export const ciJobDiagnosticSchema = z.discriminatedUnion('status', [
  z.object({
    status: z.literal('available'), checkId: z.string().min(1),
    jobId: decimalId, workflowRunId: decimalId, runAttempt: z.number().int().positive().safe(),
    source: z.enum(['failure_block', 'failed_step_tail', 'job_tail']),
    text: z.string().min(1).max(CI_JOB_EXCERPT_BYTES).refine(text =>
      text.trim().length > 0 && Buffer.byteLength(text, 'utf8') <= CI_JOB_EXCERPT_BYTES &&
      !/[^\P{C}\n\t]/u.test(text)), truncated: z.boolean()
  }).strict(),
  z.object({
    status: z.literal('unavailable'), checkId: z.string().min(1), reason: ciJobDiagnosticReasonSchema
  }).strict()
]);

export type CiJobDiagnostic = z.infer<typeof ciJobDiagnosticSchema>;
export type CiJobDiagnosticReason = z.infer<typeof ciJobDiagnosticReasonSchema>;

export function unavailableCiJob(checkId: string, reason: CiJobDiagnosticReason): CiJobDiagnostic {
  return { status: 'unavailable', checkId, reason };
}

/** Optional adapter evidence cannot invalidate the exact-head failure observation. */
export function validateCiJobDiagnostics(
  checks: readonly RequiredCheckEvidence[], records: unknown, missing: CiJobDiagnosticReason
): CiJobDiagnostic[] {
  const byId = new Map<string, CiJobDiagnostic | null>();
  const checkIds = new Set(checks.map(check => check.id));
  if (Array.isArray(records)) {
    for (const raw of records.slice(0, 20)) {
      if (!raw || typeof raw !== 'object' || !('checkId' in raw) ||
          typeof raw.checkId !== 'string' || !checkIds.has(raw.checkId)) continue;
      const parsed = ciJobDiagnosticSchema.safeParse(raw);
      const safe = parsed.success && parsed.data.status === 'available'
        ? ciJobDiagnosticSchema.safeParse({ ...parsed.data, text: redactReviewedEvidence(parsed.data.text) }) : parsed;
      byId.set(raw.checkId, !byId.has(raw.checkId) && safe.success ? safe.data : null);
    }
  }

  let remaining = CI_LANE_EXCERPT_BYTES;
  return checks.map(check => {
    if (check.kind === 'legacy_status') return unavailableCiJob(check.id, 'unsupported_source');
    const record = byId.get(check.id);
    if (!record) return unavailableCiJob(check.id, record === null ? 'download_unavailable' : missing);
    if (record.status === 'available') {
      const bytes = Buffer.byteLength(record.text, 'utf8');
      if (bytes > remaining) return unavailableCiJob(check.id, 'excerpt_budget_exhausted');
      remaining -= bytes;
    }
    return record;
  });
}
