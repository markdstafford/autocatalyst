/**
 * Theme provider rendering tests: it writes the html theme attributes, follows
 * the system color scheme in system mode, and updates attributes and stored
 * values when the operator changes mode, slot, and accent through the hook.
 */
import { act, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { PREFERENCES_STORAGE_KEY } from './preferences.js';
import { ThemeProvider, useTheme } from './theme-provider.js';

interface MediaControl {
  setMatches(matches: boolean): void;
}

function installMatchMedia(initialDark: boolean): MediaControl {
  let matches = initialDark;
  const listeners = new Set<(event: MediaQueryListEvent) => void>();
  const media = {
    get matches() {
      return matches;
    },
    media: '(prefers-color-scheme: dark)',
    addEventListener: (_type: string, listener: (event: MediaQueryListEvent) => void) => {
      listeners.add(listener);
    },
    removeEventListener: (_type: string, listener: (event: MediaQueryListEvent) => void) => {
      listeners.delete(listener);
    }
  };
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    writable: true,
    value: () => media
  });
  return {
    setMatches(next: boolean) {
      matches = next;
      for (const listener of listeners) {
        listener({ matches: next } as MediaQueryListEvent);
      }
    }
  };
}

let captured: ReturnType<typeof useTheme> | undefined;

function Probe(): null {
  captured = useTheme();
  return null;
}

afterEach(() => {
  window.localStorage.clear();
  captured = undefined;
  vi.restoreAllMocks();
  Reflect.deleteProperty(window, 'matchMedia');
});

function attrs() {
  const root = document.documentElement;
  return {
    theme: root.getAttribute('data-theme'),
    mode: root.getAttribute('data-theme-mode'),
    primary: root.getAttribute('data-primary-accent'),
    secondary: root.getAttribute('data-secondary-accent')
  };
}

describe('ThemeProvider', () => {
  it('sets all four theme attributes on the html element', () => {
    installMatchMedia(false);
    render(
      <ThemeProvider>
        <Probe />
      </ThemeProvider>
    );
    expect(attrs()).toEqual({
      theme: 'catppuccin-latte',
      mode: 'light',
      primary: 'sapphire',
      secondary: 'teal'
    });
  });

  it('follows prefers-color-scheme in system mode, including later changes', () => {
    const control = installMatchMedia(true);
    render(
      <ThemeProvider>
        <Probe />
      </ThemeProvider>
    );
    expect(attrs().mode).toBe('dark');
    expect(attrs().theme).toBe('catppuccin-mocha');

    act(() => {
      control.setMatches(false);
    });
    expect(attrs().mode).toBe('light');
    expect(attrs().theme).toBe('catppuccin-latte');
  });

  it('updates attributes and stored values through the hook', () => {
    installMatchMedia(false);
    render(
      <ThemeProvider>
        <Probe />
      </ThemeProvider>
    );

    act(() => {
      captured?.setThemeMode('dark');
      captured?.setDarkTheme('github-dark');
      captured?.setPrimaryAccent('mauve');
      captured?.setSecondaryAccent('green');
    });

    expect(attrs()).toEqual({
      theme: 'github-dark',
      mode: 'dark',
      primary: 'mauve',
      secondary: 'green'
    });

    const stored = JSON.parse(window.localStorage.getItem(PREFERENCES_STORAGE_KEY) ?? '{}');
    expect(stored.themeMode).toBe('dark');
    expect(stored.darkTheme).toBe('github-dark');
    expect(stored.primaryAccent).toBe('mauve');
    expect(stored.secondaryAccent).toBe('green');
  });
});

function storageEvent(key: string = PREFERENCES_STORAGE_KEY, storageArea: Storage = window.localStorage): void {
  act(() => {
    window.dispatchEvent(new StorageEvent('storage', { key, storageArea, newValue: null }));
  });
}

it('synchronizes only the feature fields from matching storage events, without write-back', () => {
  render(<ThemeProvider><Probe /></ThemeProvider>);
  const setItem = vi.spyOn(Object.getPrototypeOf(window.localStorage), 'setItem');
  window.localStorage.setItem(PREFERENCES_STORAGE_KEY, JSON.stringify({
    themeMode: 'dark', darkTheme: 'dracula', primaryAccent: 'mauve', secondaryAccent: 'pink',
    bodyFont: 'Georgia', monoFont: 'Courier New', sidebarOpen: false, detailPaneVisible: false,
    sidePaneWidthPx: 600, runViews: { version: 99 }
  }));
  setItem.mockClear();

  storageEvent('autocatalyst.bearerToken');
  storageEvent(PREFERENCES_STORAGE_KEY, window.sessionStorage);
  const read = vi.spyOn(Object.getPrototypeOf(window.localStorage), 'getItem')
    .mockImplementationOnce(() => { throw new Error('blocked'); });
  storageEvent();
  expect(attrs().theme).toBe('catppuccin-latte');
  read.mockRestore();

  storageEvent();
  expect(attrs()).toEqual({ theme: 'dracula', mode: 'dark', primary: 'mauve', secondary: 'pink' });
  const rootStyles = () => getComputedStyle(document.documentElement);
  expect(rootStyles().getPropertyValue('--font-sans')).toBe('"Georgia", "Inter Variable", ui-sans-serif, system-ui, sans-serif');
  expect(rootStyles().getPropertyValue('--font-mono')).toBe('"Courier New", "Fira Code", ui-monospace, monospace');
  expect(captured?.preferences).toMatchObject({ sidebarOpen: true, detailPaneVisible: true, sidePaneWidthPx: 440 });

  window.localStorage.removeItem(PREFERENCES_STORAGE_KEY);
  storageEvent();
  expect(attrs()).toEqual({ theme: 'catppuccin-latte', mode: 'light', primary: 'sapphire', secondary: 'teal' });
  expect(rootStyles().getPropertyValue('--font-sans')).toBe('"Inter Variable", ui-sans-serif, system-ui, sans-serif');
  expect(rootStyles().getPropertyValue('--font-mono')).toBe('"Fira Code", ui-monospace, monospace');
  expect(setItem).not.toHaveBeenCalled();
});

it('installs one storage listener across preference changes and removes it on unmount', () => {
  const add = vi.spyOn(window, 'addEventListener');
  const remove = vi.spyOn(window, 'removeEventListener');
  const { unmount } = render(<ThemeProvider><Probe /></ThemeProvider>);
  act(() => captured?.setDarkTheme('dracula'));
  const registrations = add.mock.calls.filter(([type]) => type === 'storage');
  expect(registrations).toHaveLength(1);
  unmount();
  expect(remove).toHaveBeenCalledWith('storage', registrations[0]?.[1]);
});
