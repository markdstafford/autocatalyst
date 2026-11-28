import type { Locator, Page } from '@playwright/test';

import { chooseSetting } from './fixtures/appearance.js';
import { expect, test } from './fixtures/connected.js';

const THEMES = [
  ['Light', 'Catppuccin Latte', 'catppuccin-latte'],
  ['Light', 'GitHub Light', 'github-light'],
  ['Light', 'Solarized Light', 'solarized-light'],
  ['Dark', 'Catppuccin Frappe', 'catppuccin-frappe'],
  ['Dark', 'Catppuccin Macchiato', 'catppuccin-macchiato'],
  ['Dark', 'Catppuccin Mocha', 'catppuccin-mocha'],
  ['Dark', 'GitHub Dark', 'github-dark'],
  ['Dark', 'Dracula', 'dracula']
] as const;
const ACCENTS = [
  'Rosewater', 'Flamingo', 'Pink', 'Mauve', 'Red', 'Maroon', 'Peach', 'Yellow', 'Green', 'Teal', 'Sky',
  'Sapphire', 'Blue', 'Lavender'
];
const SELECTS = ['Theme mode', 'Light theme', 'Dark theme', 'Primary accent', 'Secondary accent'];

type Color = [number, number, number, number];
type Sample = 'text' | 'icon' | 'border' | 'fill' | 'outline' | 'ring' | 'underline';

