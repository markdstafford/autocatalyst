import { docsStepLabel } from './docs-review-state.js';
import { verificationStepLabels } from './verification-evidence.js';
import type { RunStep, RunSystemActivity } from '@autocatalyst/api-contract';

type RepairActivity = Extract<RunSystemActivity, { kind: 'repair_trigger' | 'repair_attempt' | 'repair_round' | 'repair_observation_health' | 'repair_ci_settling' | 'repair_ci_rerun' }>;
function isLaneActivity(entry: RunSystemActivity): entry is RepairActivity {
  return entry.kind === 'repair_ci_settling' || entry.kind === 'repair_ci_rerun' || entry.kind === 'repair_observation_health' || entry.kind === 'repair_trigger' || entry.kind === 'repair_attempt' || entry.kind === 'repair_round';
}
type PrActivity = Extract<RunSystemActivity, { kind: 'integration' | 'ci_decision' | 'ci_guidance' | 'ci_outcome' }>;
type PrTerminalActivity = Extract<RunSystemActivity, { kind: 'pull_request_merged' | 'pull_request_closed' }>;
const isTerminalActivity = (entry: RunSystemActivity): entry is PrTerminalActivity =>
  entry.kind === 'pull_request_merged' || entry.kind === 'pull_request_closed';

function observedStepLabel(step: string) {
  switch (step) {
    case 'implementation.human_review': return 'Implementation review';
    case 'pr.human_review': return 'Pull request review';
    case 'spec.human_review': return 'Spec review';
    case 'failed': return 'Failed';
    case 'canceled': return 'Canceled';
    default: return verificationStepLabels[step] ?? docsStepLabel(step);
  }
}

function PrOutcome({ entry }: { entry: PrTerminalActivity }) {
  return <div>
    <p className="font-medium">
      {entry.kind === 'pull_request_merged' && entry.source === 'link' ? 'Linked merged ' : ''}
      <a href={entry.url} target="_blank" rel="noreferrer" className="text-primary underline">PR #{entry.number}</a>
      {entry.kind === 'pull_request_closed' ? ' closed without merging' : <>
        {entry.source !== 'link' ? ' merged' : ''} · observed at {observedStepLabel(entry.sourceStep)}
      </>}
    </p>
    <p className="text-subtext"><CiDeadline deadlineAt={entry.timestamp} /></p>
    {entry.kind === 'pull_request_merged' && entry.previousPullRequest ?
      <a href={entry.previousPullRequest.url} target="_blank" rel="noreferrer" className="text-primary underline">
        Previous PR #{entry.previousPullRequest.number}
      </a> : null}
  </div>;
}

const short = (sha: string) => sha.slice(0, 12);
const integrationReasons = {
  binding_unavailable: 'The project repository or credential could not be resolved.',
  target_unavailable: 'The remote target ref could not be read.',
  workspace_not_ready: 'The run branch was missing, dirty, or busy.',
  attestation_missing: 'The publication candidate did not have a matching review.',
  target_changed: 'The remote target changed after final review.',
  candidate_changed: 'The local candidate no longer matched final review.',
  push_unverified: 'The source ref could not be verified at the published commit.'
} satisfies Record<NonNullable<Extract<RunSystemActivity, { kind: 'integration' }>['safeReason']>, string>;
const stopped: Partial<Record<PrActivity['code'], string>> = {
  repair_remote_changed: 'The remote pull request changed; no overwrite was attempted.',
  repair_remote_unverified: 'The current pull request could not be verified.',
  repair_workspace_not_ready: 'The run branch was missing, dirty, busy, or not at the expected commit.',
  repair_implementation_failed: 'Implementation could not complete.',
  repair_human_docs_changed: 'The fix requires edits to human-owned docs or a frozen spec.',
  repair_final_review_blocked: 'Final review blocked publication.',
  repair_final_review_failed: 'Final review could not be completed.',
  repair_integration_conflict: 'Integration with the target conflicted.',
  repair_target_verification_failed: 'The target could not be verified.',
  repair_publication_refresh_exhausted: 'The target changed after two publication refreshes.',
  repair_candidate_changed: 'The reviewed candidate changed.',
  repair_execution_failed: 'The repair encountered a technical failure.',
  repair_no_change: 'The integrated tree did not change; nothing was pushed.',
  repair_push_unverified: 'The push outcome could not be verified. Check the existing pull request before continuing.',
  repair_interrupted: 'The previous repair owner was interrupted; this attempt was not replayed.',
  repair_pr_merged: 'The pull request merged; the repair was superseded.',
  repair_pr_closed: 'The pull request closed; the repair was superseded.',
  repair_canceled: 'The repair was canceled.'
};

