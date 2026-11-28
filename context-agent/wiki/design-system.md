# Design system

How every screen of the Autocatalyst web client looks. Read this before building or changing a screen.
It holds the tokens, the shell regions and dimensions, the alignment rules, the component rules the
concepts do not state, and the geometry assertions that check them. What the screens do is in
`context-human/concepts/ux.md`, `collection.md`, and `run-detail.md`. Once code exists for a token or
component, the code is authoritative for implementation detail and this file is authoritative for the rule.
Change this file in the same change that changes a token, a shell dimension, or a shared component.

The rules assume this stack: React 19, Tailwind 4, Base UI (`@base-ui/react`) primitives, lucide-react
icons, shiki for code, Vitest for component tests, and Playwright for end-to-end and geometry tests.

## Principles

- The client is dense and keyboard-first: text is 11 to 14 px, rows are 28 to 36 px, and every action has a
  key.
- Tokens are the only source of color, size, radius, and motion. Components use the semantic tokens
  (`--color-text`) and never a literal value or a raw palette name (`--ctp-*`).
- One primary-filled control is on screen per bar. The primary fill means "this needs you" or "this is the
  decision".
- Color is never the only signal. It comes with a word, a shape, or an underline.
- A divider appears only where it separates regions that need separating. Space does the rest.

## Tokens

All tokens are CSS custom properties, declared in the Tailwind 4 `@theme` block, and exposed as utilities
(`bg-background`, `text-subtext`, `h-control-base`). Theme values come from the active theme block,
selected by `data-theme` on the `html` element.

### Color

Colors come from the operator's chosen theme. A theme is a light or dark palette, and every theme defines
every token below with a value for its own brightness. Components read only these tokens. Light and dark
appearances are two themes, picked in Appearance settings (theme mode, light slot, dark slot).

| Token | Role |
| --- | --- |
| `--color-background` | Main area, detail pane, table. |
| `--color-mantle` | Sidebar, footer, cards, code and diagram backgrounds. |
| `--color-crust` | Dim backing behind dialogs. |
| `--color-surface` | Selected row, hover fill, pressed secondary button. |
| `--color-surface-1` | Hover on a surface, upcoming progress segment. |
| `--color-surface-2` | Strong fill, placeholder outlines. |
| `--color-overlay` | Muted icons, canceled and untested dots. |
| `--color-text` | Primary text. |
| `--color-subtext-1` | Tertiary text. |
| `--color-subtext` | Secondary text, labels, counts. |
| `--color-primary` | Focus, selection, links, active tab, primary action. Set from the primary accent. |
| `--color-secondary` | Second accent for neutral highlights. Set from the secondary accent. |
| `--color-on-primary` | Text on a primary fill. |
| `--color-primary-text` | Accent-colored text and underlines on `--color-surface`. Generated per theme and primary accent. |
| `--color-on-destructive` | Text on a red fill. |
| `--color-border` | Borders and dividers. |
| `--color-focus` | Focus ring. Equals the primary accent. |
| `--color-green` | Done, pass, resolved. |
| `--color-red` | Failed, fail, connection lost, destructive. |
| `--color-yellow` | Open comment marker, caution. |
| `--color-mauve`, `--color-peach` | Decorative pairings only. |

Derived tokens are mixes of the tokens above, defined once in the token layer so no component picks its
own opacity:

- `--color-border-subtle` and `--color-border-faint`: weaker forms of `--color-border`.
- `--color-hover` and `--color-hover-row`: weak forms of `--color-surface`, for sidebar and row hover.
- `--color-secondary-highlight-bg`, `-border`, and `-text`: a muted hint treatment from the secondary accent.
- `--color-sentiment-good-*`, `-ok-*`, and `-bad-*` (`bg`, `border`, `text`): tints of green, yellow, and
  red. Text is `--color-text`.
- `--color-comment-open-bg`, `--color-comment-open-line`, `--color-comment-resolved-bg`,
  `--color-comment-selected-bg`, and `--color-comment-flash-bg`: the comment marker fills and the open
  underline.

Color rules:

1. The primary accent is for user intent: focus, the selected tab, links, the active view chip, the decision
   button, and the "Needs review" status chip.
2. The secondary accent is for neutral highlights, such as a hint chip. It is never a status color.
3. Status uses `--color-green`, `--color-red`, and `--color-overlay`. Sentiment tokens need visible text
   beside them.
4. Gray carries "not applicable": canceled, not started, skipped, untested.

Contrast rules, checked in every theme:

- Text against its background meets 4.5:1. Large text (18 px and up, or 14 px bold) meets 3:1.
- Interactive component boundaries, icons that carry meaning, and the focus ring meet 3:1 against the
  adjacent color.
- `--color-on-primary` meets 4.5:1 on `--color-primary`, `--color-primary-text` meets 4.5:1 on
  `--color-surface`, and `--color-on-destructive` meets 4.5:1 on `--color-red`.
- The primary fill, focus ring, and control border meet 3:1 against `--color-surface` as well as
  background and mantle. Chip text meets 4.5:1 on the secondary-highlight and sentiment fills.
- Disabled controls are exempt.

### Themes and accents

The catalog has eight themes. Light slot: Catppuccin Latte, GitHub Light, Solarized Light. Dark slot:
Catppuccin Frappe, Catppuccin Macchiato, Catppuccin Mocha, GitHub Dark, Dracula. The `html` element carries
`data-theme` (the resolved theme id), `data-theme-mode` (`light` or `dark`), `data-primary-accent`, and
`data-secondary-accent`. Theme mode `system` follows `prefers-color-scheme`.

Fourteen accent ids exist: rosewater, flamingo, pink, mauve, red, maroon, peach, yellow, green, teal, sky,
sapphire, blue, lavender. Each theme defines `--accent-<id>`. `--primary-accent` and `--secondary-accent`
point at the chosen ids, and `--color-primary` and `--color-secondary` read them. The defaults are sapphire
and teal. Sentiment tokens do not follow the accents. Shiki uses the code theme that matches the resolved
theme's brightness.

### Type

