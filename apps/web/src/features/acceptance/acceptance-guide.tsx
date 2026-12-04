import { TEST_RESULT_NOTE_MAX_LENGTH, type TestingGuideItem } from '@autocatalyst/api-contract';
import { useState, type ReactNode, type Ref } from 'react';

import { ACCEPTANCE_EMPTY_STATE, ACCEPTANCE_PENDING_STATE, ACCEPTANCE_UNAVAILABLE_LINE } from '../../runs/run-detail-empty-states.js';
import { formatAge } from '../../runs/run-fields.js';
import { actionTooltipKey, getAction } from '../../shell/action-registry.js';
import { isMacPlatform } from '../../shell/key-utils.js';
import { Button } from '../../ui/button.js';
import { EmptyState } from '../../ui/empty-state.js';
import { Textarea } from '../../ui/textarea.js';
import { Tooltip } from '../../ui/tooltip.js';
import { FeedbackStatusChip } from '../feedback-status-chip.js';
import { SpecDocument } from '../spec/spec-render.js';
import type { AcceptanceController, AcceptanceSnapshot, AcceptanceRow, Mark } from './acceptance-state.js';

export const ACCEPTANCE_MARKS = [
  { id: 'pass-test-item', outcome: 'passed', style: '!border-green !bg-sentiment-good-bg' },
  { id: 'fail-test-item', outcome: 'failed', style: '!border-red !bg-sentiment-bad-bg' },
  { id: 'clear-test-item', outcome: null, style: 'bg-surface' }
] as const;

function markLabel(mark: Mark): string {
  return getAction(ACCEPTANCE_MARKS.find(choice => choice.outcome === mark)!.id).name;
}

export interface AcceptanceGuideProps {
  readonly detail: { readonly owner: AcceptanceController; readonly state: AcceptanceSnapshot } | undefined;
  readonly hasPullRequest: boolean;
  readonly viewRef: Ref<HTMLDivElement>;
  readonly inDialog?: boolean;
}

export function AcceptanceGuide({ detail, hasPullRequest, viewRef, inDialog }: AcceptanceGuideProps): ReactNode {
  if (!detail) return <p role="status" className="text-sm text-subtext">Loading testing guide and results…</p>;
  const { owner, state } = detail;
  const missing = state.missing === 'pending' ? ACCEPTANCE_PENDING_STATE : ACCEPTANCE_EMPTY_STATE;
  return (
    <div ref={viewRef} className="flex min-h-full flex-col gap-3">
      {state.loading ? <p role="status" className="text-sm text-subtext">Loading testing guide and results…</p> : null}
      {state.readError ? (
        <div className="flex items-center gap-2">
          <p role="alert" className="text-sm text-red">{state.readError}</p>
          <Button variant="secondary" size="control-sm" onClick={owner.retry}>Retry</Button>
        </div>
      ) : null}
      {state.writeMessage ? <p role="status" className="text-sm text-text">{state.writeMessage}</p> : null}
      {state.guide ? (
        <>
          <SpecDocument markdown={state.guide.instructions}
            wrapFencedBlock={(text, rendered) => <CopyBlock key={text} text={text}>{rendered}</CopyBlock>} />
          <ol className="space-y-3">
            {state.guide.items.map(item => {
              const row = state.rows.get(item.id);
              return row && <AcceptanceItem key={item.id} item={item} row={row} owner={owner}
                editable={state.editable} selected={state.selectedId === item.id} inDialog={inDialog === true} />;
            })}
          </ol>
        </>
      ) : state.guide === null && !state.loading && !state.readError ? (
        <EmptyState data-testid="pane-acceptance-empty" title={missing.title}
          message={state.missing === 'pending' || hasPullRequest ? missing.line : ACCEPTANCE_UNAVAILABLE_LINE} />
      ) : null}
      {state.guide || state.decision || state.feedback.some(item => item.anchor === undefined) ?
        <GeneralFeedback state={state} owner={owner} /> : null}
    </div>
  );
}

function CopyBlock({ text, children }: { readonly text: string; readonly children: ReactNode }): ReactNode {
  const [status, setStatus] = useState<'idle' | 'copied' | 'error'>('idle');
  async function copy(): Promise<void> {
    try {
      await navigator.clipboard.writeText(text);
      setStatus('copied');
    } catch {
      setStatus('error');
    }
  }
  return (
    <div className="my-3 rounded-sm border border-border bg-mantle [&_pre]:m-0 [&_pre]:border-0 [&_code]:!text-xs">
      <div className="flex items-center justify-end gap-2 px-2 pt-2">
        {status === 'error' ? <span role="alert" className="text-xs text-red">Could not copy. Select and copy the text instead.</span> : null}
        <Button variant="secondary" size="control-sm" className={status === 'copied' ? '!text-green' : ''}
          onClick={() => void copy()}>
          {status === 'copied' ? 'Copied' : 'Copy'}
        </Button>
        <span role="status" className="sr-only">{status === 'copied' ? 'Copied' : ''}</span>
      </div>
      {children}
    </div>
  );
}