function label(entry: PrActivity) {
  switch (entry.code) {
    case 'pr_integration_conflict': return `PR not opened: integration conflict with ${entry.base}.`;
    case 'pr_target_verification_failed': return 'PR not opened: target could not be verified.';
    case 'pr_publication_refresh_exhausted': return 'PR not opened: publication candidate could not be verified after 2 refreshes.';
    case 'pr_publication_refreshed': return 'Publication candidate invalidated; reviewing again.';
    case 'pr_target_integrated': return `Reviewed against the fetched ${entry.base} target.`;
    case 'pr_integration_workspace_unavailable': return 'PR not opened: the local run workspace was not ready.';
    case 'pr_publication_candidate_changed': return 'PR not opened: unexpected changes invalidated final review.';
    case 'pr_publication_push_unverified': return 'PR not opened: the source push could not be verified.';
    case 'repair_queued': return `CI repair ${entry.ordinal} of ${entry.limit} queued.`;
    case 'repair_needs_guidance': return `CI repair ${entry.ordinal} of ${entry.limit} needs guidance.`;
    case 'repair_disabled': return 'Required CI failed; automatic repair is disabled (limit 0).';
    case 'repair_budget_exhausted': return `Required CI failed; automatic repair limit reached (limit ${entry.limit}, ${entry.admittedCount ?? entry.limit} admitted).`;
    case 'repair_unverified_provenance': return `Required CI failed on ${short(entry.headSha)}; Autocatalyst has no verified publication record for this commit. No repair queued.`;
    case 'repair_failure_cleared': return `Automatic repair stopped: no required failure remains on ${short(entry.headSha)}.${entry.requiredPending ? ' A required check is pending.' : ''} This attempt counts and this head will not be queued again.`;
    case 'repair_pushed': return `Repair pushed; waiting for checks on ${short(entry.publishHeadSha ?? entry.headSha)}.`;
    default: return `Automatic repair stopped: ${stopped[entry.code] ?? 'Publication was blocked.'}`;
  }
}

export function PrSystemActivity({ step, hideCiWait = false }: { step: RunStep; hideCiWait?: boolean }) {
  const repair = step.systemActivity?.filter(isLaneActivity)
    .filter(entry => entry.kind !== 'repair_ci_settling' || (!hideCiWait && step.endedAt === null))
    .map(entry => entry.kind === 'repair_ci_rerun' && isCiRerunWaiting(entry) && (hideCiWait || step.endedAt !== null)
      ? { ...entry, state: 'superseded' as const, reason: 'binding_changed' as const } : entry) ?? [];
  const entries = step.systemActivity?.filter((entry): entry is PrActivity =>
    !isLaneActivity(entry) && !isTerminalActivity(entry) && entry.kind !== 'docs' && entry.kind !== 'target_integration' && entry.kind !== 'project_verification');
  const outcomes = step.systemActivity?.filter(isTerminalActivity) ?? [];
  const note = step.prCiCoverage === 'ticker_disabled' || step.prCiCoverage === 'tenant_not_covered';
  if (step.prCiCoverage === undefined && (entries?.length ?? 0) === 0 && repair.length === 0 && outcomes.length === 0) return null;
  return <div className="space-y-2 break-words border-l border-border py-1 pl-3 ml-3">
    {step.prCiCoverage === 'enabled' ? <p className="text-subtext">Periodic CI watching is enabled for this run.</p> : null}
    {note ? <p className="text-subtext">Periodic CI watching is off for this run. Check CI on GitHub or ask an operator to enable watching for this tenant.</p> : null}
    {outcomes.map(entry => <PrOutcome key={entry.key} entry={entry} />)}
    {repair.map(entry => <RepairEntry key={entry.key} entry={entry} />)}
    {entries?.map(entry => <div key={entry.key} className="space-y-1">
      <p className="font-medium">{label(entry)}</p>
      {entry.kind === 'integration' ? <>
        <p className="text-subtext">
          {entry.repository ? `Repository ${entry.repository} · ` : ''}Run {step.runId}
          {entry.branch ? ` · Branch ${entry.branch}` : ''} · Target {entry.base}
          {entry.sourcePushed === true ? ' · Source ref previously pushed' :
            entry.code === 'pr_publication_push_unverified' ? ' · Source push unverified' :
              entry.sourcePushed === false ? ' · Source ref not pushed' : ''}
        </p>
        <p className="text-subtext">
          {entry.sourceSha ? `Source ${entry.sourceSha} · ` : ''}
          {entry.targetSha ? `Target ${entry.targetSha} · ` : ''}
          {entry.observedTargetSha ? `Observed target ${entry.observedTargetSha} · ` : ''}
          {entry.publishSha ? `Candidate ${entry.publishSha} · ` : ''}Refreshes {entry.refreshCount}
        </p>
        {entry.safeReason ? <p className="text-subtext">{integrationReasons[entry.safeReason]}</p> : null}
        {entry.code === 'pr_integration_conflict' ?
          <p>Ask an authorized host operator to locate the retained run branch, resolve and commit the conflict, and leave the workspace clean before you use Resume. If the branch expired, Resume cannot recover it.</p> : null}
        {entry.code === 'pr_target_verification_failed' ? <p>Restore target access, then use Resume.</p> : null}
        {entry.code === 'pr_publication_refresh_exhausted' ? <p>Wait for the target to stabilize, then use Resume.</p> : null}
      </> : <>
        <p className="text-subtext">{entry.ordinal !== undefined ? `Attempt ${entry.ordinal} of ${entry.limit} · ` : ''}Failed head {short(entry.headSha)}</p>
        {entry.checks.length > 0 ? <ul className="list-inside list-disc">{entry.checks.map(check => <li key={check.id}>{check.name} · {check.conclusion}</li>)}</ul> : null}
        {entry.prUrl ? <a href={entry.prUrl} target="_blank" rel="noreferrer" className="text-primary underline">Open existing pull request on GitHub</a> : null}
        {entry.kind === 'ci_outcome' && entry.workspaceHold ?
          <p>The workspace is held. Ask an authorized host operator to confirm that old workers have exited before salvaging local work.</p> : null}
        {entry.kind === 'ci_outcome' && entry.findings?.map((finding, i) => <p key={i}>{finding.severity}: {finding.summary}</p>)}
      </>}
      {'paths' in entry && entry.paths?.length ? <ul className="list-inside list-disc">{entry.paths.map(path => <li key={path}>{path}</li>)}</ul> : null}
      {'cleanup' in entry && entry.cleanup ? <p>{entry.cleanup === 'restored' ? 'The original local head was restored.' : 'Merge cleanup needs authorized host inspection.'}</p> : null}
    </div>)}
  </div>;
}