| Token | Value | Use |
| --- | --- | --- |
| `--font-sans` | `"Inter Variable", ui-sans-serif, system-ui, sans-serif` | All interface text. The operator can change it in General. |
| `--font-mono` | `"Fira Code", ui-monospace, monospace` | Code, identifiers, step names. The operator can change it in General. |
| `--text-xs` | `0.6875rem` (11 px) | Chips, counts, column headers, hints. |
| `--text-sm` | `0.75rem` (12 px) | Sidebar rows, footer text, buttons, settings labels. |
| `--text-base` | `0.8125rem` (13 px) | Body text, table cells, spec text. |
| `--text-md` | `0.875rem` (14 px) | Row titles, header titles, sidebar title. |
| `--text-lg` | `1rem` (16 px) | Run title in the pane, settings page title. |
| `--text-xl` | `1.25rem` (20 px) | The spec document title only. |

Line heights: 20 px for `--text-sm` through `--text-md`, 16 px for `--text-xs`, 1.3 for headings, 1.6 for the
spec document. Weights: 400 for text, 500 for titles, chips, and buttons, 600 for page and section
headings. Numbers that change (counts, durations, ages, positions) use `tabular-nums`.

### Spacing, control heights, radius

The base unit is 4 px (`--spacing: 0.25rem`). Use the Tailwind scale that derives from it. Horizontal
padding of rows and bars is 12 px, and the detail pane body padding is 16 px.

| Token | Value | Use |
| --- | --- | --- |
| `--height-control-sm` | 1.5rem (24 px) | Chips, the decision button, icon buttons in bars. |
| `--height-control-base` | 1.75rem (28 px) | Inputs, default buttons, sidebar rows. |
| `--height-control-lg` | 2rem (32 px) | Large buttons, dialog primary actions. |
| `--radius-xs` | 2 px | Comment highlights, progress segments. |
| `--radius-sm` | 4 px | Buttons, inputs, cards, rows, code blocks, popovers, dialogs. |
| `--radius-full` | 9999 px | View chips, the footer connection dot, step markers. |

### Elevation, layers, motion, icons

Flat surfaces separate with a border. Only floating surfaces cast a shadow: menus, popovers, the selected
comment card, the composer, and the hover sidebar use `--shadow-popover`, and dialogs use `--shadow-dialog`.
The theme sets both.

Stacking order, lowest first: the shell, the hover sidebar, the full-screen overlay, then menus, popovers,
and dialogs. The order matters because the hover sidebar covers the header and footer, and a menu opens
above the overlay.

Motion tokens: `--duration-hover` (100 ms) for hover and pressed, `--duration-enter` (150 ms) for entrances
and fades, `--duration-exit` (100 ms), and `--duration-layout` (250 ms) for sidebar and pane open and close.
Use hover or enter by default. With `prefers-reduced-motion`, durations are 0 and the running-step spinner
is a static icon.

Icons are lucide-react only: 16 px in menus, 14 px in rows, bars, and the footer, 12 to 13 px in small
affordances, 11 px inside chips and column headers. An icon-only button has an `aria-label` and a tooltip.

## Density

A view sets row density to compact or regular, and regular is the default. Density changes collection rows
only. Bars, the sidebar, the table column header row, and group headers keep their size.

- `--height-row-compact` is 1.75rem (28 px).
- `--height-row-regular` is 2.25rem (36 px).

## The shell

The shell fills the viewport and does not scroll. The sidebar and the main area stack above the footer, and
the footer spans the full width.

| Region | Position | Size |
| --- | --- | --- |
| Sidebar | Left column, above the footer. | `--width-sidebar` wide. Its title row is `--height-header-bar` high. |
| Header | Top of the main area, right of the sidebar. | Title row `--height-header-bar`, then for run views a chips row `--height-chip-row`. |
| List | Below the header, left of the detail pane. | Column header row `--height-pane-bar`, then rows. |
| Detail pane | Below the header, right of the list. | Pane bar `--height-pane-bar`, then the pane body. |
| Footer | Bottom, full width. | `--height-footer` high, five zones. |

The footer has five zones, left to right:

| Footer zone | Holds | Edges |
| --- | --- | --- |
| Left control zone | The sidebar toggle. | Starts at the viewport left edge. Its width is `--width-footer-control`. |
| Sidebar zone | Sidebar-related status, when there is any. | With the sidebar open, ends at the sidebar's right edge. Zero width when closed. |
| List zone | Status for the list: counts and the connection item. | Ends at the list's right edge. |
| Detail pane zone | Information for the pane, such as comment counts. | Starts at the detail pane's left edge and ends where the right control zone starts. |
| Right control zone | The detail pane toggle. | Ends at the viewport right edge. Its width is `--width-footer-control`. |

The control zones sit under the outer ends of the sidebar and the detail pane. They keep their width
whether the sidebar or the pane is open, closed, or hidden. Footer content is centered within its zone.

### Dimensions

| Token | Value | Use |
| --- | --- | --- |
| `--width-sidebar` | 15.25rem (244 px) | Open sidebar and hover sidebar. |
| `--width-footer-control` | 2.75rem (44 px) | Minimum width of the left and right footer control zones. |
| `--height-header-bar` | 2.5rem (40 px) | Header title row and sidebar title row. |
| `--height-chip-row` | 2rem (32 px) | View chips row and the To do slot in the sidebar. |
| `--height-pane-bar` | 2.25rem (36 px) | Table column header row, detail pane bar, spec overlay top row. |
| `--height-footer` | 1.75rem (28 px) | Footer. |
| `--width-resize-handle` | 0.25rem (4 px) | Handle between the list and the side pane. |
| `--width-pane` | 440 px default, 320 px minimum, 720 px maximum | Side detail pane. At most 60% of the main area, so the list keeps room for its title column. |
| `--height-pane` | 280 px default, 200 px minimum, 560 px maximum | Bottom detail pane. At most 70% of the main area, so the list keeps a few rows. |
| `--width-comment-column` | 11rem (176 px) | Comment column beside the spec. |
| `--width-reading-column` | 46rem (736 px) | Maximum width of the spec text. |
| `--width-settings-column` | 42rem (672 px) | Settings page content. |
| `--width-hover-zone` | 0.5rem (8 px) | Left-edge strip that reveals the closed sidebar. |
| `--width-description-label` | 7rem (112 px) | Fixed name column in the run detail Summary description list. |

