import type { FeedbackResponse, Run } from '@autocatalyst/api-contract';
import { useRef, useState } from 'react';
import { FeedbackStatusChip } from '../features/feedback-status-chip.js';
import { Button } from '../ui/button.js';
import { Input } from '../ui/input.js';
import { Textarea } from '../ui/textarea.js';
import { applyPendingAdvice, docsActivityCopy, docsFeedbackDecision, docsOriginatorIs, latestDocsAttempt, latestDocsOutcome } from './docs-review-state.js';
import { canDecideGate } from './gate-decision.js';
import { addressedConfirmationCopy, decisionLabel } from './spec-decision.js';
import { GateDecisionConfirmation } from './spec-gate-decision.js';
import { SpecCommentCounts, SpecCommentNavButtons } from './spec-comment-nav.js';
import { useDocsReview } from './use-docs-review.js';
import type { RunDetailState } from './use-run-detail.js';

const operationLabel = { add: 'Added', replace: 'Changed', delete: 'Deleted' } as const;
const statusLabel = { open: 'Open', addressed: 'Addressed', resolved: 'Resolved', wont_fix: 'Declined' } as const;
const originatorName = (item: FeedbackResponse) =>
  item.thread[0]?.author.displayName ?? item.thread[0]?.author.id ?? 'Unknown originator';

export function RunDocsPane({ run, detail, onActivity }: {
  run: Run;
  detail: RunDetailState;
  onActivity(): void;
}) {
  const workflow = detail.activity.workflow;
  if (!workflow.value && !canDecideGate(run, 'docs.human_review')) {
    return workflow.error
      ? <><p role="alert">The run’s workflow could not be read.</p>
        <Button onClick={detail.reloadWorkflow}>Retry</Button></>
      : <p role="status">Loading documentation workflow…</p>;
  }
  if (workflow.value && !workflow.value.phases.some(phase => phase.id === 'docs')) {
    return <p>This run's workflow has no documentation review.</p>;
  }
  const steps = detail.actionSteps ?? detail.activity.steps.value;
  const step = latestDocsAttempt(steps);
  if (canDecideGate(run, 'docs.human_review')) {
    if (!detail.docsConnection || !step || step.step !== 'docs.human_review' || step.endedAt !== null) {
      return detail.activity.steps.error
        ? <><p role="alert">The documentation review occurrence could not be read.</p>
          <Button onClick={detail.docsConnection?.refresh}>Retry</Button></>
        : <p role="status">Loading documentation review…</p>;
    }
    return <ActiveReview key={`${detail.docsConnection.generation}:${run.id}:${step.id}`}
      run={run} source={detail.docsConnection} gateStepId={step.id}
      refreshVersion={`${detail.activity.connection}:${step.systemActivity?.at(-1)?.key ?? ''}`}
      declinedHumanIds={(step.checkpointResult as { declinedHumanIds?: readonly string[] } | null)?.declinedHumanIds ?? []} />;
  }
  const last = latestDocsOutcome(steps);
  if (!run.terminal && run.currentStep === 'docs.update' && last?.code !== 'docs_apply_pending') {
    return <p role="status">Autocatalyst is preparing documentation.</p>;
  }
  if (last || run.terminal || run.currentStep.startsWith('pr.')) {
    return <div className="space-y-2">
      <p>{last?.code === 'docs_apply_pending' ? applyPendingAdvice : last ? docsActivityCopy[last.code] : 'There is no active documentation decision.'}</p>
      <Button variant="secondary" onClick={onActivity}>View Activity</Button>
    </div>;
  }
  return <p>Documentation is prepared after implementation approval.</p>;
}

function ActiveReview({ run, source, gateStepId, refreshVersion, declinedHumanIds }: {
  run: Run;
  source: NonNullable<RunDetailState['docsConnection']>;
  gateStepId: string;
  refreshVersion: string;
  declinedHumanIds: readonly string[];
}) {
  const review = useDocsReview(source, run.id, gateStepId, refreshVersion);
  const { state, notice, pending } = review;
  return <section aria-label="Documentation review" className="min-w-0 space-y-3">
    {notice && (state.status !== 'error' || notice.message !== state.message) ?
      <p role="alert" className="text-sm text-red">{notice.message}</p> : null}
    {pending ? <p role="status">Sending documentation review action…</p> : null}
    {state.status === 'loading' ? <p role="status">Loading documentation proposal and feedback…</p>
      : state.status === 'error' ? <><p role="alert">{state.message}</p><Button onClick={review.retry}>Retry</Button></>
        : <ReviewContent key={state.proposal.docsReview.proposalId}
          state={state} review={review} source={source} run={run} declinedHumanIds={declinedHumanIds} />}
  </section>;
}

