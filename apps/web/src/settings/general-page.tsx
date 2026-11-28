import { useRef, useState, type ReactNode } from 'react';

import { normalizeFontFamily } from '../theme/fonts.js';
import { useTheme } from '../theme/theme-provider.js';
import { Button } from '../ui/button.js';
import { Field } from '../ui/field.js';
import { Input } from '../ui/input.js';
import { SettingsPage } from './settings-page.js';

const FONT_ERROR = 'Use 1–64 letters, digits, spaces or hyphens, or leave the field empty';

interface FontRowProps {
  readonly label: string;
  readonly hint: string;
  readonly placeholder: string;
  readonly applied: string;
  readonly unsaved: boolean;
  onCommit(name: string): void;
}

interface FontDraft {
  readonly text: string;
  readonly invalid?: boolean;
}

function FontRow({ label, hint, placeholder, applied, unsaved, onCommit }: FontRowProps): ReactNode {
  const [draft, setDraft] = useState<FontDraft>();
  const settled = useRef<FontDraft>(undefined);
  const input = useRef<HTMLInputElement>(null);
  const reset = useRef<HTMLElement>(null);

  const commit = (explicit: boolean): void => {
    if (draft === undefined) {
      // A deliberate Enter can retry an in-memory value. A subsequent blur cannot.
      if (explicit && unsaved) onCommit(applied);
      return;
    }
    if (draft.invalid || draft === settled.current) return;
    settled.current = draft;
    const name = normalizeFontFamily(draft.text);
    if (name === undefined) {
      setDraft({ text: draft.text, invalid: true });
      return;
    }
    setDraft(undefined);
    if (name !== applied || unsaved) onCommit(name);
  };

  return (
    <Field label={label} hint={hint} layout="row" {...(draft?.invalid ? { error: FONT_ERROR } : {})}>
      <div className="flex flex-wrap items-start gap-2">
        <div className="min-w-0 flex-[1_1_4rem]">
          <Input
            ref={input}
            placeholder={placeholder}
            value={draft?.text ?? applied}
            onChange={(event) => setDraft({ text: event.currentTarget.value })}
            onBlur={(event) => { if (reset.current === null || event.relatedTarget !== reset.current) commit(false); }}
            onKeyDown={(event) => {
              if (event.key === 'Enter' && !event.nativeEvent.isComposing && !event.repeat) {
                event.preventDefault();
                commit(true);
              }
            }}
          />
        </div>
        {applied !== '' ? (
          <Button ref={reset} variant="secondary" aria-label={`Reset ${label}`}
            onPointerDown={(event) => {
              // Pointer activation shouldn't blur the input before Reset, even
              // on browsers that don't focus buttons when clicked.
              if (document.activeElement === input.current) event.preventDefault();
            }}
            onClick={() => {
              if (document.activeElement === reset.current) input.current?.focus();
              setDraft(undefined);
              onCommit('');
            }}>
            Reset
          </Button>
        ) : null}
      </div>
    </Field>
  );
}

export function GeneralPage(): ReactNode {
  const { preferences, unsavedFields, setBodyFont, setMonoFont } = useTheme();
  return (
    <SettingsPage title="General" description="Choose the fonts used in the interface and in code"
      focusTitle persistenceWarning={unsavedFields.size > 0}>
      <FontRow label="Interface font" hint="Used for interface text." placeholder="Inter"
        applied={preferences.bodyFont} unsaved={unsavedFields.has('bodyFont')} onCommit={setBodyFont} />
      <FontRow label="Code font" hint="Used for code and other monospaced text." placeholder="Fira Code"
        applied={preferences.monoFont} unsaved={unsavedFields.has('monoFont')} onCommit={setMonoFont} />
    </SettingsPage>
  );
}
