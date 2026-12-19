'use client';

import * as React from 'react';
import { ActionForm } from '@/components/ActionForm';
import { Field, fieldInputCls } from '@/components/Field';
import { SubmitButton } from '@/components/SubmitButton';
import { MoreOptions } from '@/components/MoreOptions';
import {
  COLLECTION_KEY_PATTERN,
  DOCUMENT_MAX_KB,
  MAX_INDEXED_FIELDS,
  OWNER_CHOICES,
  STARTER_SCHEMA,
  accessChoicesFor,
  accessForOwner,
  ownerLabel,
  type AccessPreset,
  type OwnerScope,
} from '@/lib/app-data';

export interface CollectionFormValues {
  key: string;
  ownerScope: OwnerScope;
  accessPreset: AccessPreset;
  description: string;
  jsonSchema: string;
  indexedFields: string;
}

/**
 * Create or edit a collection. Every field is held in state so a refused save
 * keeps what was typed: React resets a form's uncontrolled fields after its
 * action runs. The name and owner are fixed once the collection exists.
 */
export function CollectionForm({
  action,
  initial,
  editing,
  openMoreOptions,
  children,
}: {
  action: (formData: FormData) => void | Promise<void>;
  initial: CollectionFormValues;
  editing: boolean;
  openMoreOptions: boolean;
  /** The error banner for the last refused save. */
  children?: React.ReactNode;
}): React.JSX.Element {
  const [values, setValues] = React.useState(initial);
  const set = <K extends keyof CollectionFormValues>(name: K, value: CollectionFormValues[K]): void =>
    setValues((v) => ({ ...v, [name]: value }));

  const keyRef = React.useRef<HTMLInputElement>(null);
  const schemaRef = React.useRef<HTMLTextAreaElement>(null);
  const refused = Boolean(children);
  React.useEffect(() => {
    if (refused) (openMoreOptions ? schemaRef : keyRef).current?.focus();
  }, [refused, openMoreOptions]);

  function pickOwner(owner: OwnerScope): void {
    setValues((v) => ({ ...v, ownerScope: owner, accessPreset: accessForOwner(owner, v.accessPreset) }));
  }

  return (
    <ActionForm action={action} className="space-y-5">
      {children}
      {!editing && (
        <Field
          label="Name"
          required
          hint="Lowercase letters, digits and underscores, starting with a letter. Your app uses it in every request, and it cannot change later."
        >
          <input
            ref={keyRef}
            type="text"
            name="key"
            required
            pattern={COLLECTION_KEY_PATTERN}
            maxLength={64}
            placeholder="notes"
            autoComplete="off"
            spellCheck={false}
            value={values.key}
            onChange={(e) => set('key', e.currentTarget.value)}
            className={`${fieldInputCls} font-mono`}
          />
        </Field>
      )}

      <fieldset className="space-y-2">
        <legend className="text-xs font-medium text-[var(--color-fg)]">Who owns each document</legend>
        {editing ? (
          <p className="text-sm">
            {ownerLabel(values.ownerScope)}
            <span className="block text-xs text-[var(--color-muted-fg)]">Fixed when the collection was created.</span>
          </p>
        ) : (
          OWNER_CHOICES.map((c) => (
            <Choice
              key={c.value}
              name="ownerScope"
              value={c.value}
              checked={values.ownerScope === c.value}
              onChange={() => pickOwner(c.value)}
              label={c.label}
              hint={c.hint}
            />
          ))
        )}
      </fieldset>

      <fieldset className="space-y-2">
        <legend className="text-xs font-medium text-[var(--color-fg)]">Who can read and change documents</legend>
        {accessChoicesFor(values.ownerScope).map((c) => (
          <Choice
            key={c.value}
            name="accessPreset"
            value={c.value}
            checked={values.accessPreset === c.value}
            onChange={() => set('accessPreset', c.value)}
            label={c.label}
          />
        ))}
        <p className="text-xs text-[var(--color-muted-fg)]">
          Your server, using a secret key, can always read and change every document.
        </p>
      </fieldset>

      <MoreOptions
        form={editing ? 'collection-edit' : 'collection-create'}
        summary="Document shape, filters, note"
        mustOpen={
          openMoreOptions ||
          initial.jsonSchema.trim() !== STARTER_SCHEMA.trim() ||
          initial.indexedFields !== '' ||
          initial.description !== ''
        }
      >
        <Field
          label="Document shape (JSON Schema)"
          hint={`Every document is checked against this before it is saved. Each document can be up to ${DOCUMENT_MAX_KB} KB. The starter shape works as it is; change it to fit your app.`}
        >
          <textarea
            ref={schemaRef}
            name="jsonSchema"
            rows={14}
            spellCheck={false}
            value={values.jsonSchema}
            onChange={(e) => set('jsonSchema', e.currentTarget.value)}
            className={`${fieldInputCls} font-mono text-xs`}
          />
        </Field>
        <Field
          label="Fields you can filter by"
          hint={`Up to ${MAX_INDEXED_FIELDS} top-level fields from the shape above, separated by commas. Your app can then list only the documents where one of them equals a value.`}
        >
          <input
            type="text"
            name="indexedFields"
            placeholder="done"
            autoComplete="off"
            spellCheck={false}
            value={values.indexedFields}
            onChange={(e) => set('indexedFields', e.currentTarget.value)}
            className={`${fieldInputCls} font-mono`}
          />
        </Field>
        <Field label="Note for your team" hint="Optional. Shown only here.">
          <input
            type="text"
            name="description"
            maxLength={500}
            value={values.description}
            onChange={(e) => set('description', e.currentTarget.value)}
            className={fieldInputCls}
          />
        </Field>
      </MoreOptions>

      <SubmitButton pendingLabel={editing ? 'Saving…' : 'Creating…'}>{editing ? 'Save changes' : 'Create collection'}</SubmitButton>
    </ActionForm>
  );
}

function Choice({
  name,
  value,
  checked,
  onChange,
  label,
  hint,
}: {
  name: string;
  value: string;
  checked: boolean;
  onChange: () => void;
  label: string;
  hint?: string;
}): React.JSX.Element {
  return (
    <label className="flex cursor-pointer items-start gap-2 rounded-md border border-[var(--color-border)] px-3 py-2 text-sm has-[:checked]:border-[var(--color-primary)]">
      <input type="radio" name={name} value={value} checked={checked} onChange={onChange} className="mt-0.5" />
      <span>
        {label}
        {hint && <span className="block text-xs text-[var(--color-muted-fg)]">{hint}</span>}
      </span>
    </label>
  );
}
