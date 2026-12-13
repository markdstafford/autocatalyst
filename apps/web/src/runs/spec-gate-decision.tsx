/**
 * Gate-specific rules compose a shared confirmation popover. Spec approval can
 * co-confirm addressed comments; implementation also counts failed Acceptance items.
 */
import type { FeedbackResponse, Run } from '@autocatalyst/api-contract';
import { ControlPlaneClientError } from '@autocatalyst/sdk';
import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';

import { approvalBlockedReason, errorCode, implementationAction } from '../features/acceptance/acceptance-state.js';
import { actionApplies, getAction } from '../shell/action-registry.js';
import {
  addressedConfirmationCopy,
  countAddressedByPrincipal,
  countOpenFeedback,
  decisionErrorInfo,
  decisionKind,
  decisionLabel,
  isFeedbackGateBlocked,
  isSpecGateDecisionAvailable
} from './spec-decision.js';
import type { RunActionResult, RunDetailState } from './use-run-detail.js';
import { Button } from '../ui/button.js';
import { Popover } from '../ui/popover.js';
import { docsReadinessMessage } from './docs-readiness-error.js';

export interface SpecGateDecisionProps {
  readonly run: Run;
  readonly feedback: readonly FeedbackResponse[];
  readonly currentPrincipalId: string | undefined;
  onApprove(): Promise<RunActionResult>;
  onRequestChanges(): Promise<RunActionResult>;
  /** Popover placement side; defaults to 'bottom' (under the pane-bar button). */
  readonly side?: 'top' | 'bottom';
  /** Portal the confirm popover into this element; set to a node inside the focus-trapped overlay. */
  readonly popoverContainer?: HTMLElement | null;
}

interface DecisionError {
  readonly message: string;
  readonly retryable: boolean;
}

export function SpecGateDecision(props: SpecGateDecisionProps): ReactNode {
  const { run, feedback, currentPrincipalId, onApprove, onRequestChanges, side = 'bottom', popoverContainer = null } = props;
  if (!isSpecGateDecisionAvailable(run)) {
    return null;
  }

  const openCount = countOpenFeedback(feedback);
  const label = decisionLabel(openCount);
  const approve = decisionKind(openCount) === 'approve';
  const comments = openCount === 1 ? 'comment' : 'comments';
  return (
    <GateDecisionConfirmation
      key={`${run.id}:${label}`}
      testId="spec-gate-decision"
      label={label}
      prompt={approve ? 'Approve this spec?' : `Request changes on ${openCount} open ${comments}?`}
      confirmLabel={approve ? 'Approve' : 'Request changes'}
      confirmCopy={approve
        ? addressedConfirmationCopy(countAddressedByPrincipal(feedback, currentPrincipalId))
        : `This sends your ${openCount} open ${comments} back for revision.`}
      submit={approve ? onApprove : onRequestChanges}
      side={side}
      popoverContainer={popoverContainer}
    />
  );
}

export function ImplementationGateDecision({ run, detail, currentPrincipalId, popoverContainer }: {
  readonly run: Run;
  readonly detail: RunDetailState;
  readonly currentPrincipalId: string | undefined;
  readonly popoverContainer?: HTMLElement | null;
}): ReactNode {
  const acceptance = detail.acceptance;
  if (!acceptance?.state.atGate) return null;
  const { owner, state } = acceptance;
  const counts = state.decision;
  const action = counts && implementationAction(counts);
  const gate = detail.activity.steps.value?.find(step => step.step === run.currentStep && step.endedAt === null);
  const draft = gate?.draftReview;
  const expectsDraft = draft || detail.pullRequest.status === 'success' && detail.pullRequest.value?.publicationStage === 'draft';
  const draftPassed = draft?.ci?.state === 'passed' && draft.ci.checkedSha === draft.candidateSha && !detail.pullRequestCheck.pending && !detail.pullRequestCheck.error;
  const ready = (action !== 'approve' || !expectsDraft || draftPassed) && action !== undefined && actionApplies(getAction(
    action === 'approve' ? 'implementation-gate-approve' : 'implementation-gate-request-changes'
  ), { run, implementationDecision: counts });
  const requesting = action === 'request_changes';
  const addressed = addressedConfirmationCopy(countAddressedByPrincipal(state.feedback, currentPrincipalId, 'implementation'));
  const untried = counts?.untried ?? 0;
  const confirmCopy = requesting && counts ? (
    <>
      <span className="block">{counts.failed} failed {counts.failed === 1 ? 'item' : 'items'}; {counts.open} open implementation feedback {counts.open === 1 ? 'record' : 'records'}.</span>
      {counts.failed ? <span className="mt-1 block">{approvalBlockedReason(counts)}</span> : null}
    </>
  ) : untried || addressed ? (
    <>
      {untried ? <span className="block">{untried} {untried === 1 ? 'item is' : 'items are'} Not tried. Approval does not require {untried === 1 ? 'it' : 'them'}.</span> : null}
      {addressed ? <span className="block">{addressed}</span> : null}
    </>
  ) : undefined;
  return (
    <GateDecisionConfirmation
      key={`${run.id}:${state.scope}:${gate?.id ?? ''}:${draft?.generation ?? ''}`}
      testId="implementation-gate-decision"
      label={requesting && counts ? decisionLabel(counts.failed + counts.open) : 'Approve'}
      prompt={requesting ? 'Request changes to this implementation?' : draft ? `Approve commit ${draft.candidateSha.slice(0, 10)}?` : 'Approve this implementation?'}
      confirmLabel={requesting ? 'Request changes' : 'Approve'}
      confirmCopy={draft && !requesting ? <><span className="block break-all font-mono">{draft.candidateSha}</span>{confirmCopy}</> : confirmCopy}
      implementation={{ ready, replying: state.replying, showDisabled: !!expectsDraft && !requesting }}
      popoverContainer={popoverContainer ?? null}
      submit={() => owner.decide(action ?? 'approve', kind => detail.replyToGate(kind, undefined,
        gate && draft ? { stepId: gate.id, candidateSha: draft.candidateSha } : undefined))}
    />
  );
}

