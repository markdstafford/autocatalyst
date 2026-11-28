import type { Request } from '@playwright/test';

import { chooseSetting, expectBodyBackground } from './fixtures/appearance.js';
import { expect, test } from './fixtures/connected.js';

interface PaintSample {
  readonly theme: string | undefined;
  readonly sans: string;
  readonly mono: string;
  readonly body: string;
}
interface PaintTrace {
  readonly beforeMount?: PaintSample;
  readonly mounted?: PaintSample;
  readonly frame?: PaintSample;
}

test('applies and keeps browser-only preferences from Settings before the first mounted paint', async ({
  browser, fakeServer, connectedStatePath
}) => {
  const seeded = await fakeServer.seed({ scenario: 'spec-review' });
  const context = await browser.newContext({ storageState: connectedStatePath, colorScheme: 'light' });
  try {
    const requests: Array<Promise<{ url: string; headers: Record<string, string>; body: string | null }>> = [];
    const observe = (request: Request): void => {
      requests.push(request.allHeaders().then((headers) => ({ url: request.url(), headers, body: request.postData() })));
    };
    context.on('request', observe);
    const page = await context.newPage();
    await page.goto(`${fakeServer.baseUrl}/runs/${seeded.runId}`);

    const settingsKeys = await page.evaluate(() => navigator.platform.includes('Mac') ? 'Meta+Comma' : 'Control+Comma');
    await page.keyboard.press(settingsKeys);
    await expect(page).toHaveURL(/\/settings\/general$/);
    await expect(page.getByRole('banner')).toContainText('Settings');
    const iface = page.getByRole('textbox', { name: 'Interface font' });
    const mono = page.getByRole('textbox', { name: 'Code font' });
    await page.keyboard.press('Tab');
    await expect(iface).toBeFocused();
    await iface.fill('Georgia');
    await iface.press('Enter');
    await expect(page.locator('body')).toHaveCSS('font-family', /^["']?Georgia["']?,/);
    await iface.fill('a;b');
    await iface.press('Enter');
    await expect(iface).toHaveAccessibleDescription(/Use 1–64 letters/);
    await expect(page.locator('body')).toHaveCSS('font-family', /^["']?Georgia["']?,/);
    await mono.fill('Courier New');
    await mono.press('Tab');
    await expect(mono).toHaveValue('Courier New');

    await page.getByRole('link', { name: 'Appearance' }).click();
    const root = page.locator('html');
    await chooseSetting(page, 'Theme mode', 'Dark');
    await chooseSetting(page, 'Dark theme', 'Dracula');
    await expect(root).toHaveAttribute('data-theme', 'dracula');
    expect(await expectBodyBackground(page)).toBe('rgb(40, 42, 54)');
    await chooseSetting(page, 'Light theme', 'Solarized Light');
    await expect(root).toHaveAttribute('data-theme', 'dracula');
    await chooseSetting(page, 'Theme mode', 'Light');
    await expect(root).toHaveAttribute('data-theme', 'solarized-light');
    expect(await expectBodyBackground(page)).toBe('rgb(253, 246, 227)');

    const mode = page.getByRole('combobox', { name: 'Theme mode' });
    await chooseSetting(page, 'Theme mode', 'System');
    await expect(mode).toHaveText('System (light)');
    await page.emulateMedia({ colorScheme: 'dark' });
    await expect(mode).toHaveText('System (dark)');
    await expect(root).toHaveAttribute('data-theme', 'dracula');
    expect(await expectBodyBackground(page)).toBe('rgb(40, 42, 54)');
    await chooseSetting(page, 'Primary accent', 'Mauve');
    const preview = page.getByRole('region', { name: 'Preview' });
    const button = preview.getByRole('button', { name: 'Primary button' });
    const link = preview.getByRole('link', { name: 'Primary link' });
    const { primary, mauve } = await root.evaluate((element) => {
      const style = getComputedStyle(element);
      return {
        primary: style.getPropertyValue('--color-primary').trim(),
        mauve: style.getPropertyValue('--accent-mauve').trim()
      };
    });
    expect(primary).toMatch(/^#[\da-f]{6}$/i);
    expect(primary).toBe(mauve);
    const rgb = primary.slice(1).match(/../g)?.map((part) => Number.parseInt(part, 16)).join(', ');
    await expect(button).toHaveCSS('background-color', `rgb(${rgb})`);
    const appearanceUrl = page.url();
    await link.click();
    await link.press('Enter');
    await button.click();
    await button.press('Space');
    await expect(page).toHaveURL(appearanceUrl);
    await expect(root).toHaveAttribute('data-primary-accent', 'mauve');

    const modeTrigger = page.getByRole('combobox', { name: 'Theme mode' });
    await modeTrigger.press('Enter');
    await expect(page.getByRole('listbox')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('listbox')).toBeHidden();
    await expect(modeTrigger).toBeFocused();
    await expect(page).toHaveURL(appearanceUrl);
    await page.keyboard.press('Escape');
    await expect(page).toHaveURL(new RegExp(`/runs/${seeded.runId}$`));
    await page.getByRole('tab', { name: 'Spec' }).click();
    await expect(page.getByTestId('spec-document').locator('pre code').first())
      .toHaveCSS('font-family', /^["']?Courier New["']?,/);

    await page.getByRole('link', { name: 'Settings' }).click();
    await expect(iface).toBeVisible();
    // Observe the parser and frame boundary before navigating, without modifying the app.
    await page.addInitScript(() => {
      const trace: { beforeMount?: PaintSample; mounted?: PaintSample; frame?: PaintSample } = {};
      Object.assign(window, { paintTrace: trace });
      const read = (): PaintSample => {
        const style = getComputedStyle(document.documentElement);
        return {
          theme: document.documentElement.dataset['theme'],
          sans: style.getPropertyValue('--font-sans').trim(),
          mono: style.getPropertyValue('--font-mono').trim(),
          body: getComputedStyle(document.body).fontFamily
        };
      };
      const mountedText = (): boolean => !!document.getElementById('root')?.textContent?.trim();
      const observer = new MutationObserver(() => {
        const root = document.getElementById('root');
        if (root === null) return;
        if (!mountedText()) {
          trace.beforeMount ??= read();
        } else {
          trace.mounted ??= read();
          observer.disconnect();
        }
      });
      observer.observe(document, { childList: true, subtree: true });
      const firstFrame = (): void => {
        if (mountedText()) trace.frame = read();
        else requestAnimationFrame(firstFrame);
      };
      requestAnimationFrame(firstFrame);
    });
    await page.reload();
    const trace = (): Promise<PaintTrace> => page.evaluate(() => (window as unknown as { paintTrace: PaintTrace }).paintTrace);
    await expect.poll(async () => (await trace()).frame?.theme).toBe('dracula');
    const { beforeMount, mounted, frame } = await trace();
    expect(beforeMount?.theme).toBe('dracula');
    expect(beforeMount?.sans).not.toMatch(/^"Georgia",/);
    for (const sample of [mounted, frame]) {
      expect(sample?.theme).toBe('dracula');
      expect(sample?.sans).toMatch(/^"Georgia",/);
      expect(sample?.mono).toMatch(/^"Courier New",/);
      expect(sample?.body).toMatch(/^["']?Georgia["']?,/);
    }
    await expect(iface).toHaveValue('Georgia');
    await expect(mono).toHaveValue('Courier New');

    const other = await context.newPage();
    await other.goto(`${fakeServer.baseUrl}/settings/appearance`);
    await chooseSetting(other, 'Secondary accent', 'Lavender');
    await expect(root).toHaveAttribute('data-secondary-accent', 'lavender');
    await other.close();

    const captured = await Promise.all(requests);
    expect(captured.some(({ url }) => new URL(url).pathname.startsWith('/v1/'))).toBe(true);
    const preferenceData = /autocatalyst\.preferences|themeMode|lightTheme|darkTheme|primaryAccent|secondaryAccent|bodyFont|monoFont|dracula|solarized-light|mauve|lavender|georgia|courier(?:%20|\+| )new|a;b|a%3bb/i;
    for (const { url, headers, body } of captured) {
      expect(url).not.toMatch(preferenceData);
      expect(JSON.stringify(headers)).not.toMatch(preferenceData);
      expect(body ?? '').not.toMatch(preferenceData);
    }
  } finally {
    await context.close();
  }
});
