import type { Artifact, Run, RunStep, VerificationPhaseEvidence } from '@autocatalyst/api-contract';
import { normalBuildHistory, readStoredBuildSummary } from './implementation-summary.js';
import type { RepairDecision } from './pr-ci-repair.js';
import type { PublicationWorkspace } from './pr-publication.js';
import { phaseAttempt, samePhaseAttempt, pinDeclaration, repairHandoff, verificationCheckpoint, type VerificationRepairHandoff } from './run-verification.js';
import { parseSpecFrontmatter } from './spec-frontmatter.js';

type FailedCheck = Extract<VerificationRepairHandoff, { trigger: 'verification_failed' }>;

export interface RepairLocalLog {
  readonly source: 'original' | 'latest' | 'original and latest';
  readonly occurrenceId: string;
  readonly testedSha: string;
  readonly phase: Pick<VerificationPhaseEvidence, 'name' | 'phase' | 'commandIndex' | 'attempt' | 'exitCode' | 'signal' | 'termination'>;
  readonly command: string;
  readonly output?: string;
  readonly partial?: boolean;
  readonly tail?: string;
}

export interface RepairPromptEvidence {
  /** Bounded target-to-candidate excerpt captured before the first edit of this attempt. */
  readonly preRepairDiff?: string;
  readonly buildSummary?: string;
  readonly spec?: { readonly path: string; readonly sha: string; readonly criteria?: string };
  readonly localLogs: readonly RepairLocalLog[];
  readonly localLogRejected?: true;
}