interface GateDecisionConfirmationProps {
  readonly testId: string;
  readonly label: string;
  readonly prompt: string;
  readonly confirmLabel: string;
  readonly confirmCopy?: ReactNode;
  readonly implementation?: { readonly ready: boolean; readonly replying: boolean; readonly showDisabled?: boolean };
  readonly side?: 'top' | 'bottom';
  readonly popoverContainer?: HTMLElement | null;
  submit(): Promise<RunActionResult>;
}

export function GateDecisionConfirmation({
  testId, label, prompt, confirmLabel, confirmCopy, submit, side = 'bottom', popoverContainer = null, implementation
}: GateDecisionConfirmationProps): ReactNode {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<DecisionError | null>(null);
  const [refusal, setRefusal] = useState<string>();
  const [opened, setOpened] = useState<{ label: string; prompt: string; confirmLabel: string } | null>(null);
  const [lockedError, setLockedError] = useState(false);
  const rejectedAcrossRefresh = useRef(false);
  const labelChanged = implementation?.ready === true && opened !== null && label !== opened.label;
  const actionChanged = labelChanged && opened.confirmLabel !== confirmLabel;
  const errorOnly = lockedError || (error !== null && rejectedAcrossRefresh.current && actionChanged);
  useLayoutEffect(() => {
    if (!open || busy) return;
    if (errorOnly) setLockedError(true);
    else if (labelChanged) {
      setOpen(false);
      setError(null);
    }
  }, [open, busy, errorOnly, labelChanged]);
  const submitting = useRef(false);
  const confirmButton = useRef<HTMLElement | null>(null);

  async function confirm(): Promise<void> {
    if (submitting.current || errorOnly || implementation?.ready === false || implementation?.replying) {
      return;
    }
    submitting.current = true;
    setBusy(true);
    setError(null);
    rejectedAcrossRefresh.current = false;
    const result = await submit();
    submitting.current = false;
    setBusy(false);
    if (result.status === 'ok') {
      // The run leaves the gate; close the popover (the button hides after the refresh).
      setOpen(false);
      return;
    }
    const info = decisionErrorInfo(result.error);
    const readiness = docsReadinessMessage(result.error);
    if (readiness !== undefined) {
      setOpen(false);
      setRefusal(readiness);
      return;
    }
    const code = errorCode(result.error);
    rejectedAcrossRefresh.current = implementation !== undefined &&
      ((result.error instanceof ControlPlaneClientError && result.error.status === 409) || code === 'feedback_gate_blocked');
    setError({
      message: implementation && result.error instanceof Error && info.code === undefined ? result.error.message : info.message,
      retryable: !isFeedbackGateBlocked(result.error) && code !== 'feedback_gate_blocked' && code !== 'draft_review_changed'
    });
  }

  // The Base UI Popover trigger owns the open/close toggle through `onOpenChange`; the button itself
  // carries no onClick so the two never fight over the controlled `open` state.
  if (implementation?.ready === false && !open && !implementation.showDisabled) return null;
  const trigger = (
    <Button variant="primary" size="control-sm" data-testid={testId}
      disabled={busy || implementation?.ready === false || implementation?.replying} className={implementation ? 'tabular-nums !text-xs' : 'tabular-nums'}>
      {implementation?.ready === false ? opened?.label ?? label : label}
    </Button>
  );
  const visiblePrompt = errorOnly || implementation?.ready === false ? opened?.prompt ?? prompt : prompt;

  return (
    <>
    {refusal ? <p role="alert" className="text-xs text-red">{refusal}</p> : null}
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next) {
          setRefusal(undefined);
          setLockedError(false);
          setError(null);
          setOpened({ label, prompt, confirmLabel });
        } else {
          setError(null);
          rejectedAcrossRefresh.current = false;
        }
      }}
      trigger={trigger}
      side={side}
      container={popoverContainer}
      initialFocus={confirmButton}
      label={visiblePrompt}
      data-testid={`${testId}-popover`}
    >
      <div className="w-64">
        {errorOnly ? null : <p className="text-sm text-text">{visiblePrompt}</p>}
        {!errorOnly && confirmCopy !== undefined ? (
          <div data-testid={`${testId}-copy`} className="mt-1 text-xs text-subtext">
            {confirmCopy}
          </div>
        ) : null}
        {error !== null ? (
          <p role="alert" data-testid={`${testId}-error`} className="mt-2 text-xs text-red">
            {error.message}
          </p>
        ) : null}
        <div className="mt-3 flex justify-end gap-2">
          <Button variant="secondary" size="control-sm" onClick={() => setOpen(false)}>
            Cancel
          </Button>
          <Button
            ref={confirmButton}
            variant="primary"
            size="control-sm"
            data-testid={`${testId}-confirm`}
            disabled={busy || errorOnly || implementation?.ready === false || implementation?.replying || labelChanged}
            aria-busy={busy}
            onClick={() => void confirm()}
          >
            {errorOnly ? opened?.confirmLabel ?? confirmLabel : error !== null && error.retryable ? 'Try again' : confirmLabel}
          </Button>
        </div>
      </div>
    </Popover>
    </>
  );
}
