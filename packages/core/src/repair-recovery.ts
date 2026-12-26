import { convergenceCheckpointSchema, type JsonValue, type RepairRecovery, type RunStep, type VerificationActivity } from '@autocatalyst/api-contract';
import { checkpointFields } from './early-draft.js';
import { ciRerunKey, ciRerunRecords, isLiveRerun } from './ci-repair-rerun.js';
import { sanitizeVerificationOutput } from './build-pause-verification.js';
import { readRepairRecovery, type RepairRecoveryRecord } from './repair-recovery-record.js';
import { repairHandoff, verificationCheckpoint } from './run-verification.js';

export { readRepairRecovery, readRepairRecheck, recoveryBasisSchema, type RecoveryBasis, type RepairRecoveryRecord } from './repair-recovery-record.js';

export function sameVerificationBinding(a: Pick<RepairRecoveryRecord, 'targetSha' | 'declarationDigest' | 'repository' | 'branch' | 'base' | 'placement'> | VerificationActivity, b: VerificationActivity) {
  return a.targetSha === b.targetSha && a.declarationDigest === b.declarationDigest &&
    a.branch === b.branch && a.repository === b.repository && a.base === b.base && a.placement === b.placement;
}

export function hostFailureBasis(step: RunStep | undefined) {
  const handoff = step && repairHandoff(step);
  return handoff?.trigger === 'verification_failed'
    ? { kind: 'host' as const, stepId: handoff.occurrenceId, candidateSha: handoff.candidateSha } : undefined;
}

export function guidanceBlocker(pause: RepairRecoveryRecord) {
  if (pause.lane && pause.lane.ordinal >= pause.lane.cap) return 'repair_attempts_exhausted';
  if (pause.reason === 'review_blocked') return pause.lane ? undefined : 'review_changes_required';
  if (!pause.basis || (!pause.lane && (pause.basis.kind !== 'host' ||
      pause.pr && pause.returnStep !== 'pr.finalize')) ||
      pause.basis.kind === 'ci' && (!pause.ci || !pause.ciFailure || pause.basis.targetSha !== pause.targetSha)) return 'repair_not_eligible';
  return undefined;
}

export function publicRepairRecoveryCheckpoint(checkpoint: JsonValue): JsonValue {
  const fields = checkpointFields(checkpoint);
  if (fields['repairRecovery'] !== undefined) return null;
  if (fields['repairRecheck'] === undefined && fields['attemptFailureBasis'] === undefined) return checkpoint;
  const { repairRecheck: _recheck, attemptFailureBasis: _basis, ...visible } = fields;
  return visible;
}

export function projectRepairRecovery(step: RunStep, history: readonly RunStep[]): RepairRecovery | undefined {
  const pause = readRepairRecovery(step);
  if (!pause) return undefined;
  const byId = (id?: string) => history.find(row => row.id === id && row.runId === step.runId);
  const host = (stepId: string, candidateSha: string): NonNullable<RepairRecovery['evidence']> => {
    const row = byId(stepId);
    const activity = verificationCheckpoint(row)?.activity;
    const failure = row && repairHandoff(row);
    const command = activity?.phases?.find(item => item.termination === 'timeout') ??
      (failure?.trigger === 'verification_failed' ? failure.failedPhase : undefined);
    if (!command) return { stepId, kind: 'host', candidateSha };
    const { logKey, tail, command: text, ...publicCommand } = command;
    return { stepId, kind: 'host', candidateSha, command: { ...publicCommand,
      ...(text ? { command: sanitizeVerificationOutput(text).slice(0, 4096) } : {}),
      ...(tail ? { tail: sanitizeVerificationOutput(tail).slice(-8192) } : {})
    }, logAvailable: !!logKey };
  };
  const edit = byId(pause.editStepId);
  const snapshot = convergenceCheckpointSchema.safeParse(checkpointFields(edit?.checkpointResult)['convergence']).data;
  const explanation = snapshot?.lastPositions.implementer ?? snapshot?.rounds.at(-1)?.dispositions.map(item =>
    item.disposition === 'fixed' ? item.summary : item.reason).join(' ');
  const journal = pause.pending && ciRerunRecords(step.checkpointResult).find(record => ciRerunKey(record) === pause.pending?.key);
  const deadline = journal?.deadline ?? pause.pending?.deadlineAt;
  const guidanceBlocked = guidanceBlocker(pause);
  const ciEvidence = pause.ci && { kind: 'ci' as const, stepId: pause.ci.stepId, candidateSha: pause.ci.candidateSha,
    ...(pause.checks ? { checks: pause.checks } : {}) };
  const basis = pause.basis?.kind === 'host' ? host(pause.basis.stepId, pause.basis.candidateSha)
    : pause.basis ? ciEvidence : undefined;
  const evidence = pause.reason === 'review_blocked' ? {
    kind: 'review' as const, stepId: pause.originStepId, candidateSha: pause.candidateSha, findings: pause.findings ?? []
  } : pause.reason === 'repair_no_change' ? basis
    : pause.reason === 'ci_recheck_unresolved' ? undefined : pause.reason === 'verification_failed' && ciEvidence ? ciEvidence : host(pause.originStepId, pause.candidateSha);
  return {
    phase: pause.phase, reason: pause.reason, pauseStepId: step.id, candidateSha: pause.candidateSha, targetSha: pause.targetSha,
    actions: step.endedAt !== null ? [] : pause.phase === 'ci_check_pending' ? ['cancel'] :
      ['verify_current_branch', ...(guidanceBlocked ? [] : ['guidance' as const]), 'cancel'],
    ...(guidanceBlocked && pause.phase === 'decision' ? { guidanceBlocked } : {}),
    ...(evidence ? { evidence } : {}),
    ...(basis && (basis.stepId !== evidence?.stepId || basis.kind !== evidence?.kind) ? { guidanceBasis: basis } : {}),
    ...(edit ? { repairStepId: edit.id } : {}),
    ...(pause.lane ? { attempt: pause.lane.ordinal } : {}),
    ...(explanation ? { explanation: sanitizeVerificationOutput(explanation).slice(0, 4096) } : {}),
    ...(pause.pr ? { headSha: pause.pr.headSha } : {}),
    ...(deadline ? { deadlineAt: deadline } : {}),
    ...(journal && journal.state !== 'prepared' && journal.state !== 'settle_expired' ? { rerunState: journal.state } : {}),
    ...(pause.notice ? { notice: pause.notice } : {}),
    ...(pause.ci ? { rerunSpent: journal ? !isLiveRerun(journal) || !!(journal.request || journal.successor) : pause.pending?.rerunSpent ?? pause.rerunSpent ?? false } : {})
  };
}