function RepairEntry({ entry }: { entry: RepairActivity }) {
  if (entry.kind === 'repair_observation_health') return <p>{entry.status === 'external_head'
    ? 'The observed PR head is not a verified run-owned publication. No repair write was authorized.'
    : 'Check or target observation unavailable; this is not a passing result.'}</p>;
  if (entry.kind === 'repair_ci_settling') return <p>CI repair is waiting for checks on {short(entry.headSha)} to finish.
    {' '}A later reconciliation can queue repair with the known failures at or after <CiDeadline deadlineAt={entry.deadlineAt} />.</p>;
  if (entry.kind === 'repair_ci_rerun') return <div>
    <CiRerunStatus entry={entry} />
    <p className="text-subtext">Head {short(entry.headSha)}</p>
    <details><summary>First CI failures</summary>
      <ul className="list-inside list-disc">{entry.firstFailures.map(check => <li key={check.id}>
        {check.name} · {check.conclusion}
        {check.output.status === 'available' ? <>
          <pre className="whitespace-pre-wrap break-words">{check.output.text}</pre>
          {check.output.truncated ? <p>Excerpt shortened.</p> : null}
        </> : <p>Output unavailable: {check.output.reason.replaceAll('_', ' ')}.</p>}
      </li>)}</ul>
    </details>
  </div>;
  if (entry.kind === 'repair_trigger') {
    const cause = { verification_failed: 'Project verification failed', merge_conflict: 'Local integration conflict',
      ci_failure: 'PR checks failed', pr_conflict: 'PR conflicts with the target', human_feedback: 'Changes requested at PR review' }[entry.cause];
    const description = entry.code === 'repair_disabled' ? 'CI repair disabled — limit is 0'
      : entry.code === 'repair_budget_exhausted' ? 'CI repair limit reached for this PR' : 'Repair queued';
    return <div><p>{cause} · {description}</p>
      {entry.headSha ? <p className="text-subtext">Head {short(entry.headSha)}</p> : null}
      {entry.ciSettleTimeout ? <p>Repair queued with known failures; some checks were still pending when the settle deadline expired.
        {' '}Settle deadline: <CiDeadline deadlineAt={entry.ciSettleTimeout.deadlineAt} />.</p> : null}
      {entry.ciRerunTimeout ? <p>Repair queued after the CI rerun window expired.
        {' '}Rerun deadline: <CiDeadline deadlineAt={entry.ciRerunTimeout.deadlineAt} />.</p> : null}
      {entry.checks?.length ? <ul className="list-inside list-disc">
        {entry.checks.map(check => <li key={check.id}>{check.name} · {check.conclusion}</li>)}
      </ul> : null}
    </div>;
  }
  if (entry.kind === 'repair_round') return <p>Attempt {entry.attempt} of {entry.cap} · Implementer and reviewer round {entry.round} · {entry.outcome.replaceAll('_',' ')}</p>;
  const title = { queued: 'Queued', claimed: 'Running', awaiting_human: 'Waiting for renewed human approval',
    publishing: 'Waiting for head confirmation', failed: 'Retrying', succeeded: 'Succeeded', stopped: 'Stopped before publication',
    superseded: 'Superseded' }[entry.state];
  return <div><p>Repair attempt {entry.attempt} of {entry.cap} · {title}</p>
    {entry.reason ? <p>{entry.reason === 'repair_exhausted' ? 'Repair attempt limit exhausted.' : entry.reason.replaceAll('_',' ')}</p> : null}
    {entry.lastReason ? <p>Last failure: {entry.lastReason.replaceAll('_',' ')}</p> : null}
    {entry.sessionFailures?.length ? <ul className="list-inside list-disc">
      {entry.sessionFailures.map((session, index) => <li key={index}>
        Round {session.round} · {session.role} {session.retry ? 'retry ' + session.retry : 'session'} failed · {session.reason.replaceAll('_',' ')}
      </li>)}
    </ul> : null}
    {entry.workspaceHold ? <p>Workspace held for host inspection.</p> : null}
  </div>;
}

