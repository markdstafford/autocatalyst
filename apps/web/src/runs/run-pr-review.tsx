import type { RunStep } from '@autocatalyst/api-contract';
import { useState } from 'react';
import { ImplementationFeedbackComposer } from '../features/acceptance/acceptance-guide.js';
import { FeedbackStatusChip } from '../features/feedback-status-chip.js';
import { Button } from '../ui/button.js';
import { Textarea } from '../ui/textarea.js';
import { decisionErrorInfo } from './spec-decision.js';
import type { RunActionResult, RunDetailState } from './use-run-detail.js';

export function RunPrReview({ gate, detail, principalId }: {
  readonly gate: RunStep; readonly detail: RunDetailState; readonly principalId?: string | undefined;
}) {
  const [draft, setDraft] = useState('');
  const [reopen, setReopen] = useState<string>();
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const items = detail.acceptance?.state.feedback.filter(item => !!item.prReviewStepId) ?? [];
  const blocking = items.some(item => item.status === 'open' || item.status === 'addressed');
  const act = async (work: () => Promise<RunActionResult>, done?: () => void) => {
    setBusy(true);
    setError(undefined);
    try {
      const result = await work();
      if (result.status === 'error') setError(decisionErrorInfo(result.error).message);
      else done?.();
    } finally { setBusy(false); }
  };
  return <section aria-label="Pull request review" className="mb-4 space-y-2">
    <h2 className="font-medium">Pull request review</h2>
    {gate.confirmedHeadSha ? <p className="text-sm text-subtext">Confirmed head <code>{gate.confirmedHeadSha}</code></p> : null}
    {detail.createPrComment ? <ImplementationFeedbackComposer draft={draft}
      disabled={busy || !draft.trim()} change={setDraft} submit={() => {
        const body = draft.trim();
        const title = body.split('\n')[0]?.trim() ?? '';
        if (title && detail.createPrComment) void act(() => detail.createPrComment!(gate.id,title,body), () => setDraft(''));
      }} /> : null}
    <ul className="space-y-2">{items.map(item => <li key={item.id} className="space-y-1 rounded-sm border border-border p-2">
      <span className="font-medium">{item.title}</span> <FeedbackStatusChip status={item.status} />
      <p className="whitespace-pre-wrap text-sm">{item.body}</p>
      {item.thread.slice(1).map(entry => <p key={entry.id} className="whitespace-pre-wrap text-sm text-subtext">{entry.body}</p>)}
      {item.thread[0]?.author.id === principalId && detail.updatePrComment &&
        (item.status === 'addressed' || item.status === 'wont_fix') ? <>
          {item.status === 'addressed' ? <Button disabled={busy} onClick={() =>
            void act(() => detail.updatePrComment!(gate.id,item.id,'resolved'))}>Confirm fix</Button> : null}
          <Button disabled={busy} onClick={() => { setReopen(item.id); setReason(''); }}>Reopen</Button>
          {reopen === item.id ? <>
            <Textarea aria-label="Reason for reopening" value={reason} onChange={event => setReason(event.target.value)} />
            <Button disabled={busy || !reason.trim()} onClick={() =>
              void act(() => detail.updatePrComment!(gate.id,item.id,'open',reason.trim()), () => setReopen(undefined))}>Send request</Button>
          </> : null}
        </> : null}
    </li>)}</ul>
    {items.some(item => item.status === 'open') ? <Button disabled={busy} onClick={() =>
      void act(() => detail.replyToGate('request_changes',gate.id))}>Request changes</Button> : null}
    <Button disabled={busy || blocking} onClick={() => void act(() => detail.replyToGate('approve',gate.id))}>Approve</Button>
    {error && !detail.prReviewNotice ? <p role="alert" className="text-sm text-red">{error}</p> : null}
  </section>;
}
