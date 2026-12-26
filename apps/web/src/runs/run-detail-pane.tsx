/**
 * The Run detail pane: a side complementary region that reflects the selected run with a
 * header, a stable tab model (Summary, Spec, Acceptance, Docs, Activity), the Summary
 * facts, and live status changes from the control-plane event stream.
 *
 * The selected run is the single source of truth from the run list state (the `run`
 * prop). This component holds no second authoritative run copy: the data hook
 * (`useRunDetail`, owned by the Runs route) rereads the run on transitions and feeds it back through
 * `replaceRun`, which updates both the list row and — because the pane reads the run from
 * that state — the pane. The pane owns only the kept-tab preference, the overlay toggle,
 * and the pane-level spec-review controller.
 *
 * Pane bar: besides staying aligned with the table column header row, the far right holds
 * (when the loaded spec is ready) the full-screen expand button and (at the spec or
 * implementation gate) the one decision button. The spec-tab comment counts and
 * previous/next controls are published to the shell footer through the run-detail footer
 * bridge; when the overlay is open the footer is covered, so those controls move into the
 * overlay and the bridge clears.
 */
import type { RepairRecovery, Run, RunStep } from '@autocatalyst/api-contract';
import { Maximize2 } from 'lucide-react';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';

import { AcceptanceGuide } from '../features/acceptance/acceptance-guide.js';
import type { Mark } from '../features/acceptance/acceptance-state.js';
import { RunDetailAcceptanceOverlay } from './run-detail-acceptance-overlay.js';
import { useRunDetailFooterOptional } from './run-detail-footer.js';
import { RunPrReview } from './run-pr-review.js';
import { RunDocsPane } from './run-docs-pane.js';
import { canDecideGate } from './gate-decision.js';
import { docsActivityCopy, latestDocsOutcome } from './docs-review-state.js';
import { RunDetailHeader } from './run-detail-header.js';
import { VerificationEvidence, gateVerification } from './verification-evidence.js';
import { RunActivity } from './run-activity.js';
import { RunProgress } from './run-progress.js';
import { RunDetailSummary } from './run-detail-summary.js';
import { RunDetailSpecTab } from './run-detail-spec-tab.js';
import { RunDetailSpecOverlay } from './run-detail-spec-overlay.js';
import { RUN_DETAIL_TABS, resolveVisibleTab, tabsForRun, type RunDetailTabId } from './run-detail-tabs.js';
import { ImplementationGateDecision, SpecGateDecision } from './spec-gate-decision.js';
import { decisionErrorInfo, isSpecGateDecisionAvailable } from './spec-decision.js';
import type { RunDetailState } from './use-run-detail.js';
import { useSpecReviewController } from './use-spec-review-controller.js';
import { actionTooltipKey, getAction } from '../shell/action-registry.js';
import { isMacPlatform } from '../shell/key-utils.js';
import { useActionKeys } from '../shell/use-action-keys.js';
import { EmptyState } from '../ui/empty-state.js';
import { Button } from '../ui/button.js';
import { Textarea } from '../ui/textarea.js';
import { Tooltip } from '../ui/tooltip.js';
import { TabPanel, Tabs } from '../ui/tabs.js';

export interface RunDetailPaneProps {
  readonly operatorActionPending?: boolean;
  /** The selected run, or undefined in the no-runs state. Read from the list state. */
  readonly run: Run | undefined;
  readonly detail: RunDetailState;
  /** The loaded current operator principal id, or undefined when unknown (non-fatal). */
  readonly currentPrincipalId?: string;
  readonly currentPrincipalIsHuman?: boolean;
  readonly runActions?: ReactNode;
  readonly actionOutcome?: ReactNode;
  readonly titleEditor?: ReactNode;
  onRename?(opener: HTMLElement): void;
}

const EMPTY_PANE_BAR = <div data-testid="pane-bar" className="h-pane-bar shrink-0 border-b border-border px-3" />;

