import {
  createContext,
  useCallback,
  useContext,
  useLayoutEffect,
  useMemo,
  useState,
  type ReactNode
} from 'react';

import { fontStack, normalizeFontFamily } from './fonts.js';
import {
  APPEARANCE_FIELDS,
  DEFAULT_PREFERENCES,
  readStoredPreferences,
  resolveTheme,
  patchPreferences,
  type AccentId,
  type AppearanceField,
  type DarkTheme,
  type LightTheme,
  type Preferences,
  type ResolvedTheme,
  type ThemeMode
} from './preferences.js';

const DARK_QUERY = '(prefers-color-scheme: dark)';

function systemMedia(): MediaQueryList | undefined {
  try {
    return window.matchMedia?.(DARK_QUERY);
  } catch {
    return undefined;
  }
}

export interface ThemeContextValue {
  readonly preferences: Preferences;
  readonly resolvedTheme: ResolvedTheme;
  readonly unsavedFields: ReadonlySet<AppearanceField>;
  setThemeMode(mode: ThemeMode): void;
  setLightTheme(theme: LightTheme): void;
  setDarkTheme(theme: DarkTheme): void;
  setPrimaryAccent(accent: AccentId): void;
  setSecondaryAccent(accent: AccentId): void;
  setBodyFont(font: string): void;
  setMonoFont(font: string): void;
  updatePreferences(patch: Partial<Preferences>): void;
}

const ThemeContext = createContext<ThemeContextValue | undefined>(undefined);

function applyToDocument(preferences: Preferences, resolved: ResolvedTheme): void {
  const root = document.documentElement;
  root.setAttribute('data-theme', resolved.theme);
  root.setAttribute('data-theme-mode', resolved.mode);
  root.setAttribute('data-primary-accent', preferences.primaryAccent);
  root.setAttribute('data-secondary-accent', preferences.secondaryAccent);
  root.style.setProperty('--font-sans', fontStack('bodyFont', preferences.bodyFont));
  root.style.setProperty('--font-mono', fontStack('monoFont', preferences.monoFont));
}

interface PreferenceState {
  readonly applied: Preferences;
  readonly stored: Partial<Preferences>;
  readonly unsaved: ReadonlySet<AppearanceField>;
}

function applyRemote(current: PreferenceState, stored: Preferences): PreferenceState {
  let applied = current.applied;
  const unsaved = new Set(current.unsaved);
  for (const field of APPEARANCE_FIELDS) {
    if (current.stored[field] !== stored[field] || !unsaved.has(field)) {
      if (applied[field] !== stored[field]) applied = { ...applied, [field]: stored[field] };
    }
    if (applied[field] === stored[field]) unsaved.delete(field);
  }
  return { applied, stored, unsaved };
}

export interface ThemeProviderProps {
  readonly children: ReactNode;
  /** Test seam: initial preferences (defaults to the stored value). */
  readonly initialPreferences?: Preferences;
}

export function ThemeProvider({ children, initialPreferences }: ThemeProviderProps): ReactNode {
  const [{ applied: preferences, unsaved }, setState] = useState<PreferenceState>(() => {
    const stored = readStoredPreferences();
    return { applied: initialPreferences ?? stored ?? DEFAULT_PREFERENCES, stored: stored ?? {}, unsaved: new Set() };
  });
  const [prefersDark, setPrefersDark] = useState(() => systemMedia()?.matches ?? false);
  const resolvedTheme = useMemo(() => resolveTheme(preferences, prefersDark), [preferences, prefersDark]);

  useLayoutEffect(() => {
    applyToDocument(preferences, resolvedTheme);
  }, [preferences, resolvedTheme]);

  useLayoutEffect(() => {
    if (preferences.themeMode !== 'system') return;
    const media = systemMedia();
    if (media === undefined) return;
    const sync = (): void => setPrefersDark(media.matches);
    media.addEventListener('change', sync);
    sync();
    return () => media.removeEventListener('change', sync);
  }, [preferences.themeMode]);

  useLayoutEffect(() => {
    const sync = (event: StorageEvent): void => {
      const stored = readStoredPreferences(event);
      if (stored === undefined) return;
      if (stored.themeMode === 'system') setPrefersDark(systemMedia()?.matches ?? false);
      setState((current) => applyRemote(current, stored));
    };
    window.addEventListener('storage', sync);
    return () => window.removeEventListener('storage', sync);
  }, []);

  const updatePreferences = useCallback((patch: Partial<Preferences>): void => {
    // The public update seam also validates font strings, regardless of the caller.
    if (patch.bodyFont !== undefined) {
      const bodyFont = normalizeFontFamily(patch.bodyFont);
      if (bodyFont === undefined) return;
      patch = { ...patch, bodyFont };
    }
    if (patch.monoFont !== undefined) {
      const monoFont = normalizeFontFamily(patch.monoFont);
      if (monoFont === undefined) return;
      patch = { ...patch, monoFont };
    }
    if (patch.themeMode === 'system') setPrefersDark(systemMedia()?.matches ?? false);
    const written = patchPreferences(patch) === 'written';
    setState((current) => {
      const unsaved = new Set(current.unsaved);
      for (const field of APPEARANCE_FIELDS) {
        if (patch[field] === undefined) continue;
        if (written || current.stored[field] === patch[field]) unsaved.delete(field);
        else unsaved.add(field);
      }
      // Advance the baseline only for fields we wrote; pending events may still
      // need to deliver changes to other fields in the latest raw record.
      return {
        applied: { ...current.applied, ...patch },
        stored: written ? { ...current.stored, ...patch } : current.stored,
        unsaved
      };
    });
  }, []);

  const value = useMemo<ThemeContextValue>(
    () => ({
      preferences,
      resolvedTheme,
      unsavedFields: unsaved,
      setThemeMode: (mode) => updatePreferences({ themeMode: mode }),
      setLightTheme: (theme) => updatePreferences({ lightTheme: theme }),
      setDarkTheme: (theme) => updatePreferences({ darkTheme: theme }),
      setPrimaryAccent: (accent) => updatePreferences({ primaryAccent: accent }),
      setSecondaryAccent: (accent) => updatePreferences({ secondaryAccent: accent }),
      setBodyFont: (font) => updatePreferences({ bodyFont: font }),
      setMonoFont: (font) => updatePreferences({ monoFont: font }),
      updatePreferences
    }),
    [preferences, resolvedTheme, unsaved, updatePreferences]
  );

  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
}

export function useTheme(): ThemeContextValue {
  const value = useContext(ThemeContext);
  if (value === undefined) {
    throw new Error('useTheme must be used within a ThemeProvider.');
  }
  return value;
}

export { DEFAULT_PREFERENCES };
