import type { CodeHostPullRequestFacts } from './code-host.js';
import {
  acceptedCandidateFindingSchema, candidateActivitySchema, convergenceCheckpointSchema, verificationShaSchema,
  type CandidateAction, type CandidateRefusalCode, type CandidateRefusalDetails, type Feedback, type JsonValue,
  type Run, type RunStep
} from '@autocatalyst/api-contract';
import { z } from 'zod';
import { buildPauseBasis, buildPauseReference, readBuildPause } from './build-pause-verification.js';
import { readStoredBuildSummary } from './implementation-summary.js';
import { publicationAttestationSchema, type PublicationGitPort, type PublicationWorkspace } from './pr-publication.js';
import { repairOccurrence } from './repair-lane.js';
import { pinDeclaration, priorOccurrence, repairHandoff, verificationCheckpoint, verificationReference, verificationSatisfied } from './run-verification.js';
import { parseSpecFrontmatter, renderCommittedSpecMarkdown } from './spec-frontmatter.js';
import { renderSpecFreeze } from './spec-freeze.js';

export const candidateMessages: Record<CandidateRefusalCode, string> = {
  candidate_ineligible: 'This occurrence does not support exact candidate continuation. Use the ordinary action if available.',
  stale_pause: 'The build pause changed. Refresh and confirm again.',
  stale_failure: 'The failed occurrence changed. Refresh and confirm again.',
  repair_recovery_required: 'Wait for the active repair or use ordinary Resume for the stopped repair.',
  publication_unproved: 'First-publication custody could not be established. Refresh or use ordinary receipt-backed recovery if available.',
  candidate_unproved: 'A completed review and retained candidate could not be proved. Use guidance or ordinary Recover if available.',
  workspace_held: 'The workspace is held. Wait or request authorized host inspection.',
  workspace_unavailable: 'The retained workspace is unavailable. Exact continuation does not recreate it.',
  workspace_dirty: 'The retained workspace has pending changes. Inspect it before continuing.',
  candidate_changed: 'The exact candidate changed. Refresh and inspect the retained branch.',
  feedback_changed: 'The findings changed. Refresh and confirm again.',
  feedback_gate_blocked: 'Unsettled implementation feedback blocks acceptance.',
  target_changed: 'The target changed. Use ordinary Recover where available.',
  remote_head_changed: 'The remote source changed. Inspect it before continuing.',
  pr_binding_changed: 'The pinned pull request binding changed. Inspect it before continuing.'
};

export class CandidateRefusal extends Error {
  readonly details: CandidateRefusalDetails;
  constructor(code: CandidateRefusalCode, message = candidateMessages[code], blockingFeedbackIds: string[] = []) {
    super(message);
    this.name = 'CandidateRefusal';
    this.details = code === 'feedback_gate_blocked' ? { code, blockingFeedbackIds } : { code };
  }
}

const prPinSchema = z.object({ number: z.number().int().positive(), url: z.string().url() }).strict();
const exactSchema = candidateActivitySchema.extend({
  version: z.literal(1), tenant: z.string(), runId: z.string(), binding: z.string().regex(/^[0-9a-f]{64}$/u),
  repository: z.string().min(1), base: z.string().min(1),
  targetSha: verificationShaSchema, remoteSha: verificationShaSchema.nullable(),
  currentSha: verificationShaSchema, mustKeepHead: z.boolean(), prPin: prPinSchema.optional(),
  acceptedFindings: z.array(acceptedCandidateFindingSchema),
  claim: z.object({ token: z.string().uuid(), pid: z.number().int().positive() }).strict().optional()
}).strict();
export type ExactCandidate = z.infer<typeof exactSchema>;

export function candidateFields(value: unknown): Record<string, JsonValue> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, JsonValue> : {};
}

export function exactCandidate(step: RunStep | undefined | null, run: Run): ExactCandidate | undefined {
  const raw = candidateFields(step?.checkpointResult)['exactCandidate'];
  const parsed = exactSchema.safeParse(raw);
  return parsed.success && step?.runId === run.id && parsed.data.runId === run.id && parsed.data.tenant === run.tenant
    ? parsed.data : undefined;
}