function ReviewContent({ state, review, source, run, declinedHumanIds }: {
  state: Extract<ReturnType<typeof useDocsReview>['state'], { status: 'ready' }>;
  review: ReturnType<typeof useDocsReview>;
  source: NonNullable<RunDetailState['docsConnection']>;
  run: Run;
  declinedHumanIds: readonly string[];
}) {
  const [path, setPath] = useState(state.files[0]?.path);
  const [add, setAdd] = useState(false);
  const [title, setTitle] = useState('');
  const [comment, setComment] = useState('');
  const [reopenId, setReopenId] = useState<string>();
  const [reason, setReason] = useState('');
  const [selected, setSelected] = useState(-1);
  const cardRefs = useRef(new Map<string, HTMLElement>());
  const { feedback, principal } = state;
  const { open, addressedByMe, awaitingOriginator } = docsFeedbackDecision(feedback, principal);
  const blockingIds = review.notice?.blockingIds ?? [];
  const canMutate = !review.pending && !review.notice?.hold &&
    principal?.kind === 'human' && principal.tenantId === run.tenant;
  const requesting = open.length > 0;
  const canDecide = canMutate && (requesting || awaitingOriginator.length === 0);
  const displayed = state.files.find(file => file.path === path) ?? state.files[0];
  const move = (index: number) => {
    const item = feedback[index];
    if (!item) return;
    setSelected(index);
    const card = cardRefs.current.get(item.id);
    card?.scrollIntoView?.({ block: 'nearest' });
    card?.focus({ preventScroll: true });
  };

  return <>
    <h3 className="font-medium">Docs proposal · {state.files.length} {state.files.length === 1 ? 'file' : 'files'}</h3>
    {displayed ? <>
      <ul aria-label="Proposed documentation files" className="space-y-1">
        {state.files.map(file => <li key={file.path}>
          <button type="button" aria-pressed={displayed.path === file.path}
            className="block w-full break-all rounded-xs p-1 text-left text-sm aria-pressed:bg-hover"
            onClick={() => setPath(file.path)}>{operationLabel[file.operation]} · {file.path}</button>
        </li>)}
      </ul>
      <pre tabIndex={0} aria-label={`Diff for ${displayed.path}`}
        className="w-full min-w-0 max-w-full overflow-x-auto rounded-xs border border-border p-2 text-xs">{displayed.diff}</pre>
    </> : <p className="text-sm">No human-owned file changes are proposed. {
      review.notice?.hold ? 'This review is held.'
        : requesting ? 'Open feedback still needs revision.'
          : awaitingOriginator.length ? 'Addressed feedback still needs confirmation.'
            : declinedHumanIds.length ? 'A declined human comment in this pass requires an explicit decision.'
              : 'This proposal is still waiting for an explicit decision.'
    }</p>}
    {principal?.kind !== 'human' || principal.tenantId !== run.tenant
      ? <p className="text-sm">A connected human reviewer is required to take an action.</p> : null}
    <div className="flex flex-wrap items-center gap-2">
      <h3 className="font-medium">Docs feedback</h3>
      <SpecCommentCounts openCount={open.length} resolvedCount={feedback.length - open.length} />
      <SpecCommentNavButtons hasComments={feedback.length > 0} canPrevious={selected > 0}
        canNext={selected + 1 < feedback.length} onPrevious={() => move(selected - 1)}
        onNext={() => move(selected + 1)} suppressKeyHints />
    </div>
    {requesting ? <p className="text-sm">{open.length} open {open.length === 1 ? 'comment blocks' : 'comments block'} approval.</p> : null}
    {awaitingOriginator.length > 0 ? <p className="text-sm">Approval is blocked until the {awaitingOriginator.length === 1 ? 'originator confirms their comment' : 'originators confirm their comments'}: {
      [...new Set(awaitingOriginator.map(originatorName))].join(', ')}.</p> : null}
    {addressedByMe.length > 0 ? <p className="text-sm">{addressedConfirmationCopy(addressedByMe.length)}.</p> : null}
    <ul className="space-y-2">
      {feedback.map((item, index) => {
        const mine = docsOriginatorIs(item, principal);
        const blocked = blockingIds.includes(item.id);
        return <li key={item.id} tabIndex={-1} onFocus={() => setSelected(index)}
          ref={node => { if (node) cardRefs.current.set(item.id, node); else cardRefs.current.delete(item.id); }}
          className={`space-y-2 break-words rounded-xs border p-2 ${blocked ? 'border-red' : 'border-border'}`}>
          <h4 className="font-medium">{item.title}</h4>
          <p className="flex flex-wrap gap-1 text-xs text-subtext">{originatorName(item)}
            <FeedbackStatusChip status={item.status} label={statusLabel[item.status]} />
            {blocked ? ' · Blocks approval' : ''}
          </p>
          <p className="whitespace-pre-wrap text-sm">{item.body}</p>
          {item.thread.slice(1).map(entry => <div key={entry.id} className="border-l border-border pl-2">
            <p className="text-xs text-subtext">{entry.author.displayName ?? entry.author.id}</p>
            <p className="whitespace-pre-wrap text-sm">{entry.body}</p>
          </div>)}
          {mine && item.status === 'addressed' ? <Button disabled={!canMutate}
            onClick={() => void review.mutate(docsReview => source.client.updateRunFeedback(run.id, item.id, { status: 'resolved', docsReview }))}>
            Confirm comment
          </Button> : null}
          {mine && item.status === 'wont_fix' ? reopenId !== item.id
            ? <Button disabled={!canMutate} onClick={() => { setReopenId(item.id); setReason(''); }}>Reopen</Button>
            : <form className="space-y-2" onSubmit={event => {
              event.preventDefault();
              if (!canMutate || !reason.trim()) return;
              void review.mutate(docsReview => source.client.updateRunFeedback(run.id, item.id, { status: 'open', body: reason.trim(), docsReview }));
            }}>
              <Textarea aria-label="Reason for reopening" placeholder="Explain why this should be reconsidered" value={reason}
                onChange={event => setReason(event.target.value)} disabled={!canMutate} />
              <Button type="submit" disabled={!canMutate || !reason.trim()}>Reopen and request revision</Button>
              <Button type="button" variant="secondary" onClick={() => setReopenId(undefined)}>Cancel</Button>
            </form>
            : null}
        </li>;
      })}
    </ul>
    <div className="flex flex-wrap gap-2">
      <Button variant="secondary" disabled={!canMutate} onClick={() => setAdd(!add)}>Add comment</Button>
      {canDecide ? <GateDecisionConfirmation testId="docs-gate-decision" label={decisionLabel(open.length)}
        prompt={requesting ? 'Send the open documentation comments back for revision?' : 'Approve this documentation proposal?'}
        confirmLabel={requesting ? 'Request changes' : 'Approve'}
        confirmCopy={!requesting ? addressedConfirmationCopy(addressedByMe.length) : undefined}
        submit={() => review.mutate(docsReview => source.client.replyToRun(run.id, {
          kind: requesting ? 'request_changes' : 'approve', docsReview
        }))} /> : null}
    </div>
    {add ? <form className="space-y-2" onSubmit={event => {
      event.preventDefault();
      if (!canMutate || !title.trim() || !comment.trim()) return;
      void review.mutate(docsReview => source.client.createRunFeedback(run.id, {
        target: 'docs', docsReview, title: title.trim(), body: comment.trim()
      }));
    }}>
      <Input aria-label="Documentation comment title" value={title} onChange={event => setTitle(event.target.value)} disabled={!canMutate} />
      <Textarea aria-label="Documentation comment" value={comment} onChange={event => setComment(event.target.value)}
        placeholder="Name the file or hunk if relevant" disabled={!canMutate} />
      <Button type="submit" disabled={!canMutate || !title.trim() || !comment.trim()}>Post comment</Button>
    </form> : null}
  </>;
}
