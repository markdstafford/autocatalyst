import { exactRepairBinding, findCurrentRepair, repairPublicationMove,
  type RepairDecision, type RepairRepository } from './pr-ci-repair.js';
import { fullGitSha, initialPullRequestBase, resolvePublicationProject } from './pr-publication.js';
import { parseGitHubPullRequestUrl, pullRequestStateSchema, type LinkRunPullRequestConflictReason, type PullRequest, type PullRequestCheckFailureReason, type Project, type Run, type RunStep } from '@autocatalyst/api-contract';
import { z } from 'zod';

import type {
  CompletePullRequestInput,
  CompletePullRequestResult,
  ConversationRepository,
  ProjectRepository,
  PullRequestRepository,
  RunRepository,
  RunWorkspaceMetadataRepository,
  TopicRepository
} from './domain-repositories.js';
import { PullRequestCompletionConflictError } from './domain-repositories.js';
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
import type { ApplyOrchestratedDirectiveInput, OrchestratedRunResult } from './orchestrator.js';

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
  /** Lock-held check; specialized terminal paths may settle an idle repair with proven custody. */
  readonly busy?: (run: Run, allowSettledRepair?: boolean) => Promise<boolean>;
  readonly onComplete?: (prior: Run, result: CompletePullRequestResult) => Promise<void>;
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
    readonly terminal: (run: Run, pr: PullRequest, facts: CodeHostPullRequestFacts, source: TrackedSource, sourceStepId: string | null) => Promise<boolean | PullRequestConflict>;
    readonly wakePublication: (run: Run, observation: Extract<PullRequestReadOutcome, { kind: 'observed' }>) => Promise<void>;
    readonly diagnosticsMeasured?: (fields: { elapsedMs: number; timeoutCount: number; budgetSkipCount: number }) => void;
  };
  readonly reconcileRecovery?: (run: Run, pr: PullRequest, deadlineMs: number, allowance: { remainingMs: number }, source: TrackedSource) => Promise<PerOutcome | undefined>;
  readonly reconcileDraft?: (run: Run, pr: PullRequest, deadlineMs: number, admit: boolean, allowance: { remainingMs: number }, source: TrackedSource) => Promise<PerOutcome>;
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
      readonly project?: Project;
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
  conflictingTargetSha: fullGitSha.optional(),
  mergedAt: z.preprocess(value => typeof value === 'string' ? value : undefined, z.string().optional()),
  closingIssueUrls: z.array(z.string()).optional()
});

