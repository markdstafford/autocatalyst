import { readRepairRecovery } from './repair-recovery-record.js';
import { ciRerunBypassSchema, ciRerunStateSchema, ciRerunSupersededSchema, ciRerunTimeoutReasonSchema,
  ciRerunTimeoutSchema, requiredCheckEvidenceSchema, verificationShaSchema, type JsonValue, type RunStep } from '@autocatalyst/api-contract';
import { z } from 'zod';
import { CI_LANE_EXCERPT_BYTES, ciJobDiagnosticSchema, unavailableCiJob, type CiJobDiagnostic } from './ci-job-diagnostics.js';
import { settleWindowMs } from './ci-repair-settle.js';
import type { CiRerunInspection, RequiredCheckEvidence } from './code-host.js';
import { checkpointFields } from './early-draft.js';

export const ciRerunExecutionSchema = z.object({ id: z.string().min(1).max(250), attempt: z.number().int().positive().safe(),
  references: z.array(z.object({ checkId: z.string().min(1).max(250), value: z.string().min(1).max(2048) }).strict()).max(2000).optional() }).strict();
export const ciRerunCorrespondenceSchema = z.object({
  original: requiredCheckEvidenceSchema,
  successor: z.enum(['success', 'failure', 'pending', 'not_reported', 'unrefreshed', 'other']),
  successorId: z.string().min(1).max(250).optional()
}).strict();
const reason = z.union([ciRerunBypassSchema, ciRerunTimeoutReasonSchema, ciRerunSupersededSchema]);
const recordSchema = z.object({
  pullRequestId: z.string().min(1), headSha: verificationShaSchema, originId: z.string().min(1),
  binding: z.string().min(1), generation: z.number().int().positive().safe(),
  timestamp: z.string().datetime(), settleDeadline: z.string().datetime(), deadline: z.string().datetime().optional(),
  state: z.union([ciRerunStateSchema, z.literal('prepared'), z.literal('settle_expired')]), reason: reason.optional(),
  firstFailures: z.array(requiredCheckEvidenceSchema).max(20),
  verifiedOriginals: z.array(requiredCheckEvidenceSchema).max(2000).optional(),
  diagnostics: z.array(ciJobDiagnosticSchema).max(20).optional(),
  execution: ciRerunExecutionSchema.optional(), successor: z.number().int().positive().safe().optional(),
  request: z.enum(['request_started','accepted','refused','stale','delivery_unknown']).optional(),
  refusal: z.enum(['access_denied','rate_limited','resource_unavailable','request_refused']).optional(),
  correspondence: z.array(ciRerunCorrespondenceSchema).max(20).optional(),
  fallback: z.array(ciRerunCorrespondenceSchema).max(20).optional()
}).strict();
export type CiRerunRecord = z.infer<typeof recordSchema>;

export function ciRerunRecords(checkpoint: JsonValue | undefined): CiRerunRecord[] {
  const raw = checkpointFields(checkpoint)['ciRepairReruns'];
  return Array.isArray(raw) ? raw.flatMap(item => {
    const parsed = recordSchema.safeParse(item);
    return parsed.success ? [parsed.data] : [];
  }) : [];
}
export function ciRerunKey(record: Pick<CiRerunRecord, 'pullRequestId' | 'headSha'>): string {
  return record.pullRequestId + ':' + record.headSha;
}

export function latestCiReruns(steps: readonly RunStep[]): Map<string, CiRerunRecord> {
  const records = new Map<string, CiRerunRecord>();
  for (const step of [...steps].sort((a, b) => a.occurrence.index - b.occurrence.index)) {
    const pause = readRepairRecovery(step);
    const pending = pause?.phase === 'ci_check_pending';
    if (!pending && step.step !== 'implementation.human_review' && step.step !== 'pr.human_review') continue;
    for (const record of ciRerunRecords(step.checkpointResult)) {
      const key = ciRerunKey(record);
      if (pending && (pause.pending?.key !== key || pause.pr?.id !== record.pullRequestId || pause.pr.headSha !== record.headSha ||
          pause.ci?.selection !== record.binding || record.originId !== step.id ||
          record.generation > (pause.pending?.generation ?? 0))) continue;
      if ((records.get(key)?.generation ?? -1) <= record.generation) records.set(key, record);
    }
  }
  return records;
}

export function saveCiRerun(checkpoint: JsonValue, record: CiRerunRecord): JsonValue {
  const serializable: JsonValue = JSON.parse(JSON.stringify(recordSchema.parse(record)));
  return { ...checkpointFields(checkpoint), ciRepairReruns: [
    ...ciRerunRecords(checkpoint).filter(prior => ciRerunKey(prior) !== ciRerunKey(record)) as JsonValue[], serializable
  ] };
}