export function publicCandidateCheckpoint(value: JsonValue | null): JsonValue | null {
  const fields = candidateFields(value);
  if (!['exactCandidate', 'publicationReadOnly', 'publicationEffectPending', 'freezeWriteStarted', 'attestation'].some(key => Object.hasOwn(fields, key))) return value;
  const projected = { ...fields };
  delete projected['exactCandidate'];
  delete projected['publicationReadOnly'];
  delete projected['publicationEffectPending'];
  delete projected['freezeWriteStarted'];
  if (projected['attestation']) {
    const { freeze: _freeze, ...attestation } = candidateFields(projected['attestation']);
    projected['attestation'] = attestation;
  }
  return projected;
}

export function projectCandidateActivity(step: RunStep, run: Run) {
  const proof = exactCandidate(step, run);
  if (!proof) return undefined;
  const parsed = candidateActivitySchema.strip().safeParse(proof);
  return parsed.success ? parsed.data : undefined;
}

type Attestation = z.infer<typeof publicationAttestationSchema>;

export function readCompletedBuildReview(build: RunStep | undefined, run: Run, allowOpen = false) {
  if (!build || build.step !== 'implementation.build' || (!allowOpen && build.endedAt === null) || repairOccurrence(build)) return undefined;
  const checkpoint = convergenceCheckpointSchema.safeParse(build.checkpointResult);
  if (!checkpoint.success || !readStoredBuildSummary(build)) return undefined;
  const { completedBuildReview: review, rounds, buildPauseBasis: basis, preparedReworkSha, outcome } = checkpoint.data;
  const round = rounds.at(-1);
  const commit = [...rounds].reverse().find(record => verificationShaSchema.safeParse(record.implementerCommitSha).success);
  if (!review || !basis || preparedReworkSha || outcome === 'needs_input' || !round || round.outcome === 'continue' ||
      review.runId !== run.id || review.tenant !== run.tenant || review.buildStepId !== build.id ||
      review.round !== round.round || review.basis.sha !== basis.sha || review.basis.binding !== basis.binding ||
      (review.source === 'host_commit' ? review.candidateSha !== commit?.implementerCommitSha || review.commitRound !== commit.round :
        commit !== undefined || review.commitRound !== undefined || review.candidateSha !== basis.sha) ||
      JSON.stringify(review.findingIds) !== JSON.stringify(round.findings.map(f => f.feedbackId)) ||
      ((review.verdict === 'findings') !== (round.findings.length > 0))) return undefined;
  return review;
}

export type CandidateSelection = {
  open: RunStep; stopped: RunStep; build: RunStep; review: NonNullable<ReturnType<typeof readCompletedBuildReview>>;
  candidateSha: string; targetSha?: string; entry: 'implementation.integrate' | 'pr.integrate';
  freeze?: { stepId: string; attestation: Attestation };
  late: boolean; previousDecision?: ExactCandidate;
};

