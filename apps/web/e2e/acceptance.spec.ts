import type { Page } from '@playwright/test';

import { expect, test } from './fixtures/connected.js';

const A = 'A. Find README.md in the file list.';
const B = 'B. Open README.md.';
const C = 'C. Find fake-implementer-round-1.txt.';
const D = 'D. Open the scripted build file.';
const D2 = 'D. Check the first line of the scripted build file.';
const E = 'E. Inspect the checked-out file list for a testing guide.';
const group = (page: Page, item: string, mark: string) => page.getByRole('group', { name: `${item} — result: ${mark}` });
const note = (page: Page, item: string) => page.getByRole('textbox', { name: `Optional note: ${item}` });
const decision = (page: Page) => page.getByTestId('implementation-gate-decision');
const confirmation = (page: Page) => page.getByTestId('implementation-gate-decision-confirm');
const resultUrl = (base: string, id: string) => `${base}/v1/runs/${id}/testing-guide/results`;
const resultSaved = (page: Page, url: string) => page.waitForResponse(response => response.url() === url &&
  response.request().method() === 'PUT' && response.status() === 200);
const openAcceptance = (page: Page) => page.getByRole('tab', { name: 'Acceptance' }).click();

test('records results, requests a revision and approves the carried pass', async ({ browser, fakeServer, connectedStatePath }) => {
  const { runId } = await fakeServer.seed({ scenario: 'implementation-review' });
  const context = await browser.newContext({ storageState: connectedStatePath });
  try {
    const page = await context.newPage();
    await page.goto(`${fakeServer.baseUrl}/runs/${runId}`);
    await expect(decision(page)).toHaveText('Approve');
    await openAcceptance(page);
    await expect(page.getByRole('button', { name: 'Copy', exact: true })).toBeVisible();
    await expect(page.getByText('git ls-files', { exact: true })).toBeVisible();
    for (const item of [A, B, C, D]) await expect(group(page, item, 'Not tried')).toBeVisible();
    const url = resultUrl(fakeServer.baseUrl, runId);
    for (const [item, mark, text] of [[A, 'Pass', 'README listed'], [C, 'Fail', 'Expected file was absent']] as const) {
      await note(page, item).fill(text);
      const noteSaved = resultSaved(page, url);
      await note(page, item).press('Tab');
      await noteSaved;
      const marked = resultSaved(page, url);
      await group(page, item, 'Not tried').getByRole('button', { name: mark, exact: true }).click();
      await marked;
    }
    await expect(page.getByText('1 passed, 1 failed, 2 not tried')).toBeVisible();
    await expect(decision(page)).toHaveText('Request changes (1)');
    await decision(page).click();
    const reason = 'Approve is not available while 1 item is failed. Change their marks or request changes.';
    await expect(page.getByText(reason)).toBeVisible();
    await page.keyboard.press('Escape');
    await page.reload();
    await openAcceptance(page);
    await expect(group(page, A, 'Pass')).toBeVisible();
    await expect(group(page, C, 'Fail')).toBeVisible();
    await expect(note(page, A)).toHaveValue('README listed');
    await expect(note(page, C)).toHaveValue('Expected file was absent');

    await page.getByRole('textbox', { name: 'General feedback' }).fill('Clarify setup\nAdd the missing detail.');
    await page.getByRole('button', { name: 'Add feedback' }).click();
    await expect(page.getByText('Clarify setup', { exact: true })).toBeVisible();
    await expect(decision(page)).toHaveText('Request changes (2)');
    await decision(page).click();
    const response = page.waitForResponse(r => r.url().endsWith(`/runs/${runId}/replies`) && r.request().method() === 'POST');
    await confirmation(page).click();
    expect((await response).request().postDataJSON()).toEqual({ kind: 'request_changes' });
    await expect(decision(page)).toHaveCount(0);
    await expect(group(page, E, 'Not tried')).toBeVisible({ timeout: 25_000 });
    for (const item of [B, C, D2, E]) await expect(group(page, item, 'Not tried')).toBeVisible();
    await expect(group(page, A, 'Pass')).toBeVisible();
    await expect(note(page, A)).toHaveValue('README listed');
    await expect(decision(page)).toHaveText('Approve');
    await decision(page).click();
    await confirmation(page).click();
    await expect(note(page, A)).toBeDisabled();
    await page.getByRole('tab', { name: 'Summary' }).click();
    await expect(page.getByTestId('pane-summary-step')).toHaveText('pr.human_review');
    await openAcceptance(page);
    await expect(group(page, A, 'Pass').getByRole('button', { name: 'Pass', exact: true })).toBeDisabled();
  } finally {
    await context.close();
  }
});