The sidebar width and the list and pane split are defined once, as these tokens and the pane width state.
Every region reads them, and none computes its own copy.

### Header

The title row is one line: the breadcrumb (when there is one), then the title, on one text baseline. The
breadcrumb is `--text-sm` in `--color-subtext`, separated by `/`. The title is `--text-md`, weight 500,
truncating. Page controls sit at the right end of the row, such as the view settings button for run views.

- Outside archive mode, the Runs title row shows the small secondary “Show archived runs” button before View settings (when present), with “Open Archived runs” on hover or keyboard focus.
- The archive header reads “Runs / Archived runs”; Runs links back to the default collection, and there are no view chips or View settings.

### Alignment

Region edges and text baselines line up across the shell. The rules hold with the sidebar open or closed,
in every theme, mode, and density, and in settings.

- The header title row and the sidebar title row share top and bottom edges. Their text uses the same size,
  weight, and line height, so the baselines match.
- The To do slot and the view chips row share top and bottom edges. The To do row and the chips are
  vertically centered in that shared height.
- The table column header row and the detail pane bar start at the header's bottom edge and share one
  height. Both use `--text-xs`, so their baselines match.
- The sidebar's bottom edge meets the footer's top edge, and the sidebar divider stops there.
- The sidebar zone's right edge equals the sidebar's right edge. The list zone's right edge equals the
  list's right edge, and the detail pane zone's left edge equals the detail pane's left edge, including
  while the pane resizes.
- Text in all five footer zones shares one baseline.
- The sidebar toggle sits at the left end of the left control zone and the pane toggle at the right end of
  the right control zone. Neither moves when the sidebar or the pane opens, closes, or resizes.
- The decision button's right edge is inset from the pane's right edge by the pane's horizontal padding, and
  it is vertically centered in the pane bar.

### Sidebar states

**Open.** The sidebar column is in the layout at `--width-sidebar`. The footer runs under it, and its top
border is continuous across the full width.

**Closed.** The sidebar column has zero width. The header and the main area start at the viewport's left
edge. The sidebar zone has zero width, and the left control zone keeps the toggle. Closing and opening
animate the layout over `--duration-layout`.

**Hover (closed only).** The pointer entering the left-edge strip (`--width-hover-zone` wide, from the top
of the viewport to the footer top) shows the sidebar as an overlay. The overlay:

- is `--width-sidebar` wide, runs the full viewport height, and sits above the header and the footer;
- takes the pointer, so nothing under it receives hover or clicks while it shows;
- draws its own `--color-border` right divider over the full height, and uses `--shadow-popover`;
- closes when the pointer leaves it and focus is not inside it, and on `Escape`;
- does not move the main area.

The strip ends at the footer top so the left control zone stays reachable. `[` toggles the sidebar open and
closed, and `]` shows and hides the detail pane.

Sidebar rows are `--height-control-base` high, `--text-sm`, `--radius-sm`. Rest is `--color-subtext`, hover
adds `--color-hover` fill and `--color-text`, and the active row has `--color-surface` fill,
`--color-text`, and `aria-current="page"`. Counts and row actions never overlap the label.

### Dividers

A divider appears only where it separates regions that need separating: the sidebar's right edge, the
footer's top edge, the header's bottom edge, the list and pane handle, and the bottom of the column header
row and the pane bar. Dividers use `--color-border`, or its subtle and faint forms for lines that recede.
There is no divider between footer zones, between sidebar sections, or between the header's title row and
chips row. The gap between zones separates them. Alignment assertions depend on the divider width: it is
1 px, and the resize handle is `--width-resize-handle`.

## Collection

**View chips.** Chips are `--height-control-sm` high, `--radius-full`, `--text-xs`, weight 500, with 8 px
horizontal padding, max width 12rem with truncation. Active is `--color-primary` fill with
`--color-on-primary` text and `aria-current="true"`. Inactive is a `--color-border` outline on
`--color-surface` with `--color-text` text, and `--color-surface-1` on hover. A trailing plus chip (named
"Create named view") uses the inactive style. The strip scrolls horizontally and does not wrap.

**View name dialog.** Focus the labeled Name field, show validation errors inline, submit with Enter, and cancel with Escape.

**Table.**
- The run list columns are Title, Work kind, Status, Project, and Age, in that order. There is no status
  dot and no separate "Waiting on" column; work kind is a neutral `Chip` and status is the shared status
  chip (see Status and waiting indicators). Fixed column widths are named constants in
  `apps/web/src/runs/run-list-constants.ts`; the title column is `minmax(--run-list-title-min, 1fr)` with a
  10rem minimum and the other columns are fixed rem widths.
- The column header row is sticky, `--height-pane-bar` high, `--color-background` fill, `--text-xs`, weight
  500, `--color-subtext`, with a `--color-border` line below. The sorted column shows an 11 px arrow.
- A row is `--height-row-compact` or `--height-row-regular` high, with a `--color-border-faint` line below.
  The title cell holds the title in `--text-md` (truncating) and the issue number in `--color-subtext`
  (never truncating). Other cells are `--text-base` in `--color-subtext`. Time columns use `tabular-nums`.
- Every cell clips its content to its own box (`overflow-hidden`), the title cell sets `min-width: 0` so the
  title truncates, and below the grid's total minimum width the list scrolls horizontally with the header
  row inside the same horizontal scroll context, so cells never overlap at narrow widths.
- Hover is `--color-hover-row`. The selected row is `--color-surface` with `aria-selected="true"`, and it
  is the only row with that state. Rows are focusable, and `Enter` selects.
- A row's "..." action button is hidden until the row is hovered or has focus inside it.
- Archived rows append “Archived” after the status chip without replacing it.
- The project column shows until a view can choose its properties, and is off by default after that.

