import { useId, type ReactNode } from 'react';

import { Button } from '../ui/button.js';
import { Chip } from '../ui/chip.js';

export function AppearancePreview(): ReactNode {
  const title = useId();
  const description = useId();
  return (
    <section aria-labelledby={title} className="mt-4 rounded-sm border border-border bg-surface p-3">
      <h3 id={title} className="mb-2 text-sm font-medium text-text">Preview</h3>
      <span id={description} hidden>Preview only; activating this control does nothing.</span>
      <div className="flex flex-wrap items-center gap-3">
        <a href="#" aria-describedby={description}
          onClick={(event) => event.preventDefault()} onAuxClick={(event) => event.preventDefault()}
          className="rounded-xs text-sm text-primary-text underline decoration-primary-text focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-focus">
          Primary link
        </a>
        <Button type="button" aria-describedby={description} className="h-auto! min-h-control-base whitespace-normal! wrap-anywhere hover:bg-primary! focus-visible:ring-offset-surface">
          Primary button
        </Button>
        <Chip tone="secondary" className="max-w-full whitespace-normal! wrap-anywhere">Secondary accent</Chip>
        <Chip tone="good">Good</Chip>
        <Chip tone="ok">OK</Chip>
        <Chip tone="bad">Bad</Chip>
      </div>
    </section>
  );
}
