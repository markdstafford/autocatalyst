import { exactRepairBinding, findCurrentRepair, repairPublicationMove, repairTerminalMove,
  type RepairDecision, type RepairRepository } from './pr-ci-repair.js';
import { fullGitSha } from './pr-publication.js';
import { pullRequestStateSchema, type PullRequest, type PullRequestCheckFailureReason, type Run, type RunStep } from '@autocatalyst/api-contract';
import { z } from 'zod';

import type {
  ConversationRepository,
  ProjectRepository,
  PullRequestRepository,
  RunRepository,
  TopicRepository
} from './domain-repositories.js';
import { PullRequestStateConflictError } from './domain-repositories.js';
import {
  CodeHostCredentialMissingError,
  isCodeHostError,
  type CodeHostCiObservation,
  type CodeHostCredential,
  type RequiredCheckEvidence,
  repositorySlug,
  type CodeHostPort,
  type CodeHostPullRequestFacts,
  type CodeHostTarget,
  type ResolveCodeHostCredential
} from './code-host.js';
import { validateCiJobDiagnostics, type CiJobDiagnostic, type CiJobDiagnosticReason } from './ci-job-diagnostics.js';
import type { CiRerunRecord } from './ci-repair-rerun.js';
import type { RepairAdmission } from './repair-lane.js';
import type { CodeHostRegistry } from './code-host-registry.js';
import { OrchestratorError, type ApplyOrchestratedDirectiveInput, type OrchestratedRunResult } from './orchestrator.js';

// --- Public types ---

export interface DetectPullRequestMergesInput {
  readonly tenant: string;
  readonly maxCount: number;
  readonly timeoutMs: number;
  readonly admitCiRepair?: boolean;
}

export interface PullRequestStatusReconciliationResult {
  readonly checked: number;
  readonly merged: number;
  readonly closed: number;
  readonly failed: number;
  readonly timedOut: boolean;
}

type ApplyDirective = (input: ApplyOrchestratedDirectiveInput) => Promise<OrchestratedRunResult>;
type WithRunMutation = <T>(input: PullRequestRunKey, work: (applyDirective: ApplyDirective) => Promise<T>) => Promise<T>;

interface PullRequestRunKey {
  readonly tenant: string;
  readonly runId: string;
}

export interface PullRequestLifecycleDependencies {
  readonly runs: RunRepository;
  readonly conversations: ConversationRepository;
  readonly topics: TopicRepository;
  readonly projects: ProjectRepository;
  readonly pullRequests: PullRequestRepository;
  readonly codeHosts: CodeHostRegistry;
  readonly resolveCredential: ResolveCodeHostCredential;
  readonly applyDirective: ApplyDirective;
  readonly withRunMutation?: WithRunMutation;
  readonly clock?: () => string;
  readonly now?: () => number;
  readonly repair?: {
    readonly repository: RepairRepository;
    readonly limit: number;
    readonly legacyAdmission?: boolean;
    readonly onDecision: (run: Run, decision: RepairDecision, transition?: OrchestratedRunResult) => Promise<void>;
    /** Called inside the run mutation lock. */
    readonly move: RepairRepository['move'];
    readonly wake: (run: Run) => void;
    readonly diagnostic?: (event: string, data: Record<string, unknown>) => void;
  };
  readonly repairLane?: {
    readonly nextReadGeneration: (gate: RunStep) => number;
    readonly accept: (run: Run, pr: PullRequest, gate: RunStep, observation: PullRequestReadOutcome, generation: number,
      deadlineMs: number, allowance: { remainingMs: number }) => Promise<{
        enrich: boolean; maxEnrichmentMs?: number; diagnostics?: CiJobDiagnostic[];
        timeout?: RepairAdmission['ciSettleTimeout']; rerun?: CiRerunRecord;
      } | undefined>;
    readonly admit: (run: Run, pr: PullRequest, gate: RunStep, observation: Extract<PullRequestReadOutcome, { kind: 'observed' }>,
      deadlineMs: number, diagnostics: CiJobDiagnostic[] | undefined, generation: number, timeout?: RepairAdmission['ciSettleTimeout'], rerun?: CiRerunRecord) => Promise<void>;
    readonly terminal: (run: Run, pr: PullRequest, state: 'merged' | 'closed') => Promise<boolean>;
    readonly wakePublication: (run: Run, observation: Extract<PullRequestReadOutcome, { kind: 'observed' }>) => Promise<void>;
    readonly diagnosticsMeasured?: (fields: { elapsedMs: number; timeoutCount: number; budgetSkipCount: number }) => void;
  };
  readonly reconcileRecovery?: (run: Run, pr: PullRequest, deadlineMs: number, allowance: { remainingMs: number }) => Promise<PerOutcome | undefined>;
  readonly reconcileDraft?: (run: Run, pr: PullRequest, deadlineMs: number, admit: boolean, allowance: { remainingMs: number }) => Promise<PerOutcome>;
  readonly batchCursor?: Map<string, { createdAt: string; id: string }>;
}

