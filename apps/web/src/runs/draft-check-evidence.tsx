import { CiDeadline, CiRerunStatus, isCiRerunWaiting, type CiRerunActivity } from './pr-system-activity.js';
import type { DraftReview, PrCiCoverage, RunStep, RunSystemActivity } from '@autocatalyst/api-contract';

const failureRecovery = {
  disabled: 'Automatic repair is off. Rerun the check in GitHub if it can pass without a source change; otherwise cancel.',
  excluded: 'A failing check is excluded by the repair filter. Rerun it, or ask a maintainer to adjust the repair filter and request authorized reconciliation.',
  budget_exhausted: 'The repair budget is used. Rerun the check if it can pass without a source change; otherwise cancel.',
  already_attempted: 'This head already has a repair decision. Rerun the check if it can pass without a source change; otherwise cancel.',
  queued: 'Repair is queued for this commit.',
  not_requested: 'Check now only reads CI. An authorized operator can request batch reconciliation if periodic watching is off.',
  ineligible: 'No failing result qualifies for repair. Rerun the check if it can pass without a source change; otherwise cancel.'
} as const;

type CiWait = Extract<RunSystemActivity, { kind: 'repair_ci_settling' }> | CiRerunActivity;

export function draftCiWait(gate: RunStep): CiWait | undefined {
  const draft = gate.draftReview;
  if (gate.step !== 'implementation.human_review' || gate.endedAt !== null || !draft) return;
  return gate.systemActivity?.find((entry): entry is CiWait =>
    (entry.kind === 'repair_ci_rerun' && isCiRerunWaiting(entry) ||
     entry.kind === 'repair_ci_settling' && draft.ci?.state === 'failed' && draft.ci.repair === 'not_requested' &&
     draft.ci.checkedSha === draft.candidateSha) && entry.headSha === draft.candidateSha);

}

export function draftRepairUnavailable(gate: RunStep): boolean {
  return gate.systemActivity?.some(entry => entry.kind === 'repair_observation_health' && entry.status === 'unavailable') ?? false;
}

export function DraftCheckEvidence({ review, historical, invalidated, coverage, ciWait, repairUnavailable }: {
  review: DraftReview; historical?: boolean; invalidated?: boolean; coverage?: PrCiCoverage | undefined; ciWait?: CiWait | undefined; repairUnavailable?: boolean
}) {
  const ci = invalidated || review.ci?.checkedSha !== review.candidateSha ? undefined : review.ci;
  const wait = !historical && !invalidated && ciWait?.headSha === review.candidateSha &&
    (ciWait.kind === 'repair_ci_rerun' || !repairUnavailable && ci?.state === 'failed' && ci.repair === 'not_requested')
    ? ciWait : undefined;
  const state = invalidated || ci?.state === 'unavailable' ? 'Cannot verify checks' :
    ci?.state === 'passed' ? 'Required checks passed' : ci?.state === 'failed' ? 'Required checks did not pass' : 'Waiting for required checks';
  return (
    <div role={historical ? undefined : 'status'} className="mt-2 space-y-1 text-sm text-subtext">
      <p>{historical ? 'Historical CI · ' : ''}{state} · <code title={review.candidateSha} aria-label={review.candidateSha}>{review.candidateSha.slice(0, 10)}</code>
        {ci ? <> · <time dateTime={ci.observedAt}>{new Date(ci.observedAt).toLocaleString()}</time></> : null}
      </p>
      <ul>{review.requiredCheckNames.map(name => {
        const check = ci?.checks.find(check => check.name === name);
        return <li key={name}>{name}: {check?.outcomes.length ? check.outcomes.join(', ') : check?.state === 'missing' ? 'Not reported' : 'No current result'}</li>;
      })}</ul>
      {!historical && ci?.state !== 'passed' && coverage && coverage !== 'enabled' ? <p>
        {coverage === 'ticker_disabled' ? 'Periodic CI watching is off.' : 'Periodic CI watching does not cover this tenant.'}
        {!wait ? ' Check now reads CI; an authorized operator can request batch reconciliation for eligible failures.' : null}
      </p> : null}
      {historical ? null : wait?.kind === 'repair_ci_rerun' ? <CiRerunStatus entry={wait} /> : ci?.state === 'passed' ? null : invalidated || ci?.state === 'unavailable' ||
        (repairUnavailable && ci?.repair === 'not_requested')
        ? <p>Restore read access, then use Check now. For a changed binding or a held write, see Activity.</p>
        : wait ? <p>Automatic repair is waiting for checks to finish. Reconciliation will not queue repair while checks are still pending before <CiDeadline deadlineAt={wait.deadlineAt} />.</p>
        : ci?.state === 'failed' && ci.repair ? <p>{failureRecovery[ci.repair]}</p>
        : <p>The named checks must report on this commit. Restore missing checks in GitHub, then use Check now. If they cannot report on this commit, cancel.</p>}
    </div>
  );
}
