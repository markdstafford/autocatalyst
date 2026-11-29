import type { DocsActivity, FeedbackResponse, Principal, RunStep } from '@autocatalyst/api-contract';
import { ControlPlaneClientError } from '@autocatalyst/sdk';

export const docsStepLabel = (step: string): string =>
  step === 'docs.update' ? 'Prepare documentation' : step === 'docs.human_review' ? 'Review documentation' : step;

export const docsActivityCopy: Record<DocsActivity['code'], string> = {
  docs_skipped_empty: 'Skipped — no human-owned documentation changes to review',
  docs_review_stale_base: 'The workspace no longer matches the review base.',
  docs_result_missing: 'Documentation preparation returned no result.',
  docs_result_invalid: 'Documentation preparation returned an invalid result.',
  docs_update_failed: 'Documentation preparation failed.',
  docs_apply_failed: 'The documentation changes could not be applied.',
  docs_apply_pending: 'Documentation apply is held for reconciliation.',
  docs_proposal_created: 'Documentation proposal prepared.',
  docs_revised: 'Documentation sent back for revision.',
  docs_approved: 'Documentation approved.'
};

export const staleBaseAdvice = 'The workspace no longer matches the review base. Ask a host operator to restore the exact review base or return through implementation review. Refreshing does not accept a new base.';
export const applyPendingAdvice = 'Documentation apply is held. Ask a host operator to reconcile the pending apply before deciding.';

export function latestDocsAttempt(steps: readonly RunStep[] | undefined): RunStep | undefined {
  return steps?.reduce<RunStep | undefined>((latest, step) =>
    (step.step === 'docs.update' || step.step === 'docs.human_review') &&
    (latest === undefined || step.occurrence.index > latest.occurrence.index) ? step : latest, undefined);
}

export function latestDocsOutcome(steps: readonly RunStep[] | undefined): DocsActivity | undefined {
  const attempt = latestDocsAttempt(steps);
  if (!attempt || steps?.some(step => step.phase === 'implementation' && step.occurrence.index > attempt.occurrence.index)) return undefined;
  return docsActivities(attempt).at(-1);
}

export function docsActivities(step: RunStep | undefined): readonly DocsActivity[] {
  return step?.systemActivity?.filter(entry => entry.kind === 'docs') ?? [];
}

export function docsOriginatorIs(item: FeedbackResponse, principal: Principal | undefined): boolean {
  const author = item.thread[0]?.author;
  return principal?.kind === 'human' && author?.kind === principal.kind && author.id === principal.id &&
    author.tenantId === principal.tenantId && item.tenant === principal.tenantId;
}

export function docsFeedbackDecision(feedback: readonly FeedbackResponse[], principal: Principal | undefined) {
  return {
    open: feedback.filter(item => item.status === 'open'),
    addressedByMe: feedback.filter(item => item.status === 'addressed' && docsOriginatorIs(item, principal)),
    awaitingOriginator: feedback.filter(item => item.status === 'addressed' && !docsOriginatorIs(item, principal))
  };
}

export function docsActionError(error: unknown) {
  if (error instanceof ControlPlaneClientError) {
    const { code, details } = error.response.error;
    const data = typeof details === 'object' && details !== null
      ? details as { code?: unknown; blockingFeedbackIds?: unknown } : {};
    if (code === 'stale_docs_review' || error.status === 404) {
      return { message: 'The documentation proposal changed or is no longer active. Review the refreshed proposal before deciding.' };
    }
    if (code === 'stale_docs_base') return { message: staleBaseAdvice, hold: true };
    if (code === 'docs_apply_pending') return { message: applyPendingAdvice, hold: true };
    if (code === 'feedback_gate_blocked' || (code === 'conflict' && data.code === 'feedback_gate_blocked')) {
      const ids = Array.isArray(data.blockingFeedbackIds)
        ? data.blockingFeedbackIds.filter((id): id is string => typeof id === 'string') : [];
      return { message: 'The control plane refused approval because documentation feedback is still blocking it.', blockingIds: ids };
    }
    if (code === 'request_changes_conflict' || (code === 'conflict' && data.code === 'request_changes_conflict')) {
      return { message: 'There are no open documentation comments to send for revision. Review the refreshed feedback.' };
    }
    if (error.status === 401 || error.status === 403) return { message: 'You are not authorized to review documentation.' };
    if (code === 'docs_apply_failed') return { message: 'The documentation changes could not be applied. Check the refreshed run before retrying.' };
  }
  return { message: 'The review action could not be confirmed. Check the refreshed run before retrying.' };
}
