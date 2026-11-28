/** Accept one installed family name, not a CSS font list or generic keyword. */
export function normalizeFontFamily(input: unknown): string | undefined {
  if (typeof input !== 'string') return undefined;
  const name = input.trim();
  return /^[\p{L}\p{Nd} -]{0,64}$/u.test(name) ? name : undefined;
}

const DEFAULT_STACKS = {
  bodyFont: '"Inter Variable", ui-sans-serif, system-ui, sans-serif',
  monoFont: '"Fira Code", ui-monospace, monospace'
} as const;

export function fontStack(slot: keyof typeof DEFAULT_STACKS, input: unknown): string {
  const name = normalizeFontFamily(input);
  return name ? `"${name}", ${DEFAULT_STACKS[slot]}` : DEFAULT_STACKS[slot];
}