export function RunDetailPane({
  operatorActionPending,
  run,
  detail,
  currentPrincipalId, currentPrincipalIsHuman, runActions, actionOutcome, titleEditor, onRename
}: RunDetailPaneProps): ReactNode {
  return (
    <aside
      role="complementary"
      aria-label="Run detail"
      {...(run !== undefined ? { 'data-pane-run-id': run.id } : {})}
      className="flex h-full min-w-0 flex-col border-l border-border bg-background"
    >
      {run === undefined ? (
        <>
          {EMPTY_PANE_BAR}
          <div data-testid="pane-body" className="flex min-h-0 flex-1 flex-col">
            <EmptyState data-testid="pane-no-run" title="No run" />
          </div>
        </>
      ) : detail.runGone ? (
        <>
          {EMPTY_PANE_BAR}
          <div data-testid="pane-body" className="flex min-h-0 flex-1 flex-col">
            <EmptyState
              data-testid="pane-run-gone"
              title="This run is no longer available"
              message="It may have been removed. Select another run from the list."
            />
          </div>
        </>
      ) : (
        <RunDetailBody run={run} detail={detail} currentPrincipalId={currentPrincipalId} currentPrincipalIsHuman={currentPrincipalIsHuman}
          operatorActionPending={operatorActionPending === true} runActions={runActions} actionOutcome={actionOutcome} titleEditor={titleEditor} onRename={onRename} />
      )}
    </aside>
  );
}

interface RunDetailBodyProps extends Pick<RunDetailPaneProps, 'runActions' | 'actionOutcome' | 'titleEditor'> {
  readonly run: Run;
  readonly detail: RunDetailState;
  readonly currentPrincipalId: string | undefined;
  readonly currentPrincipalIsHuman: boolean | undefined;
  readonly onRename: RunDetailPaneProps['onRename'];
  readonly operatorActionPending: boolean;
}

