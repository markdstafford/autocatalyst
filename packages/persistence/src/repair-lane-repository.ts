import { isDeepStrictEqual } from 'node:util';
import { randomUUID } from 'node:crypto';
import { and, eq, isNull } from 'drizzle-orm';
import { z } from 'zod';
import { ciRerunTimeoutSchema, ciSettleTimeoutSchema, draftPullRequestBindingSchema, draftReviewSchema, earlyDraftPullRequestPolicySchema, convergenceCheckpointSchema, feedbackThreadSchema, repairCheckNamesSchema, type JsonValue, type Run, type RunStep } from '@autocatalyst/api-contract';
import { ciRerunBinding, ciRerunRecords, buildEntryRunStep, fullGitSha, getRunStepDefinition, initialPullRequestBase, publicationAttestationSchema, publicationPushReceiptSchema,
  readRepairRecovery, repairEvidenceSchema, repairFailureSchema, repairSessionFailureEvidenceSchema, repairHandoff,
  repairIntegrationStep, repairOccurrence, repairReturnSchema, verificationCheckpoint,
  type CiRepairAvailability, type RepairAdmission, type RepairAttempt, type RepairAttemptState, type RepairLaneStore, type RepairPosition } from '@autocatalyst/core';
import { buildRunStepInsideTransaction, DrizzleRunRepository, insertFeedback, rowToPullRequestEntity } from './domain-repositories.js';
import { feedback, pullRequests, runs, runSteps, runWorkspaceMetadata } from './schema.js';
import { asInternalSqliteDatabase, type SqliteDatabase } from './sqlite.js';

type Database = ReturnType<typeof asInternalSqliteDatabase>;
type Tx = Parameters<Parameters<Database['drizzle']['transaction']>[0]>[0];
const active = "('queued','claimed','awaiting_human','publishing')";
const query = `SELECT a.*, l.origin_step_id, l.evidence_json, l.return_step, l.attempt_cap, l.last_failure_json, l.created_at AS lane_created_at
  FROM repair_attempts a JOIN repair_lanes l ON l.id = a.lane_id`;
const publicationSchema = z.object({
  intent: z.object({ expectedHeadSha: fullGitSha, attestation: publicationAttestationSchema }).strict(),
  receipt: publicationPushReceiptSchema.optional()
}).strict();
type Row = {
  lane_id: string; run_id: string; origin_step_id: string; evidence_json: string; return_step: string;
  attempt_cap: number; ordinal: number; current_step_id: string; state: RepairAttemptState;
  lane_created_at: string;
  owner_epoch: string | null; workspace_hold: number; operator_resume: number; candidate_sha: string | null; last_failure_json: string | null;
};
function decode(row: Row): RepairAttempt {
  return {
    laneId: row.lane_id, runId: row.run_id, originStepId: row.origin_step_id,
    evidence: repairEvidenceSchema.parse(JSON.parse(row.evidence_json)), returnStep: repairReturnSchema.parse(row.return_step),
    cap: row.attempt_cap, ordinal: row.ordinal, createdAt: row.lane_created_at, stepId: row.current_step_id, state: row.state,
    ownerEpoch: row.owner_epoch, held: row.workspace_hold === 1, operatorResume: row.operator_resume === 1, candidateSha: row.candidate_sha,
    lastFailure: row.last_failure_json === null ? null : repairFailureSchema.parse(JSON.parse(row.last_failure_json))
  };
}
function open(tx: Pick<Tx, 'select'>, runId: string, stepId: string) {
  const run = tx.select().from(runs).where(eq(runs.id, runId)).get();
  const step = tx.select().from(runSteps).where(and(eq(runSteps.runId, runId), eq(runSteps.id, stepId), isNull(runSteps.endedAt))).get();
  return run && !run.terminal && step?.step === run.currentStep ? { run, step } : null;
}
function advance(tx: Tx, source: typeof runSteps.$inferSelect, nextId: string, now: string,
  checkpoint?: JsonValue, initial?: JsonValue, reason?: string) {
  const next = getRunStepDefinition(nextId);
  if (!next) throw new Error('Unknown repair continuation.');
  tx.update(runSteps).set({ endedAt: now, durationMs: Math.max(0, Date.parse(now) - Date.parse(source.startedAt)),
    ...(checkpoint !== undefined ? { checkpointResultJson: JSON.stringify(checkpoint) } : {})
  }).where(eq(runSteps.id, source.id)).run();
  tx.update(runs).set({ currentStep: nextId, terminal: next.waitingOn === 'none', updatedAt: now,
    failureReason: nextId === 'failed' ? reason ?? 'repair_blocked' : null
  }).where(eq(runs.id, source.runId)).run();
  return buildRunStepInsideTransaction(tx, source.runId, buildEntryRunStep(next, now), initial);
}
function marker(laneId: string, ordinal: number, position: RepairPosition, initial?: JsonValue): JsonValue {
  return { ...(initial && typeof initial === 'object' && !Array.isArray(initial) ? initial : {}),
    repair: { laneId, attempt: ordinal, position } };
}