**Group headers.** A group header spans the row width, is 28 px high, `--color-mantle` fill, with a chevron,
the label (`--text-xs`, weight 500, `--color-subtext`), and a `tabular-nums` count. It sticks under the
column header while its group scrolls, and `aria-expanded` reports collapse. The list and board layouts use
the same selection, hover, and status chip rules as the table.

## Detail pane

The pane is `--color-background`, fills the main area below the header, and has three preview modes: side
(default), bottom, and full page. Its accessible name is "Run detail".

**Pane bar.** The pane's top row is `--height-pane-bar` high with 12 px horizontal padding and a
`--color-border` line below. It holds, in order: in full page, a "Back to list" button; previous and next run
buttons; the position ("m of n", `--text-xs`, `tabular-nums`, `--color-subtext`); a flexible gap; the icon-only “Run actions” menu; Expand
(on the Spec and Acceptance tabs when the document is ready); and the decision button while the run waits at a
gate.

**Header and tabs.** The pane bar, the detail header, and the tab list stay pinned; only the active tab's
content scrolls beneath the tab list. The header block and the tab content keep 16 px horizontal padding.
- The title is `--text-lg`, weight 500, capped at two lines with the full text in its `title` attribute so a
  long title does not grow the fixed header. Clicking it, or the Rename action, turns it into an input with a
  `--color-primary` border. `Enter` saves and `Escape` cancels.
- The meta line under it is `--text-sm` in `--color-subtext`: the issue number as a link when a tracked
  issue exists, the work kind chip (a `--color-border` outline, `--text-xs`, `--color-text`, `--radius-sm`),
  and the shared status chip. The header status chip always matches the selected list row because both come
  from the one `runStateChip` mapping. The pane header shows no project name.
- The pane meta line appends “Archived” after the unchanged status chip.
- Show one action outcome under the pane header, or at the top of the collection when the header is absent; use status for success and alert for failure, with Undo beside “Archived”.
- The tabs are, in order: Summary, Spec, Acceptance, Activity. A selected tab is `--color-text` with a
  2 px `--color-primary` underline. Others are `--color-subtext`, and `--color-text` on hover. Tab labels
  carry no counts. Every tab is present and enabled on every run.
- The Summary tab is a description list that shows only details the header does not already own: the step
  (in `--font-mono`, for an in-progress run), the failure reason (in `--color-red`, for a failed run), the
  pull request, and the time, tokens, and cost totals. Its `DescriptionItem` rows use a fixed name column
  (`--width-description-label`) beside a wrapping value column; both name and value are `--text-sm`.
- The pull request row keeps the numbered link and labels the state Open (`--color-subtext`),
  Merged (`--color-green`), or Closed (`--color-red`). When eligible, Check now is a secondary
  small button. It stays focusable but cannot be activated during a check. The status and any
  error appear inline and are announced without moving focus.

**Resizing.** The handle between the list and a side pane has `role="separator"` and
`aria-orientation="vertical"`, and a bottom pane's handle uses `horizontal`. Arrow keys on a focused handle
resize by 16 px, and dragging resizes continuously. The handle is `--color-border-subtle`, and
`--color-primary` on hover, focus, and drag. The detail pane zone follows every change.

**Full-screen overlay.** The spec and the testing guide can fill the screen. The overlay covers the whole
viewport, including the footer, with `--color-background` fill and `role="dialog"`. Its top row is
`--height-pane-bar` high with the run title, the position, the decision button, and a close button. The body
has 24 px padding and a centered column. `Escape` closes it, after any confirm popover on top.

**Progress bar.** One segment per returned workflow phase, in server order. A segment is 6 px high with `--radius-xs`:
done is `--color-subtext`, current is `--color-text`, upcoming is `--color-surface-1`. From 6 segments, only
the current segment shows its label, and the others show their number with the label in a tooltip. The bar
never uses the primary fill, because the status chip is the attention signal. A 6 px `--color-overlay`
ring sits at each on-path gate's ordinal midpoint among nonterminal path members in its phase.
Fill the ring with `--color-text` only while the run waits there. Gate rings are indicators, not
controls; hover and focus reveal the step ID, and the accessible label says whether it is waiting.
The bar is named **Run progress** and describes the phase positions and states in text. Below the bar,
show the actual current step in `--font-mono`, preceded by its phase label if there is one. On a stop,
the bar can mark a different position than the current-step line. With no phases or a failed workflow
read, keep the step line and omit the bar.

## Spec reading column

The Spec tab shows the document and a comment column side by side. In the side pane the comment column is
`--width-comment-column`. In the full-screen overlay the document column is at most `--width-reading-column`
and the comment column keeps its width.

**Document.** Text is `--text-base` at 1.6 line height in `--color-text`. Selecting text is the only way to
start a comment, and there is no general comment box. `h1` is `--text-xl`, `h2` is `--text-lg`, and `h3` is
`--text-md`, all weight 600. Tables use `--text-sm` with `--color-border` cell borders and a
`--color-mantle` header. Code and diagram blocks use `--color-mantle` or shiki's background, a
`--color-border` outline, `--radius-sm`, `--font-mono` at `--text-sm`, and scroll horizontally.

**Comment markers.** A marker is a highlight on the anchored text with `--radius-xs` and a
`--duration-enter` background transition. It is clickable and selects its comment. The fills are
**translucent** (mixed with `transparent`) because each marker is an overlay box drawn above the text;
a translucent fill tints the anchored words so they stay fully readable instead of being painted over.

| State | Style |
| --- | --- |
| Open | `--color-comment-open-bg` fill and a 2 px `--color-comment-open-line` underline. |
| Resolved | `--color-comment-resolved-bg` fill and no underline. |
| Selected | `--color-comment-selected-bg` fill (noticeably stronger than open), a 3 px `--color-primary` underline, and an inset `--color-primary` ring. |
| Jump target | `--color-comment-flash-bg`, fading out once, when a comment is reached with the previous and next buttons. |