function ratio(a: Color, b: Color): number {
  const luminance = (color: Color): number => color.slice(0, 3).reduce((sum, v, index) =>
    sum + (v <= 0.04045 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4) * [0.2126, 0.7152, 0.0722][index]!, 0);
  const [l1, l2] = [luminance(a), luminance(b)];
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

async function check(target: Locator, context: string, ...samples: readonly Sample[]): Promise<void> {
  const measured = await target.evaluateAll((elements, roles) => {
    const colorPattern = /rgba?\([^()]+\)|color\(srgb [^()]+\)/g;
    function parse(value: string): Color {
      const components = (value.match(/-?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?/gi) ?? []).map(Number);
      if (components.length < 3) throw new Error(`Unknown computed color: ${value}`);
      const scale = value.startsWith('color(srgb ') ? 1 : 255;
      return [components[0]! / scale, components[1]! / scale, components[2]! / scale, components[3] ?? 1];
    }
    function over(fg: Color, opaque: Color): Color {
      const alpha = fg[3];
      return [
        fg[0] * alpha + opaque[0] * (1 - alpha),
        fg[1] * alpha + opaque[1] * (1 - alpha),
        fg[2] * alpha + opaque[2] * (1 - alpha),
        1
      ];
    }
    function backdrop(node: Element | null): Color {
      if (node === null) return [1, 1, 1, 1];
      const fill = parse(getComputedStyle(node).backgroundColor);
      return fill[3] === 1 ? fill : over(fill, backdrop(node.parentElement));
    }

    return elements.flatMap((el) => {
      const style = getComputedStyle(el);
      if (style.display === 'none' || style.visibility !== 'visible' || el.getClientRects().length === 0 ||
          el.closest('[aria-disabled="true"], :disabled') !== null) return [];
      const name = el.getAttribute('aria-label') || el.textContent?.trim() ||
        el.parentElement?.textContent?.trim() || el.tagName;
      const outside = backdrop(el.parentElement);
      const inside = over(parse(style.backgroundColor), outside);
      const results: Array<{ name: string; sample: string; fg: Color; bg: Color; minimum: number }> = [];
      const push = (sample: string, fg: string, bg: Color, minimum = 3): void => {
        results.push({ name, sample, fg: over(parse(fg), bg), bg, minimum });
      };
      for (const role of roles) {
        switch (role) {
          case 'text': {
            const size = parseFloat(style.fontSize);
            const large = size >= 18 || size >= 14 && Number(style.fontWeight) >= 700;
            push(role, style.color, inside, large ? 3 : 4.5);
            break;
          }
          case 'icon':
            push(role, style.stroke, inside);
            break;
          case 'underline':
            if (!style.textDecorationLine.includes('underline')) throw new Error(`${name} has no underline`);
            push(role, style.textDecorationColor, inside);
            break;
          case 'border':
            if (parseFloat(style.borderTopWidth) <= 0) throw new Error(`${name} has no boundary`);
            push('border (outside)', style.borderTopColor, outside);
            push('border (inside)', style.borderTopColor, inside);
            break;
          case 'fill':
            results.push({ name, sample: 'fill boundary', fg: inside, bg: outside, minimum: 3 });
            break;
          case 'outline':
            if (style.outlineStyle === 'none' || parseFloat(style.outlineWidth) < 1) {
              throw new Error(`${name} has no visible focus outline`);
            }
            push('outline (outside)', style.outlineColor, outside);
            if (parseFloat(style.outlineOffset) < 0) push('outline (inside)', style.outlineColor, inside);
            break;
          case 'ring': {
            // Tailwind paints the ring before the offset shadow. Select the
            // visible outer ring, ignoring the optional zero-width inset shadows.
            const shadows = style.boxShadow.match(/(?:rgba?\([^()]+\)|color\(srgb [^()]+\))[^,]*/g) ?? [];
            const ring = shadows.filter((shadow) => !shadow.includes('inset') &&
              (shadow.match(/-?[\d.]+px/g) ?? []).some((px) => parseFloat(px) > 0))[0];
            const ringColor = ring?.match(colorPattern)?.[0];
            if (!ringColor) throw new Error(`${name} has no visible focus ring`);
            push(role, ringColor, outside);
            break;
          }
        }
      }
      return results;
    });
  }, samples);

  expect(measured.length, `${context}: no rendered samples for ${target}`).toBeGreaterThan(0);
  for (const { name, sample, fg, bg, minimum } of measured) {
    const value = ratio(fg, bg);
    expect(value, `${context}: ${name} ${sample} is ${value.toFixed(3)}:1 (minimum ${minimum}:1)`)
      .toBeGreaterThanOrEqual(minimum);
  }
}

async function checkPreviewPrimary(page: Page, context: string): Promise<void> {
  const preview = page.getByRole('region', { name: 'Preview' });
  const link = preview.getByRole('link', { name: 'Primary link' });
  const button = preview.getByRole('button', { name: 'Primary button' });
  await page.getByRole('combobox', { name: 'Secondary accent' }).focus();
  await page.keyboard.press('Tab');
  await expect(link).toBeFocused();
  await check(link, `${context}, keyboard focus`, 'text', 'underline', 'outline');
  await page.keyboard.press('Tab');
  await expect(button).toBeFocused();
  await check(button, `${context}, keyboard focus`, 'text', 'fill', 'ring');
  const fill = await button.evaluate((element) => getComputedStyle(element).backgroundColor);
  await button.hover();
  await expect(button).toHaveCSS('background-color', fill);
  await check(button, `${context}, hover`, 'text', 'fill');
  await link.hover();
  await check(link, `${context}, hover`, 'text', 'underline');
}

for (const [mode, label, theme] of THEMES) {
  test(`rendered Appearance contrast: ${theme}`, async ({ browser, fakeServer, connectedStatePath }) => {
    test.setTimeout(120_000);
    const context = await browser.newContext({ storageState: connectedStatePath, reducedMotion: 'reduce' });
    try {
      const page = await context.newPage();
      await page.goto(`${fakeServer.baseUrl}/settings/appearance`);
      await chooseSetting(page, 'Theme mode', mode);
      await chooseSetting(page, `${mode} theme`, label);
      const root = page.locator('html');
      await expect(root).toHaveAttribute('data-theme', theme);
      const column = page.getByTestId('settings-column');
      const pageText = column.locator('h2, h3, p, label, [role="combobox"], section a, section button, section div > span');
      const shellText = page.locator('header h1, header span, nav a, nav [data-testid="sidebar-title"] span');
      await check(pageText, `${theme}, defaults`, 'text');
      await check(shellText, `${theme}, shell`, 'text');

      for (const name of SELECTS) {
        const trigger = page.getByRole('combobox', { name, exact: true });
        await check(trigger, `${theme}, ${name} closed`, 'text', 'border');
        await check(trigger.locator('svg'), `${theme}, ${name} closed arrow`, 'icon');
        // Keyboard from each trigger: Space opens, arrow highlights, Escape returns.
        await trigger.press('Space');
        const popup = page.getByRole('listbox');
        await expect(popup).toBeVisible();
        await page.keyboard.press('ArrowDown');
        const highlighted = popup.locator('[role="option"][data-highlighted]');
        await expect(highlighted).toBeFocused();
        await check(highlighted, `${theme}, ${name} keyboard highlighted`, 'outline', 'text');
        await check(popup, `${theme}, ${name} open popup`, 'border');
        await check(popup.getByRole('option'), `${theme}, ${name} open options`, 'text');
        await check(popup.locator('[aria-selected="true"] svg'), `${theme}, ${name} selected checkmark`, 'icon');
        await check(pageText, `${theme}, ${name} open (page underneath)`, 'text');
        const hovered = popup.getByRole('option').first();
        await hovered.hover();
        await expect(hovered).toHaveAttribute('data-highlighted', '');
        await check(hovered, `${theme}, ${name} hovered option`, 'text');
        await page.keyboard.press('Escape');
        await expect(trigger).toBeFocused();
        await check(trigger, `${theme}, ${name} keyboard focus`, 'text', 'ring');
      }

      for (const accent of ACCENTS) {
        await chooseSetting(page, 'Primary accent', accent);
        await expect(root).toHaveAttribute('data-primary-accent', accent.toLowerCase());
        await expect(root).toHaveAttribute('data-secondary-accent', 'teal');
        await checkPreviewPrimary(page, `${theme}, primary ${accent}`);
        // A representative trigger and highlighted option use the same primary
        // focus token as all five selects; exercise that token in every accent.
        const primary = page.getByRole('combobox', { name: 'Primary accent' });
        await primary.press('Enter');
        const popup = page.getByRole('listbox');
        await expect(popup).toBeVisible();
        await page.keyboard.press('ArrowDown');
        await check(popup.locator('[role="option"][data-highlighted]'), `${theme}, primary ${accent} popup focus`, 'outline', 'text');
        await page.keyboard.press('Escape');
        await expect(primary).toBeFocused();
        await check(primary, `${theme}, primary ${accent} trigger focus`, 'ring');

        if (accent === 'Teal') {
          const note = column.getByText('The two highlights look the same');
          await expect(note).toBeVisible();
          await check(note, `${theme}, equal highlights`, 'text');
        }
      }

      await chooseSetting(page, 'Primary accent', 'Sapphire');
      for (const accent of ACCENTS) {
        await chooseSetting(page, 'Secondary accent', accent);
        await expect(root).toHaveAttribute('data-secondary-accent', accent.toLowerCase());
        await expect(root).toHaveAttribute('data-primary-accent', 'sapphire');
        await check(page.getByRole('region', { name: 'Preview' })
          .getByText('Secondary accent', { exact: true }), `${theme}, secondary ${accent} chip`, 'text');
      }
      for (const sentiment of ['Good', 'OK', 'Bad']) {
        await check(page.getByRole('region', { name: 'Preview' }).getByText(sentiment, { exact: true }),
          `${theme}, status ${sentiment}`, 'text');
      }
    } finally {
      await context.close();
    }
  });
}