/** Select from causal predecessors, never a run-wide search by SHA. */
export function selectExactCandidate(run: Run, history: readonly RunStep[], kind: 'accept_candidate' | 'resume_candidate',
  requestedId?: string, custody: { repair?: boolean; docs?: boolean; recordedPr?: boolean; draft?: boolean } = {}): CandidateSelection {
  if (run.archivedAt || run.currentStep === 'canceled' || run.currentStep === 'done') throw new CandidateRefusal('candidate_ineligible');
  const steps = history.filter(row => row.runId === run.id);
  const accepting = kind === 'accept_candidate';
  // Reopening leaves terminal failure rows untouched; only the newest
  // occurrence can be the current failed decision surface.
  const open = [...steps].sort((a, b) => b.occurrence.index - a.occurrence.index)
    .find(row => row.endedAt === null && row.step === run.currentStep &&
      row.step === (accepting ? 'implementation.awaiting_input' : 'failed'));
  if (!open || (requestedId !== undefined && open.id !== requestedId) || run.terminal === accepting) {
    throw new CandidateRefusal(accepting ? 'stale_pause' : 'stale_failure');
  }
  const prev = (row: RunStep) => {
    const prior = priorOccurrence(steps, row);
    return prior?.endedAt === row.startedAt && prior.occurrence.index + 1 === row.occurrence.index ? prior : undefined;
  };
  const stopped = prev(open);
  if (!stopped) throw new CandidateRefusal('candidate_unproved');
  if (custody.repair || repairOccurrence(open) || repairOccurrence(stopped) || repairHandoff(stopped)) {
    throw new CandidateRefusal('repair_recovery_required');
  }
  const isPr = stopped.step.startsWith('pr.');
  if (custody.draft || run.earlyDraftPullRequest || custody.docs || stopped.step.startsWith('docs.') ||
      (isPr && steps.some(row => row.step === 'docs.human_review'))) throw new CandidateRefusal('candidate_ineligible');
  if (custody.recordedPr || steps.some(row => row.step === 'pr.open' && row.occurrence.index < open.occurrence.index &&
      (!candidateFields(row.checkpointResult)['publicationReadOnly'] ||
       candidateFields(row.checkpointResult)['publicationEffectPending'] || candidateFields(row.checkpointResult)['receipt'] ||
       candidateFields(row.checkpointResult)['sourcePushed']))) throw new CandidateRefusal('publication_unproved');
  if (stopped.step === 'pr.finalize' && (run.failureReason === 'spec_freeze_failed' ||
      candidateFields(stopped.checkpointResult)['kind'] === 'publication_freeze_recovery')) {
    throw new CandidateRefusal('candidate_unproved', 'Spec freeze stopped finalization. Use ordinary Recover in Resume mode without exact candidate recovery.');
  }
  const previousDecision = exactCandidate(stopped, run);
  const fromDecision = (entry: RunStep) => {
    const decision = exactCandidate(entry, run);
    const source = priorOccurrence(steps, entry);
    if (!decision || !source || source.occurrence.index + 1 !== entry.occurrence.index ||
        (source.step === 'failed' ? decision.action !== 'resume_candidate' :
          source.step !== 'implementation.awaiting_input' || decision.action !== 'accept_candidate' || source.endedAt !== entry.startedAt) ||
        decision.sourceStepId !== source.id || prev(source)?.id !== decision.stoppedStepId) return undefined;
    const linked = steps.find(row => row.id === decision.buildReviewStepId && row.occurrence.index < source.occurrence.index);
    const reviewed = readCompletedBuildReview(linked, run);
    return reviewed?.round === decision.buildReviewRound && reviewed.candidateSha === decision.buildReviewedSha ? linked : undefined;
  };
  const buildFromIntegration = (integration: RunStep) => {
    const source = prev(integration);
    return source?.step === 'implementation.build' ? source : fromDecision(integration);
  };
  const verifiedIntegration = (checked: RunStep | undefined, placement: 'implementation' | 'pr') => {
    const integration = checked && prev(checked);
    return integration?.step === `${placement}.integrate` && verificationCheckpoint(integration)?.activity.outcome === 'integrated'
      ? integration : undefined;
  };
  const verifiedReceipt = (checked: RunStep | undefined, integration: RunStep | undefined) => {
    const checkpoint = verificationCheckpoint(checked);
    const check = checkpoint?.activity;
    const integrated = verificationCheckpoint(integration)?.activity;
    if (!checked || !integration || !check || !integrated || !verificationSatisfied(check) ||
        !checkpoint.pin || pinDeclaration(checkpoint.pin.declaration).digest !== checkpoint.pin.digest ||
        checkpoint.pin.digest !== check.declarationDigest || integrated.declarationDigest !== check.declarationDigest ||
        !integrated.candidateSha || !integrated.targetSha || check.candidateSha !== integrated.candidateSha ||
        check.sourceSha !== integrated.sourceSha || check.targetSha !== integrated.targetSha ||
        check.repository !== integrated.repository || check.branch !== integrated.branch || check.base !== integrated.base) return undefined;
    if (check.outcome === 'skipped') {
      return check.reason === 'verification_not_declared' && !checkpoint.pin.declaration && !check.testedSha ? check : undefined;
    }
    if (check.outcome === 'passed') return checkpoint.pin.declaration && check.testedSha === check.candidateSha ? check : undefined;
    const original = steps.find(row => row.id === check.reusedFromStepId && row.endedAt !== null &&
      row.occurrence.index < checked.occurrence.index);
    const reused = verificationCheckpoint(original)?.activity;
    return reused?.outcome === 'passed' && reused.repository === check.repository && reused.branch === check.branch &&
      reused.base === check.base && reused.declarationDigest === check.declarationDigest &&
      reused.testedSha === check.candidateSha && check.testedSha === check.candidateSha ? check : undefined;
  };
  const finalizerProof = (row: RunStep | undefined) => {
    const cp = candidateFields(row?.checkpointResult);
    const parsed = publicationAttestationSchema.safeParse(cp['attestation']);
    const verified = row && prev(row);
    const integration = verifiedIntegration(verified, 'pr');
    const check = verifiedReceipt(verified, integration);
    const receipt = verificationCheckpoint(integration)?.activity;
    if (!row || row.step !== 'pr.finalize' || cp['kind'] !== 'pull_request_finalize' || cp['directive'] !== 'advance' ||
        !parsed.success || parsed.data.reviewOccurrenceId !== row.id || !parsed.data.reviewedTree ||
        verified?.step !== 'pr.verify' || parsed.data.verificationStepId !== verified.id || !verificationSatisfied(check) ||
        check?.candidateSha !== parsed.data.reviewedSha || check?.targetSha !== parsed.data.targetSha ||
        receipt?.candidateSha !== check?.candidateSha || receipt?.targetSha !== check?.targetSha ||
        check?.repository !== parsed.data.repository || check.branch !== parsed.data.branch || check.base !== parsed.data.base) return undefined;
    return { row, attestation: parsed.data, integration: integration! };
  };

  let build: RunStep | undefined;
  let candidateSha: string | undefined;
  let targetSha: string | undefined;
  let freeze: CandidateSelection['freeze'];
  let prIntegration: RunStep | undefined;

  if (accepting) {
    const journal = readBuildPause(stopped, run);
    const pause = candidateFields(candidateFields(open.checkpointResult)['pause']);
    if (buildPauseReference(open) !== stopped.id || journal?.phase !== 'settled' || journal.repairOwner ||
        !journal.binding || journal.binding !== buildPauseBasis(stopped.checkpointResult)?.binding ||
        journal.question !== pause['question'] || pause['kind'] !== 'convergence_escalation' ||
        pause['producingStep'] !== 'implementation.build') throw new CandidateRefusal('candidate_unproved');
    candidateSha = journal.activity.candidateSha;
    build = stopped;
  } else if (stopped.step === 'implementation.build') {
    build = stopped;
    candidateSha = readCompletedBuildReview(build, run)?.candidateSha;
  } else if (stopped.step === 'implementation.integrate' || stopped.step === 'implementation.verify' ||
             stopped.step === 'pr.integrate' || stopped.step === 'pr.verify' || stopped.step === 'pr.finalize') {
    const placement = isPr ? 'pr' : 'implementation';
    const checked = stopped.step === 'pr.finalize' ? prev(stopped) : stopped;
    const integration = stopped.step === `${placement}.integrate` ? stopped : verifiedIntegration(checked, placement);
    if (!integration || (stopped.step === 'pr.finalize' && (checked?.step !== 'pr.verify' ||
        !verifiedReceipt(checked, integration) ||
        candidateFields(stopped.checkpointResult)['freezeWriteStarted']))) throw new CandidateRefusal('candidate_unproved');
    const receipt = verificationCheckpoint(integration);
    if (receipt?.workspaceHold || receipt?.activity.cleanup === 'inspection_required') throw new CandidateRefusal('workspace_held');
    const integrated = receipt?.activity.outcome === 'integrated';
    // A persisted integration intent without a completion can have moved the ref.
    if (!integrated && receipt?.activity.targetSha) throw new CandidateRefusal('candidate_unproved');
    if (integrated) {
      candidateSha = receipt.activity.candidateSha;
      targetSha = receipt.activity.targetSha;
    }
    if (isPr) prIntegration = integration;
    else {
      build = buildFromIntegration(integration);
      if (!integrated) candidateSha = exactCandidate(integration, run)?.candidateSha ?? readCompletedBuildReview(build, run)?.candidateSha;
    }
  } else if (stopped.step === 'pr.open') {
    if (!candidateFields(stopped.checkpointResult)['publicationReadOnly']) throw new CandidateRefusal('publication_unproved');
    const final = finalizerProof(prev(stopped));
    if (!final) throw new CandidateRefusal('candidate_unproved');
    candidateSha = final.attestation.publishSha;
    targetSha = final.attestation.targetSha;
    prIntegration = final.integration;
    if (final.attestation.publishSha !== final.attestation.reviewedSha) {
      if (!final.attestation.freeze) throw new CandidateRefusal('candidate_unproved');
      freeze = { stepId: final.row.id, attestation: final.attestation };
    } else if (final.attestation.originalFreezeStepId !== previousDecision?.originalFreezeStepId) {
      throw new CandidateRefusal('candidate_unproved');
    }
  } else {
    throw new CandidateRefusal('candidate_ineligible');
  }

  let approvedSha: string | undefined;
  if (prIntegration) {
    const approval = prev(prIntegration);
    const guide = approval && prev(approval);
    const checked = guide && prev(guide);
    const approvedIntegration = verifiedIntegration(checked, 'implementation');
    const check = verifiedReceipt(checked, approvedIntegration);
    if (approval?.step === 'implementation.human_review' && guide?.step === 'implementation.testing_guide' &&
        checked?.step === 'implementation.verify' && verificationReference(approval) === checked.id && verificationSatisfied(check)) {
      build = approvedIntegration && buildFromIntegration(approvedIntegration);
      approvedSha = check?.candidateSha;
    } else {
      build = fromDecision(prIntegration);
      const decision = exactCandidate(prIntegration, run);
      approvedSha = decision?.buildReviewedSha;
    }
    candidateSha ??= exactCandidate(prIntegration, run)?.candidateSha ?? approvedSha;
  }
  if (!freeze && previousDecision?.originalFreezeStepId) {
    const original = finalizerProof(steps.find(row => row.id === previousDecision.originalFreezeStepId &&
      row.occurrence.index < stopped.occurrence.index));
    if (!original || !original.attestation.freeze || original.attestation.publishSha === original.attestation.reviewedSha ||
        original.attestation.publishSha !== candidateSha || original.attestation.targetSha !== (targetSha ?? previousDecision.targetSha)) {
      throw new CandidateRefusal('candidate_unproved');
    }
    targetSha ??= previousDecision.targetSha;
    freeze = { stepId: original.row.id, attestation: original.attestation };
  }
  const review = readCompletedBuildReview(build, run);
  if (!build || !review || !candidateSha || review.candidateSha !== (freeze?.attestation.reviewedSha ?? candidateSha) ||
      (isPr && approvedSha !== review.candidateSha) ||
      (freeze && (freeze.attestation.publishSha !== candidateSha || freeze.attestation.targetSha !== targetSha))) {
    throw new CandidateRefusal('candidate_unproved');
  }
  return { open, stopped, build, review, candidateSha, late: stopped.step === 'pr.open',
    entry: isPr ? 'pr.integrate' : 'implementation.integrate',
    ...(targetSha ? { targetSha } : {}), ...(freeze ? { freeze } : {}), ...(previousDecision ? { previousDecision } : {}) };
}