// --- Helpers ---

interface ProjectCodeHostBinding {
  readonly target: CodeHostTarget;
  readonly credentialRef: unknown;
}

function resolveCodeHostBinding(project: {
  readonly codeHostSetting: { readonly provider: string; readonly credentialRef?: unknown } | null;
  readonly hostRepository: { readonly provider: string; readonly owner: string; readonly name: string };
}): ProjectCodeHostBinding | null {
  if (project.codeHostSetting?.provider !== project.hostRepository.provider) return null;
  if (project.codeHostSetting.credentialRef === undefined) return null;
  return {
    target: {
      provider: project.hostRepository.provider,
      owner: project.hostRepository.owner,
      name: project.hostRepository.name
    },
    credentialRef: project.codeHostSetting.credentialRef
  };
}

// --- Shared read and commit ---

export type PullRequestReadOutcome =
  | { readonly kind: 'observed'; readonly facts: CodeHostPullRequestFacts;
      readonly repository: string; readonly failures: readonly RequiredCheckEvidence[] | null; readonly requiredPending: boolean; readonly repairPending?: boolean; readonly repairCheckNames?: readonly string[];
      readonly recoveryChecks?: CodeHostCiObservation['recoveryChecks'];
      readonly repairBindingCurrent?: () => Promise<boolean>;
      readonly rerun?: NonNullable<CodeHostCiObservation['rerun']>;
      readonly collectJobDiagnostics?: NonNullable<CodeHostCiObservation['collectJobDiagnostics']> }
  | { readonly kind: 'read_failed'; readonly reason: PullRequestCheckFailureReason }
  | { readonly kind: 'internal_failure' };

const codeHostReadFactsSchema = z.object({
  provider: z.string().min(1),
  number: z.number().int().positive(),
  url: z.string().url(),
  state: pullRequestStateSchema,
  branch: z.string().min(1),
  headSha: fullGitSha.optional(),
  headRepository: z.string().max(250).optional(),
  baseBranch: z.string().max(250).optional(),
  draft: z.boolean().optional(),
  conflictingTargetSha: fullGitSha.optional()
});