`addressed`, `resolved`, and `wont_fix` all use the resolved marker style (no underline); `open` uses the open
style. Open and resolved differ by the underline as well as the color, so the underline is the non-color
signal. A
selected marker replaces the open or resolved style until another comment is selected, and reads clearly
louder than an open one — a stronger fill, a thicker underline, and a ring — not just a small tint shift.

**Comment cards.** Cards stand in the comment column, each at the top of its anchor and pushed down so cards
do not overlap. Card tops come from each card's **measured** rendered height (not a fixed estimate), so
multi-line comments lay out correctly and the stale/no-range groups follow from real heights too. The
comment column grows (its `min-height` is the bottom of the last card) so every card stays reachable even
when an anchor is near the bottom of the spec or the cards run past the end of the document. A card is
`--color-mantle` fill, `--color-border-subtle` outline, `--radius-sm`, `--text-sm`.
`resolved` and `wont_fix` cards are dimmed resolved-style; an `addressed` card is not dimmed. The selected
card has a `--color-primary` outline, an inset `--color-primary`
ring, and `--shadow-popover`. A card
holds the author, age, and a state chip (open uses `--color-primary`, resolved uses `--color-green`; the chip
always shows the actual status string, `open`/`addressed`/`resolved`/`wont_fix`), the
quoted text (left border, `--text-xs`, italic, `--color-subtext`), the body, replies, and a reply input. The
card's lifecycle action depends on status and shows only while the run waits at `spec.human_review` and the
loaded current operator raised the comment (`thread[0].author.id`): an `addressed` card shows **Resolve** (an
optional early confirmation); a `wont_fix` (declined) card shows **Reopen**, which asks for a reason and sends
it as the reopen body; a `resolved` card shows no Reopen, because the control plane only reopens declined
comments. The composer appears at the selection with a quote line, a textarea, a
primary Comment button (disabled while empty), and Cancel, and uses a `--color-primary` outline and
`--shadow-popover`. `Ctrl+Enter` or `Cmd+Enter` submits, and `Escape` cancels.

**Comment column groups.** Anchored cards come first, in document order, each positioned beside its anchor.
After them, and only when such comments exist, come two end-of-column groups, each under a small
`--text-xs`/`--color-subtext` heading and carrying no document marker: a **stale** group for anchored comments
whose quoted text no longer appears in the current spec (each shows its quote and a `stale` chip), then a
**no-range** group for feedback with no artifact range (each shows its body, omitting the quote line when there
is no quoted text). A spec with no comments shows an empty column with a short hint that selecting text starts
a comment.

On the Spec tab the footer's detail pane zone shows "N open, M resolved" in `--text-xs` and the previous and
next comment buttons. When the full-screen overlay is open the footer is covered, so the counts and the
previous and next controls move into the overlay. In the overlay the document column is at most
`--width-reading-column` and the comment column keeps `--width-comment-column`.

## Gate decision

The decision is one button, at the far right of the pane bar and of the spec overlay top row. At the
spec gate it reads "Approve" when no comment is open, or "Request changes (N)" when N comments are open.
Resolved comments do not count. At the implementation gate, N counts failed items plus open implementation
feedback and any failed item makes Approve unavailable; as an exception to the action-change reset rule,
if a rejected reply's refresh changes the action, the popover keeps the rejection visible with Confirm
disabled until dismissed. The pull request gate and terminal runs have no decision button.

Both labels share one style: `--height-control-sm` high, `--radius-sm`, `--text-xs`, weight 500,
`--color-primary` fill, `--color-on-primary` text, with `tabular-nums` for N. Hover and pressed dim the fill
a step each, and focus shows the `--color-focus` ring with an offset. The label changes in place when the
count crosses zero. Activating the button opens a confirm popover under it: `Enter` confirms and `Escape`
cancels. The popover is keyed to the action, so it resets when the label changes. The approve confirm says
"Approving also confirms K of your addressed comments" when the current operator has K addressed comments
(omitted when the current operator identity is unknown); the request-changes confirm names the open-comment
count and sends no new feedback. Control-plane errors stay in the popover: `feedback_gate_blocked` shows the
returned message, and other errors also offer a retry. The decision button is disabled while a decision is in
flight. Destructive run actions
(cancel) use an alert dialog whose confirm button is `--color-red` fill with `--color-on-destructive` text.

## Acceptance tab

Not tried means unanswered, with or without a note.

Each test item has a result group of `aria-pressed` buttons (Pass, Fail, Not tried) and an optional note
field that works with any result. Buttons are `--text-xs`, `--radius-sm`, with a `--color-border` outline
and `--color-subtext` text when unpressed. Pressed Pass has a `--color-green` outline and a
`--color-sentiment-good-bg` fill. Pressed Fail has a `--color-red` outline and a `--color-sentiment-bad-bg`
fill. Pressed Not tried has a `--color-border` outline and `--color-surface` fill. A command in the
instructions sits in a copy block (`--color-mantle` fill, `--font-mono` at `--text-xs`, a copy button that
shows "Copied" in `--color-green`). General feedback is a text area below the items, the one place feedback
is not anchored. The detail pane zone shows the tally and previous and next item buttons in the comment
count style.

## Status and waiting indicators

**Status chip.** One shared chip presents a run's derived state everywhere the run appears — the list Status
cell and the pane header — from the one `runStateChip(run)` mapping in `apps/web/src/runs/run-state.ts`,
rendered by `StatusChip` (`apps/web/src/runs/status-chip.tsx`) on the design-system `Chip`. It is `--text-xs`,
`--radius-sm`, no wrap. The complete vocabulary and tone mapping:

| `status` | `waitingOn` | Chip | Tone |
| --- | --- | --- | --- |
| `in_progress` | `human` | `Needs review` | `--color-primary` fill, `--color-on-primary` text (filled) |
| `in_progress` | `ai` or `system` | `Working` | `--color-border` outline, `--color-subtext` text |
| `in_progress` | `none` or missing | `Paused` | `--color-border` outline, `--color-subtext` text |
| `done` | any | `Done` | `--color-border` outline, `--color-green` text |
| `failed` | any | `Failed` | `--color-border` outline, `--color-red` text |
| `canceled` | any | `Canceled` | `--color-border` outline, `--color-subtext` text |
| absent | any | dash, no chip | the caller renders the dash placeholder |

