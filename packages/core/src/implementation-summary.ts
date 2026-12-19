import { convergenceRoundRecordSchema, type ConvergenceRoundRecord, type JsonValue, type RunStep } from '@autocatalyst/api-contract';
import type { RepairDecision } from './pr-ci-repair.js';
import { repairOccurrence } from './repair-lane.js';
import { withoutConvergenceNotes } from './review-notes.js';

export interface ImplementationSummaryRoundInput {
  readonly fixSummary?: string;
  readonly changedFiles?: readonly string[];
  readonly validation?: readonly string[];
  readonly followUps?: readonly string[];
  readonly nonGoals?: readonly string[];
}

export interface CumulativeImplementationSummary {
  readonly kind: 'cumulative_implementation_summary';
  readonly cumulativeSummary: string;
  readonly changedFiles: readonly string[];
  readonly validationSummary: readonly string[];
  readonly followUps: readonly string[];
  readonly nonGoals: readonly string[];
  readonly sourceRoundCount: number;
  readonly completedAt: string;
}

export interface BuildHandoffOccurrence {
  readonly index: number;
  readonly summary?: CumulativeImplementationSummary;
  readonly unavailable?: true;
}

/** This intent belongs to the checkpoint of the one destination occurrence, not the run. */
export function hasFreshBuildIntent(value: JsonValue | null): boolean {
  return checkpointObject(value)?.['firstBuildConversation'] === 'fresh';
}

export function publicBuildCheckpoint(value: JsonValue | null): JsonValue | null {
  value = withoutConvergenceNotes(value);
  const fields = checkpointObject(value);
  if (!fields || !['firstBuildConversation', 'buildPauseBasis', 'buildPauseCommitSha', 'buildPauseVerification', 'completedBuildReview'].some(key => Object.hasOwn(fields, key))) return value;
  const publicFields = { ...fields };
  delete publicFields['buildPauseBasis'];
  delete publicFields['buildPauseCommitSha'];
  delete publicFields['buildPauseVerification'];
  delete publicFields['firstBuildConversation'];
  delete publicFields['completedBuildReview'];
  return publicFields;
}

function checkpointObject(value: JsonValue | null): Readonly<Record<string, JsonValue>> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Readonly<Record<string, JsonValue>> : undefined;
}

function hasSummaryShape(value: unknown): value is CumulativeImplementationSummary {
  if (!isCumulativeImplementationSummary(value)) return false;
  const strings = (items: unknown) => Array.isArray(items) && items.every(item => typeof item === 'string');
  return typeof value.cumulativeSummary === 'string' && strings(value.changedFiles) &&
    strings(value.validationSummary) && strings(value.followUps) && strings(value.nonGoals) &&
    Number.isSafeInteger(value.sourceRoundCount) && value.sourceRoundCount > 0 &&
    typeof value.completedAt === 'string' && Number.isFinite(Date.parse(value.completedAt));
}

export function normalBuildHistory(current: RunStep, steps: readonly RunStep[], repairs: readonly RepairDecision[], tenant: string): RunStep[] {
  const history = steps.filter(step => step.runId === current.runId && step.occurrence.index < current.occurrence.index);
  const byId = new Map(history.map(step => [step.id, step.occurrence.index]));
  const lastPlan = history.reduce((index, step) => step.step === 'implementation.plan'
    ? Math.max(index, step.occurrence.index) : index, -1);
  const legacy = repairs.filter(row => row.tenant === tenant && row.runId === current.runId).map(row => ({
    start: row.repairStepId ? byId.get(row.repairStepId) : undefined,
    end: row.outcomeStepId ? byId.get(row.outcomeStepId) : undefined,
    firstId: row.repairStepId, lastId: row.outcomeStepId
  }));
  return history.filter(step => step.step === 'implementation.build' && step.occurrence.index > lastPlan &&
    !repairOccurrence(step) && !legacy.some(({ start, end, firstId, lastId }) =>
      step.id === firstId || step.id === lastId ||
      (start !== undefined && end !== undefined && step.occurrence.index >= start && step.occurrence.index <= end)))
    .sort((a, b) => b.occurrence.index - a.occurrence.index);
}

export function readStoredBuildSummary(step: RunStep): CumulativeImplementationSummary | undefined {
  const checkpoint = checkpointObject(step.checkpointResult);
  const value = checkpoint?.['cumulativeSummary'];
  const rounds = checkpoint?.['rounds'];
  return hasSummaryShape(value) && typeof value.cumulativeSummary === 'string' && value.cumulativeSummary.trim() &&
    Array.isArray(rounds) && rounds.length === value.sourceRoundCount &&
    rounds.every(round => convergenceRoundRecordSchema.safeParse(round).success) ? value : undefined;
}

