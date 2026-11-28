/**
 * Router behavior tests: `/` redirects to `/runs` (the shell with the connect empty
 * state when no token is stored), `/settings` redirects to `/settings/general`
 * (the settings frame with the General page), and unknown paths render the
 * not-found page outside the shell. Routes mount under a `MemoryRouter`.
 */
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, describe, expect, it } from 'vitest';

import { AppRoutes } from './app.js';
import { ControlPlaneClientProvider } from './client/client-provider.js';
import { clearBearerToken } from './auth/token-store.js';
import { ThemeProvider } from './theme/theme-provider.js';

function okHealth(): Response {
  return new Response(JSON.stringify({ status: 'ok', database: { status: 'reachable' } }), {
    status: 200,
    headers: { 'content-type': 'application/json' }
  });
}

function renderAt(path: string): void {
  render(
    <ThemeProvider>
      <ControlPlaneClientProvider fetch={async () => okHealth()}>
        <MemoryRouter initialEntries={[path]}>
          <AppRoutes />
        </MemoryRouter>
      </ControlPlaneClientProvider>
    </ThemeProvider>
  );
}

afterEach(() => {
  clearBearerToken();
});

describe('AppRoutes', () => {
  it('redirects / to /runs and shows the shell with the connect empty state', () => {
    renderAt('/');
    expect(screen.getByRole('heading', { level: 1, name: 'All runs' })).toBeDefined();
    expect(screen.getByRole('heading', { name: 'Connect to the control plane' })).toBeDefined();
    expect(screen.getByRole('button', { name: 'Open connection settings' })).toBeDefined();
  });

  it('marks the named view sidebar entry as the current page on /runs', () => {
    renderAt('/runs');
    const runs = screen.getByRole('link', { name: 'Runs' });
    expect(runs.getAttribute('aria-current')).toBeNull();
    expect(screen.getByRole('link', { name: 'All runs' }).getAttribute('aria-current')).toBe('page');
  });

  it('redirects /settings to /settings/general and shows the General page', () => {
    renderAt('/settings');
    // Header shows the breadcrumb + title; the settings page shows its own title.
    expect(screen.getByRole('heading', { level: 1, name: 'General' })).toBeDefined();
    expect(screen.getByLabelText('Interface font')).toBeDefined();
    expect(screen.getByRole('link', { name: 'General' }).getAttribute('aria-current')).toBe('page');
    expect(screen.getAllByRole('link').map(({ textContent }) => textContent)).toEqual([
      'General', 'Appearance', 'Connection', 'Projects'
    ]);
  });

  it('renders the settings sidebar with a Back control on the connection route', () => {
    renderAt('/settings/connection');
    expect(screen.getByRole('button', { name: 'Back' })).toBeDefined();
    expect(screen.queryByRole('button', { name: 'Close settings' })).toBeNull();
    const connection = screen.getByRole('link', { name: 'Connection' });
    expect(connection.getAttribute('aria-current')).toBe('page');
  });

  it('leaves Escape to an open Appearance popup before closing Settings', async () => {
    const user = userEvent.setup();
    renderAt('/settings/appearance');
    const trigger = screen.getByRole('combobox', { name: 'Theme mode' });
    await user.tab();
    expect(document.activeElement).toBe(trigger);
    await user.keyboard('{Enter}');
    expect(await screen.findByRole('listbox')).toBeDefined();
    await user.keyboard('{ArrowDown}{Escape}');
    await waitFor(() => {
      expect(screen.queryByRole('listbox')).toBeNull();
      expect(document.activeElement).toBe(trigger);
    });
    expect(screen.getByRole('heading', { level: 1, name: 'Appearance' })).toBeDefined();
    await user.keyboard('{Escape}');
    expect(await screen.findByRole('heading', { level: 1, name: 'All runs' })).toBeDefined();
  });

  it('renders the not-found page for an unknown path, with a link back to /runs', () => {
    renderAt('/not-a-route');
    expect(screen.getByRole('heading', { name: 'Page not found' })).toBeDefined();
    const link = screen.getByRole('link', { name: 'Back to runs' });
    expect(link.getAttribute('href')).toBe('/runs');
  });
});