export function candidateFindings(selection: CandidateSelection, steps: readonly RunStep[], feedback: readonly Feedback[]) {
  const ids = new Map<string, {
    severity: 'blocker' | 'warning' | 'info'; title: string; body: string; anchor?: unknown
  }>();
  let build: RunStep | undefined = selection.build;
  while (build) {
    const cp = convergenceCheckpointSchema.safeParse(build.checkpointResult);
    if (!cp.success || repairOccurrence(build)) break;
    for (const round of cp.data.rounds) for (const finding of round.findings) {
      if (finding.source === 'reviewer') ids.set(finding.feedbackId, finding);
    }
    const pause = priorOccurrence(steps, build);
    const source = pause && priorOccurrence(steps, pause);
    if (!pause || !source || source.step !== 'implementation.build' || repairOccurrence(source) ||
        source.endedAt !== pause.startedAt || source.occurrence.index + 1 !== pause.occurrence.index ||
        pause.occurrence.index + 1 !== build.occurrence.index) break;
    if (pause.step === 'failed') {
      const earlier = convergenceCheckpointSchema.safeParse(source.checkpointResult);
      if (!earlier.success || earlier.data.preparedReworkSha || !earlier.data.buildPauseBasis ||
          earlier.data.buildPauseBasis.binding !== cp.data.buildPauseBasis?.binding) break;
      const retained = earlier.data.buildPauseCommitSha ?? [...earlier.data.rounds].reverse()
        .find(round => verificationShaSchema.safeParse(round.implementerCommitSha).success)?.implementerCommitSha ??
        earlier.data.buildPauseBasis.sha;
      if (retained !== cp.data.buildPauseBasis.sha) break;
    } else if (pause.id !== cp.data.resumedFromAwaitingInputStepId || buildPauseReference(pause) !== source.id ||
        pause.endedAt !== build.startedAt ||
        typeof candidateFields(candidateFields(pause.checkpointResult)['pause'])['humanGuidance'] !== 'string') break;
    build = source;
  }
  const eligibleFindingIds: string[] = [], requiredFindingIds: string[] = [], nonWaivableBlockingFindingIds: string[] = [];
  for (const item of feedback) {
    if (item.runId !== selection.open.runId || item.tenant !== selection.review.tenant || item.target !== 'implementation' ||
        !['open', 'addressed'].includes(item.status)) continue;
    const reviewed = ids.get(item.id);
    if (reviewed && reviewed.title === item.title && reviewed.body === item.body &&
        JSON.stringify(reviewed.anchor ?? null) === JSON.stringify(item.anchor ?? null) &&
        item.status === 'open' && item.thread[0]?.author.kind === 'model' && item.thread[0].author.tenantId === item.tenant) {
      eligibleFindingIds.push(item.id);
      if (reviewed.severity === 'blocker') requiredFindingIds.push(item.id);
    } else {
      nonWaivableBlockingFindingIds.push(item.id);
    }
  }
  return { eligibleFindingIds, requiredFindingIds, nonWaivableBlockingFindingIds };
}

