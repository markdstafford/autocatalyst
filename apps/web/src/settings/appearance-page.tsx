import type { ReactNode } from 'react';

import { ACCENT_IDS, DARK_THEMES, LIGHT_THEMES, type AccentId, type ThemeId, type ThemeMode } from '../theme/preferences.js';
import { useTheme } from '../theme/theme-provider.js';
import { Select, type SelectOption } from '../ui/select.js';
import { AppearancePreview } from './appearance-preview.js';
import { SettingsPage } from './settings-page.js';

const THEME_NAMES: Record<ThemeId, string> = {
  'catppuccin-latte': 'Catppuccin Latte',
  'github-light': 'GitHub Light',
  'solarized-light': 'Solarized Light',
  'catppuccin-frappe': 'Catppuccin Frappe',
  'catppuccin-macchiato': 'Catppuccin Macchiato',
  'catppuccin-mocha': 'Catppuccin Mocha',
  'github-dark': 'GitHub Dark',
  dracula: 'Dracula'
};

const MODE_OPTIONS: readonly SelectOption<ThemeMode>[] = [
  { value: 'light', label: 'Light' },
  { value: 'dark', label: 'Dark' },
  { value: 'system', label: 'System' }
];
const lightOptions = LIGHT_THEMES.map((value) => ({ value, label: THEME_NAMES[value] }));
const darkOptions = DARK_THEMES.map((value) => ({ value, label: THEME_NAMES[value] }));
const accentOptions = ACCENT_IDS.map((value: AccentId) => ({
  value,
  label: value.charAt(0).toUpperCase() + value.slice(1),
  decoration: <span className="size-3 rounded-sm" style={{ backgroundColor: `var(--accent-${value})` }} />
}));

export function AppearancePage(): ReactNode {
  const theme = useTheme();
  const { preferences, resolvedTheme, unsavedFields } = theme;
  return (
    <SettingsPage title="Appearance" description="Choose how the client looks."
      focusTitle persistenceWarning={unsavedFields.size > 0}>
      <Select layout="row" label="Theme mode" options={MODE_OPTIONS} value={preferences.themeMode}
        selectedLabel={preferences.themeMode === 'system' ? `System (${resolvedTheme.mode})` : undefined}
        onValueChange={theme.setThemeMode} />
      <Select layout="row" label="Light theme" hint="Applies in light mode." options={lightOptions}
        value={preferences.lightTheme} onValueChange={theme.setLightTheme} />
      <Select layout="row" label="Dark theme" hint="Applies in dark mode." options={darkOptions}
        value={preferences.darkTheme} onValueChange={theme.setDarkTheme} />
      <Select layout="row" label="Primary accent" options={accentOptions}
        value={preferences.primaryAccent} onValueChange={theme.setPrimaryAccent} />
      <Select layout="row" label="Secondary accent" options={accentOptions}
        note={preferences.primaryAccent === preferences.secondaryAccent ? 'The two highlights look the same' : undefined}
        value={preferences.secondaryAccent} onValueChange={theme.setSecondaryAccent} />
      <AppearancePreview />
    </SettingsPage>
  );
}