export async function readPullRequest(
  run: Run,
  pr: PullRequest,
  deps: PullRequestLifecycleDependencies,
  requireIdentityMatch = false,
  deadlineMs?: number,
  readCi = false,
  recoveryCheckNames?: readonly string[],
  draftCheckNames?: readonly string[]
): Promise<PullRequestReadOutcome> {
  let binding;
  let projectId: string;
  let repairCheckNames: readonly string[] | undefined;
  try {
    const topic = await deps.topics.findById(run.topicId);
    if (topic === null || topic.tenant !== run.tenant) return { kind: 'internal_failure' };
    const conversation = await deps.conversations.findById(topic.conversationId);
    if (conversation === null || conversation.tenant !== run.tenant) return { kind: 'internal_failure' };
    const project = await deps.projects.findById(conversation.projectId);
    if (project === null || project.tenant !== run.tenant) return { kind: 'internal_failure' };
    projectId = project.id;
    binding = resolveCodeHostBinding(project);
    repairCheckNames = project.repairCheckNames;
  } catch {
    return { kind: 'internal_failure' };
  }
  if (binding === null) return { kind: 'read_failed', reason: 'credential_missing' };

  let credential: CodeHostCredential;
  try {
    credential = await deps.resolveCredential(binding.credentialRef);
  } catch (error) {
    return error instanceof CodeHostCredentialMissingError
      ? { kind: 'read_failed', reason: 'credential_missing' }
      : { kind: 'internal_failure' };
  }

  let port: CodeHostPort;
  try {
    port = deps.codeHosts.get(binding.target.provider);
    if (typeof port?.read !== 'function') return { kind: 'internal_failure' };
  } catch (error) {
    return isCodeHostError(error) && error.code === 'unsupported_provider'
      ? { kind: 'read_failed', reason: 'provider_unavailable' }
      : { kind: 'internal_failure' };
  }

  try {
    const input = { target: binding.target, number: pr.number, credential, ...(deadlineMs !== undefined ? { deadlineMs } : {}) };
    const observation: CodeHostCiObservation = readCi && deadlineMs !== undefined && port.observeCi !== undefined
      ? await port.observeCi({ ...input, deadlineMs, ...(recoveryCheckNames ? { recoveryCheckNames } : {}),
        ...(draftCheckNames ? { draftCheckNames } : {}), ...(deps.repairLane ? { allChecks: true as const,
        ...(repairCheckNames ? { checkNames: repairCheckNames } : {}) } : {}) }).catch(async () => ({ facts: await port.read(input), failures: null }))
      : { facts: await port.read(input), failures: null };
    const raw = observation.facts;
    const facts = codeHostReadFactsSchema.safeParse(raw);
    if (!facts.success || (requireIdentityMatch && (facts.data.number !== pr.number || facts.data.provider !== binding.target.provider))) {
      return { kind: 'read_failed', reason: 'provider_unavailable' };
    }
    return {
      kind: 'observed', facts: facts.data, repository: repositorySlug(binding.target), failures: observation.failures,
      ...(repairCheckNames ? { repairCheckNames } : {}),
      ...(observation.recoveryChecks ? { recoveryChecks: observation.recoveryChecks } : {}),
      ...(deps.repairLane && observation.rerun ? { rerun: observation.rerun, repairBindingCurrent: async () => {
        const current = await deps.projects.findById(projectId);
        return current?.tenant === run.tenant && JSON.stringify(resolveCodeHostBinding(current)) === JSON.stringify(binding);
      } } : {}),
      ...(deps.repairLane && observation.collectJobDiagnostics ? { collectJobDiagnostics: observation.collectJobDiagnostics } : {}),
      ...(typeof observation.repairPending === 'boolean' ? { repairPending: observation.repairPending } : {}),
      requiredPending: observation.requiredPending === true
    };
  } catch (error) {
    if (isCodeHostError(error)) {
      if (error.code === 'authentication_failed') return { kind: 'read_failed', reason: 'authentication_failed' };
      if (error.code === 'resource_not_found') return { kind: 'read_failed', reason: 'not_found' };
    }
    return { kind: 'read_failed', reason: 'provider_unavailable' };
  }
}

type TerminalPullRequestState = Exclude<PullRequest['state'], 'open'>;
const closedWithoutMerge = 'pull_request_closed_without_merge';
const systemClock = () => new Date().toISOString();

function writeTerminalPullRequest(
  pr: PullRequest, state: TerminalPullRequestState, deps: PullRequestLifecycleDependencies
): Promise<PullRequest> {
  return deps.pullRequests.updateState({
    runId: pr.runId,
    tenant: pr.tenant,
    state,
    updatedAt: (deps.clock ?? systemClock)(),
    expectedState: 'open'
  });
}

function terminalDirective(
  pr: PullRequestRunKey,
  state: TerminalPullRequestState,
  checkpoint: Pick<PullRequest, 'provider' | 'number' | 'url'>,
  mergedAt: () => string
): ApplyOrchestratedDirectiveInput {
  const { runId, tenant } = pr;
  return state === 'closed'
    ? { runId, tenant, directive: 'fail', origin: 'system', reason: closedWithoutMerge }
    : {
        runId, tenant, directive: 'advance', origin: 'system',
        checkpointResult: {
          kind: 'pull_request_merged', provider: checkpoint.provider, number: checkpoint.number,
          url: checkpoint.url, mergedAt: mergedAt()
        }
      };
}

type PerOutcome = Exclude<PullRequestReadOutcome, { kind: 'observed' }> | { kind: PullRequest['state'] };

export const candidateEnrichmentMs = 6_000;
const passEnrichmentMs = 12_000;
const admissionReserveMs = 1_000;