export class DrizzleRepairLaneRepository implements RepairLaneStore {
  readonly #sql;
  readonly #db;
  readonly #runs;
  constructor(database: SqliteDatabase) {
    const db = asInternalSqliteDatabase(database);
    this.#db = db.drizzle;
    this.#sql = db.client;
    this.#runs = new DrizzleRunRepository(database);
  }
  #read(runId: string) {
    const row = this.#sql.prepare(`${query} WHERE a.run_id=? AND a.state IN ${active}`).get(runId) as Row | undefined;
    return row ? decode(row) : null;
  }
  #held(runId: string) {
    return !!this.#sql.prepare('SELECT 1 FROM repair_attempts WHERE run_id=? AND workspace_hold=1 LIMIT 1').get(runId);
  }
  #publication(attempt: RepairAttempt) {
    const row = this.#sql.prepare('SELECT publication_json AS json FROM repair_attempts WHERE lane_id=? AND ordinal=?')
      .get(attempt.laneId, attempt.ordinal) as { json: string | null } | undefined;
    return row?.json ? publicationSchema.parse(JSON.parse(row.json)) : undefined;
  }
  #base(runId: string) {
    const row = this.#sql.prepare(`SELECT json_extract(checkpoint_result_json,'$.attestation.base') AS base FROM run_steps
      WHERE run_id=? AND step='pr.finalize' AND ended_at IS NOT NULL AND json_valid(checkpoint_result_json)
      AND json_extract(checkpoint_result_json,'$.directive')='advance'
      ORDER BY json_extract(occurrence_json,'$.index') DESC LIMIT 1`).get(runId) as { base: string | null } | undefined;
    return row?.base ?? initialPullRequestBase;
  }
  #legacyBusy(prId: string) {
    return !!this.#sql.prepare(`SELECT 1 FROM pr_ci_repair_heads WHERE pull_request_id=? AND
      (workspace_hold=1 OR state IN ('queued','running','awaiting_human','publishing')) LIMIT 1`).get(prId);
  }
  #ciDecision(prId: string, head: string, limit: number) {
    const decided = !!this.#sql.prepare(`SELECT 1 FROM repair_pr_observations
      WHERE pull_request_id=? AND head_sha=? AND cause='ci_failure' AND target_key=''
      UNION ALL SELECT 1 FROM pr_ci_repair_heads WHERE pull_request_id=? AND head_sha=? LIMIT 1`).get(prId, head, prId, head);
    const { used, latest } = this.#sql.prepare(`SELECT count(*) AS used, coalesce(max(ordinal),0) AS latest FROM (
      SELECT ordinal FROM pr_ci_repair_heads WHERE pull_request_id=? AND ordinal IS NOT NULL UNION ALL
      SELECT ci_lifetime_ordinal FROM repair_pr_observations WHERE pull_request_id=? AND ci_lifetime_ordinal IS NOT NULL
    )`).get(prId, prId) as { used: number; latest: number };
    const code = decided ? 'repair_deduplicated' : limit === 0 ? 'repair_disabled'
      : used >= limit ? 'repair_budget_exhausted' : 'eligible';
    return { code, used, ordinal: latest + 1 } as const;
  }
  async ciAvailability({ run, origin, pr, limit }: Parameters<RepairLaneStore['ciAvailability']>[0]): Promise<CiRepairAvailability> {
    const current = open(this.#db, run.id, origin.id);
    if (current?.run.tenant !== run.tenant || this.#read(run.id) || this.#held(run.id) || this.#legacyBusy(pr.id)) return 'unavailable';
    const bound = this.#db.select().from(pullRequests).where(eq(pullRequests.runId, run.id)).get();
    if (!this.#matchesPr(this.#db, run, bound, pr) || !Number.isSafeInteger(limit) || limit < 0) return 'unavailable';
    return this.#ciDecision(pr.id, pr.headSha, limit).code;
  }
  #matchesPr(db: Pick<Tx, 'select'>, run: Pick<Run, 'id' | 'tenant'>, pr: typeof pullRequests.$inferSelect | undefined,
    bound: NonNullable<RepairAdmission['evidence']['pr']>, observed?: RepairAdmission['observedPr'],
    allowTerminalMerge = false) {
    const draft = pr?.publicationStage === 'draft' && pr.draftJson ? draftPullRequestBindingSchema.parse(JSON.parse(pr.draftJson)) : null;
    return pr && pr.id === bound.id && pr.state === (allowTerminalMerge ? observed?.state : 'open') && pr.tenant === run.tenant &&
      bound.base === (draft?.base ?? this.#base(run.id)) && (draft?.headSha ?? pr.autocatalystHeadSha) === bound.headSha &&
      Boolean(draft) === Boolean(bound.draft) && (!draft || draft.repository === bound.repository) && pr.branch === bound.branch &&
      pr.url.toLowerCase() === `https://github.com/${bound.repository}/pull/${pr.number}`.toLowerCase() &&
      (allowTerminalMerge ? isDeepStrictEqual(rowToPullRequestEntity(pr), observed) :
        !observed || (observed.id === pr.id && observed.provider === pr.provider && observed.number === pr.number && observed.url === pr.url)) &&
      db.select().from(runWorkspaceMetadata).where(eq(runWorkspaceMetadata.runId, run.id)).get()?.workspaceHandle === pr.branch;
  }
  async activity(run: Run, steps: readonly RunStep[]) {
    const entries: { stepId: string; entry: unknown }[] = [];
    const boundRun = this.#sql.prepare('SELECT tenant FROM runs WHERE id=?').get(run.id) as { tenant: string } | undefined;
    if (boundRun?.tenant !== run.tenant) return entries;
    const decisions = this.#sql.prepare(`SELECT o.* FROM repair_pr_observations o JOIN pull_requests p ON p.id=o.pull_request_id
      WHERE p.run_id=? AND p.tenant=? ORDER BY o.observed_at,o.cause,o.target_key`).all(run.id,run.tenant) as {
        origin_step_id: string; lane_id: string | null; head_sha: string; target_key: string; cause: string;
        observed_at: string; evidence_json: string; decision: string;
      }[];
    for (const row of decisions) {
      const raw = JSON.parse(row.evidence_json);
      const parsed = repairEvidenceSchema.safeParse({ cause: raw.cause, pr: raw.pr });
      if (!parsed.success) continue;
      const timeout = row.decision === 'repair_queued' && row.cause === 'ci_failure'
        ? ciSettleTimeoutSchema.safeParse(raw.ciSettleTimeout) : undefined;
      const rerunTimeout = row.decision === 'repair_queued' && row.cause === 'ci_failure'
        ? ciRerunTimeoutSchema.safeParse(raw.ciRerunTimeout) : undefined;
      entries.push({ stepId: row.origin_step_id, entry: {
        kind: 'repair_trigger', cause: row.cause, key: `${row.origin_step_id}:${row.cause}:${row.head_sha}:${row.target_key}`,
        timestamp: row.observed_at, code: row.decision, headSha: row.head_sha,
        ...(row.target_key ? { targetSha: row.target_key } : {}), ...(row.lane_id ? { laneId: row.lane_id } : {}),
        ...(timeout?.success ? { ciSettleTimeout: timeout.data } : {}),
        ...(rerunTimeout?.success ? { ciRerunTimeout: rerunTimeout.data } : {}),
        ...(parsed.data.cause.kind === 'ci_failure' ? { checks: parsed.data.cause.checks, limit: raw.limit, used: raw.used } : {})
      } });
    }
    const rows = this.#sql.prepare(`${query} WHERE a.run_id=? ORDER BY a.created_at,a.ordinal`).all(run.id) as
      (Row & { created_at: string; updated_at: string; outcome_json: string | null })[];
    for (const row of rows) {
      const item = decode(row);
      const scope = { laneId: item.laneId, attempt: item.ordinal, cap: item.cap };
      const cause = item.evidence.cause;
      if (item.ordinal === 1 && (cause.kind === 'local' || cause.kind === 'human_feedback')) entries.push({
        stepId: item.originStepId, entry: {
          kind: 'repair_trigger', key: item.laneId, timestamp: row.created_at, code: 'repair_queued',
          cause: cause.kind === 'local' ? cause.handoff.trigger : cause.kind, laneId: item.laneId,
          ...(item.evidence.pr ? { headSha: item.evidence.pr.headSha } : {})
        }
      });
      const outcome = row.outcome_json ? repairFailureSchema.safeParse(JSON.parse(row.outcome_json)) : undefined;
      const verification = steps.filter(step => {
        const position = repairOccurrence(step);
        return step.endedAt !== null && position?.laneId === item.laneId && position.attempt === item.ordinal && position.position === 'verify';
      }).sort((a, b) => b.occurrence.index - a.occurrence.index)[0];
      const sessionFailures = steps.flatMap(step => {
        const marker = repairOccurrence(step);
        if (marker?.laneId !== item.laneId || marker.attempt !== item.ordinal || marker.position !== 'edit') return [];
        const failures = (step.checkpointResult as { sessionFailures?: unknown } | null)?.sessionFailures;
        if (!Array.isArray(failures)) return [];
        return failures.flatMap(raw => {
          const parsed = repairSessionFailureEvidenceSchema.safeParse(raw);
          if (!parsed.success) return [];
          const { role, round, retry, reason } = parsed.data;
          return [{ role, round, retry, reason }];
        });
      }).slice(-48);
      entries.push({ stepId: item.stepId, entry: {
        ...scope, kind: 'repair_attempt', key: `${item.laneId}:${item.ordinal}`, timestamp: row.updated_at,
        state: item.state, workspaceHold: item.held, ...(sessionFailures.length ? { sessionFailures } : {}), ...(item.candidateSha ? { candidateSha: item.candidateSha } : {}),
        ...(outcome?.success && outcome.data.verificationStepId ? { verificationStepId: outcome.data.verificationStepId }
          : verification ? { verificationStepId: verification.id } : {}),
        ...(outcome?.success ? { reason: outcome.data.reason,
          ...(outcome.data.lastReason ? { lastReason: outcome.data.lastReason } : {}) } : {})
      } });
      for (const step of steps) {
        const marker = repairOccurrence(step);
        if (marker?.laneId !== item.laneId || marker.attempt !== item.ordinal || marker.position !== 'edit') continue;
        const payload = (step.checkpointResult as { convergence?: unknown } | null)?.convergence;
        const parsed = convergenceCheckpointSchema.safeParse(payload);
        if (!parsed.success) continue;
        for (const round of parsed.data.rounds) entries.push({ stepId: step.id, entry: {
          ...scope, kind: 'repair_round', key: `${step.id}:${round.round}`, timestamp: step.endedAt ?? step.startedAt,
          round: round.round, outcome: round.outcome, ...(round.implementerCommitSha ? { commitSha: round.implementerCommitSha } : {})
        } });
      }
    }
    return entries;
  }

  async active(runId: string) { return this.#read(runId); }
  async held(runId: string) { return this.#held(runId); }
  async stopped(runId: string) {
    const row = this.#sql.prepare(`${query} WHERE a.run_id=? AND a.state IN ('stopped','superseded')
      ORDER BY a.updated_at DESC,a.ordinal DESC LIMIT 1`).get(runId) as Row | undefined;
    return row ? decode(row) : null;
  }
  async clearDrainedHold(attempt: RepairAttempt, now: string) {
    this.#sql.prepare(`UPDATE repair_attempts SET workspace_hold=0,updated_at=?
      WHERE lane_id=? AND ordinal=? AND current_step_id=? AND state='superseded' AND workspace_hold=1`)
      .run(now,attempt.laneId,attempt.ordinal,attempt.stepId);
  }
  async resume({ attempt, candidateSha, now, recheck }: Parameters<RepairLaneStore['resume']>[0]) {
    const result = this.#db.transaction(tx => {
      const run = tx.select().from(runs).where(eq(runs.id,attempt.runId)).get();
      const stopped = this.#sql.prepare(`${query} WHERE a.lane_id=? AND a.ordinal=?`).get(attempt.laneId,attempt.ordinal) as Row | undefined;
      if (!run?.terminal || run.currentStep !== 'failed' || run.archivedAt || stopped?.state !== 'stopped' ||
          stopped.current_step_id !== attempt.stepId || this.#read(run.id)) return null;
      const source = tx.select().from(runSteps).where(and(eq(runSteps.id,attempt.stepId),eq(runSteps.runId,run.id),isNull(runSteps.endedAt))).get();
      if (source?.step !== 'failed') return null;
      const pr = attempt.evidence.pr;
      if (pr && !this.#sql.prepare("SELECT 1 FROM pull_requests WHERE id=? AND run_id=? AND state='open' AND autocatalyst_head_sha=?").get(pr.id,run.id,pr.headSha)) return null;
      const hasConverged = !!this.#sql.prepare(`SELECT 1 FROM run_steps WHERE run_id=? AND step='repair'
        AND ended_at IS NOT NULL AND json_valid(checkpoint_result_json)
        AND json_extract(checkpoint_result_json,'$.repair.laneId')=? AND json_extract(checkpoint_result_json,'$.repair.attempt')=?
        AND json_extract(checkpoint_result_json,'$.convergence.outcome')='converged'`).get(attempt.runId,attempt.laneId,attempt.ordinal);
      const failure = decode(stopped).lastFailure;
      const reviewRequired = failure?.reason === 'repair_review_required' || failure?.reviewRequired || failure?.lastCheck?.reviewRequired;
      const verifyFirst = recheck || !reviewRequired && (failure?.reason === 'repair_exhausted' ||
        (hasConverged && failure?.lastCheck?.stop !== 'session' && failure?.reason !== 'repair_session_retries_exhausted'));
      const step = advance(tx,source,repairIntegrationStep(attempt),now,undefined,
        { repair: { laneId: attempt.laneId, attempt: attempt.ordinal, position: verifyFirst ? 'after' : 'before' },
          ...(recheck ? { forceNativeRecheck: true, ...(failure?.lastCheck ? { lastCheck: failure.lastCheck } : {}) } : {}) });
      this.#sql.prepare(`UPDATE repair_attempts SET state='queued',operator_resume=?,workspace_hold=0,owner_epoch=NULL,candidate_sha=?,current_step_id=?,updated_at=?
        WHERE lane_id=? AND ordinal=?`).run(recheck ? stopped.operator_resume : 1,candidateSha,step.id,now,attempt.laneId,attempt.ordinal);
      this.#sql.prepare("UPDATE repair_lanes SET state='queued',updated_at=? WHERE id=?").run(now,attempt.laneId);
      return step;
    }, { behavior: 'immediate' });
    return result ? this.#result(result) : null;
  }
  async recoverDraftPublication(expected: RepairAttempt, now: string) {
    return this.#db.transaction(tx => {
      const source = open(tx, expected.runId, expected.stepId);
      const binding = expected.evidence.pr;
      if (source?.step.step !== 'pr.open' || !binding?.draft || expected.state !== 'claimed' || !expected.ownerEpoch) return false;
      const operation = source.step.checkpointResultJson && JSON.parse(source.step.checkpointResultJson)?.draftOperation;
      if (operation?.kind !== 'promote' || operation.occurrenceId !== expected.stepId || operation.pullRequestId !== binding.id ||
          operation.runId !== expected.runId || operation.tenant !== source.run.tenant ||
          !['pushed', 'ready_intent'].includes(operation.phase)) return false;
      return this.#sql.prepare(`UPDATE repair_attempts SET state='queued',owner_epoch=NULL,updated_at=?
        WHERE lane_id=? AND ordinal=? AND current_step_id=? AND state='claimed' AND owner_epoch=? AND workspace_hold=0`)
        .run(now, expected.laneId, expected.ordinal, expected.stepId, expected.ownerEpoch).changes === 1;
    }, { behavior: 'immediate' });
  }

  async recoverable() {
    return (this.#sql.prepare(`${query} WHERE a.state IN ${active}`).all() as Row[]).map(decode);
  }
  async #result(runStep: ReturnType<typeof advance>) {
    const run = await this.#runs.findById(runStep.runId);
    if (!run) throw new Error('Repair run disappeared.');
    return { run, runStep };
  }
  #queue(lane: string, ordinal: number, run: string, pr: string | null, step: string, candidate: string | null, now: string) {
    this.#sql.prepare(`INSERT INTO repair_attempts
      (lane_id,ordinal,run_id,pull_request_id,current_step_id,state,candidate_sha,created_at,updated_at)
      VALUES (?,?,?,?,?,'queued',?,?,?)`).run(lane, ordinal, run, pr, step, candidate, now, now);
  }
  async saveComment({ run, gate, pr, comment }: Parameters<RepairLaneStore['saveComment']>[0]) {
    return this.#db.transaction(tx => {
      const current = open(tx,run.id,gate.id);
      if (current?.run.tenant !== run.tenant || current.step.step !== 'pr.human_review' || this.#read(run.id) ||
          this.#held(run.id) || comment.runId !== run.id || comment.tenant !== run.tenant ||
          comment.prReviewStepId !== gate.id || comment.target !== 'implementation' || comment.status !== 'open' ||
          comment.thread[0]?.author.kind !== 'human') return null;
      const bound = tx.select().from(pullRequests).where(eq(pullRequests.id,pr.id)).get();
      if (!bound || bound.runId !== run.id || bound.tenant !== run.tenant || bound.state !== 'open' ||
          bound.autocatalystHeadSha !== pr.headSha || bound.branch !== pr.branch || pr.base !== this.#base(run.id) ||
          bound.url.toLowerCase() !== `https://github.com/${pr.repository}/pull/${bound.number}`.toLowerCase() ||
          tx.select().from(runWorkspaceMetadata).where(eq(runWorkspaceMetadata.runId, run.id)).get()?.workspaceHandle !== pr.branch) return null;
      return insertFeedback(tx,comment,'fb_' + randomUUID());
    }, { behavior: 'immediate' });
  }
  async moveRecovery(input: Parameters<NonNullable<RepairLaneStore['moveRecovery']>>[0]) {
    const { run, source, now } = input;
    const next = this.#db.transaction(tx => {
      const current = open(tx, run.id, source.id);
      if (!current || current.run.tenant !== run.tenant || this.#read(run.id) ||
          current.step.checkpointResultJson !== (source.checkpointResult === null ? null : JSON.stringify(source.checkpointResult))) return null;
      const pr = tx.select().from(pullRequests).where(eq(pullRequests.runId, run.id)).get();
      const expectedMergePr = input.terminalPr === 'merged' ? input.expectedMergePr : undefined;
      if (input.pr && !this.#matchesPr(tx, run, pr, input.pr, expectedMergePr, expectedMergePr !== undefined)) return null;
      if (input.terminalPr) {
        if (!pr || !input.pr) return null;
        tx.update(pullRequests).set({ state: input.terminalPr, updatedAt: now }).where(eq(pullRequests.id, pr.id)).run();
      }
      return advance(tx, current.step, input.nextStep, now, input.checkpoint, input.initial, input.reason);
    }, { behavior: 'immediate' });
    return next ? this.#result(next) : null;
  }

  async admit(input: RepairAdmission): ReturnType<RepairLaneStore['admit']> {
    const { run, evidence, origin, returnStep, now, cap } = input;
    repairEvidenceSchema.parse(evidence);
    repairReturnSchema.parse(returnStep);
    if (!Number.isSafeInteger(cap) || cap <= 0 || !['feature','enhancement','bug','chore'].includes(run.workKind)) return null;
    const saved = this.#db.transaction(tx => {
      if (input.deadlineMs !== undefined && Date.now() >= input.deadlineMs) return null;
      const decision = input.recoveryDecision;
      const current = open(tx, run.id, decision?.id ?? origin.id);
      if (!current || current.run.tenant !== run.tenant || this.#read(run.id) || this.#held(run.id)) return null;
      const bound = evidence.pr;
      const cause = evidence.cause;
      if (decision) {
        const pause = readRepairRecovery(decision);
        const closed = tx.select().from(runSteps).where(and(eq(runSteps.id, origin.id), eq(runSteps.runId, run.id))).get();
        if (!pause || pause.phase !== 'decision' || pause.lane || pause.basis?.kind !== 'host' ||
            !input.guidance?.trim() || pause.basis.stepId !== origin.id || !closed?.endedAt ||
            current.step.checkpointResultJson !== JSON.stringify(decision.checkpointResult) ||
            closed.checkpointResultJson !== JSON.stringify(origin.checkpointResult) ||
            cause.kind !== 'local' || cause.handoff.trigger !== 'verification_failed') return null;
      }
      const remote = cause.kind === 'ci_failure' || cause.kind === 'pr_conflict';
      const pr = tx.select().from(pullRequests).where(eq(pullRequests.runId, run.id)).get();
      if (pr && this.#legacyBusy(pr.id)) return null;
      if (bound && !this.#matchesPr(tx, run, pr, bound, input.observedPr)) return null;
      if (cause.kind === 'local') {
        if (pr && !bound) return null;
        const closed = decision ? origin : { ...origin, endedAt: now, checkpointResult: input.checkpoint ?? null };
        if (JSON.stringify(repairHandoff(closed)) !== JSON.stringify(cause.handoff) || verificationCheckpoint(closed)?.workspaceHold ||
            (cause.handoff.trigger === 'merge_conflict' && (cause.handoff.cleanup !== 'restored' || cause.handoff.paths.length === 0))) return null;
      } else if (!bound || (bound.draft
        ? cause.kind !== 'ci_failure' || current.step.step !== 'implementation.human_review' || returnStep !== 'implementation.testing_guide'
        : current.step.step !== 'pr.human_review' || returnStep !== 'pr.finalize')) return null;
      const target = cause.kind === 'pr_conflict' ? cause.targetSha : '';
      const key = remote && bound ? JSON.stringify([bound.id,bound.headSha,cause.kind,target]) : origin.id;
      if (this.#sql.prepare('SELECT 1 FROM repair_lanes WHERE trigger_key=?').get(key)) return { code: 'repair_deduplicated' as const };
      let code: 'repair_queued' | 'repair_disabled' | 'repair_budget_exhausted' = 'repair_queued';
      let ordinal: number | null = null;
      let used = 0;
      if (remote && bound) {
        const project = this.#sql.prepare(`SELECT p.repair_check_names_json AS names,p.host_repository_json AS repo,
          p.code_host_setting_json AS setting,p.early_draft_pull_request_json AS draft FROM projects p JOIN conversations c ON c.project_id=p.id
          JOIN topics t ON t.conversation_id=c.id WHERE t.id=? AND t.tenant=? AND c.tenant=? AND p.tenant=?`)
          .get(current.run.topicId,run.tenant,run.tenant,run.tenant) as { names: string | null; repo: string; setting: string | null; draft: string | null } | undefined;
        if (!project?.setting) return null;
        const repo = JSON.parse(project.repo) as { provider: string; owner: string; name: string };
        const setting = JSON.parse(project.setting) as { provider: string; credentialRef?: unknown };
        const names = project.names === null ? null : repairCheckNamesSchema.parse(JSON.parse(project.names));
        if (repo.provider !== pr?.provider || setting.provider !== repo.provider || setting.credentialRef === undefined ||
            `${repo.owner}/${repo.name}`.toLowerCase() !== bound.repository.toLowerCase() ||
            JSON.stringify(names) !== JSON.stringify(input.checkNames ?? null)) return null;
        const stored = current.step.checkpointResultJson ? JSON.parse(current.step.checkpointResultJson) : null;
        const review = bound.draft ? draftReviewSchema.safeParse(stored?.draftReview) : undefined;
        if (input.publishedReadGeneration !== undefined && stored?.publishedCiGeneration !== input.publishedReadGeneration) return null;
        let validFallback = false;
        if (cause.kind === 'ci_failure' && cause.rerun?.timeout) {
          const { timeout, execution, successor, selection, originals } = cause.rerun;
          if (input.ciSettleTimeout || Date.parse(now) < Date.parse(timeout.deadlineAt) || !execution) return null;
          const generation = bound.draft ? input.draftReadGeneration : input.publishedReadGeneration;
          const expected = ciRerunBinding(bound, bound.draft && review?.success ? [review.data.requiredCheckNames, names] : names);
          const record = ciRerunRecords(stored).find(item => item.pullRequestId === bound.id && item.headSha === bound.headSha);
          if (!record || record.state !== 'timed_out' || record.reason !== timeout.reason || record.deadline !== timeout.deadlineAt ||
              record.binding !== expected || selection !== expected || record.generation !== generation || generation === undefined ||
              record.originId !== origin.id || record.execution?.id !== execution.id || record.execution.attempt !== execution.attempt ||
              successor !== record.successor) return null;
          validFallback = timeout.reason === 'not_finished' && !!successor && successor > execution.attempt &&
            cause.checks.some(check => record.fallback?.some(proof => JSON.stringify(proof.original) === JSON.stringify(check) &&
              (proof.successor === 'pending' || proof.successor === 'not_reported') &&
              originals.some(original => JSON.stringify(proof.original) === JSON.stringify(original.original) &&
                proof.successor === original.successor && proof.successorId === original.successorId)));
        }
        if (bound.draft) {
          const policy = earlyDraftPullRequestPolicySchema.safeParse(project.draft && JSON.parse(project.draft));
          if (cause.kind !== 'ci_failure' || !policy.success || !review?.success || !review.data.ci ||
              (review.data.ci.state !== 'failed' && !validFallback) || review.data.ci.generation !== input.draftReadGeneration ||
              review.data.pullRequestId !== bound.id || review.data.candidateSha !== bound.headSha ||
              review.data.ci.checkedSha !== bound.headSha ||
              policy.data.requiredCheckNames.length !== review.data.requiredCheckNames.length ||
              !review.data.requiredCheckNames.every(name => policy.data.requiredCheckNames.includes(name)) ||
              !cause.checks.every(check => review.data.requiredCheckNames.includes(check.name) &&
                (!names || names.includes(check.name)))) return null;
        }
        if (cause.kind === 'ci_failure') {
          const limit = input.ciLimit;
          if (limit === undefined || !Number.isSafeInteger(limit) || limit < 0) return null;
          const decision = this.#ciDecision(bound.id, bound.headSha, limit);
          used = decision.used;
          if (decision.code === 'repair_deduplicated') return { code: decision.code };
          if (decision.code === 'eligible') ordinal = decision.ordinal;
          else code = decision.code;
        } else if (this.#sql.prepare('SELECT 1 FROM repair_pr_observations WHERE pull_request_id=? AND head_sha=? AND cause=? AND target_key=?')
            .get(bound.id,bound.headSha,cause.kind,target)) return { code: 'repair_deduplicated' as const };
      }
      if (cause.kind === 'human_feedback') {
        if (input.createFeedback) {
          const { id, input: comment } = input.createFeedback;
          if (comment.prReviewStepId !== origin.id || comment.runId !== run.id || comment.tenant !== run.tenant ||
              comment.target !== 'implementation' || comment.status !== 'open' || comment.thread[0]?.author.kind !== 'human') return null;
          insertFeedback(tx,comment,id);
        }
        if (input.reopenFeedback) {
          const { id, actor, body } = input.reopenFeedback;
          const row = tx.select().from(feedback).where(eq(feedback.id,id)).get();
          const thread = row && feedbackThreadSchema.parse(JSON.parse(row.threadJson));
          if (!row?.prReviewStepId || row.runId !== run.id || row.tenant !== run.tenant || row.target !== 'implementation' ||
              !['wont_fix','addressed'].includes(row.status) || thread?.[0]?.author.id !== actor.id || !body.trim()) return null;
          tx.update(feedback).set({ status: 'open', updatedAt: now, threadJson: JSON.stringify([
            ...thread, { id: randomUUID(), author: actor, body, createdAt: now }
          ]) }).where(eq(feedback.id,id)).run();
        }
        for (const item of cause.items) {
          const row = tx.select().from(feedback).where(eq(feedback.id,item.id)).get();
          if (!row?.prReviewStepId || row.runId !== run.id || row.tenant !== run.tenant || row.target !== 'implementation' ||
              row.status !== 'open' || row.title !== item.title || row.body !== item.body) {
            // Roll back an immediate feedback write rather than recording a partial action.
            if (input.createFeedback || input.reopenFeedback) tx.rollback();
            return null;
          }
        }
      }
      const lane = code === 'repair_queued' ? randomUUID() : null;
      if (lane) this.#sql.prepare(`INSERT INTO repair_lanes
        (id,run_id,pull_request_id,origin_step_id,cause,trigger_key,return_step,attempt_cap,state,evidence_json,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?,'queued',?,?,?)`).run(lane,run.id,bound?.id ?? null,origin.id,
        cause.kind === 'local' ? cause.handoff.trigger : cause.kind,key,returnStep,cap,JSON.stringify(evidence),now,now);
      if (remote && bound) this.#sql.prepare(`INSERT INTO repair_pr_observations
        (pull_request_id,head_sha,cause,target_key,lane_id,origin_step_id,decision,observed_at,ci_lifetime_ordinal,evidence_json)
        VALUES (?,?,?,?,?,?,?,?,?,?)`).run(bound.id,bound.headSha,cause.kind,target,lane,origin.id,
        code,now,ordinal,JSON.stringify({ ...evidence,
          cause: cause.kind === 'ci_failure' ? { kind: cause.kind, checks: cause.checks } : cause,
          ...(cause.kind === 'ci_failure' && cause.rerun ? { ciRerunResolution: { state: cause.rerun.outcome,
            ...(cause.rerun.execution ? { execution: { id: cause.rerun.execution.id, attempt: cause.rerun.execution.attempt } } : {}),
            ...(cause.rerun.successor ? { successor: cause.rerun.successor } : {})
          } } : {}),
          ...(lane && cause.kind === 'ci_failure' && input.ciSettleTimeout ? {
            ciSettleTimeout: ciSettleTimeoutSchema.parse(input.ciSettleTimeout)
          } : {}), ...(lane && cause.kind === 'ci_failure' && cause.rerun?.timeout ? {
            ciRerunTimeout: cause.rerun.timeout
          } : {}), limit: input.ciLimit, used }));
      if (!lane) return { code };
      const candidate = cause.kind === 'local' ? (cause.handoff.trigger === 'verification_failed'
        ? cause.handoff.candidateSha : cause.handoff.sourceSha) : bound?.headSha;
      const decisionPause = decision && readRepairRecovery(decision);
      const step = advance(tx,current.step,repairIntegrationStep({ returnStep }),now,input.checkpoint,marker(lane,1,'before'));
      this.#queue(lane,1,run.id,bound?.id ?? null,step.id,decisionPause?.candidateSha ?? candidate ?? null,now);
      if (decisionPause) {
        this.#sql.prepare('UPDATE repair_attempts SET operator_resume=1 WHERE lane_id=? AND ordinal=1').run(lane);
        this.#sql.prepare('UPDATE repair_lanes SET last_failure_json=? WHERE id=?').run(JSON.stringify({
          reason: decisionPause.reason, guidance: input.guidance, ...(cause.kind === 'local' ? { evidence: cause.handoff } : {})
        }), lane);
      }
      return { code, step };
    }, { behavior: 'immediate' });
    return saved && 'step' in saved && saved.step ? { code: saved.code, transition: await this.#result(saved.step) } : saved;
  }

  async preparePublication(expected: RepairAttempt, intent: Parameters<RepairLaneStore['preparePublication']>[1], now: string) {
    const pr = expected.evidence.pr;
    return this.#db.transaction(tx => {
      if (!pr || intent.expectedHeadSha !== pr.headSha || intent.attestation.repository !== pr.repository ||
          intent.attestation.branch !== pr.branch || intent.attestation.base !== pr.base ||
          open(tx,expected.runId,expected.stepId)?.step.step !== 'pr.open' ||
          !this.#sql.prepare("SELECT 1 FROM pull_requests WHERE id=? AND state='open' AND autocatalyst_head_sha=?").get(pr.id,pr.headSha)) return false;
      return this.#sql.prepare(`UPDATE repair_attempts SET publication_json=?,updated_at=?
        WHERE lane_id=? AND ordinal=? AND current_step_id=? AND state='claimed' AND owner_epoch=?`)
        .run(JSON.stringify({ intent }),now,expected.laneId,expected.ordinal,expected.stepId,expected.ownerEpoch).changes === 1;
    }, { behavior: 'immediate' });
  }

  async publishing(expected: RepairAttempt, receipt: import('@autocatalyst/core').PublicationPushReceipt, now: string, checkpoint?: JsonValue) {
    return this.#db.transaction(tx => {
      if (open(tx,expected.runId,expected.stepId)?.step.step !== 'pr.open' || !publicationPushReceiptSchema.safeParse(receipt).success ||
          receipt.runId !== expected.runId ||
          receipt.branch !== expected.evidence.pr?.branch || receipt.repository !== expected.evidence.pr.repository) return false;
      const current = this.#read(expected.runId);
      if (!current || current.laneId !== expected.laneId || current.ordinal !== expected.ordinal ||
          current.stepId !== expected.stepId || current.ownerEpoch !== expected.ownerEpoch) return false;
      const publication = this.#publication(current);
      if (current.state === 'publishing') return publication?.receipt?.headSha === receipt.headSha;
      if (current.state !== 'claimed') return false;
      const intent = publication?.intent;
      if (!intent || intent.expectedHeadSha !== current.evidence.pr?.headSha || intent.attestation?.publishSha !== receipt.headSha) return false;
      this.#sql.prepare("UPDATE repair_attempts SET state='publishing',publication_json=?,updated_at=? WHERE lane_id=? AND ordinal=?")
        .run(JSON.stringify({ intent, receipt }),now,current.laneId,current.ordinal);
      if (checkpoint) tx.update(runSteps).set({ checkpointResultJson: JSON.stringify(checkpoint) })
        .where(eq(runSteps.id,current.stepId)).run();
      this.#sql.prepare("UPDATE repair_lanes SET state='publishing',updated_at=? WHERE id=?").run(now,current.laneId);
      return true;
    }, { behavior: 'immediate' });
  }

  async claim(expected: RepairAttempt, epoch: string, now: string) {
    return this.#db.transaction(tx => {
      if (this.#held(expected.runId) || !open(tx,expected.runId,expected.stepId)) return null;
      const changed = this.#sql.prepare(`UPDATE repair_attempts SET state='claimed',owner_epoch=?,updated_at=?
        WHERE lane_id=? AND ordinal=? AND current_step_id=? AND state='queued' AND (owner_epoch IS NULL OR owner_epoch=?)`)
        .run(epoch,now,expected.laneId,expected.ordinal,expected.stepId,epoch).changes;
      if (!changed) return null;
      this.#sql.prepare("UPDATE repair_lanes SET state='claimed',updated_at=? WHERE id=?").run(now,expected.laneId);
      return this.#read(expected.runId);
    }, { behavior: 'immediate' });
  }

  async parkVerification(expected: RepairAttempt, checkpoint: JsonValue, now: string, expectedCheckpoint?: JsonValue) {
    return this.#db.transaction(tx => {
      const source = open(tx, expected.runId, expected.stepId);
      if (!source || !['implementation.verify', 'pr.verify'].includes(source.step.step) ||
          (checkpoint as { nativeIntent?: { phase?: string } })?.nativeIntent?.phase !== 'waiting' ||
          (expectedCheckpoint !== undefined && source.step.checkpointResultJson !== JSON.stringify(expectedCheckpoint))) return false;
      const changed = this.#sql.prepare(`UPDATE repair_attempts SET state='queued',owner_epoch=NULL,updated_at=?
        WHERE lane_id=? AND ordinal=? AND current_step_id=? AND state='claimed' AND owner_epoch=? AND workspace_hold=0`)
        .run(now, expected.laneId, expected.ordinal, expected.stepId, expected.ownerEpoch).changes;
      if (!changed) return false;
      tx.update(runSteps).set({ checkpointResultJson: JSON.stringify(checkpoint) }).where(eq(runSteps.id, expected.stepId)).run();
      this.#sql.prepare("UPDATE repair_lanes SET state='queued',updated_at=? WHERE id=?").run(now, expected.laneId);
      return true;
    }, { behavior: 'immediate' });
  }

  async recordEdit(expected: RepairAttempt, checkpoint: JsonValue): Promise<boolean> {
    return this.#db.transaction(tx => {
      const current = this.#read(expected.runId);
      const source = open(tx, expected.runId, expected.stepId);
      if (source?.step.step !== 'repair' || !current || current.laneId !== expected.laneId ||
          current.ordinal !== expected.ordinal || current.stepId !== expected.stepId || current.state !== 'claimed' ||
          current.ownerEpoch !== expected.ownerEpoch || current.held) return false;
      return tx.update(runSteps).set({ checkpointResultJson: JSON.stringify(checkpoint) })
        .where(eq(runSteps.id, expected.stepId)).run().changes === 1;
    }, { behavior: 'immediate' });
  }

  async move(input: Parameters<RepairLaneStore['move']>[0]) {
    const { attempt: expected, now } = input;
    const step = this.#db.transaction(tx => {
      const current = this.#read(expected.runId);
      const source = open(tx,expected.runId,expected.stepId);
      if (!source || !current || current.laneId !== expected.laneId || current.ordinal !== expected.ordinal ||
          current.stepId !== expected.stepId || current.state !== expected.state || current.ownerEpoch !== expected.ownerEpoch) return null;
      if (input.expectedRecovery && (source.step.checkpointResultJson !== JSON.stringify(input.expectedRecovery.checkpointResult) ||
          input.expectedRecovery.id !== source.step.id || !readRepairRecovery(input.expectedRecovery))) return null;
      const expectedMergePr = input.terminalPr === 'merged' ? input.expectedMergePr : undefined;
      if (expectedMergePr && this.#held(expected.runId)) return null;
      if ((input.expectedRecovery || expectedMergePr) && current.evidence.pr &&
          !this.#matchesPr(tx, { id: expected.runId, tenant: source.run.tenant },
            tx.select().from(pullRequests).where(eq(pullRequests.runId, expected.runId)).get(),
            current.evidence.pr, expectedMergePr, expectedMergePr !== undefined)) return null;
      if (input.guided) {
        const decision = readRepairRecovery(input.expectedRecovery);
        if (!input.retry || current.state !== 'awaiting_human' || decision?.phase !== 'decision' ||
            decision.lane?.id !== current.laneId || decision.lane.ordinal !== current.ordinal ||
            decision.candidateSha !== input.candidateSha || !input.failure?.guidance?.trim()) return null;
        if (decision.basis?.kind === 'host') {
          const origin = tx.select().from(runSteps).where(and(eq(runSteps.id, decision.basis.stepId), eq(runSteps.runId, expected.runId))).get();
          const handoff = origin?.checkpointResultJson && JSON.parse(origin.checkpointResultJson)?.repairHandoff;
          if (!origin?.endedAt || !handoff || !isDeepStrictEqual(handoff, input.failure.evidence)) return null;
        } else if (decision.basis?.kind === 'ci' ? !input.failure.ciFailure?.length :
            decision.reason !== 'review_blocked' || !input.failure.reviewFindings?.length) return null;
      }
      if (input.retry && (!input.failure || current.state !== (input.guided ? 'awaiting_human' : 'claimed') || current.ordinal >= current.cap ||
          (current.evidence.cause.kind === 'ci_failure' && !this.#sql.prepare(
            'SELECT 1 FROM repair_pr_observations WHERE lane_id=? AND ci_lifetime_ordinal IS NOT NULL').get(current.laneId)))) return null;
      const pr = current.evidence.pr;
      if (input.terminalPr) {
        if (!pr || input.state !== 'superseded') return null;
        if (tx.update(pullRequests).set({ state: input.terminalPr, updatedAt: now })
          .where(and(eq(pullRequests.id,pr.id),eq(pullRequests.state,expectedMergePr?.state ?? 'open'))).run().changes !== 1) return null;
      }
      if (input.draftPromotion) {
        const promotion = input.draftPromotion;
        const intent = source.step.checkpointResultJson ? JSON.parse(source.step.checkpointResultJson)?.draftOperation : undefined;
        if (promotion.kind !== 'promote' || !pr?.draft || input.state !== 'succeeded' || input.nextStep !== 'pr.human_review' ||
            source.step.step !== 'pr.open' || current.state !== 'claimed' || pr.id !== promotion.id ||
            pr.headSha !== promotion.from.headSha || intent?.phase !== 'ready_intent' || intent.head !== promotion.headSha) return null;
        if (tx.update(pullRequests).set({ publicationStage: 'ready',
          draftJson: JSON.stringify({ ...promotion.from, headSha: promotion.headSha }), autocatalystHeadSha: promotion.headSha, updatedAt: now
        }).where(and(eq(pullRequests.id, pr.id), eq(pullRequests.runId, current.runId), eq(pullRequests.tenant, source.run.tenant),
          eq(pullRequests.state, 'open'), eq(pullRequests.publicationStage, 'draft'), isNull(pullRequests.autocatalystHeadSha),
          eq(pullRequests.draftJson, JSON.stringify(promotion.from)))).run().changes !== 1) return null;
      }
      if (input.publication) {
        if ((pr && (pr.id !== input.publication.pullRequestId || pr.headSha !== input.publication.expectedHeadSha)) ||
            input.state !== 'succeeded') return null;
        if (pr) {
          const noChange = input.publication.headSha === pr.headSha;
          if (source.step.step !== 'pr.open' || input.nextStep !== 'pr.human_review' || (noChange
            ? current.state !== 'claimed' || current.candidateSha !== pr.headSha ||
              (input.checkpoint as { verifiedNoChange?: boolean } | null)?.verifiedNoChange !== true
            : current.state !== 'publishing' || this.#publication(current)?.receipt?.headSha !== input.publication.headSha)) return null;
        }
        const marker = pr ? eq(pullRequests.autocatalystHeadSha,pr.headSha) : isNull(pullRequests.autocatalystHeadSha);
        if (tx.update(pullRequests).set({ autocatalystHeadSha: input.publication.headSha, updatedAt: now })
            .where(and(eq(pullRequests.id,input.publication.pullRequestId),eq(pullRequests.state,'open'),
              eq(pullRequests.runId,current.runId),eq(pullRequests.tenant,source.run.tenant),marker)).run().changes !== 1) return null;
      }
      if (input.state === 'succeeded' && input.publication && current.evidence.cause.kind === 'human_feedback') {
        const rows = this.#sql.prepare(`SELECT checkpoint_result_json AS checkpoint FROM run_steps
          WHERE run_id=? AND step='repair' AND ended_at IS NOT NULL AND json_valid(checkpoint_result_json)
          AND json_extract(checkpoint_result_json,'$.repair.laneId')=? AND json_extract(checkpoint_result_json,'$.repair.attempt')=?
          ORDER BY json_extract(occurrence_json,'$.index') DESC LIMIT 1`).get(current.runId,current.laneId,current.ordinal) as { checkpoint: string } | undefined;
        const raw = rows && JSON.parse(rows.checkpoint);
        const parsed = convergenceCheckpointSchema.safeParse(raw?.convergence);
        if (!parsed.success || parsed.data.outcome !== 'converged') tx.rollback();
        const dispositions = new Map(parsed.data?.rounds.flatMap(round => round.dispositions.map(item => [item.feedbackId, item] as const)) ?? []);
        for (const item of current.evidence.cause.items) {
          const disposition = dispositions.get(item.id);
          const row = tx.select().from(feedback).where(eq(feedback.id,item.id)).get();
          const body = disposition && (disposition.disposition === 'fixed' ? disposition.summary : disposition.reason);
          if (!disposition || !body?.trim() || !row?.prReviewStepId || row.runId !== current.runId ||
              row.tenant !== source.run.tenant || row.status !== 'open') { tx.rollback(); return null; }
          const thread = feedbackThreadSchema.parse(JSON.parse(row.threadJson));
          tx.update(feedback).set({ status: disposition.disposition === 'fixed' ? 'addressed' : 'wont_fix', updatedAt: now,
            threadJson: JSON.stringify([...thread, { id: randomUUID(), author: { kind: 'system', id: 'repair', tenantId: row.tenant },
              body, createdAt: now }]) }).where(and(eq(feedback.id,row.id),eq(feedback.status,'open'))).run();
        }
      }
      const candidate = input.candidateSha ?? current.candidateSha;
      const state = input.retry ? 'failed' : input.state;
      // The closed source owns optional edit evidence; never pass it to a new occurrence.
      const next = advance(tx,source.step,input.nextStep,now,input.checkpoint,
        input.position ? marker(current.laneId,current.ordinal+(input.retry ? 1 : 0),input.position,input.initial) : input.initial,
        input.failure?.reason);
      this.#sql.prepare(`UPDATE repair_attempts SET state=?,owner_epoch=?,workspace_hold=?,candidate_sha=?,
        current_step_id=?,outcome_json=?,updated_at=? WHERE lane_id=? AND ordinal=?`).run(state,
        input.retainWriter ? current.ownerEpoch : null, input.hold ? 1 : 0,candidate,input.retry ? current.stepId : next.id,input.failure ? JSON.stringify(input.failure) : null,
        now,current.laneId,current.ordinal);
      this.#sql.prepare(`UPDATE repair_lanes SET state=?,last_failure_json=coalesce(?,last_failure_json),updated_at=? WHERE id=?`)
        .run(input.retry ? 'queued' : state,input.failure ? JSON.stringify(input.failure) : null,now,current.laneId);
      if (input.retry) {
        this.#queue(current.laneId,current.ordinal+1,current.runId,pr?.id ?? null,next.id,candidate,now);
        if (input.guided) this.#sql.prepare('UPDATE repair_attempts SET operator_resume=1 WHERE lane_id=? AND ordinal=?')
          .run(current.laneId, current.ordinal + 1);
      }
      return next;
    }, { behavior: 'immediate' });
    return step ? this.#result(step) : null;
  }
}
