---
created: 2026-11-28
last_updated: 2026-11-28
status: approved
issue: 161
specced_by: autocatalyst
---
# Web appearance and general settings

## What

Operators can change the look of the web client from Settings. General sets the interface and code fonts. Appearance sets the theme mode, the theme for each brightness, and two accent colors. A live preview shows how those choices look together. Selections apply immediately; font changes apply when the operator finishes editing. There is no Save step, and saved choices stay in the current browser across reloads.

## Why

Today operators must use the browser console to change these preferences. Settings lets them adjust the client while they work, check the result before returning to a run, and keep their choices without configuring the control plane.

## Personas

- **Dani: Designer** — checks how the interface reads in light and dark themes and how action and status colors look together.
- **Enzo: Engineer** — reads long specs and code blocks and wants to choose the fonts for each independently.

## Narratives

### Follow the system without giving up theme choice

Dani opens Settings with the keyboard and goes to Appearance. While her system is light, she chooses Solarized Light and sets Dracula as the dark theme. The page stays light. She chooses accents and sees them alongside the labeled statuses in the preview.

When the operating system switches to dark, the client switches to Dracula and the setting reads “System (dark).” Dani reloads and sees Dracula from the start. She changes an accent in a second tab and sees the first tab update without reloading.

### Read interface text and code in different fonts

Enzo types `Georgia` for Interface font and presses Enter. The interface changes. He sets Code font to `Courier New` without changing the interface font. When he tries a name containing a semicolon, the field explains the rule and the last valid choice stays in effect.

Enzo reloads and sees both valid choices in the first rendered interface. He resets only the interface font and returns to a spec: the interface is back to its default, but the code font is still his choice.

## User stories

**Follow the system without giving up theme choice**

- Dani can open General with the existing shortcut and navigate to Appearance.
- Dani can choose Light, Dark, or System and see the brightness System currently uses.
- Dani can choose the light and dark themes independently without activating the inactive slot.
- Dani can choose either accent by name and swatch, see the result in the preview, and use the same accent for both slots.
- Dani can reload without a flash of the wrong theme and see changes from another tab of the same client.

**Read interface text and code in different fonts**

- Enzo can see the applied family names or placeholders that name the defaults.
- Enzo can apply either font by pressing Enter or leaving its field, without a Save step.
- Enzo can correct an invalid name without losing the last applied font.
- Enzo can reset either font without changing the other.
- Enzo can tell when an applied change will not be kept after a reload.

## Goals

- Make all seven appearance and font preferences editable by keyboard or pointer. Apply a selection immediately and a valid font edit within one render of commit.
- Restore saved choices on reload, with the theme set before app mount and the saved font stacks applied before the first paint of the mounted interface. Reflect changes from another tab of the same client.
- Keep the settings column within `--width-settings-column` and preserve the shell's measured geometry across theme and mode changes.
- Verify rendered Appearance contrast in all eight themes, including every selectable accent in each of its roles. Ordinary text meets 4.5:1; large text and meaningful control boundaries and focus indicators meet 3:1. Disabled controls are exempt.

## Non-goals