export function CiDeadline({ deadlineAt }: { deadlineAt: string }) {
  return <time dateTime={deadlineAt}>{new Date(deadlineAt).toLocaleString()}</time>;
}

export type CiRerunActivity = Extract<RunSystemActivity, { kind: 'repair_ci_rerun' }>;
export function isCiRerunWaiting(entry: CiRerunActivity): boolean {
  return entry.state === 'waiting_for_workflow' || entry.state === 'waiting_for_start' || entry.state === 'running';
}
const rerunReasons: Record<NonNullable<CiRerunActivity['reason']>, string> = {
  unsupported_host: 'The code host does not support automatic CI reruns.',
  ineligible_check: 'Not all selected failures support a failed-jobs rerun.',
  multiple_workflows: 'The selected failures span more than one workflow.',
  execution_unverified: 'Autocatalyst could not verify the workflow and selected jobs.',
  workflow_unfinished: 'The original workflow did not finish before the settle deadline.',
  already_rerun: 'The workflow already reran, but Autocatalyst could not link that attempt to the original selected failures.',
  access_denied: 'The code host denied the rerun. Check the project credential’s Actions permissions.',
  rate_limited: 'Code host rate-limited the CI rerun request.',
  resource_unavailable: 'The workflow was unavailable for rerun.',
  request_refused: 'The code host refused the rerun request.',
  not_started: 'The CI rerun did not start before the deadline.',
  not_finished: 'The selected CI results did not resolve before the rerun deadline.',
  verification_unavailable: 'The rerun deadline expired, but Autocatalyst could not verify the outcome.',
  binding_changed: 'The PR review gate, head or check selection changed.',
  conflict: 'The PR conflicts with its target.',
  run_ended: 'The run or pull request ended.',
  repair_unavailable: 'Automatic CI repair is no longer available for this head.'
};
export function CiRerunStatus({ entry }: { entry: CiRerunActivity }) {
  const message = {
    waiting_for_workflow: 'Waiting for the workflow to finish before requesting a CI rerun',
    waiting_for_start: 'Waiting for the CI rerun to start',
    running: 'CI rerun in progress',
    passed: 'CI passed after a rerun. No repair started.',
    failed_again: 'Selected checks failed again after the CI rerun.',
    bypassed: 'CI rerun skipped.',
    timed_out: 'CI rerun window expired.',
    not_cleared: 'The CI rerun did not verify a pass.',
    superseded: 'Autocatalyst stopped waiting for the CI rerun.'
  }[entry.state];
  return <p>{message}{isCiRerunWaiting(entry) && entry.deadlineAt
    ? <> · Deadline <CiDeadline deadlineAt={entry.deadlineAt} />.</> : null}
    {entry.source === 'host_observed' ? ' Rerun observed on the code host.' : null}
    {entry.reason ? ' ' + rerunReasons[entry.reason] : null}
    {entry.state === 'bypassed' ? ' Autocatalyst will not request it again for this commit.' : null}
  </p>;
}