`Needs review` is the only primary-filled signal in the run list and the pane header; no tab, count, or row
carries a second attention signal. `Paused` is a defensive, unit-tested-only mapping for impossible or
malformed client input (an in-progress run with `waitingOn: none` or missing): the control plane sets
`waitingOn` for non-terminal runs, so `Paused` is not expected in fake-mode demos or real run data.

**Step markers** (Activity), 14 px: done is CheckCircle2 in `--color-green`, failed is XCircle in
`--color-red`, canceled is XCircle in `--color-overlay`, waiting on you is Hand in `--color-primary`, running
is a spinning Loader2 in `--color-primary`, skipped is MinusCircle in `--color-overlay`, and not started or
not reached is Circle in `--color-overlay`. Only Skipped and Not started are dimmed; neither has a
disclosure or a duration. Ended attempts and superseded terminal occurrences use a static outline
Square in `--color-overlay` at normal opacity. An Ended attempt uses the **Ended** label and can
expand; a superseded terminal row uses the monospaced step ID as its label and cannot expand.
The Running marker spins only when motion is allowed. A running attempt opens by default and
honors manual collapse. In an expanded attempt, **Earlier events are not shown** denotes client
eviction for that attempt, not an unknown replay gap.

**Connection.** When the connection is lost or degraded, the list zone shows an 8 px `--color-red` dot and
"Connection lost" in `--color-red`. A healthy connection shows nothing.

## Empty states

An empty state is centered in its region with a title in `--text-md`, one line in `--text-sm` and
`--color-subtext`, and at most one primary button. It says why the region is empty and what happens next. It
has no illustration. Patterns:

- No projects: "Add a project to get started" with an "Add project" button. With no connection set, the
  button opens Connection settings first.
- No runs: says a run starts from a tracked issue and shows a "Start a run" button.
- Empty archive: “Archived runs appear here.” with no button.
- Missing work kind: show "Needs a work kind" and one line explaining why. Keep "Start run" disabled
  until the operator chooses a work kind.
- A tab with nothing to show: says why, with no button. For a work kind without a spec, it explains that
  the work kind has no spec. For a spec not yet written, it says the spec is being drafted and that the
  operator will be asked to review it here.

The detail pane has no empty state while the list has a run.

## Settings pages

Settings replaces the sidebar with a settings sidebar (a title row of `--height-header-bar` whose first
control is a `Back` icon button (`ArrowLeft`) before the `Settings` title, so the row reads `← Settings`,
then one row per page: General, Appearance, Connection, Projects) and the main area with one page. Back has
the accessible name `Back`, a tooltip of `Back` plus the `close-layer` key hint, and leaves settings the same
way the former close button did by routing through the shared `closeSettings` path; while a Connection check
is in flight it is soft-disabled (`aria-disabled`, still focusable). The header shows "Settings" as the
breadcrumb and the page name as the title. The footer is unchanged. A
page scrolls with 24 px padding and a content column of at most `--width-settings-column`. Its header is a
title (`--text-lg`, weight 600) over a description (`--text-sm`, `--color-subtext`).

**Row pages (General and Appearance).** A setting row has the label (`--text-sm`) and an optional
description (`--text-xs`, `--color-subtext`) at the left and the control at the right, with a
`--color-border` line between rows. Selects apply immediately, and font edits apply on Enter or blur.
Neither page has a Save button. At widths too narrow for both columns, keep label then control in order.

General sets the interface and code fonts (`--font-sans`, `--font-mono`). Trim the chosen family name;
accept up to 64 Unicode code points using only letters, decimal digits, ordinary spaces, or ASCII
hyphens. An empty field uses the default stack. A valid name leads its default stack, which supplies
the fallback if the named family is not installed. Density belongs to run views, not General.

Appearance has theme mode, separate light and dark themes, and the primary and secondary accents.
Preview is a `--color-border` outline on `--color-surface`, with an underlined `--color-primary-text`
link, a solid primary button, a secondary-accent chip, and Good, OK, and Bad chips. The link and
button remain focusable and have no action. Both pages show one status line below the header
when a change applies in memory but has not been saved.

**Connection (apply on commit).** Connection is not a form page: it has only the write-only bearer-token
field and a `role="status"` line, with no action row — no Test connection, Save, Cancel, or "Saved" control,
and no native `required` validation (so committing an empty field shows no browser validation bubble and
sends no request). A non-empty typed token is applied on commit: pressing `Enter` or an in-document blur
(focus moving to another element, or to `document.body` from an in-page click) validates the token through a
throwaway client and, on success, stores it. A blur caused by the window or tab losing focus
(`document.hasFocus()` is false), or one that leaves focus on the field itself, does not commit, so a partial
token copied from another app is never sent. While a check is in flight the status shows `Checking`, the
field uses the input loading state (read-only, `aria-busy`, trailing spinner) and keeps focus, and duplicate
`Enter`/blur are ignored; on success the field empties and the status shows `Connected`; on failure nothing
is stored, the typed value stays editable, and `Failed` plus a one-line fix appears. `Escape` with a typed
value clears the field and the status without sending a request (ignored while `Checking`); with an empty
field it falls through to the shell layer order. The status region has an 8 px dot and one of three states:
Checking (`--color-overlay` dot, `--color-subtext` text), Connected (`--color-green`), or Failed
(`--color-red` error text, then the fix in `--color-subtext` one line below). While `Checking`, leaving
settings is blocked: the shared close path (Back, `Cmd+,`/`Ctrl+,`, empty-field `Escape`, and settings-row
navigation) refuses to close and Back shows `aria-disabled`, so the result is always visible before the
operator leaves.

