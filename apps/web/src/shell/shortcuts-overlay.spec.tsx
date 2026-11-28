/**
 * Shortcuts overlay tests: it lists every registered action with its key caps (so a
 * newly registered action would appear), and surfaces no unregistered keys.
 */
import { render, screen, within } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { makeRun } from '../runs/run-fixtures.js';
import { ACTIONS, actionKeyCaps } from './action-registry.js';
import { isMacPlatform } from './key-utils.js';
import { ShortcutsOverlay } from './shortcuts-overlay.js';

describe('ShortcutsOverlay', () => {
  it('lists every registered action with its name and key caps', () => {
    render(<ShortcutsOverlay open onOpenChange={vi.fn()} />);
    const list = within(screen.getByRole('dialog')).getByRole('list');
    const isMac = isMacPlatform();
    for (const action of ACTIONS.filter(action => !action.id.startsWith('implementation-gate-'))) {
      const row = within(list).getByText(action.name).closest('li');
      expect(row).not.toBeNull();
      for (const cap of actionKeyCaps(action.id, isMac)) {
        expect(within(row as HTMLElement).getByText(cap)).toBeDefined();
      }
    }
  });

  it('shows live implementation eligibility without keys or an interactive disabled approval', () => {
    const run = { ...makeRun(), currentStep: 'implementation.human_review' };
    const onOpenChange = vi.fn();
    const { rerender } = render(<ShortcutsOverlay open onOpenChange={onOpenChange}
      actionState={{ run, implementationDecision: { failed: 1, open: 0, untried: 2 } }} />);
    const row = screen.getByText('Approve').closest('li')!;
    expect(row.getAttribute('aria-disabled')).toBe('true');
    expect(within(row).getByText('Approve is not available while 1 item is failed. Change their marks or request changes.')).toBeDefined();
    expect(row.querySelector('button, kbd')).toBeNull();
    expect(screen.getByText('Request changes')).toBeDefined();
    rerender(<ShortcutsOverlay open onOpenChange={onOpenChange}
      actionState={{ run, implementationDecision: { failed: 0, open: 0, untried: 2 } }} />);
    expect(screen.getByText('Approve').closest('li')?.hasAttribute('aria-disabled')).toBe(false);
    expect(screen.queryByText('Request changes')).toBeNull();
    rerender(<ShortcutsOverlay open onOpenChange={onOpenChange} actionState={{ run: { ...run, currentStep: 'pr.human_review' } }} />);
    expect(screen.queryByText('Approve')).toBeNull();
  });

  it('renders nothing when closed', () => {
    render(<ShortcutsOverlay open={false} onOpenChange={vi.fn()} />);
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});