function RunDetailBody({ run, detail, currentPrincipalId, currentPrincipalIsHuman, runActions,
  actionOutcome, titleEditor, onRename, operatorActionPending }: RunDetailBodyProps): ReactNode {
  const [keptTabId, setKeptTabId] = useState<RunDetailTabId>('summary');
  const [overlay, setOverlay] = useState<{ runId: string; tab: 'spec' | 'acceptance' }>();
  const expandRef = useRef<HTMLElement>(null);
  const paneGuide = useRef<HTMLDivElement>(null);
  const dialogGuide = useRef<HTMLDivElement>(null);
  const acceptance = detail.acceptance;
  const acceptanceOwner = acceptance?.owner;
  const acceptanceGuide = acceptance?.state.guide;

  const spec = detail.spec;
  const specReady = spec.status === 'ready';
  const specMarkdown = spec.status === 'ready' ? spec.markdown : '';
  const specArtifactId = spec.status === 'ready' ? spec.artifactId : '';
  const specFeedback = spec.status === 'ready' ? spec.feedback : [];

  const controller = useSpecReviewController({
    feedback: specFeedback,
    markdown: specMarkdown,
    run,
    currentPrincipalId,
    resolveComment: detail.resolveComment,
    reopenComment: detail.reopenComment,
    ...(currentPrincipalIsHuman !== undefined ? { currentPrincipalIsHuman } : {}),
    ...(detail.declineFinding ? { declineFinding: detail.declineFinding } : {}),
    ...(detail.specHandoff ? { outstandingModelFindings: detail.specHandoff.outstandingIds } : {})
  });

  const availableTabs = tabsForRun();
  const visibleTab = resolveVisibleTab(keptTabId, availableTabs);
  const tabs = RUN_DETAIL_TABS.filter((tab) => availableTabs.includes(tab.id));

  const showDecision = isSpecGateDecisionAvailable(run) && specReady;
  const specExpanded = overlay?.runId === run.id && overlay.tab === 'spec' && visibleTab === 'spec';
  const acceptanceExpanded = overlay?.runId === run.id && overlay.tab === 'acceptance' && visibleTab === 'acceptance';
  const showSpecExpand = visibleTab === 'spec' && specReady;
  const showAcceptanceExpand = visibleTab === 'acceptance' && acceptanceGuide != null;
  const footerActive = showSpecExpand && !specExpanded;
  const acceptanceFooterActive = showAcceptanceExpand && !acceptanceExpanded;
  const closeOverlay = () => setOverlay(undefined);
  const acceptanceIndex = acceptance?.state.index ?? -1;
  const canPreviousItem = acceptanceIndex > 0;
  const canNextItem = acceptanceIndex >= 0 && acceptanceIndex + 1 < (acceptanceGuide?.items.length ?? 0);
  const moveItem = useCallback((offset: number) => {
    const snapshot = acceptanceOwner?.snapshot();
    if (!snapshot || snapshot.index < 0) return;
    const item = snapshot.guide?.items[snapshot.index + offset];
    if (!item) return;
    acceptanceOwner?.select(item.id);
    const target = [...((dialogGuide.current ?? paneGuide.current)?.querySelectorAll<HTMLElement>('[data-test-item-id]') ?? [])]
      .find(group => group.dataset['testItemId'] === item.id);
    target?.scrollIntoView?.({ block: 'nearest' });
    target?.focus({ preventScroll: true });
  }, [acceptanceOwner]);
  const previousItem = useCallback(() => moveItem(-1), [moveItem]);
  const nextItem = useCallback(() => moveItem(1), [moveItem]);
  const passed = acceptance?.state.passed ?? 0;
  const failed = acceptance?.state.failed ?? 0;
  const untried = acceptance?.state.untried ?? 0;

  // Forget the previous dialog even if the same run is later reselected.
  useEffect(() => {
    setOverlay(undefined);
  }, [run.id, acceptanceOwner]);

  // Publish the spec-tab comment counts and prev/next controls to the shell footer, and clear them
  // whenever the Spec tab is inactive, the spec is not ready, the overlay is open, or the pane unmounts.
  const footer = useRunDetailFooterOptional();
  const setFooterContent = footer?.setContent;
  const { openCount, resolvedCount, hasComments, canPrevious, canNext, selectPrevious, selectNext } = controller;
  useEffect(() => {
    if (setFooterContent === undefined) {
      return;
    }
    if (footerActive) {
      setFooterContent({ openCount, resolvedCount, hasComments, canPrevious, canNext, onPrevious: selectPrevious, onNext: selectNext });
    } else if (acceptanceFooterActive) {
      setFooterContent({ kind: 'acceptance', passed, failed, untried,
        canPrevious: canPreviousItem, canNext: canNextItem, onPrevious: previousItem, onNext: nextItem });
    } else {
      setFooterContent(null);
    }
    return () => setFooterContent(null);
  }, [setFooterContent, footerActive, openCount, resolvedCount, hasComments, canPrevious, canNext, selectPrevious, selectNext,
    acceptanceFooterActive, passed, failed, untried, canPreviousItem, canNextItem, previousItem, nextItem]);

  // Supply live detail eligibility to the same predicates exercised by the
  // registry-wide conflict test. Recheck comment ownership before executing.
  const markSelected = (mark: Mark) => {
    const id = acceptanceOwner?.snapshot().selectedId;
    if (id !== undefined) acceptanceOwner?.mark(id, mark);
  };
  useActionKeys({
    'next-comment': selectNext,
    'previous-comment': selectPrevious,
    'resolve-comment': () => {
      const id = controller.selectedId;
      if (id !== null && controller.canResolve(id)) controller.resolve(id);
    },
    'expand-spec': () => setOverlay({ runId: run.id, tab: 'spec' }),
    'pass-test-item': () => markSelected('passed'),
    'fail-test-item': () => markSelected('failed'),
    'clear-test-item': () => markSelected(null),
    'previous-test-item': previousItem,
    'next-test-item': nextItem
  }, {
    getState: () => ({
      run,
      detailTab: visibleTab,
      specReady,
      implementationDecision: acceptance?.state.decision,
      acceptanceGuideReady: acceptanceGuide != null,
      canMarkTestItem: acceptance?.state.editable === true && acceptanceIndex >= 0,
      canSelectPreviousTestItem: canPreviousItem,
      canSelectNextTestItem: canNextItem,
      canSelectPreviousComment: canPrevious,
      canSelectNextComment: canNext,
      canResolveComment: controller.selectedId !== null && controller.canResolve(controller.selectedId)
    })
  });

  const onApprove = (): ReturnType<typeof detail.replyToGate> => detail.replyToGate('approve');
  const onRequestChanges = (): ReturnType<typeof detail.replyToGate> => detail.replyToGate('request_changes');

  const isMac = isMacPlatform();
  const expandLabel = showSpecExpand ? getAction('expand-spec').name : 'Expand';

  const panelClass = 'min-h-0 flex-1 overflow-auto pb-4 pt-3';
  const docsOutcome = detail.activity.workflow.value?.phases.some(phase => phase.id === 'docs') &&
    !run.currentStep.startsWith('implementation.') && run.currentStep !== 'docs.human_review'
    ? latestDocsOutcome(detail.activity.steps.value) : undefined;
  return (
    <>
      <div data-testid="pane-bar" className="flex h-pane-bar shrink-0 items-center justify-end gap-2 border-b border-border px-3">
        {detail.repairRecovery ? <fieldset disabled={detail.guidanceBusy === true}>{runActions}</fieldset> : runActions}
        {showSpecExpand || showAcceptanceExpand ? (
          <Tooltip label={expandLabel} {...(showSpecExpand ? { keyHint: actionTooltipKey('expand-spec', isMac) } : {})}>
            <Button
              variant="secondary"
              size="control-sm"
              ref={expandRef}
              data-testid={showSpecExpand ? 'spec-expand' : 'acceptance-expand'}
              aria-label={expandLabel}
              onClick={() => setOverlay({ runId: run.id, tab: showSpecExpand ? 'spec' : 'acceptance' })}
              className="aspect-square border-0 bg-transparent px-0 text-subtext hover:bg-hover hover:text-text"
            >
              <Maximize2 aria-hidden size={14} />
            </Button>
          </Tooltip>
        ) : null}
        {showDecision ? (
          <SpecGateDecision
            run={run}
            feedback={specFeedback}
            currentPrincipalId={currentPrincipalId}
            onApprove={onApprove}
            onRequestChanges={onRequestChanges}
          />
        ) : !acceptanceExpanded ? <ImplementationGateDecision run={run} detail={detail} currentPrincipalId={currentPrincipalId} /> : null}
      </div>

      <div data-testid="pane-body" className="flex min-h-0 flex-1 flex-col">
        <div className="shrink-0 px-4 pb-4 pt-4">
          <RunDetailHeader run={run} editor={titleEditor} {...(onRename === undefined ? {} : { onRename })} />
          {actionOutcome}
          {detail.prReviewNotice ? <p role="alert" className="text-sm text-red">{detail.prReviewNotice}</p> : null}
          {detail.repairRecovery ? <RepairRecoveryPanel key={run.id} pause={detail.repairRecovery}
            detail={detail} canReply={currentPrincipalIsHuman !== false} disabled={operatorActionPending} /> : null}
          {detail.guidancePause && detail.answerGuidance && currentPrincipalIsHuman !== false ? (
            <div className="space-y-2">
              {detail.guidancePause.kind !== 'spec' && detail.guidancePause.verification
                ? <VerificationEvidence step={detail.guidancePause.verification} readLog={detail.readVerificationLog} /> : null}
              <fieldset disabled={detail.candidateBusy}>
                <GuidanceReply key={detail.guidancePause.stepId} pause={detail.guidancePause} answer={detail.answerGuidance} />
              </fieldset>
            </div>
          ) : null}
          {detail.exactCandidateStep && currentPrincipalIsHuman !== false ? (
            <ExactCandidatePanel key={detail.exactCandidateStep.id} step={detail.exactCandidateStep}
              disabled={operatorActionPending || detail.candidateBusy === true || detail.guidanceBusy === true} detail={detail} />
          ) : null}
        </div>
        <Tabs
          label="Run detail sections"
          tabs={tabs}
          value={visibleTab}
          className="flex min-h-0 flex-1 flex-col px-4"
          listClassName="shrink-0"
          onValueChange={(next) => {
            setKeptTabId(next as RunDetailTabId);
          }}
        >
          <TabPanel value="summary" className={panelClass}>
            <RunProgress run={run} workflow={detail.activity.workflow.value} attempts={detail.activity.steps.value}
              {...(canDecideGate(run, 'docs.human_review') ? { onDocs: () => setKeptTabId('docs') } : {})} />
            {docsOutcome ? <p className="mb-4 text-sm text-subtext">
              {docsActivityCopy[docsOutcome.code]}{' · '}
              <button type="button" className="text-primary underline" onClick={() => setKeptTabId('activity')}>View Activity</button>
            </p> : null}
            {run.currentStep === 'pr.human_review' && !run.terminal && currentPrincipalIsHuman !== false ? (() => {
              const gate = detail.activity.steps.value?.find(step => step.step === 'pr.human_review' && step.endedAt === null);
              return gate ? <RunPrReview key={gate.id} gate={gate} detail={detail} principalId={currentPrincipalId} /> : null;
            })() : null}
            <RunDetailSummary
              run={run}
              {...(() => {
                const gate = run.currentStep === 'implementation.human_review' && !run.terminal
                  ? detail.activity.steps.value?.find(step => step.step === run.currentStep && step.endedAt === null) : undefined;
                return gate?.draftReview ? { draftGate: gate } : {};
              })()}
              pullRequest={detail.pullRequest}
              pullRequestCheck={detail.pullRequestCheck}
              {...(detail.checkPullRequest !== undefined ? { onCheckPullRequest: detail.checkPullRequest } : {})}
              sessions={detail.sessions}
            />
          </TabPanel>
          <TabPanel value="spec" className={panelClass}>
            {specExpanded ? (
              <div data-testid="pane-spec-expanded" className="flex h-full items-center justify-center p-6 text-sm text-subtext">
                Viewing the spec in full screen.
              </div>
            ) : (
              <RunDetailSpecTab
                spec={detail.spec}
                run={run}
                controller={controller}
                onCreateComment={detail.createSpecComment}
                onReloadNeeded={detail.reloadSpec}
              />
            )}
          </TabPanel>
          <TabPanel value="acceptance" className={panelClass}>
            {run.currentStep === 'implementation.human_review' ? (() => {
              const verification = gateVerification(detail.activity.steps.value);
              return verification ? <VerificationEvidence step={verification} readLog={detail.readVerificationLog} /> :
                <p className="text-sm text-subtext">Verification required</p>;
            })() : null}
            {!acceptanceExpanded ? <AcceptanceGuide detail={acceptance} viewRef={paneGuide}
              hasPullRequest={detail.pullRequest.status === 'success' && detail.pullRequest.value !== null} /> : null}
          </TabPanel>
          <TabPanel value="docs" className={panelClass}>
            <RunDocsPane run={run} detail={detail} onActivity={() => setKeptTabId('activity')} />
          </TabPanel>
          <TabPanel value="activity" className={panelClass} keepMounted>
            <RunActivity run={run} activity={detail.activity} sessions={detail.sessions} readLog={detail.readVerificationLog} active={visibleTab === 'activity'}
              draftInvalidated={!!detail.pullRequestCheck.error || detail.pullRequestCheck.pending === true} />
          </TabPanel>
        </Tabs>
      </div>

      {specReady ? (
        <RunDetailSpecOverlay
          open={specExpanded}
          onClose={closeOverlay}
          run={run}
          markdown={specMarkdown}
          artifactId={specArtifactId}
          feedback={specFeedback}
          controller={controller}
          currentPrincipalId={currentPrincipalId}
          onApprove={onApprove}
          onRequestChanges={onRequestChanges}
          onCreateComment={detail.createSpecComment}
          onReloadNeeded={detail.reloadSpec}
        />
      ) : null}
      {acceptanceGuide ? <RunDetailAcceptanceOverlay key={run.id} open={acceptanceExpanded} onClose={closeOverlay}
        run={run} detail={detail} currentPrincipalId={currentPrincipalId} expandRef={expandRef} viewRef={dialogGuide}
        navigation={{ passed, failed, untried, canPrevious: canPreviousItem, canNext: canNextItem,
          onPrevious: previousItem, onNext: nextItem }} /> : null}
    </>
  );
}

