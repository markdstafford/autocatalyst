import { act, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, expect, it, vi } from 'vitest';

import { PREFERENCES_STORAGE_KEY } from '../theme/preferences.js';
import { ThemeProvider } from '../theme/theme-provider.js';
import { AppearancePage } from './appearance-page.js';
import { GeneralPage } from './general-page.js';

const storage = window.localStorage;
const root = document.documentElement;
const warning = 'Some changes are applied here but won’t be kept after a reload.';
const stored = (): Record<string, unknown> => JSON.parse(storage.getItem(PREFERENCES_STORAGE_KEY) ?? '{}');

function fromAnotherTab(patch: Record<string, unknown>): void {
  storage.setItem(PREFERENCES_STORAGE_KEY, JSON.stringify({ ...stored(), ...patch }));
  act(() => {
    window.dispatchEvent(new StorageEvent('storage', { key: PREFERENCES_STORAGE_KEY, storageArea: storage }));
  });
}

function writeSpy() {
  return vi.spyOn(Object.getPrototypeOf(storage), 'setItem');
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it('applies only settled drafts, keeps invalid values editable, and resets one row without committing its draft', async () => {
  const user = userEvent.setup();
  render(<ThemeProvider><GeneralPage /></ThemeProvider>);
  const iface = screen.getByRole<HTMLInputElement>('textbox', { name: 'Interface font' });
  const mono = screen.getByRole<HTMLInputElement>('textbox', { name: 'Code font' });
  const writes = writeSpy();
  expect(iface.placeholder).toBe('Inter');
  expect(mono.placeholder).toBe('Fira Code');
  expect(screen.queryByRole('button', { name: 'Reset Interface font' })).toBeNull();

  await user.type(iface, '  Georgia  ');
  expect(writes).not.toHaveBeenCalled();
  await user.keyboard('{Enter}{Tab}');
  expect(iface.value).toBe('Georgia');
  expect(writes).toHaveBeenCalledTimes(1);
  expect(root.style.getPropertyValue('--font-sans')).toMatch(/^"Georgia",/);

  await user.type(mono, 'Courier New');
  await user.tab();
  expect(stored()).toMatchObject({ bodyFont: 'Georgia', monoFont: 'Courier New' });
  expect(root.style.getPropertyValue('--font-mono')).toMatch(/^"Courier New",/);
  expect(writes).toHaveBeenCalledTimes(2);

  await user.clear(iface);
  await user.type(iface, 'a;b{Enter}');
  const message = screen.getByText(/Use 1–64 letters/);
  expect(iface.getAttribute('aria-invalid')).toBe('true');
  expect(iface.getAttribute('aria-describedby')?.split(' ')).toContain(message.id);
  expect(root.style.getPropertyValue('--font-sans')).toMatch(/^"Georgia",/);
  expect(iface.value).toBe('a;b');
  expect(writes).toHaveBeenCalledTimes(2);

  await user.clear(iface);
  await user.type(iface, 'Times New Roman');
  await user.tab();
  const reset = screen.getByRole('button', { name: 'Reset Interface font' });
  expect(document.activeElement).toBe(reset);
  expect(writes).toHaveBeenCalledTimes(2);
  await user.keyboard('{Enter}');
  expect(document.activeElement).toBe(iface);
  expect(screen.queryByText(/Use 1–64 letters/)).toBeNull();
  expect(iface.value).toBe('');
  expect(stored()).toEqual({ bodyFont: '', monoFont: 'Courier New' });
  expect(writes).toHaveBeenCalledTimes(3);

  await user.clear(mono);
  await user.type(mono, 'Menlo');
  await user.click(screen.getByRole('button', { name: 'Reset Code font' }));
  expect(stored()).toEqual({ bodyFont: '', monoFont: '' });
  expect(writes).toHaveBeenCalledTimes(4);
});

it('keeps drafts and validation errors through remote writes, but adopts incoming values when clean', () => {
  const view = render(<ThemeProvider><GeneralPage /></ThemeProvider>);
  const iface = screen.getByRole<HTMLInputElement>('textbox', { name: 'Interface font' });
  const mono = screen.getByRole<HTMLInputElement>('textbox', { name: 'Code font' });
  fireEvent.change(iface, { target: { value: 'a;b' } });
  fireEvent.keyDown(iface, { key: 'Enter' });
  fireEvent.change(mono, { target: { value: 'Courier New' } });
  fromAnotherTab({ bodyFont: 'Georgia', monoFont: 'Menlo' });
  expect(iface.value).toBe('a;b');
  expect(iface.getAttribute('aria-invalid')).toBe('true');
  expect(mono.value).toBe('Courier New');
  expect(root.style.getPropertyValue('--font-mono')).toMatch(/^"Menlo",/);
  view.rerender(<ThemeProvider><AppearancePage /></ThemeProvider>);
  view.rerender(<ThemeProvider><GeneralPage /></ThemeProvider>);
  expect(screen.getByRole<HTMLInputElement>('textbox', { name: 'Interface font' }).value).toBe('Georgia');
  expect(screen.getByRole<HTMLInputElement>('textbox', { name: 'Code font' }).value).toBe('Menlo');
});

it('shows one polite warning under either page header, writes only the edited field, and retries deliberately', () => {
  const view = render(<ThemeProvider><GeneralPage /></ThemeProvider>);
  const iface = screen.getByRole<HTMLInputElement>('textbox', { name: 'Interface font' });
  const write = writeSpy().mockImplementationOnce(() => { throw new Error('quota'); });
  fireEvent.change(iface, { target: { value: 'Georgia' } });
  fireEvent.keyDown(iface, { key: 'Enter' });
  fireEvent.blur(iface);
  expect(write).toHaveBeenCalledTimes(1);
  expect(iface.value).toBe('Georgia');
  expect(root.style.getPropertyValue('--font-sans')).toMatch(/^"Georgia",/);
  expect(screen.getByRole('status').textContent).toBe(warning);
  expect(screen.getByRole('status').previousElementSibling?.textContent).toContain('Choose the fonts');

  const mono = screen.getByRole<HTMLInputElement>('textbox', { name: 'Code font' });
  fireEvent.change(mono, { target: { value: 'Courier New' } });
  fireEvent.blur(mono);
  expect(stored()).toEqual({ monoFont: 'Courier New' });
  expect(screen.getByRole('status').textContent).toBe(warning);

  view.rerender(<ThemeProvider><AppearancePage /></ThemeProvider>);
  expect(screen.getByRole('status').textContent).toBe(warning);
  fromAnotherTab({ primaryAccent: 'mauve' });
  expect(root.dataset['primaryAccent']).toBe('mauve');
  expect(screen.getByRole('status').textContent).toBe(warning);
  view.rerender(<ThemeProvider><GeneralPage /></ThemeProvider>);
  const returnedInput = screen.getByRole<HTMLInputElement>('textbox', { name: 'Interface font' });
  expect(returnedInput.value).toBe('Georgia');
  fireEvent.keyDown(returnedInput, { key: 'Enter' });
  expect(stored()).toMatchObject({ bodyFont: 'Georgia', monoFont: 'Courier New', primaryAccent: 'mauve' });
  expect(screen.getByRole('status').textContent).toBe('');

  write.mockImplementationOnce(() => { throw new Error('quota'); });
  fireEvent.change(returnedInput, { target: { value: 'Other' } });
  fireEvent.blur(returnedInput);
  expect(screen.getByRole('status').textContent).toBe(warning);
  fromAnotherTab({ bodyFont: 'Times New Roman' });
  expect(returnedInput.value).toBe('Times New Roman');
  expect(screen.getByRole('status').textContent).toBe('');

  write.mockImplementationOnce(() => { throw new Error('quota'); });
  fireEvent.change(returnedInput, { target: { value: 'Other' } });
  fireEvent.blur(returnedInput);
  expect(screen.getByRole('status').textContent).toBe(warning);
  fromAnotherTab({ bodyFont: 'Other' });
  expect(returnedInput.value).toBe('Other');
  expect(screen.getByRole('status').textContent).toBe('');
});

it('keeps both inactive theme slots editable and shows the live system brightness', async () => {
  const media = Object.assign(new EventTarget(), { matches: false });
  vi.stubGlobal('matchMedia', () => media);
  const user = userEvent.setup();
  render(<ThemeProvider><AppearancePage /></ThemeProvider>);
  const selectors = ['Theme mode', 'Light theme', 'Dark theme', 'Primary accent', 'Secondary accent'];
  expect(screen.getAllByRole('combobox')).toEqual(selectors.map((name) => screen.getByRole('combobox', { name })));
  const mode = screen.getByRole('combobox', { name: 'Theme mode' });
  expect(mode.textContent).toBe('System (light)');

  const choose = async (control: string, option: string, catalog?: string[]): Promise<void> => {
    screen.getByRole('combobox', { name: control }).focus();
    await user.keyboard('{Enter}');
    if (catalog) expect((await screen.findAllByRole('option')).map(({ textContent }) => textContent)).toEqual(catalog);
    await user.click(await screen.findByRole('option', { name: option }));
  };
  await choose('Dark theme', 'Dracula', ['Catppuccin Frappe', 'Catppuccin Macchiato', 'Catppuccin Mocha', 'GitHub Dark', 'Dracula']);
  expect(root.dataset['theme']).toBe('catppuccin-latte');
  expect(stored()['darkTheme']).toBe('dracula');
  const write = writeSpy();
  act(() => { media.matches = true; media.dispatchEvent(new Event('change')); });
  expect(mode.textContent).toBe('System (dark)');
  expect(root.dataset['theme']).toBe('dracula');
  expect(write).not.toHaveBeenCalled();
  await choose('Light theme', 'Solarized Light', ['Catppuccin Latte', 'GitHub Light', 'Solarized Light']);
  expect(root.dataset['theme']).toBe('dracula');
  expect(stored()['lightTheme']).toBe('solarized-light');

  await choose('Theme mode', 'Light', ['Light', 'Dark', 'System']);
  expect(root.dataset['theme']).toBe('solarized-light');
  await choose('Theme mode', 'System');
  expect(root.dataset['theme']).toBe('dracula');

  write.mockImplementationOnce(() => { throw new Error('quota'); });
  const accents = ['Rosewater', 'Flamingo', 'Pink', 'Mauve', 'Red', 'Maroon', 'Peach', 'Yellow', 'Green', 'Teal', 'Sky', 'Sapphire', 'Blue', 'Lavender'];
  screen.getByRole('combobox', { name: 'Primary accent' }).focus();
  await user.keyboard(' ');
  expect((await screen.findAllByRole('option')).map(({ textContent }) => textContent)).toEqual(accents);
  const teal = screen.getByRole('option', { name: 'Teal' });
  expect(teal.querySelector('[aria-hidden=true] span')?.getAttribute('style')).toContain('var(--accent-teal)');
  await user.click(teal);
  expect(root.dataset['primaryAccent']).toBe('teal');
  expect(screen.getByRole('status').textContent).toBe(warning);
  const note = screen.getByText('The two highlights look the same');
  expect(screen.getByRole('combobox', { name: 'Secondary accent' }).getAttribute('aria-describedby')).toContain(note.id);
  await choose('Primary accent', 'Teal');
  expect(screen.getByRole('status').textContent).toBe('');

  write.mockClear();
  const url = window.location.href;
  const link = screen.getByRole('link', { name: 'Primary link' });
  const button = screen.getByRole('button', { name: 'Primary button' });
  expect(link.getAttribute('aria-describedby')).toBe(button.getAttribute('aria-describedby'));
  await user.click(link);
  await user.keyboard('{Enter}');
  await user.click(button);
  await user.keyboard(' {Enter}');
  expect(window.location.href).toBe(url);
  expect(write).not.toHaveBeenCalled();
});