export async function enrichCiFailure(
  observation: Extract<PullRequestReadOutcome, { kind: 'observed' }>,
  failures: readonly RequiredCheckEvidence[],
  allowance: { remainingMs: number },
  deadlineMs: number,
  deps: PullRequestLifecycleDependencies,
  candidateRemainingMs = candidateEnrichmentMs
): Promise<CiJobDiagnostic[]> {
  const now = deps.now ?? Date.now;
  const started = now();
  const cutoff = Math.min(started + candidateRemainingMs, started + allowance.remainingMs, deadlineMs - admissionReserveMs);
  let records: unknown;
  let missing: CiJobDiagnosticReason = 'unsupported_source';
  if (observation.collectJobDiagnostics) {
    if (cutoff <= started) missing = 'collection_budget_exhausted';
    else {
      try {
        records = await observation.collectJobDiagnostics(cutoff);
      } catch { /* Enrichment must not invalidate the failure observation. */ }
      missing = now() >= cutoff ? 'collection_timeout' : 'download_unavailable';
    }
  }
  const diagnostics = validateCiJobDiagnostics(failures, records, missing);
  const elapsedMs = Math.max(0, now() - started);
  allowance.remainingMs = Math.max(0, allowance.remainingMs - elapsedMs);
  deps.repairLane?.diagnosticsMeasured?.({
    elapsedMs,
    timeoutCount: diagnostics.filter(record => record.status === 'unavailable' && record.reason === 'collection_timeout').length,
    budgetSkipCount: diagnostics.filter(record => record.status === 'unavailable' && record.reason === 'collection_budget_exhausted').length
  });
  return diagnostics;
}