const recoveryTitles: Record<RepairRecovery['reason'], string> = {
  repair_no_change: 'Repair found nothing to fix',
  verification_timeout: 'Verification timed out',
  verification_failed: 'Verification still fails',
  ci_recheck_unresolved: 'CI could not be confirmed',
  review_blocked: 'Review found changes to make'
};

function RepairRecoveryPanel({ pause, detail, canReply, disabled }: {
  pause: RepairRecovery; detail: RunDetailState; canReply: boolean; disabled: boolean;
}) {
  const [guidance, setGuidance] = useState('');
  const [error, setError] = useState<string>();
  const inFlight = useRef(false);
  const [busy, setBusy] = useState(false);
  async function submit(kind: 'verify_current_branch' | 'guidance') {
    if (inFlight.current || disabled || !pause.actions.includes(kind)) return;
    const operation = kind === 'guidance'
      ? () => detail.answerGuidance?.(pause.pauseStepId, guidance.trim())
      : () => detail.verifyCurrentBranch?.(pause.pauseStepId);
    inFlight.current = true;
    setBusy(true);
    setError(undefined);
    try {
      const result = await operation();
      if (result?.status === 'error') setError(decisionErrorInfo(result.error).message);
      else if (kind === 'guidance') setGuidance('');
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }
  function evidence(value: RepairRecovery['evidence'], label: string) {
    if (!value) return null;
    const step = detail.actionSteps?.find(item => item.id === value.stepId);
    return <details className="space-y-1">
      <summary>{label}</summary>
      <p>Checked commit: <code className="break-all">{value.candidateSha}</code></p>
      {value.kind === 'host' && step ? <VerificationEvidence step={step} readLog={detail.readVerificationLog} /> : null}
      {value.kind === 'host' && !step && value.command ? <p>{value.command.name}: {value.command.status}</p> : null}
      {value.checks?.map((check, index) => <div key={index}><p>{check.name}</p>
        {check.output ? <pre className="max-h-40 overflow-auto whitespace-pre-wrap">{check.output}</pre> : null}</div>)}
      {value.findings?.map((finding, index) => <p key={index}>{finding}</p>)}
    </details>;
  }
  const pending = pause.phase === 'ci_check_pending';
  const ci = pause.rerunSpent !== undefined;
  const checkCiAgain = ci && pause.reason !== 'verification_timeout' && pause.candidateSha === pause.headSha;
  const canGuide = canReply && pause.actions.includes('guidance') && detail.answerGuidance;
  const canVerify = canReply && pause.actions.includes('verify_current_branch') && detail.verifyCurrentBranch;
  return <section aria-label="Repair recovery" className="mt-2 space-y-2 text-sm">
    <p className="font-medium">{pending ? 'Waiting for CI' : recoveryTitles[pause.reason]}</p>
    <p>Candidate: <code className="break-all">{pause.candidateSha}</code></p>
    <p>Target: <code className="break-all">{pause.targetSha}</code></p>
    {pause.headSha ? <p>Published head: <code className="break-all">{pause.headSha}</code></p> : null}
    {pending ? <p role="status">{pause.rerunState === 'running' ? 'The CI rerun is running.'
      : pause.rerunState === 'waiting_for_start' ? 'Waiting for the CI rerun to start.'
      : pause.rerunSpent ? 'Checking the published result.' : 'Checking CI or its available rerun.'}
      {pause.deadlineAt ? <> Deadline: <time dateTime={pause.deadlineAt}>{pause.deadlineAt}</time>.</> : null}</p> : null}
    {!pending && pause.notice ? <p>{pause.notice === 'target_changed' ? 'The target moved during the CI check. Verify to integrate it.'
      : pause.notice === 'ci_provenance_unavailable' ? 'CI passed, but the published commit does not have a matching verification and review receipt.'
      : 'CI cleared the earlier failure, so that failure is no longer available for repair.'}</p> : null}
    {pause.reason === 'repair_no_change' ? <p>The host found that the candidate and the failed input have the same tree.</p> : null}
    {evidence(pause.evidence, pause.reason === 'review_blocked' ? 'Blocking findings' : 'Latest evidence')}
    {evidence(pause.guidanceBasis, 'Earlier completed failure available for repair')}
    {!pause.evidence && !pause.guidanceBasis ? <p>Check evidence is unavailable.</p> : null}
    {pause.attempt ? <p>Repair attempt {pause.attempt}. {pause.explanation ?? 'No repair explanation was recorded.'}</p> : null}
    {pause.repairStepId ? <p>See Activity for repair rounds and attempt history.</p> : null}
    {!pending && pause.guidanceBlocked ? <p>{pause.guidanceBlocked === 'repair_attempts_exhausted'
      ? 'No repair attempts remain in this lane.' : pause.guidanceBlocked === 'review_changes_required'
        ? 'Commit a revision addressing the findings before verifying again.'
        : 'Repair needs a completed failure on the current candidate.'}</p> : null}
    {error ? <p role="alert" className="text-red">{error}</p> : null}
    {canVerify || canGuide ? <fieldset disabled={disabled || busy || detail.guidanceBusy} className="space-y-2">
      {canVerify ? <div className="space-y-1">
        <Button type="button" onClick={() => void submit('verify_current_branch')}>{checkCiAgain ? 'Check CI again' : 'Verify current branch'}</Button>
        {ci ? <p>If the target branch has moved, Autocatalyst integrates it and verifies the updated branch before updating this pull request.</p> : null}
        {checkCiAgain && pause.rerunSpent ? <p>No automatic rerun remains for this commit. If nothing has changed, checking again will show the same failure unless someone reruns the job on the code host.</p> : null}
      </div> : null}
      {canGuide ? <form className="space-y-2" onSubmit={event => { event.preventDefault(); if (guidance.trim()) void submit('guidance'); }}>
        <Textarea aria-label="Repair guidance" rows={2} value={guidance} onChange={event => setGuidance(event.target.value)} />
        <p>{pause.attempt ? 'Guidance starts the next repair attempt.' : 'Guidance starts the first repair attempt.'} Verify first if you have committed a newer candidate.</p>
        <Button type="submit" disabled={!guidance.trim()}>Send to repair</Button>
      </form> : null}
    </fieldset> : null}
  </section>;
}

function GuidanceReply({ pause, answer }: {
  pause: NonNullable<RunDetailState['guidancePause']>;
  answer: NonNullable<RunDetailState['answerGuidance']>;
}): ReactNode {
  const [body, setBody] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  return (
    <form className="mt-2 space-y-2" onSubmit={event => {
      event.preventDefault();
      if (!body.trim() || busy) return;
      setBusy(true);
      setError(undefined);
      void answer(pause.stepId, body.trim()).then(result => {
        if (result.status === 'error') {
          setError(decisionErrorInfo(result.error).message);
          setBusy(false);
        }
      });
    }}>
      <p className="text-sm">{pause.kind === 'spec' ? `Spec ${pause.role === 'implementer' ? 'author' : 'reviewer'} asks:` : pause.kind === 'repair' ? 'CI repair needs guidance:' : 'Build needs guidance:'} {pause.question}</p>
      <Textarea aria-label={pause.kind === 'spec' ? 'Answer spec question' : pause.kind === 'repair' ? 'Give CI repair guidance' : 'Give build guidance'} value={body} onChange={event => setBody(event.target.value)} rows={2} />
      {error ? <p role="alert" className="text-sm text-red">{error}</p> : null}
      <Button type="submit" disabled={busy || !body.trim()}>{pause.kind === 'build' ? 'Send guidance' : 'Send answer'}</Button>
    </form>
  );
}

function ExactCandidatePanel({ step, detail, disabled }: { step: RunStep; detail: RunDetailState; disabled: boolean }) {
  const [confirmed, setConfirmed] = useState(false);
  const [selected, setSelected] = useState<Record<string, boolean>>({});
  const [notes, setNotes] = useState<Record<string, string>>({});
  const [status, setStatus] = useState<{ text: string; error?: boolean }>();
  const action = step.candidateAction;
  if (!action) return step.candidateUnavailable ? <p className="text-sm text-subtext">{step.candidateUnavailable.message}</p> : null;
  const accepting = action.kind === 'accept_candidate';
  const findings = accepting ? action.eligibleFindingIds : [];
  const settlements = findings.filter(id => selected[id]).map(feedbackId => ({ feedbackId, reason: notes[feedbackId]?.trim() ?? '' }));
  const blocked = accepting && (action.requiredFindingIds.some(id => !selected[id]) || action.nonWaivableBlockingFindingIds.length > 0);
  const title = (id: string) => detail.candidateFeedback?.find(item => item.id === id)?.title ?? id;
  return <form className="mt-3 space-y-2 text-sm" onSubmit={event => {
    event.preventDefault();
    if (!confirmed || disabled || blocked || settlements.some(item => !item.reason) || !detail.submitCandidate) return;
    setStatus({ text: 'Submitting exact candidate decision…' });
    setConfirmed(false);
    void detail.submitCandidate(step.id, settlements).then(result => {
      if (result.status === 'ok') setStatus({ text: 'Decision recorded. Verification will continue through the normal workflow.' });
      else setStatus({ text: decisionErrorInfo(result.error).message, error: true });
    });
  }}>
    <p className="font-medium">{accepting ? 'Accept reviewed candidate and verify' : 'Resume through verification'}</p>
    {!accepting ? <p>Stopped step: {action.stoppedStep}</p> : null}
    <p>Branch: <code>{action.branch}</code></p>
    <p>Build-reviewed commit: <code className="break-all">{action.buildReviewedSha}</code></p>
    <p>Review: <code className="break-all">{action.buildReviewStepId}</code> · round {action.buildReviewRound}</p>
    <p>Retained head to verify: <code className="break-all">{action.candidateSha}</code></p>
    {action.proofKind === 'spec_freeze' ? <p>The host proved the shipped-spec update. Fresh checks will run on the retained head.</p> : null}
    <p className="text-subtext">The offer is based on saved evidence. Live workspace and remote state are checked on submission.</p>
    <fieldset disabled={disabled} className="space-y-2">
      {findings.map(id => <div key={id} className="space-y-1">
        <label className="flex gap-2"><input type="checkbox" checked={selected[id] === true}
          onChange={event => setSelected(previous => ({ ...previous, [id]: event.target.checked }))} />
          Accept without a fix: {title(id)} {accepting && action.requiredFindingIds.includes(id) ? '(required)' : ''}</label>
        {selected[id] ? <Textarea aria-label={`Reason for ${title(id)}`} rows={2} maxLength={4000} value={notes[id] ?? ''}
          onChange={event => setNotes(previous => ({ ...previous, [id]: event.target.value }))} /> : null}
      </div>)}
      {accepting && action.nonWaivableBlockingFindingIds.length > 0 ? <p>Cannot settle here: {action.nonWaivableBlockingFindingIds.map(title).join(', ')}</p> : null}
      {accepting && findings.length > 0 ? <p>Unselected warnings and informational findings stay open for implementation review.</p> : null}
      <label className="flex gap-2"><input type="checkbox" checked={confirmed}
        onChange={event => setConfirmed(event.target.checked)} /> Confirm this exact retained head</label>
      <Button type="submit" disabled={!confirmed || blocked || settlements.some(item => !item.reason)}>
        {accepting ? 'Accept reviewed candidate and verify' : 'Resume through verification'}
      </Button>
    </fieldset>
    {status ? <p role={status.error ? 'alert' : 'status'}>{status.text}</p> : null}
  </form>;
}