**Form pages (Projects, #142).** Projects shows a list. Add and Edit replace the list with a focused
form. A field has a visible label and linked hint or error. Use the shared `Select` for provider choices,
including **Not configured** in both optional integrations. Inputs are `--height-control-base` high,
`--radius-sm`, with a `--color-border` outline, `--color-background` fill, and `--text-sm`.
Place the secondary Cancel to the left of the primary Save and align them to the right of the settings
column. Save is disabled for invalid or unchanged drafts. Cancel discards the draft and restores focus
to the list action or row. After a successful save, Done (or Back to runs for first-project setup) leaves
the form; keep the result visible until the operator acts.

Use one `role="status"` above the action row. Start empty. Show an 8 px decorative dot and text:
Saving uses `--color-overlay` and `--color-subtext`, Saved uses `--color-green`, and Failed uses
`--color-red` with a one-line fix in `--color-subtext`. There is no Test credentials button,
save-time connection test, or Connected result on Projects. The handle existence check in
[`packages/core/src/project.ts:101-125`](../../packages/core/src/project.ts#L101-L125) does not verify
provider credentials. This intentionally differs from the Settings and UX concepts; a separate
on-demand credential check owns any future test action.

**Write-only secret field.** A secret (bearer token, project credential) is a password input with
`autocomplete="off"`. The control never receives a stored value, so it is empty every time the form opens.

- There is no mask, no "stored" badge, no reveal button, and no clear or delete control.
- With no secret stored, the label reads "Bearer token" (or "Credential") and the field is required on form
  pages (Projects); Connection opts out of native `required` because it applies on commit.
- With a secret stored, the label reads "Bearer token (leave blank to keep existing)", and the same pattern
  applies to "Credential". An empty field keeps the stored secret, and a new value replaces it.
- After a successful check when the field still contains the checked value, the field empties (Connection's
  apply-on-commit) or after a successful project save. A failure keeps the typed value in the live form
  for retry and does not change the saved reference.
- The component also forwards optional additive input wiring — `onBlur`, `onKeyDown`, and `loading` — to the
  underlying input so a consumer can commit on Enter/blur and show the read-only busy state; callers that omit
  them are unaffected.
- The secret never appears in a URL, a log line, a toast, or an accessible name.

**Input error and loading states.** The field supports two optional states on top of the label/hint pattern.

- Error: a field's `error` message renders below the control in `--text-sm` and `--color-red`. The control
  reports `aria-invalid="true"`, the message is wired into the control's `aria-describedby`, and the
  control's outline switches from `--color-border` to `--color-red`. Error and hint can both appear; both are
  part of the control's description.
- Loading: a field or input's `loading` state reports `aria-busy="true"`, makes the control **read-only**
  rather than disabled (so it stays focusable), and shows a small spinner at the control's trailing edge. The
  spinner does not animate when `prefers-reduced-motion` is set.

## Overlays, menus, and buttons

Base UI primitives (Menu, Popover, Dialog, Tooltip, Select, Switch, Tabs) supply behavior and focus
handling, and tokens supply the styling.

- Menus, context menus, and popovers: `--color-mantle` fill, `--color-border` outline, `--radius-sm`,
  `--shadow-popover`. Items are 28 px high, `--text-sm`, with the key right-aligned in `--text-xs`, and a
  highlighted item has `--color-surface` fill.
- Dialogs: `--color-background` fill, `--color-border` outline, `--radius-sm`, `--shadow-dialog`, and a
  `--color-crust` backing. A title (`--text-md`, weight 500), one short description, the body, then a
  right-aligned action row with Cancel left of the confirm action.
- “Move the run back” shows a single-choice list of reached step IDs in `--font-mono`, then Cancel and Move back; Move back is disabled until a choice is made.
- Tooltips are required on every icon-only button.
- Primary buttons use `--color-primary` fill and `--color-on-primary` text. Secondary buttons use a
  `--color-border` outline with `--color-surface` hover. Destructive buttons use `--color-red` fill with
  `--color-on-destructive` text. All use `--text-sm`, weight 500, `--radius-sm`, and dim when hovered and
  more when disabled. A disabled icon button uses `aria-disabled` so it keeps its tooltip.

## Focus and keyboard

- Every interactive element shows a `--color-focus` ring on `:focus-visible`, and none shows one on mouse
  focus. Inputs show it on focus.
- Tab order follows the visual order: sidebar, header, list, pane, footer. Rows have one roving tab stop,
  and the arrow keys and `j` and `k` move the selection. Row action buttons also accept Tab focus.
- Every action is registered once with a name, a key, and a rule for when it applies. Menus, tooltips, and
  the shortcuts overlay read the registry.
- A key shows beside its action: in a tooltip as "Label (key)", and at the right of a menu item as a key cap
  (`--font-mono`, `--text-xs`, `--color-subtext`, `--color-surface` fill, `--color-border` outline). macOS
  shows glyphs and other platforms spell the keys ("Ctrl+Shift+K").
- An action can declare more than one binding (an alternate), and a binding can be a single chord or a
  multi-step sequence. **Alternates** render separated by a small "or" (for example `j` or `↓`); tooltips and
  menus show only the first binding, while the shortcuts overlay shows them all. A **sequence** renders a cap
  per step separated by a small "then" and carries an accessible name such as "g then r". A sequence fires
  only when its final chord arrives in order within `SEQUENCE_TIMEOUT_MS` (1000 ms); a wrong key, `Escape`, or
  the timeout clears the pending steps, and a wrong key is then re-evaluated as a fresh first chord.
- **Chord matching is per-chord and exact.** Letter chords are authored lowercase (`{ key: 'j' }`) and matched
  CapsLock-safely by comparing `event.key.toLowerCase()`; Shift is significant for letters, so `j` and
  `Shift+J` are distinct bindings. Printable non-letter keys such as `?` compare `event.key` directly and
  ignore Shift (the key value already carries the Shift result). `mod` is Cmd on macOS and Ctrl elsewhere, and
  the opposite-platform modifier never stands in for it; an unnamed `mod` or `alt` means that modifier must be
  up. A named `alt` requires Alt/Option and matches the physical `event.code` (for example `KeyK`), because
  Option rewrites `event.key` on macOS. AltGraph is always blocked.
- Single-key shortcuts do not fire in an input, textarea, select, or editable element, or while a menu or
  dialog is open; the guards apply to every chord of a sequence. The settings toggle (`Cmd+,` or `Ctrl+,`)
  works everywhere, and `Escape` is eligible even in text entry and open overlays.
- `[` toggles the sidebar and `]` toggles the detail pane. `Escape` closes the top layer: a confirm popover,
  then the overlay, then full page, then settings.
- A control shown on row hover also shows when focus is inside the row.
- Every action is declared once in `apps/web/src/shell/action-registry.ts`; the pure matcher and formatting
  helpers live in `apps/web/src/shell/key-utils.ts`, and the window dispatch plus the one shared pending-
  sequence tracker live in `apps/web/src/shell/use-action-keys.ts`. Registry validation rejects duplicate
  bindings and any combo that is also a sequence prefix, naming both actions.

## Shared components and the dev gallery

- The shared, client-owned building blocks live in `apps/web/src/ui/`. Each file's top comment states whether
  it wraps Base UI or is custom. The custom ones added for keyboard-heavy work are the `ResizeHandle`
  (vertical/horizontal `role="separator"` with 16 px arrow steps and pointer drag), `Chip` (non-interactive
  tone label), `EmptyState` (centered title, one line, optional single action), `DescriptionList`/
  `DescriptionItem` (semantic `dl`/`dt`/`dd`), and `Kbd`/`Shortcut`/`ShortcutList` (platform-aware key caps for
  combos, sequences, and alternates).
- A development-only gallery at `/dev/components` renders every `ui/` component across useful states, themes,
  and key-cap platforms. It is registered only when `import.meta.env.DEV` is true, lazily imported behind that
  guard so it is absent from production bundles, and its toolbar drives theme mode, the light/dark theme, the
  primary and secondary accents, the key-cap platform, and the sample surface through local state (writing
  `data-theme`/`data-theme-mode`/`data-primary-accent`/`data-secondary-accent` to the document root, restored
  exactly on unmount) without ever touching stored preferences. Sample wells sit on a real app surface —
  `--color-background` by default, or `--color-mantle` via the Surface control — with a `--color-border`
  outline, never on the grey `--color-surface`. A new `ui/` component must get a gallery entry; a completeness
  test fails, naming the file, until it does.

## Playwright geometry assertions

Playwright checks these with `getBoundingClientRect` on regions located by role and accessible name: the
sidebar (`navigation`), the header (`banner`), the footer (`contentinfo`), the five footer zones (named by
zone), the detail pane (`complementary` named "Run detail"), the resize handle (`separator`), and the chips
(named "Collection views"). Edges match within 0.5 px and text baselines within 1 px. Each assertion runs
with the sidebar open and closed, in light and dark themes, in compact and regular density, and on a run
view and a settings page, unless it names a state. Where a size has a token, the test reads the token and
does not hard-code the number.

Alignment:

- The header title row's top and bottom edges equal the sidebar title row's. Their title text baselines
  match (sidebar open).
- The chips row's top and bottom edges equal the To do slot's, and the active chip's vertical center equals
  the To do row's vertical center (run views, sidebar open).
- The table column header row's top edge equals the detail pane bar's top edge, and both equal the
  header's bottom edge. The two rows have equal heights and matching text baselines.
- The header's left edge equals the sidebar's right edge when open and the viewport's left edge when closed.
  The header's right edge equals the viewport's right edge.

Footer:

- The footer's top edge is the viewport height minus `--height-footer`, and its width equals the viewport
  width. Its top border spans the viewport width.
- The sidebar's bottom edge and the sidebar divider's bottom edge equal the footer's top edge (sidebar open).
- The five zones are contiguous in order, with no gap or overlap, and together span the footer. No zone has a
  left or right border.
- The left and right control zones are at least `--width-footer-control` wide. The sidebar toggle's bounding
  box is the same with the sidebar open, closed, and hovered, and the pane toggle's box is the same with the
  pane shown, hidden, and resized.
- The sidebar zone's right edge equals the sidebar's right edge (sidebar open), and its width is zero when the
  sidebar is closed.
- The list zone's right edge equals the list's right edge. The detail pane zone's left edge equals the detail
  pane's left edge, also after the pane is dragged and after it is resized with the arrow keys.
- Each zone's content center equals the center of its zone, and text in all five zones shares one baseline.

Sidebar behavior:

- With the sidebar closed, moving the pointer into the left-edge strip shows the overlay. Its top and bottom
  edges equal the viewport's, and its width equals `--width-sidebar`. It closes on `Escape` and when the
  pointer leaves it.
- With the overlay showing, `elementFromPoint` at a point in the header and a point in the footer, both
  within the overlay's horizontal range, returns an element inside the overlay. The header, list, and pane
  keep the positions they had with the sidebar closed.
- `[` toggles the sidebar and `]` toggles the detail pane, and the geometry rules above hold after each.
- The resize handle's width equals `--width-resize-handle`, and the pane's left edge equals the handle's
  right edge.
- Nothing between the header title row and the chips row has a border.

Pane, rows, and documents:

- The decision button's right edge is inset from the pane's right edge by the pane's horizontal padding, and
  its vertical center equals the pane bar's.
- A row's height equals `--height-row-compact` or `--height-row-regular` for the view's density. The column
  header row height does not change with density.
- Exactly one row has `aria-selected="true"`.
- The pane width stays within `--width-pane`'s minimum and maximum and within its share of the main area.
- The comment column's width equals `--width-comment-column`. Each comment card's top edge is at or below its
  anchor's top edge and below the card above it.
- The full-screen overlay's box equals the viewport's box and covers the footer.
- The settings content column's width is at most `--width-settings-column`. The settings sidebar title row
  follows the title row alignment assertions above.

Appearance:

- After a theme or mode change, the body background equals the new theme's `--color-background`, and none
  of the geometry above changes.
- In every theme, visible text meets 4.5:1 against its background (3:1 for large text), and meaningful UI
  boundaries and the focus ring meet 3:1, excluding disabled controls.
