import type { FeedbackResponse, Principal, RunDocDiffProposal } from '@autocatalyst/api-contract';
import { ControlPlaneClientError, type ControlPlaneClient } from '@autocatalyst/sdk';
import { useLayoutEffect, useRef, useState } from 'react';
import { parseDocsDiff, type DocsDiffFile } from './docs-diff.js';
import { docsActionError } from './docs-review-state.js';
import type { RunActionResult } from './use-run-detail.js';

type ReviewRead =
  | { status: 'loading' }
  | { status: 'error'; message: string }
  | { status: 'ready'; proposal: RunDocDiffProposal; files: DocsDiffFile[];
      feedback: readonly FeedbackResponse[]; principal: Principal | undefined };

const loading: ReviewRead = { status: 'loading' };

export function useDocsReview({ client, scope, refresh }: {
  client: ControlPlaneClient; scope: object; refresh: () => void;
}, runId: string, gateStepId: string, refreshVersion: string) {
  const [state, setState] = useState<ReviewRead>(loading);
  const [notice, setNotice] = useState<ReturnType<typeof docsActionError>>();
  const [pending, setPending] = useState(false);
  const operation = useRef<object | undefined>(undefined);
  const readRef = useRef<(() => Promise<boolean>) | undefined>(undefined);
  const owner = useRef<object | undefined>(undefined);

  useLayoutEffect(() => {
    const current = {};
    owner.current = current;
    let readVersion = 0;
    const read = async (): Promise<boolean> => {
      const version = ++readVersion;
      const live = () => owner.current === current && version === readVersion;
      setState(loading);
      try {
        const [proposal, { feedback }, principal] = await Promise.all([
          client.getRunDocDiffProposal(runId), client.listRunFeedback(runId),
          client.getPrincipal().then(result => result.principal).catch(() => undefined)
        ]);
        if (!live()) return false;
        if (proposal.docsReview.gateStepId !== gateStepId) {
          refresh();
          setState({ status: 'error', message: 'The documentation review changed. Refresh before deciding.' });
          return false;
        }
        const files = parseDocsDiff(proposal);
        if (files === null) {
          setState({ status: 'error', message: 'The complete documentation diff could not be displayed. No review action was taken.' });
          return false;
        }
        setState({ status: 'ready', proposal, files, feedback: feedback.filter(item => item.target === 'docs'), principal });
        setNotice(previous => previous?.hold ? undefined : previous);
        return true;
      } catch (error) {
        if (!live()) return false;
        const code = error instanceof ControlPlaneClientError ? error.response.error.code : undefined;
        const missing = error instanceof ControlPlaneClientError && error.status === 404;
        if (missing) refresh();
        setState({ status: 'error', message: missing || code === 'stale_docs_base' || code === 'docs_apply_pending'
          ? docsActionError(error).message : 'The documentation review could not be loaded.' });
        return false;
      }
    };
    readRef.current = read;
    void read();
    return () => {
      if (owner.current === current) owner.current = undefined;
      readRef.current = undefined;
    };
  }, [client, scope, runId, gateStepId, refresh, refreshVersion]);

  async function mutate(action: (reference: RunDocDiffProposal['docsReview']) => Promise<unknown>): Promise<RunActionResult> {
    const current = owner.current;
    if (current === undefined || operation.current || state.status !== 'ready' || state.principal?.kind !== 'human' || notice?.hold) {
      return { status: 'error', error: new Error('The documentation review is not ready.') };
    }
    const token = {};
    operation.current = token;
    setPending(true);
    setNotice(undefined);
    let result: RunActionResult;
    try {
      await action(state.proposal.docsReview);
      result = { status: 'ok' };
    } catch (error) {
      result = { status: 'error', error };
    }
    if (operation.current === token) {
      operation.current = undefined;
      // A reconnect may retire this read, but the selected review component has
      // not changed. Reconcile the current reads before allowing a fresh action.
      if (owner.current !== undefined) {
        if (result.status === 'error') setNotice(docsActionError(result.error));
        refresh();
        setPending(false);
        void readRef.current?.();
      }
    }
    return result;
  }

  return { state, notice, pending, mutate, retry: () => { refresh(); void readRef.current?.(); } };
}
