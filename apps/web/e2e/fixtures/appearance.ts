import { expect, type Page } from '@playwright/test';

export async function chooseSetting(page: Page, name: string, option: string): Promise<void> {
  await page.getByRole('combobox', { name, exact: true }).click();
  await page.getByRole('listbox').getByRole('option', { name: option, exact: true }).click();
  await expect(page.getByRole('listbox')).toBeHidden();
}

export async function expectBodyBackground(page: Page): Promise<string> {
  const colors = await page.evaluate(() => ({
    actual: getComputedStyle(document.body).backgroundColor,
    // The generator emits hex; resolve it through CSS so both values serialize alike.
    token: (() => {
      const probe = document.createElement('span');
      probe.style.color = 'var(--color-background)';
      document.body.append(probe);
      const color = getComputedStyle(probe).color;
      probe.remove();
      return color;
    })()
  }));
  expect(colors.actual).toBe(colors.token);
  return colors.actual;
}