/** Project one durable snapshot; never combine the stored fold with its source rounds. */
export function readBuildHandoffOccurrence(step: RunStep, current: boolean): BuildHandoffOccurrence | undefined {
  const index = step.occurrence.index;
  const checkpoint = checkpointObject(step.checkpointResult);
  const rawRounds = checkpoint?.['rounds'];
  const stored = checkpoint?.['cumulativeSummary'];
  const rounds = Array.isArray(rawRounds) ? rawRounds.flatMap(round => {
    const parsed = convergenceRoundRecordSchema.safeParse(round);
    return parsed.success ? [parsed.data] : [];
  }) : [];
  const hasEvidence = (summary: CumulativeImplementationSummary) =>
    [summary.cumulativeSummary, ...summary.changedFiles, ...summary.validationSummary, ...summary.followUps, ...summary.nonGoals]
      .some(value => value.trim().length > 0);
  const summary = hasSummaryShape(stored) && hasEvidence(stored) &&
      (rawRounds === undefined || (Array.isArray(rawRounds) && stored.sourceRoundCount === rawRounds.length))
    ? stored
    : rounds.length > 0
      ? buildCumulativeImplementationSummary({ rounds: buildImplementationSummaryRoundInputs(rounds),
        completedAt: step.endedAt ?? step.startedAt })
      : undefined;
  if (summary && hasEvidence(summary)) {
    return { index, summary, ...((Array.isArray(rawRounds) && rawRounds.length !== rounds.length && summary !== stored)
      ? { unavailable: true } : {}) };
  }
  if (!current || stored !== undefined || (rawRounds !== undefined && (!Array.isArray(rawRounds) || rawRounds.length > 0)) ||
      (checkpoint?.['kind'] === 'convergence_review' && !Array.isArray(rawRounds))) {
    return { index, unavailable: true };
  }
  return undefined;
}

export function isCumulativeImplementationSummary(value: unknown): value is CumulativeImplementationSummary {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as CumulativeImplementationSummary).kind === 'cumulative_implementation_summary'
  );
}

export class MissingCumulativeImplementationSummaryError extends Error {
  readonly code = 'missing_cumulative_implementation_summary';
  constructor(message = 'Cumulative implementation summary is required but was not found.') {
    super(message);
    this.name = 'MissingCumulativeImplementationSummaryError';
  }
}

export function requireCumulativeImplementationSummary(value: unknown): CumulativeImplementationSummary {
  if (!isCumulativeImplementationSummary(value)) {
    throw new MissingCumulativeImplementationSummaryError();
  }
  return value;
}

export function normalizeRepositoryPath(path: string): string | null {
  const normalized = path.replace(/\\/gu, '/').replace(/^\.\//u, '').trim();
  if (normalized.length === 0) return null;
  if (normalized.startsWith('/')) return null;
  const segments = normalized.split('/');
  if (segments.some((segment) => segment.length === 0 || segment === '.' || segment === '..')) return null;
  return segments.join('/');
}

export function mergeChangedFiles(...sources: ReadonlyArray<readonly string[]>): readonly string[] {
  const paths = new Set<string>();
  for (const source of sources) {
    for (const path of source) {
      const normalized = normalizeRepositoryPath(path);
      if (normalized !== null) paths.add(normalized);
    }
  }
  return [...paths].sort((a, b) => a.localeCompare(b));
}

function formatPathList(paths: readonly string[]): string {
  if (paths.length === 1) return paths[0]!;
  if (paths.length === 2) return `${paths[0]!} and ${paths[1]!}`;
  return `${paths.slice(0, -1).join(', ')}, and ${paths[paths.length - 1]!}`;
}

export function summarizeChangedPaths(changedFiles: readonly string[]): string {
  const normalized = mergeChangedFiles(changedFiles);
  if (normalized.length === 0) return '';
  const listed = normalized.slice(0, 5);
  if (normalized.length <= 5) {
    return `Updates ${normalized.length === 1 ? listed[0] : `${normalized.length} files: ${formatPathList(listed)}`}.`;
  }
  return `Updates ${normalized.length} files including ${formatPathList(listed)}.`;
}

export function buildImplementationSummaryRoundInputs(
  rounds: readonly ConvergenceRoundRecord[]
): readonly ImplementationSummaryRoundInput[] {
  return rounds.map((round) => {
    const fixedSummaries = round.dispositions
      .filter((disposition) => disposition.disposition === 'fixed')
      .map((disposition) => disposition.summary.trim())
      .filter((summary) => summary.length > 0);
    const changedFiles = mergeChangedFiles(round.changedFilePaths ?? []);
    return {
      ...(fixedSummaries.length > 0 ? { fixSummary: fixedSummaries.join('; ') } : {}),
      ...(changedFiles.length > 0 ? { changedFiles } : {})
    };
  });
}

export function buildCumulativeImplementationSummary(input: {
  readonly rounds: readonly ImplementationSummaryRoundInput[];
  readonly completedAt: string;
}): CumulativeImplementationSummary {
  if (input.rounds.length === 0) {
    throw new MissingCumulativeImplementationSummaryError('At least one implementation round is required to build a cumulative summary.');
  }

  // Fold all rounds — append-and-reconcile, not replace
  const summaryParts: string[] = [];
  const changedFilesSet = new Set<string>();
  const validationSet = new Set<string>();
  const followUpsSet = new Set<string>();
  const nonGoalsSet = new Set<string>();

  for (const round of input.rounds) {
    if (round.fixSummary?.trim()) {
      summaryParts.push(round.fixSummary.trim());
    }
    for (const file of round.changedFiles ?? []) {
      changedFilesSet.add(file);
    }
    for (const v of round.validation ?? []) {
      validationSet.add(v);
    }
    for (const f of round.followUps ?? []) {
      followUpsSet.add(f);
    }
    for (const g of round.nonGoals ?? []) {
      nonGoalsSet.add(g);
    }
  }

  return {
    kind: 'cumulative_implementation_summary',
    cumulativeSummary: summaryParts.join('\n\n'),
    changedFiles: mergeChangedFiles([...changedFilesSet]),
    validationSummary: [...validationSet],
    followUps: [...followUpsSet],
    nonGoals: [...nonGoalsSet],
    sourceRoundCount: input.rounds.length,
    completedAt: input.completedAt
  };
}