/** Project explicit criteria sections and task-list criteria, not descriptions or planning instructions. */
export function acceptanceCriteria(markdown: string): string | undefined {
  const lines = markdown.replace(/^---\n[\s\S]*?\n---(?:\n|$)/u, '').split('\n');
  const result: string[] = [];
  let sectionDepth = 0;
  let taskDepth = 0;
  let listIndent: number | undefined;
  let fence: string | undefined;
  for (const line of lines) {
    const marker = /^\s*([`~]{3,})/u.exec(line)?.[1];
    if (marker) {
      if (!fence) fence = marker[0];
      else if (marker[0] === fence) fence = undefined;
      continue;
    }
    if (fence) continue;
    const heading = /^\s{0,3}(#{1,6})\s+(.+)$/u.exec(line);
    if (heading) {
      const depth = heading[1]!.length;
      if (sectionDepth && depth <= sectionDepth) sectionDepth = 0;
      if (taskDepth && depth <= taskDepth) taskDepth = 0;
      listIndent = undefined;
      if (/^acceptance criteria\b/iu.test(heading[2]!)) sectionDepth = depth;
      if (/^task list\b/iu.test(heading[2]!)) taskDepth = depth;
    }
    if (sectionDepth) {
      result.push(line);
      continue;
    }
    if (!taskDepth) continue;
    const criteria = /^(\s*)[-*+]\s+(?:\*\*)?Acceptance criteria(?:\*\*)?\s*:(?:\*\*)?/iu.exec(line);
    if (criteria) {
      listIndent = criteria[1]!.length;
      result.push(line);
    } else if (listIndent !== undefined && line.trim()) {
      if (line.search(/\S/u) <= listIndent) listIndent = undefined;
      else result.push(line);
    }
  }
  return result.join('\n').trim() || undefined;
}

export async function loadRepairPromptEvidence(input: {
  run: Run; step: RunStep; history: readonly RunStep[]; legacyRepairs: readonly RepairDecision[];
  workspace: PublicationWorkspace; baseline: string; artifact?: Artifact | null;
  original?: VerificationRepairHandoff; latest?: VerificationRepairHandoff;
  readSpec?: (path: string, ref: string) => Promise<string | null>;
  readLog?: (key: string) => Promise<Buffer | null>;
}): Promise<RepairPromptEvidence> {
  const { run, step, history, workspace, artifact } = input;
  const latestBuild = normalBuildHistory(step, history, input.legacyRepairs, run.tenant)
    .find(row => row.endedAt !== null && (row.checkpointResult as { outcome?: string } | null)?.outcome === 'converged');
  const buildSummary = latestBuild ? readStoredBuildSummary(latestBuild)?.cumulativeSummary : undefined;
  let spec: RepairPromptEvidence['spec'];
  if (artifact?.runId === run.id && artifact.tenant === run.tenant && artifact.canonicalRecord === 'file' &&
      artifact.cachedStatus !== 'superseded') {
    spec = { path: artifact.location, sha: input.baseline };
    try {
      const content = await input.readSpec?.(artifact.location, input.baseline);
      if (content && ['approved','complete'].includes(parseSpecFrontmatter(content).status)) {
        const criteria = acceptanceCriteria(content);
        if (criteria) spec = { ...spec, criteria };
      }
    } catch { /* Missing or invalid committed spec does not block repair. */ }
  }

  const selected = new Map<string, { handoff: FailedCheck; source: RepairLocalLog['source'] }>();
  let rejected = false;
  for (const [source, hint] of [['original', input.original], ['latest', input.latest]] as const) {
    if (hint?.trigger !== 'verification_failed') continue;
    const origin = history.find(row => row.id === hint.occurrenceId && row.runId === run.id &&
      row.endedAt !== null && row.occurrence.index < step.occurrence.index);
    const handoff = origin && repairHandoff(origin);
    if (handoff?.trigger !== 'verification_failed' || hint.runId !== run.id || handoff.placement !== hint.placement ||
        handoff.sourceSha !== hint.sourceSha || handoff.targetSha !== hint.targetSha || handoff.candidateSha !== hint.candidateSha ||
        handoff.repository !== hint.repository || handoff.branch !== hint.branch || handoff.base !== hint.base ||
        handoff.repository !== workspace.repository || handoff.branch !== workspace.branch || handoff.base !== workspace.base ||
        handoff.failedPhase.name !== hint.failedPhase.name || handoff.failedPhase.phase !== hint.failedPhase.phase ||
        !samePhaseAttempt(handoff.failedPhase, hint.failedPhase) || handoff.failedPhase.logKey !== hint.failedPhase.logKey ||
        (!!hint.initialFailedCheck !== !!handoff.initialFailedCheck) ||
        (hint.initialFailedCheck && handoff.initialFailedCheck &&
          (!samePhaseAttempt(hint.initialFailedCheck, handoff.initialFailedCheck) ||
            hint.initialFailedCheck.logKey !== handoff.initialFailedCheck.logKey))) {
      rejected = true;
      continue;
    }
    const key = [handoff.occurrenceId, handoff.failedPhase.commandIndex, handoff.failedPhase.phase, phaseAttempt(handoff.failedPhase)].join(':');
    selected.set(key, { handoff, source: selected.has(key) ? 'original and latest' : source });
  }
  const localLogs: RepairLocalLog[] = [];
  for (const { handoff, source } of selected.values()) {
    const checkpoint = verificationCheckpoint(history.find(row => row.id === handoff.occurrenceId && row.runId === run.id));
    const activity = checkpoint?.activity;
    const pin = checkpoint?.pin;
    const rows = handoff.initialFailedCheck ? [handoff.initialFailedCheck, handoff.failedPhase] : [handoff.failedPhase];
    for (const row of rows) {
      const { commandIndex, phase, name } = row;
      const entry = pin?.declaration?.[commandIndex];
      const command = phase === 'setup' ? entry?.setup?.command : entry?.command;
      const failed = activity?.phases?.find(item => samePhaseAttempt(item, row));
      if (!pin || pin.digest !== pinDeclaration(pin.declaration).digest || activity?.declarationDigest !== pin.digest ||
          activity.kind !== 'project_verification' || activity.testedSha !== handoff.candidateSha || !command ||
          entry?.name !== name || failed?.name !== name || failed.status !== 'failed' ||
          (failed.command !== undefined && failed.command !== command) || failed.logKey !== row.logKey) {
        rejected = true;
        continue;
      }
      if (localLogs.some(log => log.occurrenceId === handoff.occurrenceId && log.phase.commandIndex === commandIndex &&
          log.phase.phase === phase && (log.phase.attempt ?? 1) === phaseAttempt(row))) continue;
      const log = failed.logKey ? await input.readLog?.(failed.logKey).catch(() => null) : null;
      const { exitCode, signal, termination, tail, partial } = failed;
      localLogs.push({ source, occurrenceId: handoff.occurrenceId, testedSha: handoff.candidateSha, command,
        phase: { commandIndex, phase, name, ...(failed.attempt === undefined ? {} : { attempt: failed.attempt }),
          ...(exitCode !== undefined ? { exitCode } : {}),
          ...(signal !== undefined ? { signal } : {}), ...(termination ? { termination } : {}) },
        ...(log?.length ? { output: log.toString('utf8') } : {}), ...(partial ? { partial } : {}), ...(tail ? { tail } : {}) });
    }
  }
  return { localLogs, ...(rejected ? { localLogRejected: true } : {}), ...(spec ? { spec } : {}), ...(buildSummary ? { buildSummary } : {}) };
}