export function candidateAction(selection: CandidateSelection, branch: string, feedback: readonly Feedback[], steps: readonly RunStep[]): CandidateAction {
  const basis = {
    branch, candidateSha: selection.candidateSha, buildReviewedSha: selection.review.candidateSha,
    buildReviewRound: selection.review.round, buildReviewStepId: selection.build.id,
    proofKind: selection.freeze ? 'spec_freeze' as const : 'direct' as const
  };
  return selection.open.step === 'failed'
    ? { ...basis, kind: 'resume_candidate', stoppedStep: selection.stopped.step }
    : { ...basis, kind: 'accept_candidate', ...candidateFindings(selection, steps, feedback) };
}

export async function verifyOriginalFreeze(git: PublicationGitPort, workspace: PublicationWorkspace,
  attestation: Attestation, artifactPath: string): Promise<boolean> {
  const freeze = attestation.freeze;
  if (!freeze || freeze.artifactPath !== artifactPath || attestation.repository !== workspace.repository ||
      attestation.branch !== workspace.branch || attestation.base !== workspace.base) return false;
  try {
    const parent = await git.readBlob?.(workspace, attestation.reviewedSha, artifactPath);
    if (parent == null) return false;
    const header = /^---\n[\s\S]*?\n---\n/u.exec(parent);
    if (!header || renderCommittedSpecMarkdown({
      frontmatter: parseSpecFrontmatter(parent), body: parent.slice(header[0].length)
    }) !== parent) return false;
    const expected = renderSpecFreeze(parent, freeze.shippedAt);
    return expected !== null && await git.verifyFreeze(workspace, attestation.reviewedSha, {
      artifactPath, shippedAt: freeze.shippedAt, commitSha: attestation.publishSha, expectedContents: expected
    }, { objectOnly: true });
  } catch { return false; }
}

export function completeExactPrObservation(facts: CodeHostPullRequestFacts): boolean {
  return typeof facts.draft === 'boolean' && typeof facts.baseBranch === 'string' &&
    typeof facts.headRepository === 'string' && verificationShaSchema.safeParse(facts.headSha).success;
}
