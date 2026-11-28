/**
 * The keyboard shortcuts overlay.
 *
 * It opens on `?` (wired through the action registry at the shell scope), lists every
 * registered action with its bindings, and closes on Escape or a backdrop click via the
 * `Dialog` wrapper. Bindings render through the shared `ShortcutList` component (with no
 * `limit`, so every alternate shows), separating alternates with "or" and sequence steps
 * with "then". The list is built entirely from the registry, so a newly registered action
 * appears here with no extra wiring.
 */
import type { ReactNode } from 'react';

import { Dialog } from '../ui/dialog.js';
import { ShortcutList, type ShortcutPlatform } from '../ui/shortcut.js';
import { approvalBlockedReason } from '../features/acceptance/acceptance-state.js';
import { ACTIONS, actionApplies, implementationDecisionReady, type ActionState } from './action-registry.js';
import { isMacPlatform } from './key-utils.js';

export interface ShortcutsOverlayProps {
  readonly open: boolean;
  onOpenChange(open: boolean): void;
  readonly actionState?: ActionState;
}

export function ShortcutsOverlay({ open, onOpenChange, actionState = {} }: ShortcutsOverlayProps): ReactNode {
  const platform: ShortcutPlatform = isMacPlatform() ? 'mac' : 'other';
  return (
    <Dialog open={open} onOpenChange={onOpenChange} title="Keyboard shortcuts">
      <ul className="flex flex-col gap-1.5">
        {ACTIONS.map((action) => {
          if (action.id === 'implementation-gate-approve' || action.id === 'implementation-gate-request-changes') {
            if (!implementationDecisionReady(actionState)) return null;
            if (!actionApplies(action, actionState)) {
              if (action.id !== 'implementation-gate-approve' || !actionState.implementationDecision) return null;
              return <li key={action.id} aria-disabled="true" className="text-sm text-text">
                <span className="text-subtext">{action.name}</span>
                <p>{approvalBlockedReason(actionState.implementationDecision)}</p>
              </li>;
            }
          }
          return <li key={action.id} className="flex items-center justify-between gap-6 text-sm text-text">
            <span>{action.name}</span>
            <ShortcutList bindings={action.keys} platform={platform} />
          </li>;
        })}
      </ul>
    </Dialog>
  );
}