export async function readPullRequest(
  run: Run,
  pr: Pick<PullRequest, 'number'>,
  deps: PullRequestLifecycleDependencies,
  requireIdentityMatch = false,
  deadlineMs?: number,
  readCi = false,
  recoveryCheckNames?: readonly string[],
  draftCheckNames?: readonly string[],
  link?: { project: Project; withClosingIssues?: true }
): Promise<PullRequestReadOutcome> {
  let project: Project;
  try {
    project = link?.project ?? await resolvePublicationProject(run, deps);
  } catch {
    return { kind: 'internal_failure' };
  }
  const binding = resolveCodeHostBinding(project);
  const projectId = project.id;
  const repairCheckNames = project.repairCheckNames;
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
    const input = { target: binding.target, number: pr.number, credential, ...(link?.withClosingIssues ? { withClosingIssues: true as const } : {}), ...(deadlineMs !== undefined ? { deadlineMs } : {}) };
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
      kind: 'observed', facts: facts.data, project, repository: repositorySlug(binding.target), failures: observation.failures,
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

const closedWithoutMerge = 'pull_request_closed_without_merge';
const systemClock = () => new Date().toISOString();
export const unavailablePullRequest = { kind: 'read_failed', reason: 'provider_unavailable' } as const;
export const validMergeTime = (value: unknown): value is string =>
  typeof value === 'string' && z.string().datetime({ offset: true }).safeParse(value).success && Number.isFinite(Date.parse(value));

export type PullRequestConflict = { readonly kind: 'conflict'; readonly reason: LinkRunPullRequestConflictReason };
export const prConflict = (reason: LinkRunPullRequestConflictReason): PullRequestConflict => ({ kind: 'conflict', reason });
export type TrackedSource = 'refresh' | 'reconcile';
export type PerOutcome = Exclude<PullRequestReadOutcome, { kind: 'observed' }> | PullRequestConflict | { kind: PullRequest['state'] };

export function eligibleForPullRequestCompletion(run: Run): boolean {
  return run.currentStep !== 'done' && (!run.terminal || run.currentStep === 'failed' || run.currentStep === 'canceled');
}

export async function sourceOccurrence(run: Run, deps: PullRequestLifecycleDependencies) {
  return (await deps.runs.findLatestOpenRunStep?.({ runId: run.id, step: run.currentStep }))?.id ?? null;
}

export function samePullRequest(a: PullRequest | null, b: PullRequest | null) {
  return JSON.stringify(a) === JSON.stringify(b);
}

export async function pullRequestTargetCurrent(run: Run, project: Project, deps: Pick<PullRequestLifecycleDependencies, 'topics' | 'conversations' | 'projects'>) {
  const live = await resolvePublicationProject(run, deps);
  return live.id === project.id && JSON.stringify(live.hostRepository) === JSON.stringify(project.hostRepository) &&
    JSON.stringify(live.codeHostSetting) === JSON.stringify(project.codeHostSetting);
}

export function trackedMergeCheckpoint(run: Run, pr: PullRequest, sourceStepId: string | null, facts: CodeHostPullRequestFacts,
  observedAt: string, source: TrackedSource) {
  if (!validMergeTime(facts.mergedAt)) throw new Error('Merge time is unavailable.');
  return { kind: 'pull_request_merged', provider: facts.provider, number: facts.number, url: facts.url,
    mergedAt: facts.mergedAt, observedAt, sourceStep: run.currentStep, sourceStepId, source,
    ...(pr.state === 'closed' ? { closedPullRequest: { number: pr.number, url: pr.url, timestamp: pr.updatedAt } } : {}) };
}

/** Provider I/O has already finished. Caller holds the run mutation lock. */
export async function completeKnownMerge(
  input: Omit<CompletePullRequestInput, 'observedAt' | 'mergedAt' | 'facts'> & { facts: CodeHostPullRequestFacts },
  deps: PullRequestLifecycleDependencies
): Promise<RefreshPullRequestOutcome> {
  if (input.facts.state !== 'merged' || !validMergeTime(input.facts.mergedAt)) return unavailablePullRequest;
  if (await deps.busy?.(input.run, input.parkedRepairId !== undefined)) return prConflict('run_busy');
  if (!deps.runs.completePullRequest) return { kind: 'internal_failure' };
  const { provider, number, url, branch, mergedAt } = input.facts;
  let result;
  try {
    result = await deps.runs.completePullRequest({
      ...input, facts: { provider, number, url, branch }, mergedAt, observedAt: (deps.clock ?? systemClock)()
    });
  } catch (error) {
    if (error instanceof PullRequestCompletionConflictError) return prConflict(error.reason);
    throw error;
  }
  await deps.onComplete?.(input.run, result);
  return { kind: 'refreshed', run: result.run, pullRequest: result.pullRequest };
}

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
  if (run === null || run.tenant !== pr.tenant || !eligibleForPullRequestCompletion(run)) return { kind: 'internal_failure' };
  const recovery = await deps.reconcileRecovery?.(run, pr, deadlineMs, allowance, 'reconcile');
  if (recovery) return recovery;
  if (pr.publicationStage === 'draft' && deps.reconcileDraft) return deps.reconcileDraft(run, pr, deadlineMs, admitCiRepair, allowance, 'reconcile');
  const sourceStepId = await sourceOccurrence(run, deps);
  const repair = deps.repair;
  const gate = (deps.repairLane || (repair && repair.legacyAdmission !== false)) && admitCiRepair && run.currentStep === 'pr.human_review'
    ? await deps.runs.findLatestOpenRunStep?.({ runId: run.id, step: 'pr.human_review' }) : undefined;
  // An open observation can only settle the publishing occurrence we saw before provider I/O.
  const publishing = repair !== undefined && run.currentStep === 'pr.finalize'
    ? findCurrentRepair(await repair.repository.listByRun(run.id, run.tenant)) : undefined;
  const generation = gate ? deps.repairLane?.nextReadGeneration(gate) : undefined;
  const observation = await readPullRequest(run, pr, deps, true, deadlineMs, gate != null);
  if (observation.kind !== 'observed') {
    if (gate && generation !== undefined) await deps.repairLane?.accept(run, pr, gate, observation, generation, deadlineMs, allowance);
    return observation;
  }
  const { facts, failures, repository } = observation;
  const { state } = facts;
  if (!exactRepairBinding(facts, pr, repository)) return unavailablePullRequest;
  if ((deps.now ?? Date.now)() >= deadlineMs) return unavailablePullRequest;
  if (state === 'open') {
    if (pr.state === 'merged') return unavailablePullRequest;
    if (run.terminal) return { kind: 'open' };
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

  const commit = async (applyDirective: ApplyDirective) => (deps.now ?? Date.now)() >= deadlineMs
    ? unavailablePullRequest : commitTrackedOutcome(run, pr, sourceStepId, observation, 'reconcile', applyDirective, deps);
  const result = deps.withRunMutation ? await deps.withRunMutation(pr, commit) : await commit(deps.applyDirective);
  return result.kind === 'refreshed' ? { kind: result.pullRequest.state }
    : result.kind === 'not_found' ? { kind: 'internal_failure' } : result;
}

// --- Targeted refresh ---

export interface RefreshPullRequestDependencies extends PullRequestLifecycleDependencies {
  readonly withRunMutation: WithRunMutation;
}

interface StoredPair {
  readonly run: Run;
  readonly pullRequest: PullRequest;
}

type MissingPair = { readonly kind: 'not_found'; readonly resource: 'run' | 'pull_request' };
type RefreshFailure = Exclude<PullRequestReadOutcome, { kind: 'observed' }> | MissingPair | PullRequestConflict;
export type RefreshPullRequestOutcome = ({ readonly kind: 'refreshed' } & StoredPair) | RefreshFailure;

async function loadPair(input: PullRequestRunKey, deps: PullRequestLifecycleDependencies): Promise<StoredPair | MissingPair> {
  const run = await deps.runs.findById(input.runId);
  if (run === null || run.tenant !== input.tenant) return { kind: 'not_found', resource: 'run' };
  const pullRequest = await deps.pullRequests.findByRun(input.runId);
  if (pullRequest === null || pullRequest.tenant !== input.tenant) return { kind: 'not_found', resource: 'pull_request' };
  return { run, pullRequest };
}

function completedPair(pair: StoredPair) {
  return pair.run.terminal && pair.run.currentStep === 'done' && pair.pullRequest.state === 'merged';
}

/** Shared terminal routing. A recognized specialized binding never falls through on mismatch. */
async function commitTrackedOutcome(
  run: Run, pr: PullRequest, sourceStepId: string | null, observation: Extract<PullRequestReadOutcome, { kind: 'observed' }>,
  source: TrackedSource, applyDirective: ApplyDirective, deps: PullRequestLifecycleDependencies
): Promise<RefreshPullRequestOutcome> {
  const pair = await loadPair(pr, deps);
  if ('kind' in pair) return pair;
  const { facts, project, repository } = observation;
  const state = facts.state;
  if (!project) return { kind: 'internal_failure' };
  if (!exactRepairBinding(facts, pr, repository)) return unavailablePullRequest;
  if (completedPair(pair) && exactRepairBinding(facts, pair.pullRequest, repository)) return { kind: 'refreshed', ...pair };
  if (await deps.busy?.(pair.run, true)) return prConflict('run_busy');
  if (!eligibleForPullRequestCompletion(pair.run) || pair.run.currentStep !== run.currentStep ||
      pair.run.terminal !== run.terminal || await sourceOccurrence(pair.run, deps) !== sourceStepId ||
      !samePullRequest(pair.pullRequest, pr) || !await pullRequestTargetCurrent(run, project, deps)) return prConflict('binding_changed');

  if (state === 'merged' && !validMergeTime(facts.mergedAt)) return unavailablePullRequest;
  if (state === 'open') {
    if (await deps.busy?.(pair.run)) return prConflict('run_busy');
    return pr.state === 'merged' ? unavailablePullRequest : { kind: 'refreshed', ...pair };
  }
  if (pr.state === 'merged' && state === 'closed') return unavailablePullRequest;
  if (state === 'merged') {
    const lane = await deps.repairLane?.terminal(pair.run, pr, facts, source, sourceStepId);
    if (lane && lane !== true) return lane;
    if (!lane) {
      const attempt = (await deps.repair?.repository.listByRun(run.id, run.tenant))?.find(row => row.currentStepId !== null);
      if (!attempt) return completeKnownMerge({ run, project, facts, expectedPullRequest: pr, sourceStepId, source }, deps);
      const now = (deps.clock ?? systemClock)();
      const initialCheckpoint = trackedMergeCheckpoint(run, pr, sourceStepId, facts, now, source);
      if (attempt.pullRequestId !== pr.id || attempt.currentStepId !== sourceStepId || await deps.repair?.move({
        from: attempt, state: 'superseded', now, prTerminal: 'merged', nextStep: 'done', stopCode: 'repair_pr_merged', initialCheckpoint,
        ...(pr.state !== 'open' ? { expectedMergePr: pr } : {})
      }) == null) return prConflict('binding_changed');
    }
    const updated = await loadPair(pr, deps);
    return 'kind' in updated ? updated : { kind: 'refreshed', ...updated };
  }

  if (run.currentStep === 'pr.human_review' && await deps.busy?.(pair.run)) return prConflict('run_busy');
  const pullRequest = pr.state === 'closed' ? pr : await deps.pullRequests.updateState({
    runId: pr.runId, tenant: pr.tenant, state, expectedState: 'open', updatedAt: (deps.clock ?? systemClock)()
  });
  if (!run.terminal && run.currentStep === 'pr.human_review') {
    const result = await applyDirective({ runId: run.id, tenant: run.tenant, origin: 'system', directive: 'fail',
      reason: closedWithoutMerge, ...(sourceStepId ? { expectedStepId: sourceStepId } : {}) });
    return { kind: 'refreshed', run: result.run, pullRequest };
  }
  return { kind: 'refreshed', run: pair.run, pullRequest };
}

export async function refreshPullRequest(input: PullRequestRunKey, deps: RefreshPullRequestDependencies): Promise<RefreshPullRequestOutcome> {
  try {
    const start = await deps.withRunMutation(input, async () => {
      const pair = await loadPair(input, deps);
      if ('kind' in pair) return pair;
      if (completedPair(pair)) return { kind: 'refreshed', ...pair } as const;
      if (!eligibleForPullRequestCompletion(pair.run)) return prConflict('run_ineligible');
      if (await deps.busy?.(pair.run, true)) return prConflict('run_busy');
      return { kind: 'read', pair, sourceStepId: await sourceOccurrence(pair.run, deps) } as const;
    });
    if (start.kind !== 'read') return start;
    const { run, pullRequest } = start.pair;
    const deadline = (deps.now ?? Date.now)() + 15_000;
    const allowance = { remainingMs: 0 };
    const recovery = await deps.reconcileRecovery?.(run, pullRequest, deadline, allowance, 'refresh');
    const specialized = recovery ?? (pullRequest.publicationStage === 'draft'
      ? await deps.reconcileDraft?.(run, pullRequest, deadline, false, allowance, 'refresh') : undefined);
    if (specialized) {
      if (specialized.kind === 'read_failed' || specialized.kind === 'internal_failure') return specialized;
      const pair = await loadPair(input, deps);
      if ('kind' in pair) return pair;
      if (specialized.kind === 'conflict' && !(completedPair(pair) && pair.pullRequest.provider === pullRequest.provider &&
          pair.pullRequest.number === pullRequest.number && pair.pullRequest.url.toLowerCase() === pullRequest.url.toLowerCase())) return specialized;
      return { kind: 'refreshed', ...pair };
    }
    const observation = await readPullRequest(run, pullRequest, deps, true, deadline);
    if (observation.kind !== 'observed') return observation;
    return await deps.withRunMutation(input, async apply => (deps.now ?? Date.now)() >= deadline ? unavailablePullRequest
      : commitTrackedOutcome(run, pullRequest, start.sourceStepId, observation, 'refresh', apply, deps));
  } catch {
    return { kind: 'internal_failure' };
  }
}

const issueUrlPattern = /^https:\/\/github\.com\/([A-Za-z0-9-]+\/[A-Za-z0-9_.-]+)\/issues\/([1-9][0-9]*)$/u;
function sameGitHubIssue(a: string, b: string) {
  const tracked = issueUrlPattern.exec(a);
  const reported = issueUrlPattern.exec(b);
  return tracked !== null && reported !== null && tracked[0] === a && reported[0] === b &&
    tracked[1]!.toLowerCase() === reported[1]!.toLowerCase() && tracked[2] === reported[2];
}

export async function linkMergedPullRequest(
  input: PullRequestRunKey & { url: string },
  deps: RefreshPullRequestDependencies,
  workspaces?: RunWorkspaceMetadataRepository
): Promise<RefreshPullRequestOutcome> {
  const requested = parseGitHubPullRequestUrl(input.url);
  if (!requested) throw new Error('Invalid link URL.'); // Service validates before entering the lifecycle.
  const matchesRequest = (pr: PullRequest | null) =>
    pr?.provider === 'github' && pr.number === requested.number && pr.url.toLowerCase() === input.url.toLowerCase();
  const start = await deps.withRunMutation(input, async () => {
    const run = await deps.runs.findById(input.runId);
    if (!run || run.tenant !== input.tenant) return { kind: 'not_found', resource: 'run' } as const;
    const pr = await deps.pullRequests.findByRun(run.id);
    if (pr && pr.tenant !== input.tenant) return { kind: 'internal_failure' } as const;
    if (run.terminal && run.currentStep === 'done' && pr?.state === 'merged' && matchesRequest(pr)) {
      return { kind: 'refreshed', run, pullRequest: pr } as const;
    }
    if (!run.terminal || !eligibleForPullRequestCompletion(run)) return prConflict('run_ineligible');
    if (await deps.busy?.(run)) return prConflict('run_busy');
    const project = await resolvePublicationProject(run, deps);
    const branch = (await workspaces?.findByRunId(run.id))?.workspaceHandle;
    return { kind: 'read', run, pr, project, branch, sourceStepId: await sourceOccurrence(run, deps) } as const;
  });
  if (start.kind !== 'read') return start;
  const { run, pr, project, branch, sourceStepId } = start;
  const repository = repositorySlug(project.hostRepository).toLowerCase();
  if (project.hostRepository.provider !== 'github' || repository !== requested.repository) return prConflict('wrong_repository');

  const deadline = (deps.now ?? Date.now)() + 15_000;
  const observed = await readPullRequest(run, requested, deps, true, deadline, false, undefined, undefined, { project, withClosingIssues: true });
  if (observed.kind !== 'observed') return observed;
  const facts = observed.facts;
  const identity = parseGitHubPullRequestUrl(facts.url);
  if (!identity || identity.number !== requested.number) return unavailablePullRequest;
  if (identity.repository !== repository) return prConflict('wrong_repository');
  if (facts.state !== 'merged') return prConflict('pr_not_merged');
  if (!facts.baseBranch || !validMergeTime(facts.mergedAt)) return unavailablePullRequest;
  if (facts.baseBranch !== initialPullRequestBase) return prConflict('wrong_base_branch');
  const issue = run.trackedIssue?.url;
  const issueMatch = issue !== undefined && facts.closingIssueUrls?.some(url => sameGitHubIssue(issue, url));
  if (!issueMatch && (!branch || facts.branch !== branch || facts.headRepository?.toLowerCase() !== repository)) return prConflict('work_not_proven');

  if (pr && !matchesRequest(pr)) {
    const previous = await readPullRequest(run, pr, deps, true, deadline, false, undefined, undefined, { project });
    if (previous.kind !== 'observed' || !exactRepairBinding(previous.facts, pr, repository)) return unavailablePullRequest;
    if (previous.facts.state === 'merged' || pr.state === 'merged') return prConflict('previous_pr_merged');
  }
  return deps.withRunMutation(input, async () => {
    if ((deps.now ?? Date.now)() >= deadline) return unavailablePullRequest;
    const live = await deps.runs.findById(run.id);
    const current = await deps.pullRequests.findByRun(run.id);
    if (live?.tenant === run.tenant && live.terminal && live.currentStep === 'done' && current?.tenant === run.tenant &&
        current.state === 'merged' && matchesRequest(current)) return { kind: 'refreshed', run: live, pullRequest: current };
    if (!live || live.tenant !== run.tenant || live.currentStep !== run.currentStep || !live.terminal ||
        !samePullRequest(current, pr) || await sourceOccurrence(live, deps) !== sourceStepId ||
        !await pullRequestTargetCurrent(run, project, deps)) return prConflict('binding_changed');
    return completeKnownMerge({ run, sourceStepId, expectedPullRequest: pr, project, facts, source: 'link',
      ...(!issueMatch && branch ? { expectedBranch: branch } : {}) }, deps);
  });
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
      // Ordinary closed rows are refreshable by ID, but are never polled in batch.
      if (pr.state === 'closed') continue;
      const run = await deps.runs.findById(pr.runId);
      if (run === null || run.tenant !== pr.tenant || !eligibleForPullRequestCompletion(run)) continue;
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
      case 'conflict':
        if (outcome.reason === 'run_busy') break;
        failed += 1;
        break;
      case 'read_failed':
      case 'internal_failure':
        failed += 1;
        break;
    }
  }

  return { checked, merged, closed, failed, timedOut };
}
