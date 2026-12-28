import { readRepairRecovery } from './repair-recovery-record.js';
import { ciRerunActivity, isLiveRerun, latestCiReruns } from './ci-repair-rerun.js';
import { ciSettleRecord } from './ci-repair-settle.js';
import { draftReview } from './early-draft.js';
import { runSystemActivitySchema, type PrCiCoverage, type Run, type RunStep, type RunSystemActivity } from '@autocatalyst/api-contract';
import type { PullRequestRepository } from './domain-repositories.js';
import type { RepairActivityReader, RepairRepository } from './pr-ci-repair.js';
import { safePublicationText } from './pr-publication.js';

const obj = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};

function integrationEntry(step: RunStep): RunSystemActivity | undefined {
  if (step.step !== 'pr.finalize' && step.step !== 'pr.open') return undefined;
  const value = obj(step.checkpointResult);
  const stop = value['kind'] === 'publication_stop';
  const integrated = obj(value['integration']);
  const attestation = obj(value['attestation']);
  if (!stop && (step.step !== 'pr.finalize' || value['kind'] !== 'pull_request_finalize' || attestation['targetSha'] === undefined)) return undefined;
  const code = stop ? value['code'] : 'pr_target_integrated';
  const details = stop ? value : { ...attestation, ...integrated };
  const parsed = runSystemActivitySchema.safeParse({
    key: `${step.id}:${code}`, timestamp: stop ? value['timestamp'] : value['completedAt'],
    kind: 'integration', code, ...Object.fromEntries([
      'base', 'repository', 'branch', 'sourceSha', 'targetSha', 'observedTargetSha', 'reviewedSha', 'publishSha',
      'paths', 'cleanup', 'refreshCount', 'sourcePushed', 'safeReason'
    ].filter(key => details[key] !== undefined).map(key => [key, details[key]]))
  });
  return parsed.success ? parsed.data : undefined;
}