async function reconcileSinglePullRequest(
  pr: PullRequest,
  deps: PullRequestLifecycleDependencies,
  deadlineMs: number,
  admitCiRepair: boolean,
  allowance: { remainingMs: number }
): Promise<PerOutcome> {
  const run = await deps.runs.findById(pr.runId);
  if (run === null || run.tenant !== pr.tenant || run.terminal) return { kind: 'internal_failure' };
  const recovery = await deps.reconcileRecovery?.(run, pr, deadlineMs, allowance);
  if (recovery) return recovery;
  if (pr.publicationStage === 'draft') return deps.reconcileDraft?.(run, pr, deadlineMs, admitCiRepair, allowance) ?? { kind: 'open' };
  const repair = deps.repair;
  const gate = (deps.repairLane || (repair && repair.legacyAdmission !== false)) && admitCiRepair && run.currentStep === 'pr.human_review'
    ? await deps.runs.findLatestOpenRunStep?.({ runId: run.id, step: 'pr.human_review' }) : undefined;
  // An open observation can only settle the publishing occurrence we saw before provider I/O.
  const publishing = repair !== undefined && run.currentStep === 'pr.finalize'
    ? findCurrentRepair(await repair.repository.listByRun(run.id, run.tenant)) : undefined;
  const generation = gate ? deps.repairLane?.nextReadGeneration(gate) : undefined;
  const observation = await readPullRequest(run, pr, deps, repair !== undefined || deps.repairLane !== undefined, deadlineMs, gate != null);
  if (observation.kind !== 'observed') {
    if (gate && generation !== undefined) await deps.repairLane?.accept(run, pr, gate, observation, generation, deadlineMs, allowance);
    return observation;
  }
  const { facts, failures, repository } = observation;
  const { state } = facts;
  if (state === 'open') {
    if (repair !== undefined && publishing?.state === 'publishing') {
      const now = deps.now ?? Date.now;
      const confirm = async () => {
        if (now() >= deadlineMs) return;
        const move = repairPublicationMove(publishing, pr, observation, (deps.clock ?? systemClock)());
        if (move !== null) await repair.move(move);
      };
      if (deps.withRunMutation) await deps.withRunMutation(pr, confirm);
      else await confirm();
      // The new gate must use a later observation and its own exact-head check evidence.
      return { kind: 'open' };
    }
    if (deps.repairLane) {
      if (gate && generation !== undefined) {
        const plan = await deps.repairLane.accept(run, pr, gate, observation, generation, deadlineMs, allowance);
        if (failures === null || observation.repairPending === undefined) {
          repair?.diagnostic?.('repair_ci_unknown', { runId: run.id, pullRequestId: pr.id });
        }
        if (plan) {
          const diagnostics = plan.enrich && failures?.length
            ? plan.diagnostics ?? await enrichCiFailure(observation, failures, allowance, deadlineMs, deps, plan.maxEnrichmentMs) : undefined;
          if ((deps.now ?? Date.now)() < deadlineMs) {
            await deps.repairLane.admit(run, pr, gate, observation, deadlineMs, diagnostics, generation, plan.timeout, plan.rerun);
          }
        }
      }
      if (run.currentStep === 'pr.open') await deps.repairLane.wakePublication(run, observation);
    } else if (repair !== undefined && admitCiRepair && repair.legacyAdmission !== false) {
      if (gate != null && failures === null) repair.diagnostic?.('repair_ci_unknown', { runId: run.id, pullRequestId: pr.id });
      if (gate != null && failures !== null && failures.length > 0 && exactRepairBinding(facts, pr, repository) &&
          facts.headRepository?.toLowerCase() === repository.toLowerCase() && facts.headSha !== undefined &&
          facts.baseBranch !== undefined && facts.branch === pr.branch && (deps.now ?? Date.now)() < deadlineMs) {
        const admit = async () => {
          const result = await repair.repository.admit({
            run, pr, gateId: gate.id, headSha: facts.headSha!, baseRef: facts.baseBranch!, repository, failures,
            limit: repair.limit, now: (deps.clock ?? systemClock)(), deadlineMs
          });
          if (result !== null) await repair.onDecision(run, result.decision, result.transition);
          else repair.diagnostic?.('repair_admission_skipped', { runId: run.id, pullRequestId: pr.id, head: facts.headSha });
        };
        if (deps.withRunMutation) await deps.withRunMutation(pr, admit);
        else await admit();
      } else if (run.currentStep === 'implementation.build') {
        repair.wake(run);
      }
    }
    return { kind: 'open' };
  }

  const commit = async (applyDirective: ApplyDirective): Promise<PerOutcome> => {
    if (deps.repairLane && exactRepairBinding(facts, pr, repository) && await deps.repairLane.terminal(run, pr, state)) {
      return { kind: state };
    }
    if (repair !== undefined) {
      const attempts = await repair.repository.listByRun(run.id, run.tenant);
      const active = attempts.find(row => row.currentStepId !== null);
      if (active !== undefined) {
        if (active.pullRequestId !== pr.id || !exactRepairBinding(facts, pr, repository) ||
            await repair.move(repairTerminalMove(active, state, (deps.clock ?? systemClock)())) === null) {
          return { kind: 'internal_failure' };
        }
        return { kind: state };
      }
      const current = await deps.runs.findById(run.id);
      if (current?.terminal || current?.currentStep !== 'pr.human_review' || !exactRepairBinding(facts, pr, repository)) {
        return { kind: 'internal_failure' };
      }
    }
    await writeTerminalPullRequest(pr, state, deps);
    await applyDirective(terminalDirective(pr, state, facts, deps.clock ?? systemClock));
    return { kind: state };
  };
  return deps.withRunMutation === undefined
    ? commit(deps.applyDirective)
    : deps.withRunMutation(pr, commit);
}

// --- Targeted refresh ---

export interface RefreshPullRequestDependencies extends PullRequestLifecycleDependencies {
  readonly refreshDraft?: (run: Run, pr: PullRequest) => Promise<void>;
  readonly withRunMutation: WithRunMutation;
}

interface StoredPair {
  readonly run: Run;
  readonly pullRequest: PullRequest;
}

type MissingPair = { readonly kind: 'not_found'; readonly resource: 'run' | 'pull_request' };
type RefreshFailure = Exclude<PullRequestReadOutcome, { kind: 'observed' }> | MissingPair
  | { readonly kind: 'conflict'; readonly message: string };
export type RefreshPullRequestOutcome = ({ readonly kind: 'refreshed' } & StoredPair) | RefreshFailure;
type GatedObservation = { readonly kind: 'read'; readonly pair: StoredPair; readonly gateId: string } |
  { readonly kind: 'read_draft'; readonly pair: StoredPair } | { readonly kind: 'read_recovery'; readonly pair: StoredPair };

