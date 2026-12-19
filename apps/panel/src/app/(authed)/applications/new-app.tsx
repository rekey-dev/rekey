import * as React from 'react';
import { redirect } from 'next/navigation';
import { api, errorQuery, PanelApiError, type ApplicationRow } from '@/lib/api';
import { Modal } from '@/components/Modal';
import { ApiErrorText } from '@/components/api-error';
import { SlugAvailabilityField } from '@/components/SlugAvailabilityField';
import { ActionForm } from '@/components/ActionForm';
import { SubmitButton } from '@/components/SubmitButton';
import { Banner } from '@/components/Banner';
import { MoreOptions } from '@/components/MoreOptions';
import { PRODUCT_TEMPLATES, productTemplate } from '@/lib/product-templates';
import { Icon } from '@/components/Icon';

const INPUT =
  'w-full rounded-md border border-[var(--color-border)] bg-[var(--color-surface)] px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-[color-mix(in_srgb,var(--color-primary)_30%,transparent)] focus:border-[var(--color-primary)]';

/**
 * `environment` is chosen at create and afterwards moves in ONE direction only,
 * once, via `POST /:id/promote` (#475), no config route accepts the field.
 * Anything we don't recognise falls back to the API's own default rather than
 * being forwarded, so a tampered form can't 400 the create.
 */
function parseEnvironment(raw: FormDataEntryValue | null): ApplicationRow['environment'] {
  return raw === 'PRODUCTION' || raw === 'STAGING' ? raw : 'DEVELOPMENT';
}

// No revalidatePath before the redirect, see `(authed)/layout.tsx` for why.
// Worth noting this one revalidated the *destination* (`/applications/<newId>`)
// rather than the list it was submitted from, so it was invalidating a route
// that was about to be rendered fresh anyway.
async function createApp(formData: FormData): Promise<void> {
  'use server';
  const name = String(formData.get('name') ?? '').trim();
  const slug = String(formData.get('slug') ?? '').trim();
  const environment = parseEnvironment(formData.get('environment'));
  const template = productTemplate(String(formData.get('template') ?? ''));
  if (!name || !slug) redirect('/applications?error=missing&newApp=1');
  try {
    const app = await api<ApplicationRow>({
      method: 'POST',
      path: '/api/v1/tenant/applications/',
      body: { name, slug, environment, productTemplate: template.key, enableBilling: template.enableBilling },
    });
    redirect(`/applications/${app.id}?saved=created&e=app_created`);
  } catch (err) {
    if (err instanceof PanelApiError) {
      redirect(`/applications?${await errorQuery(err, { newApp: '1' })}`);
    }
    throw err;
  }
}

const ERR: Record<string, string> = {
  missing: 'Give the product a name and a short name.',
  APPLICATION_SLUG_INVALID: 'The short name takes lowercase letters, digits and hyphens, up to 40 characters.',
  APPLICATION_SLUG_TAKEN: 'That short name is taken. Each one is used only once across Rekey, so pick another.',
  TENANT_ROLE_INSUFFICIENT: 'Only owners and admins can create products.',
};

export function NewAppModal({
  error,
  errorDetail,
  errorFix,
  triggerLabel = '+ New product',
  triggerSize = 'sm',
  modalKey,
}: {
  error?: string;
  /** The API's own message + fix, shown when `ERR` has no entry for `error`. */
  errorDetail?: string;
  errorFix?: string;
  triggerLabel?: string;
  triggerSize?: 'sm' | 'md';
  modalKey: string;
}): React.JSX.Element {
  const triggerCls =
    triggerSize === 'md'
      ? 'inline-block rounded-md bg-[var(--color-primary)] px-4 py-2 text-sm font-medium text-[var(--color-primary-fg)] hover:bg-[var(--color-primary-hover)] cursor-pointer'
      : 'inline-block rounded-md bg-[var(--color-primary)] px-3 py-1.5 text-sm font-medium text-[var(--color-primary-fg)] hover:bg-[var(--color-primary-hover)] cursor-pointer whitespace-nowrap';
  return (
    <Modal
      modalKey={modalKey}
      title="Create product"
      trigger={triggerLabel}
      triggerClassName={triggerCls}
    >
      <ActionForm action={createApp} className="space-y-4">
        {error && (
          <Banner tone="error">
            {/* The local map first, a page often has better words than the
                API. Then the API's own message, which for a quota refusal
                names the limit and the current count. "Something went wrong"
                only when there is genuinely nothing to say. */}
            <ApiErrorText code={error} detail={errorDetail} fix={errorFix} map={ERR} />
          </Banner>
        )}
        <fieldset>
          <legend className="mb-1.5 text-xs font-medium">Start from</legend>
          <div className="grid gap-2 sm:grid-cols-2">
            {PRODUCT_TEMPLATES.map((t) => (
              <label
                key={t.key}
                className="group flex cursor-pointer items-center gap-2.5 rounded-lg border border-[var(--color-border)] px-2.5 py-2 transition-colors hover:bg-[var(--color-surface-muted)] has-[:checked]:border-[var(--color-primary)] has-[:checked]:bg-[color-mix(in_srgb,var(--color-primary-soft)_40%,transparent)] has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-[color-mix(in_srgb,var(--color-primary)_40%,transparent)]"
              >
                <input type="radio" name="template" value={t.key} defaultChecked={t.key === 'desktop'} className="sr-only" />
                <span className="grid h-8 w-8 shrink-0 place-items-center rounded-md bg-[var(--color-surface-muted)] text-[var(--color-muted-fg)] group-has-[:checked]:bg-[var(--color-primary-soft)] group-has-[:checked]:text-[var(--color-primary-soft-fg)]">
                  <Icon name={t.icon} />
                </span>
                <span className="min-w-0">
                  <span className="block text-sm font-medium leading-tight">{t.title}</span>
                  <span className="block truncate text-xs text-[var(--color-muted-fg)]">{t.summary}</span>
                </span>
              </label>
            ))}
          </div>
          <span className="mt-1.5 block text-xs text-[var(--color-muted-fg)]">
            Sets your setup checklist. Payments can be turned on or off later.
          </span>
        </fieldset>
        <label className="block space-y-1">
          <span className="text-xs font-medium">Product name</span>
          <input
            type="text"
            name="name"
            required
            autoFocus
            placeholder="Acme Notes"
            className={INPUT}
          />
        </label>
        <label className="block space-y-1">
          <span className="text-xs font-medium">
            Short name <span className="font-normal text-[var(--color-muted-fg)]">(cannot be changed later)</span>
          </span>
          <SlugAvailabilityField collapsed placeholder="acme-notes" inputClassName={`${INPUT} font-mono`} />
        </label>
        <MoreOptions form="product-create" summary="Environment: development">
          <label className="block space-y-1">
            <span className="text-xs font-medium">Environment</span>
            <select name="environment" defaultValue="DEVELOPMENT" className={INPUT}>
              <option value="DEVELOPMENT">Development</option>
              <option value="STAGING">Staging</option>
              <option value="PRODUCTION">Production</option>
            </select>
            <span className="block text-xs text-[var(--color-muted-fg)]">
              Sets the API key prefix. An owner can promote to production later, and that is one-way.
            </span>
          </label>
        </MoreOptions>
        {/* Pinned to the foot of the dialog's scroll area, so it stays in view with every disclosure open. */}
        <div className="sticky -bottom-6 -mx-6 !-mb-6 flex justify-end border-t border-[var(--color-border)] bg-[var(--color-surface)] px-6 py-3">
          <SubmitButton pendingLabel="Creating product…">Create product</SubmitButton>
        </div>
      </ActionForm>
    </Modal>
  );
}