export function isLiveRerun(record: CiRerunRecord): boolean {
  return record.state === 'prepared' || record.state === 'waiting_for_workflow' ||
    record.state === 'waiting_for_start' || record.state === 'running';
}

export function closeCiReruns(checkpoint: JsonValue, why: z.infer<typeof ciRerunSupersededSchema>): JsonValue {
  return ciRerunRecords(checkpoint).filter(isLiveRerun).reduce((value, record) =>
    saveCiRerun(value, { ...record, state: 'superseded', reason: why }), checkpoint);
}

export function ciRerunDeadline(now: string, settleDeadline: string): string {
  return new Date(Math.min(Date.parse(now), Date.parse(settleDeadline)) + settleWindowMs).toISOString();
}

export function resolveCiRerun(record: CiRerunRecord, inspection: CiRerunInspection,
  pending: boolean, hasFailures: boolean, now: string, currentFailures: readonly RequiredCheckEvidence[] = []): CiRerunRecord {
  const expired = Date.parse(now) >= Date.parse(record.deadline!);
  const expiredUnknown = (): CiRerunRecord => ({ ...record, state: 'timed_out', reason: 'verification_unavailable', fallback: [], correspondence: [] });
  const bound = record.execution;
  if (!bound || inspection.status !== 'verified' || bound.id !== inspection.execution.id ||
      bound.attempt !== inspection.baseline || inspection.execution.attempt < (record.successor ?? bound.attempt)) {
    return expired ? expiredUnknown() : record;
  }
  const advanced = inspection.execution.attempt > bound.attempt;
  const originalSet = record.verifiedOriginals ?? record.firstFailures;
  const ids = new Set(originalSet.map(check => check.id));
  const linked = inspection.checks.filter(item => ids.has(item.original.id));
  const currentIds = new Set(currentFailures.map(check => check.id));
  const paired = linked.filter(item => currentIds.has(item.successorId ?? item.original.id));
  const retained = expired && advanced ? linked.filter(item => item.successor === 'pending' ||
    item.successor === 'not_reported' && !inspection.completed).slice(0, 20) : [];
  const correspondence = [...new Set([...paired, ...retained, ...linked])].slice(0, 20);
  const next = { ...record, ...(advanced ? { successor: inspection.execution.attempt } : {}), correspondence, fallback: [] };
  const verifiedPass = advanced && !pending && !hasFailures && originalSet.length > 0 &&
    originalSet.every(check => inspection.checks.some(item => item.original.id === check.id && item.successor === 'success'));
  if (verifiedPass) return { ...next, state: 'passed', reason: undefined };
  if (!advanced && record.refusal) return { ...next, state: 'bypassed', reason: record.refusal };
  const refreshed = originalSet.every(check => inspection.checks.some(item => item.original.id === check.id &&
    ['success', 'failure', 'other'].includes(item.successor) && item.successorId));
  if (advanced && !pending && (refreshed || inspection.completed) &&
      !inspection.checks.some(item => item.successor === 'unrefreshed')) {
    if (!hasFailures) return { ...next, state: 'not_cleared', reason: undefined };
    if (inspection.checks.some(item => item.successor === 'failure')) return { ...next, state: 'failed_again', reason: undefined };
    return { ...next, state: 'not_cleared', reason: undefined };
  }
  if (expired) {
    if (advanced && inspection.completed && !hasFailures && retained.length === 0) {
      return { ...next, state: 'not_cleared', reason: undefined };
    }
    return { ...next, state: 'timed_out', reason: advanced ? 'not_finished' : 'not_started', fallback: retained };
  }
  return { ...next, state: advanced ? 'running' : 'waiting_for_start', reason: undefined };
}

export function ciRerunActivity(record: CiRerunRecord) {
  if (record.state === 'prepared' || record.state === 'settle_expired') return;
  return {
    kind: 'repair_ci_rerun', key: 'ci-rerun:' + ciRerunKey(record), headSha: record.headSha, timestamp: record.timestamp,
    state: record.state, ...(record.reason ? { reason: record.reason } : {}),
    ...(record.state === 'waiting_for_workflow' ? { deadlineAt: record.settleDeadline }
      : record.deadline ? { deadlineAt: record.deadline } : {}),
    ...(record.request === 'accepted' ? { source: 'service_confirmed' } : record.successor ? { source: 'host_observed' } : {}),
    firstFailures: record.firstFailures.map(check => {
      const diagnostic = record.diagnostics?.find(item => item.checkId === check.id) ?? unavailableCiJob(check.id, 'no_verified_match');
      return { ...check, output: diagnostic.status === 'available'
        ? { status: 'available', text: diagnostic.text, truncated: diagnostic.truncated }
        : { status: 'unavailable', reason: diagnostic.reason } };
    })
  };
}


