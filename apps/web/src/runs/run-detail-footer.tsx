/**
 * The run-detail → shell-footer bridge.
 *
 * The pane publishes tab-specific footer content. The selected-run route also
 * publishes reactive decision eligibility for the shell's shortcuts overlay.
 * Neither consumer owns or fetches run data.
 */
import { createContext, useContext, useMemo, useState, type ReactNode } from 'react';

import type { AcceptanceNavigationProps } from '../features/acceptance/acceptance-nav.js';
import type { ActionState } from '../shell/action-registry.js';

export type RunDetailFooterContent = SpecFooterContent | (AcceptanceNavigationProps & { readonly kind: 'acceptance' });

interface SpecFooterContent {
  readonly kind?: 'spec';
  readonly openCount: number;
  readonly resolvedCount: number;
  readonly hasComments: boolean;
  readonly canPrevious: boolean;
  readonly canNext: boolean;
  onPrevious(): void;
  onNext(): void;
}

interface RunDetailFooterContextValue {
  readonly content: RunDetailFooterContent | null;
  setContent(content: RunDetailFooterContent | null): void;
  readonly actionState: ActionState;
  setActionState(state: ActionState): void;
}

const RunDetailFooterContext = createContext<RunDetailFooterContextValue | undefined>(undefined);

export function RunDetailFooterProvider({ children }: { readonly children: ReactNode }): ReactNode {
  const [content, setContent] = useState<RunDetailFooterContent | null>(null);
  const [actionState, setActionState] = useState<ActionState>({});
  const value = useMemo<RunDetailFooterContextValue>(() =>
    ({ content, setContent, actionState, setActionState }), [content, actionState]);
  return <RunDetailFooterContext.Provider value={value}>{children}</RunDetailFooterContext.Provider>;
}

/** Read the bridge, or `undefined` when no provider is present (e.g. isolated component tests). */
export function useRunDetailFooterOptional(): RunDetailFooterContextValue | undefined {
  return useContext(RunDetailFooterContext);
}

/** Read the bridge; throws when used outside a provider. */
export function useRunDetailFooter(): RunDetailFooterContextValue {
  const value = useRunDetailFooterOptional();
  if (value === undefined) {
    throw new Error('useRunDetailFooter must be used within a RunDetailFooterProvider.');
  }
  return value;
}
