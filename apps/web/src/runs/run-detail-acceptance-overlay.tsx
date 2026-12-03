import type { Run } from '@autocatalyst/api-contract';
import { X } from 'lucide-react';
import { useState, type ReactNode, type Ref } from 'react';

import { AcceptanceGuide } from '../features/acceptance/acceptance-guide.js';
import { AcceptanceNavigation, type AcceptanceNavigationProps } from '../features/acceptance/acceptance-nav.js';
import { Button } from '../ui/button.js';
import { Dialog } from '../ui/dialog.js';
import { Tooltip } from '../ui/tooltip.js';
import { runDisplayTitle } from './run-fields.js';
import { ImplementationGateDecision } from './spec-gate-decision.js';
import { VerificationEvidence, gateVerification } from './verification-evidence.js';
import type { RunDetailState } from './use-run-detail.js';

export function RunDetailAcceptanceOverlay({ open, onClose, run, detail, currentPrincipalId, navigation, expandRef, viewRef }: {
  readonly open: boolean;
  onClose(): void;
  readonly run: Run;
  readonly detail: RunDetailState;
  readonly currentPrincipalId: string | undefined;
  readonly navigation: AcceptanceNavigationProps;
  readonly expandRef: { readonly current: HTMLElement | null };
  readonly viewRef: Ref<HTMLDivElement>;
}): ReactNode {
  const [popoverContainer, setPopoverContainer] = useState<HTMLDivElement | null>(null);
  const state = detail.acceptance?.state;
  const title = runDisplayTitle(run);
  const verification = gateVerification(detail.activity.steps.value);
  return (
    <Dialog open={open} onOpenChange={next => { if (!next) onClose(); }} fullScreen titleVisuallyHidden
      title={`Acceptance — ${title}`} finalFocus={() => expandRef.current ?? undefined} data-testid="acceptance-overlay">
      <div className="flex items-center justify-between gap-3 border-b border-border px-4 py-2">
        <div className="flex min-w-0 items-center gap-3">
          <span className="truncate text-md font-medium text-text">{title}</span>
          {state && state.index >= 0 ?
            <span className="shrink-0 text-xs tabular-nums text-subtext">{state.index + 1} of {state.guide?.items.length}</span> : null}
        </div>
        <div className="flex shrink-0 items-center gap-3">
          <AcceptanceNavigation {...navigation} suppressKeyHints />
          <ImplementationGateDecision run={run} detail={detail} currentPrincipalId={currentPrincipalId}
            popoverContainer={popoverContainer} />
          <Tooltip label="Close">
            <Button variant="secondary" size="control-sm" aria-label="Close" onClick={onClose}
              className="aspect-square border-0 bg-transparent px-0 text-subtext hover:bg-hover hover:text-text">
              <X aria-hidden size={16} />
            </Button>
          </Tooltip>
        </div>
      </div>
      <div className="min-h-0 flex-1 overflow-auto px-4 py-3">
        <div className="mx-auto h-full" style={{ maxWidth: 'var(--width-reading-column)' }}>
          {open && run.currentStep === 'implementation.human_review' ? verification
            ? <VerificationEvidence step={verification} readLog={detail.readVerificationLog} />
            : <p className="text-sm text-subtext">Verification required</p> : null}
          {open ? <AcceptanceGuide detail={detail.acceptance} viewRef={viewRef}
            hasPullRequest={detail.pullRequest.status === 'success' && detail.pullRequest.value !== null} inDialog /> : null}
        </div>
      </div>
      <div ref={setPopoverContainer} />
    </Dialog>
  );
}