export function ciRerunBinding(bound: import('./repair-lane.js').RepairAdmission['evidence']['pr'], selection: JsonValue): string {
  return bound ? JSON.stringify([bound.repository.toLowerCase(), bound.branch, bound.base, bound.draft === true, selection]) : '';
}

export function ciRerunRepairCause(
  current: readonly RequiredCheckEvidence[], diagnostics: readonly CiJobDiagnostic[] | undefined, record: CiRerunRecord | undefined
): Extract<import('./repair-lane.js').RepairEvidence['cause'], { kind: 'ci_failure' }> {
  const checks = [...current].slice(0, 20);
  if (!record || record.state === 'prepared' || record.state === 'settle_expired') return { kind: 'ci_failure', checks, ...(diagnostics ? { diagnostics: [...diagnostics] } : {}) };
  const retained = (record.fallback ?? []).filter(item => !checks.some(check =>
    check.id === item.original.id || check.id === item.successorId)).slice(0, 20 - checks.length);
  checks.push(...retained.map(item => item.original));
  const evidence = new Map([...record.correspondence ?? [], ...record.fallback ?? []].map(item => [item.original.id, item]));
  const originalChecks = new Map([...(record.verifiedOriginals ?? []), ...record.firstFailures].map(check => [check.id, check]));
  const candidates = [...originalChecks.values()].map(original => evidence.get(original.id) ?? { original, successor: 'other' as const });
  const matched = candidates.filter(item => checks.some(check => check.id === item.successorId || check.id === item.original.id));
  const extra = candidates.filter(item => !matched.includes(item)).slice(0, 20 - checks.length);
  const originals = [...matched, ...extra];
  const latest = [...(diagnostics ?? [])].filter(log => current.some(check => check.id === log.checkId));
  const currentLogIds = new Set(latest.filter(log => log.status === 'available').map(log => log.checkId));
  // Keep the original check and its outcome for timeout proof, but budget a same-ID excerpt only once.
  const firstLogs = originals.flatMap(({ original }) => currentLogIds.has(original.id) ? [] : [
    record.diagnostics?.find(log => log.checkId === original.id) ?? unavailableCiJob(original.id, 'no_verified_match')
  ]);
  const size = (log: CiJobDiagnostic) => log.status === 'available' ? Buffer.byteLength(log.text, 'utf8') : 0;
  const oldSize = firstLogs.reduce((total, log) => total + size(log), 0);
  const newSize = latest.reduce((total, log) => total + size(log), 0);
  const oldBudget = Math.min(oldSize, Math.max(CI_LANE_EXCERPT_BYTES / 2, CI_LANE_EXCERPT_BYTES - newSize));
  function limit(logs: readonly CiJobDiagnostic[], budget: number) {
    return logs.map(log => {
      if (log.status !== 'available') return log;
      let text = '';
      let used = 0;
      for (const char of log.text) {
        const length = Buffer.byteLength(char, 'utf8');
        if (used + length > budget) break;
        used += length;
        text += char;
      }
      budget -= used;
      return text.trim() ? { ...log, text, truncated: log.truncated || text !== log.text }
        : unavailableCiJob(log.checkId, 'excerpt_budget_exhausted');
    });
  }
  const originalLogs = limit(firstLogs, oldBudget);
  const originalLogsById = new Map(originalLogs.map(log => [log.checkId, log]));
  const timeout = record.state === 'timed_out' ? ciRerunTimeoutSchema.safeParse({ deadlineAt: record.deadline, reason: record.reason }) : undefined;
  return { kind: 'ci_failure', checks,
    diagnostics: limit(latest, CI_LANE_EXCERPT_BYTES - originalLogs.reduce((total, log) => total + size(log), 0)),
    rerun: { outcome: record.state, originals: originals.map(item => {
      const diagnostic = originalLogsById.get(item.original.id);
      return diagnostic ? { ...item, diagnostic } : item;
    }),
      omittedOriginals: candidates.length - originals.length,
      ...(record.execution ? { execution: { id: record.execution.id, attempt: record.execution.attempt,
        ...(record.execution.references ? { references: record.execution.references.filter(ref =>
          originals.some(item => item.original.id === ref.checkId)) } : {}) } } : {}), ...(record.successor ? { successor: record.successor } : {}),
      ...(timeout?.success ? { timeout: timeout.data } : {}), selection: record.binding }
  };
}