function AcceptanceItem({ item, row, owner, editable, selected, inDialog }: {
  readonly item: TestingGuideItem;
  readonly row: AcceptanceRow;
  readonly owner: AcceptanceController;
  readonly editable: boolean;
  readonly selected: boolean;
  readonly inDialog: boolean;
}): ReactNode {
  const select = () => owner.select(item.id);
  return (
    <li className={`space-y-2 rounded-sm border p-3 ${selected ? 'border-focus' : 'border-border'}`}
      onFocus={select} onClick={select}>
      <p className="whitespace-pre-wrap text-sm font-medium">{item.text}</p>
      {item.expected === undefined ? null :
        <p className="whitespace-pre-wrap text-sm text-subtext">Expected: {item.expected}</p>}
      <div role="group" tabIndex={-1} data-test-item-id={item.id}
        aria-label={`${item.text} — result: ${markLabel(row.value.outcome)}`}
        className="flex flex-wrap items-center gap-2 rounded-sm focus:outline-none focus:ring-2 focus:ring-focus focus:ring-offset-1 focus:ring-offset-background">
        {ACCEPTANCE_MARKS.map(({ id, outcome, style }) => {
          const name = getAction(id).name;
          const pressed = row.value.outcome === outcome;
          return (
            <Tooltip key={id} label={name} {...(inDialog ? {} : { keyHint: actionTooltipKey(id, isMacPlatform()) })}>
              <Button variant="secondary" size="control-sm" aria-pressed={pressed} disabled={!editable}
                onClick={() => owner.mark(item.id, outcome)}
                className={`!text-xs ${pressed ? style : '!bg-transparent !text-subtext'}`}>
                {name}
              </Button>
            </Tooltip>
          );
        })}
        <span role="status" className="text-xs text-subtext">{row.saving ? 'Saving' : ''}</span>
      </div>
      <label className="block text-xs text-subtext">
        Note (optional)
        <Textarea aria-label={`Optional note: ${item.text}`} className="mt-1 block" rows={2} disabled={!editable}
          maxLength={TEST_RESULT_NOTE_MAX_LENGTH} value={row.value.note ?? ''}
          onChange={event => owner.note(item.id, event.currentTarget.value)} onBlur={() => owner.flush(item.id)} />
      </label>
      {row.error ? (
        <div className="flex items-center gap-2">
          <p role="alert" className="text-sm text-red">{row.error}</p>
          <Button variant="secondary" size="control-sm" disabled={!editable} onClick={() => owner.retryItem(item.id)}>Retry</Button>
        </div>
      ) : null}
    </li>
  );
}

export function ImplementationFeedbackComposer({ draft, disabled, error, change, submit }: {
  readonly draft: string; readonly disabled: boolean; readonly error?: string | undefined;
  readonly change: (value: string) => void; readonly submit: () => void;
}): ReactNode {
  return <form className="space-y-2" onSubmit={event => {
    event.preventDefault();
    if (!disabled) submit();
  }} onKeyDown={event => {
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      if (!disabled) submit();
    }
  }}>
    <Textarea aria-label="General feedback" rows={3} value={draft} onChange={event => change(event.currentTarget.value)} />
    {error ? <p role="alert" className="text-sm text-red">{error}</p> : null}
    <Button type="submit" disabled={disabled}>Add feedback</Button>
  </form>;
}

function GeneralFeedback({ state, owner }: { readonly state: AcceptanceSnapshot; readonly owner: AcceptanceController }): ReactNode {
  const submitDisabled = !state.decision || state.replying || state.posting || !state.draft.trim();
  const now = new Date().toISOString();
  return (
    <section aria-label="General feedback" className="space-y-2">
      <h2 className="text-md font-medium">General feedback</h2>
      {state.atGate ? (
        <ImplementationFeedbackComposer draft={state.draft} disabled={!!submitDisabled} error={state.feedbackError}
          change={owner.changeDraft} submit={owner.addFeedback} />
      ) : null}
      <ul className="space-y-2">
        {state.feedback.filter(item => !item.prReviewStepId && item.anchor === undefined).map(item => {
          const author = item.thread[0]?.author;
          return (
            <li key={item.id} className="space-y-1 rounded-sm border border-border p-3">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-sm font-medium">{item.title}</span>
                <FeedbackStatusChip status={item.status} />
                {author ? <span className="text-xs text-subtext">{author.displayName ?? author.id}</span> : null}
                <time className="text-xs tabular-nums text-subtext" dateTime={item.createdAt}>{formatAge(item.createdAt, now)}</time>
              </div>
              <p className="whitespace-pre-wrap break-words text-sm">{item.body}</p>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