const notAtGate = { kind: 'conflict', message: 'Run is not waiting at the pull request gate.' } as const;
const outcomeMismatch = { kind: 'conflict', message: 'The stored pull request outcome does not match the run state.' } as const;

async function loadPair(input: PullRequestRunKey, deps: RefreshPullRequestDependencies): Promise<StoredPair | MissingPair> {
  const run = await deps.runs.findById(input.runId);
  if (run === null || run.tenant !== input.tenant) return { kind: 'not_found', resource: 'run' };
  const pullRequest = await deps.pullRequests.findByRun(input.runId);
  if (pullRequest === null || pullRequest.tenant !== input.tenant) return { kind: 'not_found', resource: 'pull_request' };
  return { run, pullRequest };
}

function isAtPullRequestGate(run: Run): boolean {
  return !run.terminal && run.currentStep === 'pr.human_review';
}

async function loadGateId(run: Run, deps: RefreshPullRequestDependencies): Promise<string> {
  const gate = await deps.runs.findLatestOpenRunStep?.({ runId: run.id, step: 'pr.human_review' });
  if (gate == null) throw new Error('Missing open pull request gate occurrence.');
  return gate.id;
}

function matchesTerminalOutcome({ run, pullRequest }: StoredPair): boolean {
  return run.terminal && (
    (pullRequest.state === 'merged' && run.currentStep === 'done') ||
    (pullRequest.state === 'closed' && run.currentStep === 'failed' && run.failureReason === closedWithoutMerge)
  );
}

/** Finish a terminal pair once, or replay it. Caller holds the run mutation lock. */
async function completeTerminalPair(
  pair: StoredPair,
  applyDirective: ApplyDirective,
  deps: RefreshPullRequestDependencies
): Promise<RefreshPullRequestOutcome> {
  if (matchesTerminalOutcome(pair)) return { kind: 'refreshed', ...pair };
  if (!isAtPullRequestGate(pair.run)) return outcomeMismatch;

  const pr = pair.pullRequest;
  if (pr.state === 'open') return { kind: 'internal_failure' };
  try {
    await applyDirective(terminalDirective(pr, pr.state, pr, () => pr.updatedAt));
  } catch (error) {
    if (!(error instanceof OrchestratorError) || (error.code !== 'terminal_run' && error.code !== 'invalid_transition')) {
      return { kind: 'internal_failure' };
    }
    // These two faults can mean another writer completed or moved the run. Never retry here.
  }

  const persisted = await loadPair(pr, deps);
  if ('kind' in persisted) return persisted;
  if (matchesTerminalOutcome(persisted)) return { kind: 'refreshed', ...persisted };
  return isAtPullRequestGate(persisted.run) ? { kind: 'internal_failure' } : outcomeMismatch;
}