- Row density belongs to named views (#159). Shell state and named views keep their existing controls.
- No control-plane persistence, cross-device sync, or change to credentials or project settings.
- No downloaded fonts, suggested fonts, font sizes, custom themes, custom accent colors, or high-contrast theme.
- No Reset all control, new shortcut, shortcuts overlay change, or command palette entry.

## Design spec

### Navigation and edit flow

```mermaid
flowchart TD
  A[Open Settings or use its shortcut] --> G[General]
  G --> F[Edit a font and press Enter or blur]
  F --> V{Valid after trimming?}
  V -->|No| E[Explain the rule and keep the applied font]
  V -->|Yes| P[Apply the choice and attempt to store it]
  G -->|Choose Appearance| T[Appearance]
  T --> S[Select mode, theme, or accent]
  S --> P
  P --> W{Write succeeds?}
  W -->|Yes| K[Keep the choice across reloads]
  W -->|No| N[Apply in this tab and show a persistence warning]
```

Use the [Settings pages pattern](../../context-agent/wiki/design-system.md#settings-pages) as the visual reference. Keep the existing frame, Back behavior, footer, page scrolling and content width. The sidebar order is **General**, **Appearance**, **Connection**, **Projects**. `/settings` redirects to `/settings/general`; the generic Settings entry and `Cmd+,` or `Ctrl+,` open General from outside Settings. Keep the existing shortcut toggle and Back behavior inside Settings, including the Connection guard. Direct links, including **Open connection settings** to `/settings/connection`, still work. Keep the Projects routes unchanged. The new sidebar links must not bypass the in-flight Connection check guard.

The shell header shows **Settings** as the breadcrumb and the active page as its title. In the page frame, show the page title and a short description: General, “Choose the fonts used in the interface and in code”; Appearance, “Choose how the client looks.” When present, show the storage warning immediately below that header. In each row, place the label and description on the left and the control on the right, with `--color-border` between rows. At narrow widths, let text wrap without changing control order or overflowing the content column.

### General

| Row | Description | Control |
| --- | --- | --- |
| Interface font | Used for interface text. | Text input; empty placeholder `Inter` |
| Code font | Used for code and other monospaced text. | Text input; empty placeholder `Fira Code` |

Show the applied name when there is no draft. Show **Reset** only for a nonempty applied value. Give it a row-specific accessible name, such as “Reset Interface font.” Reset discards the draft and error, clears that preference only, and restores its default stack. If Reset held focus when it disappears, return focus to the input.

Commit on Enter or blur, not on every keystroke. Keep rejected text editable and show “Use 1–64 letters, digits, spaces or hyphens, or leave the field empty” below the input. Associate the message with the input and mark it invalid. Do not silently truncate or filter what the operator types. The last applied value stays in effect until a valid commit or Reset.

### Appearance

| Order | Row | Control and behavior |
| --- | --- | --- |
| 1 | Theme mode | Light, Dark, System. When selected, show `System (light)` or `System (dark)` and update it when the system changes. |
| 2 | Light theme | List only the three light-slot themes by display name. Explain that the choice applies in light mode. |
| 3 | Dark theme | List only the five dark-slot themes by display name. Explain that the choice applies in dark mode. |
| 4 | Primary accent | List all fourteen accents by name, each with a decorative swatch from the active theme. |
| 5 | Secondary accent | List the same accents. If both slots match, show “The two highlights look the same” below this row. The choice is valid. |
| 6 | Preview | Show the live theme and accents using shared client tokens. |

Both theme slots remain editable. Choosing an inactive theme saves the choice without changing the visible theme. The two pages have no Save or Cancel controls.

**Preview.** Use a `--color-border` outline on `--color-surface`. Show an underlined primary link, a primary button, a secondary-accent chip, and status chips labeled **Good**, **OK**, and **Bad**. The link uses the shared `--color-primary-text` token defined below for its text and underline. The button uses `--color-primary` and `--color-on-primary`; keep the sample fill solid so it represents the actual selected accent. Use the shared Chip component with the existing secondary-highlight and sentiment token pairs. The chip labels identify them without depending on color. Do not add a preview-only palette.

The sample link and button are focusable and described as “Preview only; activating this control does nothing.” Keep their link and button semantics, but make pointer and keyboard activation inert: no navigation, submission, setting change, or new surface. Do not dim them or mark them disabled to avoid contrast checks.

### Keyboard and accessibility

Each setting input and select takes its accessible name from its row label. Associate descriptions, errors and the equal-accent note without including them in the accessible name. Tab follows visual order and interactive controls show the `--color-focus` ring on `:focus-visible`. Enter or Space opens a select, arrows move through options, and Escape closes the popup and returns focus to the trigger without leaving Settings. With no popup or higher-priority layer, Escape follows the existing Settings close path. Keep focus when the resolved mode, theme or swatches change.

## Tech spec

### Introduction and overview

Build on [#131 web foundation](feature-web-app-foundation.md), [#132 shell and Connection](feature-web-shell-settings-connection.md), and [#142 Projects and Select](feature-project-and-credential-setup.md). Keep the [Connection apply-on-commit guard](feature-settings-back-button-connection-apply-on-commit.md). Production tests use #128 fake mode, #130's served-build fixture and #132's connected fixture. [ADR-031](../adrs/adr-031-web-client-architecture.md), [ADR-032](../adrs/adr-032-web-client-stack.md), [UX](../concepts/ux.md), and [service settings](../concepts/settings.md) establish the boundary: preferences belong to the browser. No new ADR, endpoint, database schema, or browser storage key is needed. **Resolved mode** means the effective `light` or `dark` brightness, even when the stored choice is `system`.

### System design and architecture

```mermaid
flowchart LR
  UI[General and Appearance] --> P[ThemeProvider]
  P --> D[Root attributes and font tokens]
  D --> V[Shell, code blocks, and Preview]
  P --> R[Guarded preference store]
  R --> L[Browser localStorage]
  L -->|Other-tab storage event| P
  L -->|Read before app mount| I[Inline theme script]
  I --> D
  M[System color scheme] --> P
```

Add the pages and Preview under `apps/web/src/settings/` and compose them with `SettingsPage`. Update declarative routes, sidebar, header mapping and the shared Settings entry. Reuse `Input`, `Field` and `Select` from `src/ui/`. Extend existing wrappers with opt-in row composition, a resolved selected-value label, and decorative option swatches as needed. Keep existing vertical fields and text-only options as defaults for Connection and Projects. Keep Base UI imports inside wrappers. Integrate popup dismissal with the existing shell close priority.

Extend `src/theme/preferences.ts` and `src/theme/theme-provider.tsx`; do not create a page-specific store. Put font normalization and stack construction in one shared module under `src/theme/`. The provider owns applied preferences, root values and persistence status. Each General field owns only its draft and validation error.

```mermaid
sequenceDiagram
  participant U as Settings page
  participant P as ThemeProvider
  participant S as Guarded store
  participant H as Document root
  U->>U: Validate and normalize a settled edit
  U->>P: Update one preference
  P->>S: Read latest record and patch the edited field
  S-->>P: Written or failed
  P->>H: Apply attributes and font tokens before paint
  P-->>U: Report the applied value and persistence status
```

### Detailed design

**Record and defaults.** Continue using `autocatalyst.preferences` with the existing field names. The checked-in #131 catalog and defaults govern themes and accents. Change only the representation of the two font fields, as described below. Patch the latest raw record, not a serialization of the validated provider snapshot. Preserve unrelated fields, including unknown fields and unsupported versions of `runViews`.

| Field | Values | Default | Edited from |
| --- | --- | --- | --- |
| `themeMode` | `light`, `dark`, `system` | `system` | Appearance |
| `lightTheme` | Catppuccin Latte, GitHub Light, Solarized Light IDs | `catppuccin-latte` | Appearance |
| `darkTheme` | Catppuccin Frappe, Catppuccin Macchiato, Catppuccin Mocha, GitHub Dark, Dracula IDs | `catppuccin-mocha` | Appearance |
| `primaryAccent` | Any of the 14 `ACCENT_IDS` | `sapphire` | Appearance |
| `secondaryAccent` | Any of the 14 `ACCENT_IDS` | `teal` | Appearance |
| `bodyFont` | Family name or empty string | Empty; Inter stack | General |
| `monoFont` | Family name or empty string | Empty; Fira Code stack | General |

Existing owners keep their fields and write behavior: `sidebarOpen` defaults to true (#132, sidebar toggle); `detailPaneVisible` and `sidePaneWidthPx` default to shown and 440 px (#134, pane toggle and resize handle); `runViews` starts at **All runs** (#156 and subsequent view issues, chips and view settings). If #166 has landed, its bottom-pane height defaults to 280 px and its resize handle owns that field. Do not add these fields or controls here. Preserve #156's view write guard and tab behavior.

**Font validation and compatibility.** Trim leading and trailing whitespace. Empty means default. Otherwise allow 1–64 Unicode code points drawn from Unicode letters, decimal digits, the ordinary space (`U+0020`) and the ASCII hyphen (`U+002D`). Preserve case and interior spaces. Reject other characters, including interior tabs or line breaks, quotes, semicolons and braces. Use this rule on commit and on storage reads. Nonstring or invalid stored values fall back independently without writing or resetting other preferences. Replace the old enums and use empty defaults. Read old preset strings (`inter`, `system`, `fira-code`, `system-mono`) as literal names if present, not as preset commands. Reset clears them. Document this compatibility behavior rather than reserving names the operator may legitimately enter.

**Font application and timing.** On `document.documentElement`, prepend the quoted, validated family to `"Inter Variable", ui-sans-serif, system-ui, sans-serif` for `--font-sans` or `"Fira Code", ui-monospace, monospace` for `--font-mono`. For empty values, apply the default stack alone. A missing installed family falls through to that stack. Apply document attributes and font tokens synchronously in the provider's layout phase on mount and after preference changes; do not rely on a passive effect. The first paint of React-rendered text must already use the saved stack. The pre-mount document has no interface text; keep the inline script theme-only. Body text and existing code blocks continue to consume the corresponding tokens; syntax highlighting still follows resolved brightness.

Commit each settled draft once: Enter followed by blur does not write twice. A blur caused by moving to that row's Reset does not commit the draft before Reset. A remote change updates a clean field, but does not replace an in-progress draft or validation error. Canceling an edit by leaving the page discards the uncommitted draft; a blur that occurs before leaving follows the normal commit rule. Reset always clears the row's draft and error.

**Theme and accents.** Map catalog IDs to display names; swatches read `--accent-<id>` in the active theme. Set `data-theme` to the resolved theme, `data-theme-mode` to resolved brightness, and `data-primary-accent` and `data-secondary-accent` to the selected IDs. Reuse the provider's media query and resolution logic. Read the current media query when entering System, listen while in that mode, and update the label and root on changes without writing a preference. Keep the inline first-paint script in parity with the provider's theme defaults and resolution.

**Contrast tokens.** Add `--color-primary-text` to the shared token layer for accent-colored text on `--color-surface`. Extend `apps/web/tools/gen-themes.mjs` to emit a value for every theme and primary accent using the same selectors as `--color-on-primary`. Start from the active accent; keep it if it already passes 4.5:1 on the surface, or adjust toward the higher-contrast endpoint until it passes. Use this value for Preview link text and its underline. Do not substitute `--color-on-primary` for text on the surface. Add the token contract to the README and design system.

Keep the existing color roles and use the generator to close any gaps exposed by the new surface: require the primary accent used for the Preview button boundary and focus ring, and the shared control border where used as a boundary, to also meet 3:1 against `--color-surface`. Recompute `--color-on-primary` from the final accent and preserve the foundation's existing contrast pairs. Check `--color-text` against the actual secondary-highlight and sentiment fills; where needed, adjust the generated text foreground to meet 4.5:1 on those fills while preserving the existing text pairs. Do not change the meaning of the status colors, introduce component-local color literals, or rely on the preview outline or decorative swatches to communicate state.

**Write failures and tab sync.** Keep every storage access in the guarded store. A thrown read during a patch must not lead to a write over an empty record. A failed patch still applies the valid choice in memory. While an appearance or font choice is applied only in memory after a failure, show one polite status line on both pages: “Some changes are applied here but won’t be kept after a reload.” Saving another field does not clear the warning or silently save the failed edit. A later successful save of the affected field clears its unsaved state. Recommitting an unsaved value is allowed; duplicate Enter/blur for the same draft is not a retry.

Subscribe once to `storage` at the provider and clean up on unmount. On an event from the client's local storage for `autocatalyst.preferences`, re-read through the guarded store. Ignore unrelated keys and storage areas, and distinguish a failed read from a removed record; removal supplies defaults. Apply incoming values for the seven feature fields without writing them back or adding cross-tab behavior for shell state or named views. Compare with the last observed stored values: a changed remote field supersedes the corresponding local choice, and an unchanged remote field does not discard an unrelated unsaved edit. Clear a field's warning if its applied value is now persisted. This is browser storage synchronization, not transactional merging of simultaneous writers.

### Security, privacy, and compliance

Treat draft and stored input as untrusted. Quote only validated family names and assign the result to known CSS custom properties; never interpolate raw names into stylesheets or executable code. Do not fetch a chosen font. Do not include preferences in requests, headers, logs, or metrics. Leave `autocatalyst.bearerToken`, authentication, project writes and SDK contracts unchanged.

### Observability

Show persistence failures on the affected settings pages. Do not send telemetry or add alerts for local preference changes.

### Testing plan

- **Unit:** Cover empty after trim, a name with spaces, accented and CJK letters, a Unicode decimal digit, a supplementary-plane letter counted as one code point, 64 and 65 code points, quotes, semicolons, braces, disallowed whitespace and a nonstring stored value. Verify literal treatment of legacy strings, per-field fallback, and computed root tokens for both set and empty values. Verify guarded patches preserve unrelated raw fields, throw no outward error, and do not write after a failed read. Verify a matching storage event updates root attributes, removal supplies defaults, and failed reads and unrelated events leave applied values alone.
- **Component:** Exercise both pages with the real store, provider and wrappers. Force browser storage to throw at the storage boundary; verify the field and root still change and one warning appears under the header. Test recovery, including another field's write, a retry and remote updates in the presence of a failed edit. Cover the General draft, Enter and blur, invalid values, Reset and focus, both inactive theme slots, the live System label, swatch names, equal accents and no-op Preview activation. Render the existing code block under the real provider and verify the chosen family is first in its computed font family. If the DOM test environment cannot resolve CSS variables, use a browser-backed assertion rather than checking only a class name.
- **Production browser:** Add `apps/web/e2e/appearance.spec.ts` against the compiled app served by fake mode using `e2e/fixtures/connected.ts`. Drive settings through real controls and check root attributes and computed styles. On reload, observe from navigation start that the chosen theme is set before the app root is populated; retain the built-HTML script-order check. Verify both font tokens are set at the first rendering opportunity with mounted interface text, not just after waiting for the settings page. Observe requests passively from before opening Settings through the reload checks. Allow normal app traffic, but assert that URLs, headers and bodies do not carry edited preference data. No model call, `page.route`, direct browser storage write, or app test hook.
- **Geometry:** Extend `shell-geometry.spec.ts` to General and Appearance using its applicable state matrix and documented tolerances. Verify the content-width ceiling. Holding the route, viewport, font and shell state fixed, compare geometry across theme and mode changes. Check that the body background equals the resolved `--color-background` after each change, including when an inactive slot changes and the visible background should stay the same.
- **Rendered contrast:** For each of the eight themes, exercise all five selects and check visible page text, open popup text, the equal-accent note when shown, and Preview text against their effective backgrounds. In each theme, exercise every primary accent while holding secondary at teal: check the link text and underline on the Preview surface (at least 4.5:1 and 3:1 respectively), the button label on its fill, and meaningful boundaries and focus indicators where the primary accent is used. Then exercise every secondary accent while holding primary at sapphire: check the secondary chip label against its actual fill. No 14-by-14 sweep is needed because the link and button depend only on primary and the chip only on secondary. Verify equal accents explicitly. Check applicable hover, highlighted and keyboard-focused states, including remaining readable when a popup is open. Use 4.5:1 for ordinary text, 3:1 for large text as defined by the design system, and 3:1 for meaningful boundaries, icons and focus indicators against adjacent colors. Decorative swatches, dividers and chip borders need not provide a separate contrast signal. Measure computed colors, accounting for transparency, and report the theme, accent, element, state and ratio on failure. Extend `src/styles/contrast.spec.ts` with the all-theme/all-primary token pairs; the static checks complement, not replace, the rendered checks.

### Alternatives considered

A preset font picker would avoid free-text validation but would exclude installed families not on the list. A validated name and a known fallback preserve that choice without a font download. Putting fonts into the inline script would require a second validation path to cover a document that contains no interface text before mount; a layout-phase update covers the first mounted paint. Raw accent text or an accent underline alone is not reliable on the Preview surface: the existing accent audit covers background and mantle, not the surface. A shared contrast-safe primary text token preserves the accent role without a preview-only palette.

### Risks

- The popup and shell both handle Escape. Exercise two presses in a real browser: the first returns focus to the trigger and the second leaves Settings.
- Shared wrapper changes could shift Projects and Connection or bypass the Connection check guard. Keep changes opt-in and retain those regressions.
- New contrast constraints may change generated colors. Limit adjustments to pairs that fail, keep the original foundation audit, and verify the actual rendered controls rather than weakening thresholds.
- Concurrent tab updates or blocked storage can lose drafts or unrelated fields. Keep drafts separate, patch only the edited field, and test failed reads, writes and remote changes independently.

## Task list

This list is for review and does not authorize implementation.

- [ ] **Story: Open the new pages from Settings**
  - [ ] **Task: Add General and Appearance routes to the settings frame**
    - **Description**: Add both destinations using the shared frame and update the sidebar, header mapping and generic Settings entry.
    - **Acceptance criteria**:
      - [ ] The direct routes work, `/settings` redirects to General, and the generic entry and shortcut open General. Sidebar order is General, Appearance, Connection, Projects.
      - [ ] Both pages show the Settings breadcrumb, correct title and page description. The `/settings` regression expects General; direct Connection and Projects actions and the Connection guard still work.
    - **Dependencies**: #132 and #142.
  - [ ] **Task: Extend existing wrappers for settings rows**
    - **Description**: Add opt-in row layout, resolved selected-value label and named option decoration to the existing wrappers, and give popup dismissal priority over shell close.
    - **Acceptance criteria**:
      - [ ] Labels and descriptions are on the left, controls on the right and errors below the input. Controls have correct names, descriptions, visible focus and keyboard behavior.
      - [ ] Existing vertical fields and Projects selects keep their behavior. No new wrapper or Settings-level Base UI import is introduced.
    - **Dependencies**: #132 and #142.
- [ ] **Story: Apply and keep browser preferences**
  - [ ] **Task: Normalize font values and apply root tokens**
    - **Description**: Replace the font enums with validated family names in the existing fields and apply the shared stacks in the provider's layout phase.
    - **Acceptance criteria**:
      - [ ] Tests cover the Unicode allowlist, length, legacy literals, set and default stacks, and independent fallback for invalid stored values.
      - [ ] Saved font tokens apply before the first paint of the mounted interface. Body text and a rendered code block use the corresponding token with the selected family first. The inline script remains theme-only.
    - **Dependencies**: #131.
  - [ ] **Task: Surface write failures and sync appearance preferences across tabs**
    - **Description**: Expose patch outcomes and track unsaved feature fields in the existing provider. Re-read the record on matching storage events.
    - **Acceptance criteria**:
      - [ ] A thrown write applies the edit for this load and exposes the unsaved state. A failed patch read cannot overwrite the record. A successful patch preserves unrelated fields, including unsupported view formats.
      - [ ] Matching events update root values without write-back. Tests cover removal, unrelated events, failed reads, and conflicts between unsaved local edits and remote changes. Token, view and shell-storage ownership is unchanged.
    - **Dependencies**: Task: Normalize font values and apply root tokens.
- [ ] **Story: Edit fonts, themes, and accents**
  - [ ] **Task: Build the General font rows**
    - **Description**: Connect the font fields, drafts, validation, Reset controls and persistence warning to the provider.
    - **Acceptance criteria**:
      - [ ] Each field shows its applied name or default placeholder. Enter or blur commits once, valid edits apply within one render, and invalid edits show a linked message without affecting storage or the root tokens.
      - [ ] Reset clears only its own font and draft and restores focus as needed. A blocked write applies the font and shows one header-level warning.
    - **Dependencies**: Task: Add General and Appearance routes to the settings frame; Task: Extend existing wrappers for settings rows; Task: Surface write failures and sync appearance preferences across tabs.
  - [ ] **Task: Add contrast-safe shared appearance tokens**
    - **Description**: Emit `--color-primary-text` from the theme generator and extend existing contrast constraints for the Preview surface and shared chip fills.
    - **Acceptance criteria**:
      - [ ] All eight themes emit a link foreground for each of the fourteen primary accents, at 4.5:1 or better on `--color-surface`. The static test checks every pair.
      - [ ] Focus and button boundaries on the Preview surface meet 3:1; chip foregrounds meet 4.5:1 on their fills. Existing foundation contrast pairs still pass. No preview-only color literals are introduced.
    - **Dependencies**: #131.
  - [ ] **Task: Build the Appearance controls and Preview**
    - **Description**: Connect the five selects to the provider and compose the Preview from shared components and semantic tokens.
    - **Acceptance criteria**:
      - [ ] Component tests verify row order and catalogs, swatches with readable names, both inactive-slot cases, the live System label, equal accents and the write-failure warning.
      - [ ] Preview shows an underlined primary link, a solid primary button, a secondary-accent chip and three labeled status chips. Link and button have an inert-action description and do nothing when activated by pointer or keyboard.
      - [ ] Both pages have visual-order keyboard navigation, named controls and visible focus, with no Save or Cancel control.
    - **Dependencies**: Task: Add General and Appearance routes to the settings frame; Task: Extend existing wrappers for settings rows; Task: Surface write failures and sync appearance preferences across tabs; Task: Add contrast-safe shared appearance tokens.
- [ ] **Story: Verify and document the shipped behavior**
  - [ ] **Task: Exercise appearance changes against the served production build**
    - **Description**: Add `apps/web/e2e/appearance.spec.ts` using the connected fake-mode fixture and drive real settings controls.
    - **Acceptance criteria**:
      - [ ] Set Dark and Dracula and verify `data-theme=dracula` and the Dracula background. Switch to Light and verify the light theme. Reload and prove the saved theme is set before app mount.
      - [ ] Set System, emulate light then dark and verify label, theme and background. Set mauve and verify `--color-primary` equals the active `--accent-mauve` and the Preview button background equals it.
      - [ ] Apply `Georgia`, verify it leads the body's computed family, and verify saved font tokens at the first mounted render on reload. A semicolon edit produces a field message with no font change.
      - [ ] Test two Escape presses and focus return, same-origin tab propagation, and no request carrying preferences. Use no routing interception, storage writes, test hooks or model calls.
    - **Dependencies**: Task: Build the General font rows; Task: Build the Appearance controls and Preview; #128, #130 and #132.
  - [ ] **Task: Check rendered contrast and shell geometry**
    - **Description**: Exercise the per-theme primary and secondary accent sweeps and extend the existing geometry regression to the two routes.
    - **Acceptance criteria**:
      - [ ] The geometry suite covers both routes and enforces the content-width ceiling. Applicable shell geometry stays fixed through theme and mode changes, and the body background matches the resolved token.
      - [ ] In every theme, test every primary accent on the link and button, and every secondary accent on the secondary chip, with the other slot held at the stated default. Check page and popup text, focus and applicable boundaries using the computed thresholds and report failing combinations.
    - **Dependencies**: Task: Exercise appearance changes against the served production build; Task: Add contrast-safe shared appearance tokens.
  - [ ] **Task: Update the web README and agent references**
    - **Description**: Document the routes, font rule, browser record, token contract and module map.
    - **Acceptance criteria**:
      - [ ] `apps/web/README.md` lists each field present at landing, its default and the page or control that edits it, including shell state and views. It preserves the separate token entry, explains literal handling of old font IDs, and removes instructions to edit preferences in the console.
      - [ ] The README and `context-agent/wiki/design-system.md` document `--color-primary-text` and its contrast contract. The Settings pages pattern documents the font fallback and Unicode name rule and clarifies that density belongs to views, not General.
      - [ ] `context-agent/wiki/code-map.md` maps both pages, the Preview, the font module and the browser spec, and updates its `Last updated` line.
    - **Dependencies**: Task: Check rendered contrast and shell geometry.

## How to try it

1. From the repository root, run `pnpm nx build web`, then `AUTOCATALYST_CLIENT_DIR=apps/web/dist pnpm nx run control-plane:serve-fake`.
2. In a second terminal, run `pnpm nx run control-plane:seed-fake -- --scenario spec-review`.
3. Open `http://127.0.0.1:4010`. If prompted, open Connection settings and enter `fake-mode-token`.
4. Open Settings with the shortcut. Try Dracula, Solarized Light and System on Appearance. Change the primary accent to mauve and check the Preview; leave Settings to see that the shell uses the selected accent too.
5. Apply `Georgia` and `Courier New` on General, try `a;b`, then reload and check that the valid choices are in effect when the interface first appears. Reset one font. Change an accent from another tab and watch the first tab update. Local storage has one preference record and the separate token entry.

Run the automated checks with `pnpm nx test web` and `pnpm nx e2e web`.