export function createPrActivityReader(input: {
  readonly repairs: RepairRepository;
  readonly laneActivity?: (run: Run, steps: readonly RunStep[]) => Promise<readonly { stepId: string; entry: unknown }[]>;
  readonly pullRequests: PullRequestRepository;
  readonly coverage: (tenant: string) => Promise<PrCiCoverage>;
}): RepairActivityReader {
  return async (run: Run, steps: readonly RunStep[]) => {
    const entries = new Map<string, RunSystemActivity[]>();
    const add = (stepId: string, activity: unknown) => {
      const parsed = runSystemActivitySchema.safeParse(activity);
      if (!parsed.success) return;
      const existing = entries.get(stepId) ?? [];
      existing.push(parsed.data);
      entries.set(stepId, existing);
    };
    const indexed = new Map(steps.map(step => [step.id, step]));
    const [pr, durable] = await Promise.all([input.pullRequests.findByRun(run.id), input.repairs.listByRun(run.id, run.tenant)]);
    // Use the done occurrence as the single merge event. The PR review checkpoint also
    // carries the outcome for compatibility, but is never a second Activity entry.
    const done = steps.find(step => step.step === 'done' && obj(step.checkpointResult)['kind'] === 'pull_request_merged');
    const merge = obj(done?.checkpointResult);
    if (done) add(done.id, {
      kind: 'pull_request_merged', key: `${done.id}:pr-merge`, number: merge['number'], url: merge['url'],
      timestamp: merge['mergedAt'], sourceStep: merge['sourceStep'], source: merge['source'],
      ...(merge['previousPullRequest'] ? { previousPullRequest: merge['previousPullRequest'] } : {})
    });
    const close = pr?.tenant === run.tenant && pr.state === 'closed'
      ? { number: pr.number, url: pr.url, timestamp: pr.updatedAt } : obj(merge['closedPullRequest']);
    const closeTime = close['timestamp'];
    if (typeof closeTime === 'string') {
      const anchor = [...steps].sort((a, b) => b.occurrence.index - a.occurrence.index)
        .find(step => step.startedAt <= closeTime) ?? steps.at(-1);
      if (anchor) add(anchor.id, { ...close, kind: 'pull_request_closed', key: `${run.id}:pr-close` });
    }
    const rows = pr?.tenant === run.tenant ? durable : [];
    const prUrl = pr?.tenant === run.tenant && /^https:\/\/github\.com\/[a-z0-9_.-]+\/[a-z0-9_.-]+\/pull\/[1-9]\d*$/iu.test(pr.url) ? pr.url : undefined;
    for (const row of rows) {
      const code = row.ordinal === null ? row.stopCode : 'repair_queued';
      const fields = {
        headSha: row.headSha, checks: row.failures, limit: row.limitAtDecision,
        ...(row.ordinal !== null ? { ordinal: row.ordinal } : {}),
        ...(code === 'repair_budget_exhausted' ? { admittedCount: row.admittedCount } : {}),
        ...(prUrl !== undefined ? { prUrl } : {})
      };
      add(row.gateStepId, {
        key: `${row.gateStepId}:${row.pullRequestId}:${row.headSha}:${code}`, timestamp: row.createdAt,
        kind: 'ci_decision', code, ...fields
      });
      if (row.outcomeStepId !== null) {
        const outcome = row.state === 'pushed' ? 'repair_pushed' : row.stopCode;
        if (done && outcome === 'repair_pr_merged') continue;
        const checkpoint = obj(indexed.get(row.outcomeStepId)?.checkpointResult);
        const findings = Array.isArray(checkpoint['findings']) ? checkpoint['findings'].slice(0, 20).flatMap(raw => {
          const finding = obj(raw);
          const severity = finding['severity'];
          const summary = typeof finding['summary'] === 'string' ? safePublicationText(finding['summary']) : null;
          return summary !== null && (severity === 'blocker' || severity === 'warning' || severity === 'info') ? [{ severity, summary }] : [];
        }) : undefined;
        add(row.outcomeStepId, {
          key: `${row.outcomeStepId}:${outcome}`, timestamp: row.updatedAt, kind: 'ci_outcome', code: outcome, ...fields,
          workspaceHold: row.workspaceHold, base: row.baseRef,
          ...(row.state === 'pushed' ? { publishHeadSha: row.publishHeadSha } : {}),
          ...(findings?.length ? { findings } : {}),
          ...Object.fromEntries(['paths', 'sourceSha', 'targetSha', 'cleanup', 'requiredPending'].filter(key => checkpoint[key] !== undefined).map(key => [key, checkpoint[key]]))
        });
      }
      const start = row.repairStepId === null ? undefined : indexed.get(row.repairStepId)?.occurrence.index;
      const end = indexed.get(row.outcomeStepId ?? row.currentStepId ?? '')?.occurrence.index;
      if (start !== undefined && end !== undefined) {
        for (const step of steps) {
          if (step.step !== 'implementation.awaiting_input' || step.occurrence.index <= start || step.occurrence.index > end ||
              obj(obj(step.checkpointResult)['pause'])['kind'] !== 'convergence_escalation') continue;
          add(step.id, {
            key: `${step.id}:repair_needs_guidance`, timestamp: step.startedAt, kind: 'ci_guidance',
            code: 'repair_needs_guidance', ...fields
          });
        }
      }
    }
    for (const { stepId, entry } of await input.laneActivity?.(run, steps) ?? []) add(stepId, entry);
    const gateStep = pr?.publicationStage === 'draft' ? 'implementation.human_review' : 'pr.human_review';
    const openGate = pr?.tenant === run.tenant && pr.state === 'open' && !run.terminal && run.currentStep === gateStep;
    const currentGate = openGate ? steps.filter(step => step.step === gateStep && step.endedAt === null)
      .sort((a, b) => b.occurrence.index - a.occurrence.index)[0] : undefined;
    const liveHead = currentGate && pr
      ? pr.publicationStage === 'draft' ? pr.draft?.headSha
        : await input.pullRequests.readPublishedHead?.({ tenant: run.tenant, runId: run.id, pullRequestId: pr.id })
      : undefined;
    const recoveryWait = steps.find(step => step.endedAt === null && readRepairRecovery(step)?.phase === 'ci_check_pending');
    if (pr?.tenant === run.tenant) for (const record of latestCiReruns(steps).values()) {
      if (record.pullRequestId !== pr.id || record.state === 'prepared' || !indexed.has(record.originId)) continue;
      const decided = [...entries.values()].some(items => items.some(entry =>
        entry.kind === 'repair_trigger' && entry.cause === 'ci_failure' && entry.headSha === record.headSha ||
        entry.kind === 'ci_decision' && entry.headSha === record.headSha));
      const active = record.headSha === liveHead && (recoveryWait?.id === record.originId ||
        currentGate?.id === record.originId && !decided &&
        obj(obj(currentGate.checkpointResult)['prRepairHealth'])['status'] !== 'external_head');
      const visible = isLiveRerun(record) && !active
        ? { ...record, state: 'superseded' as const,
          reason: run.terminal || pr.state !== 'open' ? 'run_ended' as const
            : decided ? 'repair_unavailable' as const : 'binding_changed' as const }
        : record;
      add(record.originId, ciRerunActivity(visible));
    }
    const settle = ciSettleRecord(currentGate);
    if (currentGate && pr && settle?.waiting && settle.pullRequestId === pr.id) {
      // A decision can commit after listRunSteps read the occurrence but before
      // the Activity reader loads the decisions.
      const decided = (entries.get(currentGate.id) ?? []).some(entry =>
        (entry.kind === 'repair_trigger' || entry.kind === 'ci_decision') && entry.headSha === settle.headSha);
      const draft = draftReview(currentGate);
      const draftCurrent = draft?.ci?.state === 'failed' && draft.ci.checkedSha === draft.candidateSha &&
        draft.ci.repair === 'not_requested' && pr.draft?.headSha === draft.candidateSha;
      const currentHead = pr.publicationStage === 'draft' ? (draftCurrent ? draft.candidateSha : undefined)
        : liveHead;
      const rerunning = (entries.get(currentGate.id) ?? []).some(entry => entry.kind === 'repair_ci_rerun' &&
        ['waiting_for_start', 'waiting_for_workflow', 'running'].includes(entry.state) && entry.headSha === settle.headSha);
      if (!decided && !rerunning && settle.headSha === currentHead) add(currentGate.id, {
        kind: 'repair_ci_settling', key: currentGate.id + ':ci-settling', headSha: settle.headSha,
        timestamp: settle.firstObservedAt, deadlineAt: settle.deadlineAt
      });
    }
    const coverage = openGate ? await input.coverage(run.tenant) : undefined;
    return steps.map(step => {
      const integration = integrationEntry(step);
      const health = obj(obj(step.checkpointResult)['prRepairHealth']);
      const healthEntry = runSystemActivitySchema.safeParse({
        ...health, kind: 'repair_observation_health', key: step.id + ':observation-health'
      });
      const activity = [...(entries.get(step.id) ?? []), ...(healthEntry.success && (step.step !== 'implementation.human_review' || step.id === currentGate?.id) ? [healthEntry.data] : []), ...(integration === undefined ? [] : [integration])];
      return {
        ...step, ...(activity.length > 0 ? { systemActivity: activity } : {}),
        ...(coverage !== undefined && step.step === gateStep && step.endedAt === null ? { prCiCoverage: coverage } : {})
      };
    });
  };
}