export async function refreshPullRequest(
  input: PullRequestRunKey,
  deps: RefreshPullRequestDependencies
): Promise<RefreshPullRequestOutcome> {
  try {
    const start = await deps.withRunMutation<GatedObservation | RefreshPullRequestOutcome>(input, async (applyDirective) => {
      const pair = await loadPair(input, deps);
      if ('kind' in pair) return pair;
      if (deps.reconcileRecovery && !pair.run.terminal && pair.run.currentStep === 'implementation.awaiting_input' &&
          pair.pullRequest.state === 'open') return { kind: 'read_recovery', pair };
      if (pair.pullRequest.publicationStage === 'draft') {
        return !pair.run.terminal && pair.run.currentStep === 'implementation.human_review' && pair.pullRequest.state === 'open'
          ? { kind: 'read_draft', pair } : notAtGate;
      }
      if (pair.pullRequest.state !== 'open') return completeTerminalPair(pair, applyDirective, deps);
      if (!isAtPullRequestGate(pair.run)) return notAtGate;
      return { kind: 'read', pair, gateId: await loadGateId(pair.run, deps) };
    });
    if (start.kind === 'read_recovery') {
      const result = await deps.reconcileRecovery?.(start.pair.run, start.pair.pullRequest, Date.now() + 15_000, { remainingMs: 0 });
      if (!result) return notAtGate;
      if (result.kind === 'read_failed' || result.kind === 'internal_failure') return result;
      const pair = await loadPair(input, deps);
      return 'kind' in pair ? pair : { kind: 'refreshed', ...pair };
    }
    if (start.kind === 'read_draft') {
      if (!deps.refreshDraft) return { kind: 'internal_failure' };
      await deps.refreshDraft(start.pair.run, start.pair.pullRequest);
      const current = await loadPair(input, deps);
      return 'kind' in current ? current : { kind: 'refreshed', ...current };
    }
    if (start.kind !== 'read') return start;

    const observation = await readPullRequest(start.pair.run, start.pair.pullRequest, deps, true);
    if (observation.kind !== 'observed') return observation;

    return await deps.withRunMutation<RefreshPullRequestOutcome>(input, async (applyDirective) => {
      const pair = await loadPair(input, deps);
      if ('kind' in pair) return pair;
      if (pair.pullRequest.state !== 'open') return completeTerminalPair(pair, applyDirective, deps);
      if (!isAtPullRequestGate(pair.run)) return notAtGate;
      if (pair.pullRequest.id !== start.pair.pullRequest.id || await loadGateId(pair.run, deps) !== start.gateId) {
        return { kind: 'conflict', message: 'The pull request or its review gate changed during the check.' };
      }
      if (observation.facts.state === 'open') return { kind: 'refreshed', ...pair };

      let written: PullRequest;
      try {
        written = await writeTerminalPullRequest(pair.pullRequest, observation.facts.state, deps);
      } catch (error) {
        if (!(error instanceof PullRequestStateConflictError)) throw error;
        const current = await loadPair(input, deps);
        if ('kind' in current) return current;
        if (current.pullRequest.state === 'open') return { kind: 'internal_failure' };
        return completeTerminalPair(current, applyDirective, deps);
      }
      return completeTerminalPair({ run: pair.run, pullRequest: written }, applyDirective, deps);
    });
  } catch {
    return { kind: 'internal_failure' };
  }
}

// --- Public entry point ---

export async function detectPullRequestMerges(
  input: DetectPullRequestMergesInput,
  deps: PullRequestLifecycleDependencies
): Promise<PullRequestStatusReconciliationResult> {
  const now = deps.now ?? (() => Date.now());

  const startMs = now();
  const deadlineMs = startMs + input.timeoutMs;
  const allowance = { remainingMs: passEnrichmentMs };

  let checked = 0;
  let merged = 0;
  let closed = 0;
  let failed = 0;
  let timedOut = false;

  let openPrs: readonly PullRequest[];
  try {
    const after = deps.batchCursor?.get(input.tenant);
    openPrs = await deps.pullRequests.listOpen({ tenant: input.tenant, limit: input.maxCount, ...(after !== undefined ? { after } : {}) });
    if (after !== undefined && openPrs.length < input.maxCount) {
      const first = await deps.pullRequests.listOpen({ tenant: input.tenant, limit: input.maxCount - openPrs.length });
      const seen = new Set(openPrs.map(pr => pr.id));
      openPrs = [...openPrs, ...first.filter(pr => !seen.has(pr.id))];
    }
  } catch {
    // If we cannot even list open PRs we report timedOut=false and zero counts.
    return { checked: 0, merged: 0, closed: 0, failed: 0, timedOut: false };
  }

  for (const pr of openPrs) {
    if (now() >= deadlineMs) {
      timedOut = true;
      break;
    }

    deps.batchCursor?.set(input.tenant, { createdAt: pr.createdAt, id: pr.id });

    // Per-PR error containment: never let one bad PR crash the batch.
    let outcome: PerOutcome;
    try {
      // Quick pre-check: skip terminal/missing runs entirely (don't count).
      const run = await deps.runs.findById(pr.runId);
      if (run === null || run.tenant !== pr.tenant || run.terminal) {
        continue;
      }
      outcome = await reconcileSinglePullRequest(pr, deps, deadlineMs, input.admitCiRepair === true, allowance);
    } catch {
      failed += 1;
      continue;
    }

    switch (outcome.kind) {
      case 'open':
        checked += 1;
        break;
      case 'merged':
        merged += 1;
        break;
      case 'closed':
        closed += 1;
        break;
      case 'read_failed':
      case 'internal_failure':
        failed += 1;
        break;
    }
  }

  return { checked, merged, closed, failed, timedOut };
}