test('shows a pending guide and navigates read-only results without saving', async ({ browser, fakeServer, connectedStatePath }) => {
  const spec = await fakeServer.seed({ scenario: 'spec-review' });
  const pr = await fakeServer.seed({ scenario: 'pr-open' });
  const context = await browser.newContext({ storageState: connectedStatePath });
  try {
    const page = await context.newPage();
    const reads: number[] = [];
    let saves = 0;
    page.on('response', response => {
      if (response.url().endsWith(`/runs/${spec.runId}/testing-guide`)) reads.push(response.status());
    });
    page.on('request', request => { if (request.method() === 'PUT' && request.url().endsWith('/testing-guide/results')) saves++; });
    await page.goto(`${fakeServer.baseUrl}/runs/${spec.runId}`);
    await openAcceptance(page);
    await expect(page.getByText('No testing guide yet')).toBeVisible();
    expect(reads).toEqual([404]);
    await page.goto(`${fakeServer.baseUrl}/runs/${pr.runId}`);
    await openAcceptance(page);
    for (const item of [A, B, C, D]) {
      await expect(note(page, item)).toBeDisabled();
      for (const name of ['Pass', 'Fail', 'Not tried']) {
        await expect(group(page, item, 'Not tried').getByRole('button', { name, exact: true })).toBeDisabled();
      }
    }
    await page.getByRole('group', { name: 'Detail pane', exact: true }).getByRole('button', { name: 'Next item' }).click();
    await expect(group(page, B, 'Not tried')).toBeFocused();
    await page.getByRole('button', { name: 'Expand', exact: true }).click();
    const dialog = page.getByTestId('acceptance-overlay');
    await dialog.getByRole('button', { name: 'Previous item' }).click();
    await expect(dialog.getByRole('group', { name: `${A} — result: Not tried` })).toBeFocused();
    expect(saves).toBe(0);
  } finally {
    await context.close();
  }
});

test('uses exact shortcuts outside text entry and shares the viewport overlay', async ({ browser, fakeServer, connectedStatePath }) => {
  const { runId } = await fakeServer.seed({ scenario: 'implementation-review' });
  const context = await browser.newContext({ storageState: connectedStatePath });
  try {
    const page = await context.newPage();
    const url = resultUrl(fakeServer.baseUrl, runId);
    let saves = 0;
    page.on('request', request => { if (request.method() === 'PUT' && request.url() === url) saves++; });
    await page.goto(`${fakeServer.baseUrl}/runs/${runId}`);
    await openAcceptance(page);
    await expect(group(page, A, 'Not tried')).toBeVisible();
    await page.keyboard.press('x');
    await expect(page.getByTestId('acceptance-overlay')).toHaveCount(0);
    await page.keyboard.press('Shift+j');
    await expect(group(page, B, 'Not tried')).toBeFocused();
    const marked = resultSaved(page, url);
    await page.keyboard.press('2');
    await marked;
    await expect(group(page, B, 'Fail')).toBeFocused();
    expect(saves).toBe(1);
    await page.keyboard.press('?');
    const shortcuts = page.getByRole('dialog', { name: 'Keyboard shortcuts' });
    const approve = shortcuts.getByText('Approve', { exact: true }).locator('..');
    await expect(approve).toHaveAttribute('aria-disabled', 'true');
    await page.keyboard.press('Escape');
    const noteSaved = resultSaved(page, url);
    await note(page, B).press('2');
    await expect(note(page, B)).toHaveValue('2');
    expect(saves).toBe(1);
    await noteSaved;

    const expand = page.getByRole('button', { name: 'Expand', exact: true });
    await expand.click();
    const dialog = page.getByTestId('acceptance-overlay');
    await expect(dialog).toBeVisible();
    const box = await dialog.boundingBox();
    expect(box).toEqual({ x: 0, y: 0, ...page.viewportSize() });
    await dialog.getByTestId('implementation-gate-decision').click();
    await expect(dialog.getByTestId('implementation-gate-decision-popover')).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(dialog).toBeVisible();
    await expect(dialog.getByTestId('implementation-gate-decision-popover')).toHaveCount(0);
    const passed = resultSaved(page, url);
    await dialog.getByRole('group', { name: `${B} — result: Fail` }).getByRole('button', { name: 'Pass', exact: true }).click();
    await passed;
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(expand).toBeFocused();
    await expect(group(page, B, 'Pass')).toBeVisible();
    await expect(note(page, B)).toHaveValue('2');
  } finally {
    await context.close();
  }
});
