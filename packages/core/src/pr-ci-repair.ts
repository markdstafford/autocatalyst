import type { JsonValue, PullRequest, Run, RunStep } from '@autocatalyst/api-contract';
import type { RequiredCheckEvidence } from './code-host.js';
import type { OrchestratedRunResult } from './orchestrator.js';
import type { PullRequestReadOutcome } from './pr-lifecycle.js';
import { fullGitSha, type PublicationPushReceipt } from './pr-publication.js';

export type RepairState = 'external' | 'exhausted' | 'queued' | 'running' | 'awaiting_human' | 'publishing' | 'pushed' | 'stopped' | 'superseded';
export type TerminalRepairState = 'pushed' | 'stopped' | 'superseded';
export const activeRepairStates = new Set<RepairState>(['queued', 'running', 'awaiting_human', 'publishing']);

export interface RepairDecision {
  readonly pullRequestId: string;
  readonly runId: string;
  readonly tenant: string;
  readonly headSha: string;
  readonly baseRef: string;
  readonly gateStepId: string;
  readonly repairStepId: string | null;
  readonly currentStepId: string | null;
  readonly outcomeStepId: string | null;
  readonly ordinal: number | null;
  readonly limitAtDecision: number;
  readonly admittedCount: number;
  readonly state: RepairState;
  readonly failures: readonly RequiredCheckEvidence[];
  readonly ownerEpoch: string | null;
  readonly publishHeadSha: string | null;
  readonly candidateSha: string | null;
  readonly pushReceipt: PublicationPushReceipt | null;
  readonly refreshCount: number;
  readonly stopCode: string | null;
  readonly workspaceHold: boolean;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export type RepairMove = {
  readonly from: RepairDecision;
  readonly state: RepairState;
  readonly now: string;
  readonly nextStep?: 'implementation.build' | 'implementation.awaiting_input' | 'pr.finalize' | 'pr.human_review' | 'done' | 'failed' | 'canceled';
  readonly checkpoint?: JsonValue;
  readonly initialCheckpoint?: JsonValue;
  readonly stopCode?: string;
  readonly ownerEpoch?: string;
  readonly candidateSha?: string;
  readonly publishHeadSha?: string;
  readonly pushReceipt?: PublicationPushReceipt;
  readonly incrementRefresh?: true;
  readonly hold?: true;
  readonly prTerminal?: 'merged' | 'closed';
  /** Immutable PR binding from a receipt-backed open observation. */
  readonly observedPr?: PullRequest;
  /** Exact recorded non-open row which a later verified merge may supersede. */
  readonly expectedMergePr?: PullRequest;
};

export interface RepairRepository {
  admit(input: {
    readonly run: Run; readonly pr: PullRequest; readonly gateId: string; readonly headSha: string;
    readonly baseRef: string; readonly repository: string; readonly failures: readonly RequiredCheckEvidence[]; readonly limit: number;
    readonly now: string; readonly deadlineMs: number;
  }): Promise<{ decision: RepairDecision; transition?: OrchestratedRunResult } | null>;
  listByRun(runId: string, tenant: string): Promise<readonly RepairDecision[]>;
  listRecoverable(): Promise<readonly RepairDecision[]>;
  move(input: RepairMove): Promise<{ decision: RepairDecision; transition?: OrchestratedRunResult } | null>;
  clearDrainedHold(from: RepairDecision): Promise<void>;
}

export function isActiveRepair(row: RepairDecision): boolean {
  return activeRepairStates.has(row.state);
}

export function findCurrentRepair(rows: readonly RepairDecision[]): RepairDecision | undefined {
  return rows.find(isActiveRepair);
}

type PullRequestIdentity = Pick<PullRequest, 'number' | 'provider' | 'url'>;

function matchesRepositoryUrl(pr: Pick<PullRequest, 'number' | 'url'>, repository: string): boolean {
  return pr.url.toLowerCase() === `https://github.com/${repository}/pull/${pr.number}`.toLowerCase();
}

export function exactRepairBinding(facts: PullRequestIdentity, pr: PullRequestIdentity, repository: string): boolean {
  return facts.number === pr.number && facts.provider === pr.provider &&
    facts.url.toLowerCase() === pr.url.toLowerCase() && matchesRepositoryUrl(pr, repository);
}

export function matchesRepairReceipt(
  receipt: PublicationPushReceipt | null, pr: Pick<PullRequest, 'runId' | 'branch' | 'number' | 'url'>,
  intendedSha: string | null
): receipt is PublicationPushReceipt {
  return receipt?.kind === 'publication_push_receipt' && receipt.runId === pr.runId && receipt.branch === pr.branch &&
    receipt.headSha === intendedSha && fullGitSha.safeParse(receipt.headSha).success &&
    typeof receipt.repository === 'string' && matchesRepositoryUrl(pr, receipt.repository);
}

export function repairTerminalMove(attempt: RepairDecision, state: 'merged' | 'closed', now: string): RepairMove {
  return {
    from: attempt, state: 'superseded', now, prTerminal: state,
    nextStep: state === 'merged' ? 'done' : 'failed', stopCode: state === 'merged' ? 'repair_pr_merged' : 'repair_pr_closed',
    ...(attempt.state === 'running' || attempt.state === 'publishing' ? { hold: true } : {})
  };
}

/** A completed Git write and a matching PR read are separate evidence. No move means keep waiting. */
export function repairPublicationMove(
  attempt: RepairDecision, pr: PullRequest, observation: PullRequestReadOutcome, now: string
): RepairMove | null {
  if (attempt.state !== 'publishing' || pr.state !== 'open' || attempt.pullRequestId !== pr.id ||
      attempt.tenant !== pr.tenant || attempt.runId !== pr.runId || observation.kind !== 'observed') return null;
  const { facts, repository } = observation;
  if (facts.state !== 'open') {
    return exactRepairBinding(facts, pr, repository) ? repairTerminalMove(attempt, facts.state, now) : null;
  }
  if (!matchesRepairReceipt(attempt.pushReceipt, pr, attempt.publishHeadSha) ||
      !exactRepairBinding(facts, pr, repository) || !facts.branch.trim() || !facts.baseBranch?.trim() ||
      facts.headRepository === undefined || !/^[^\s/]+\/[^\s/]+$/u.test(facts.headRepository) ||
      !fullGitSha.safeParse(facts.headSha).success) return null;
  if (facts.branch !== pr.branch || facts.baseBranch !== attempt.baseRef ||
      facts.headRepository.toLowerCase() !== repository.toLowerCase() ||
      (facts.headSha !== attempt.headSha && facts.headSha !== attempt.publishHeadSha)) {
    return { from: attempt, observedPr: pr, state: 'stopped', nextStep: 'pr.human_review', stopCode: 'repair_remote_changed', now, hold: true };
  }
  if (facts.headSha === attempt.headSha) return null;
  return { from: attempt, observedPr: pr, state: 'pushed', nextStep: 'pr.human_review', now };
}

export type RepairActivityReader = (run: Run, steps: readonly RunStep[]) => Promise<readonly RunStep[]>;
