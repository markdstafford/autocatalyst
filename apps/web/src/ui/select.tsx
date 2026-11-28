import { Select as BaseSelect } from '@base-ui/react/select';
import { Check, ChevronDown } from 'lucide-react';
import type { ReactNode } from 'react';

import { Field } from './field.js';

export interface SelectOption<Value extends string = string> {
  readonly value: Value;
  readonly label: string;
  /** Presentational lead-in; the option's accessible name stays the text label. */
  readonly decoration?: ReactNode;
}

interface SelectProps<Value extends string> {
  readonly label: string;
  readonly options: readonly SelectOption<Value>[];
  readonly value: Value;
  onValueChange(value: Value): void;
  readonly required?: boolean;
  readonly disabled?: boolean;
  readonly error?: string | undefined;
  readonly placeholder?: string;
  readonly describedBy?: string | undefined;
  readonly layout?: 'row';
  readonly hint?: string;
  readonly note?: string | undefined;
  /** Override the trigger text without changing the option label. */
  readonly selectedLabel?: string | undefined;
  readonly triggerRef?: React.Ref<HTMLButtonElement>;
}

/** Labelled, token-styled single selection. Base UI owns focus and keyboard behavior. */
export function Select<Value extends string>({
  label, options, value, onValueChange, required = false, disabled = false, error, placeholder, describedBy,
  layout, hint, note, selectedLabel, triggerRef
}: SelectProps<Value>): ReactNode {
  const row = layout === 'row';
  const selectedDecoration = options.find((option) => option.value === value)?.decoration;
  return (
    <Field label={label}
      {...(error !== undefined ? { error } : {})}
      {...(layout !== undefined ? { layout } : {})}
      {...(hint !== undefined ? { hint } : {})}
      {...(note !== undefined ? { note } : {})}>
      <BaseSelect.Root
        items={[...options]}
        value={value || null}
        required={required}
        disabled={disabled}
        onValueChange={(next) => { if (next !== null) onValueChange(next); }}
      >
        <BaseSelect.Trigger ref={triggerRef} {...(describedBy !== undefined ? { 'aria-describedby': describedBy } : {})} className={`flex w-full items-center justify-between gap-2 rounded-sm border border-border bg-background px-2 text-sm text-text data-[invalid]:border-red focus:outline-none focus:ring-2 focus:ring-focus disabled:opacity-60 ${row ? 'min-h-control-base text-left' : 'h-control-base'}`}>
          <span className="flex min-w-0 items-center gap-2">
            {selectedDecoration !== undefined ? <span className="flex shrink-0" aria-hidden="true">{selectedDecoration}</span> : null}
            <BaseSelect.Value className={row ? 'wrap-anywhere' : 'truncate'} placeholder={placeholder}>{selectedLabel}</BaseSelect.Value>
          </span>
          <BaseSelect.Icon className="shrink-0"><ChevronDown aria-hidden size={14} /></BaseSelect.Icon>
        </BaseSelect.Trigger>
        <BaseSelect.Portal>
          <BaseSelect.Positioner alignItemWithTrigger={false} sideOffset={4} className="z-50">
            <BaseSelect.Popup className="max-h-[var(--available-height)] min-w-[var(--anchor-width)] overflow-auto rounded-sm border border-border bg-surface p-1 text-sm text-text shadow-popover">
              {options.map((option) => (
                <BaseSelect.Item
                  key={option.value}
                  value={option.value}
                  className={`flex h-control-base cursor-default items-center justify-between gap-2 rounded-sm px-2 data-[highlighted]:bg-hover ${row
                    ? 'data-[highlighted]:outline-2 data-[highlighted]:-outline-offset-2 data-[highlighted]:outline-focus'
                    : ''}`}
                >
                  <span className="flex items-center gap-2">
                    {option.decoration !== undefined ? <span className="flex shrink-0" aria-hidden="true">{option.decoration}</span> : null}
                    <BaseSelect.ItemText>{option.label}</BaseSelect.ItemText>
                  </span>
                  <BaseSelect.ItemIndicator><Check aria-hidden size={14} /></BaseSelect.ItemIndicator>
                </BaseSelect.Item>
              ))}
            </BaseSelect.Popup>
          </BaseSelect.Positioner>
        </BaseSelect.Portal>
      </BaseSelect.Root>
    </Field>
  );
}
