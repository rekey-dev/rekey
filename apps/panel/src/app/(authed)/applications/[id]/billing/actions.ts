'use server';

/**
 * Server actions for the billing tabs.
 *
 * Each one redirects back to the tab that owns the control it came from, so a
 * save lands where it was made. The redirect is what re-renders the page with
 * the saved values; do not replace it with a revalidation (see the panel
 * AGENTS.md on redirect after revalidatePath).
 */

import { redirect } from 'next/navigation';
import { api, errorQuery, PanelApiError, type BillingProviderName } from '@/lib/api';
import { parsePriceCurrency } from '@/lib/plan-prices';
import { submittedCurrencies } from '@/lib/provider-currencies';

function credentialsPath(applicationId: string, provider: BillingProviderName): string {
  return `/api/v1/tenant/applications/${encodeURIComponent(applicationId)}/billing-credentials/${encodeURIComponent(provider)}`;
}

function configPath(applicationId: string): string {
  return `/api/v1/tenant/applications/${encodeURIComponent(applicationId)}/billing-config`;
}

function tab(applicationId: string, name: '' | 'providers' | 'settings'): string {
  const base = `/applications/${applicationId}/billing`;
  return name === '' ? base : `${base}/${name}`;
}

/**
 * The one generic credentials action. `fieldKeys` is bound from the
 * provider's discovery `credentialFields`, so the collected `data` always
 * matches what that module's PUT route expects. The API re-validates and
 * raises BILLING_CREDENTIALS_INVALID, which reopens the dialog with the error.
 */
export async function saveProviderCredentials(
  applicationId: string,
  provider: BillingProviderName,
  fieldKeys: string[],
  isEdit: boolean,
  formData: FormData,
): Promise<void> {
  const data: Record<string, string> = {};
  for (const key of fieldKeys) {
    const value = String(formData.get(key) ?? '').trim();
    // On an edit a blank input means "keep the stored value", so the key is
    // omitted and the API merges. Clearing a stored field is deliberately not
    // reachable from here: send an explicit empty string over the API for that.
    if (isEdit && value === '') continue;
    data[key] = value;
  }
  const countries = parseCountries(formData.get('countries'));
  const currencies = submittedCurrencies(formData);
  const priority = parsePriority(formData.get('priority'));
  const mode = parseMode(formData.get('mode'));
  let webhook: 'unchanged' | 'reconfigured' | 'failed';
  try {
    ({ webhook } = await api<{ webhook: 'unchanged' | 'reconfigured' | 'failed' }>({
      method: 'PUT',
      path: credentialsPath(applicationId, provider),
      body: { data, countries, currencies, priority, mode },
    }));
  } catch (err) {
    if (err instanceof PanelApiError) {
      redirect(`${tab(applicationId, 'providers')}?${await errorQuery(err, { edit: provider })}`);
    }
    throw err;
  }
  const name = encodeURIComponent(provider);
  const webhookFlag = webhook === 'reconfigured' ? `&webhook=${name}` : webhook === 'failed' ? `&webhookStale=${name}` : '';
  redirect(`${tab(applicationId, 'providers')}?saved=${name}${webhookFlag}`);
}

export async function toggleProviderEnabled(
  applicationId: string,
  provider: BillingProviderName,
  enabled: boolean,
): Promise<void> {
  await api({ method: 'PATCH', path: credentialsPath(applicationId, provider), body: { enabled } });
  redirect(tab(applicationId, 'providers'));
}

export async function removeProvider(applicationId: string, provider: BillingProviderName): Promise<void> {
  await api({ method: 'DELETE', path: credentialsPath(applicationId, provider) });
  redirect(tab(applicationId, 'providers'));
}

export async function registerWebhook(applicationId: string, provider: BillingProviderName): Promise<void> {
  try {
    await api({ method: 'POST', path: `${credentialsPath(applicationId, provider)}/register-webhook` });
  } catch (err) {
    if (err instanceof PanelApiError) {
      redirect(`${tab(applicationId, 'providers')}?${await errorQuery(err)}`);
    }
    throw err;
  }
  redirect(`${tab(applicationId, 'providers')}?webhook=${encodeURIComponent(provider)}`);
}

async function patchConfig(
  applicationId: string,
  body: Record<string, unknown>,
  landing: '' | 'settings',
  saved: string,
): Promise<void> {
  try {
    await api({ method: 'PATCH', path: configPath(applicationId), body });
  } catch (err) {
    if (err instanceof PanelApiError) {
      redirect(`${tab(applicationId, landing)}?${await errorQuery(err)}`);
    }
    throw err;
  }
  redirect(`${tab(applicationId, landing)}?saved=${saved}`);
}

/**
 * Master billing switch. Off gates the whole public billing surface on the
 * API and hides the billing tabs.
 */
export async function setBillingEnabled(applicationId: string, enabled: boolean): Promise<void> {
  await patchConfig(applicationId, { enabled }, '', 'billing');
}

/**
 * Failed-payment recovery. Turning it off only stops new cases; any case
 * already in flight runs to completion.
 */
export async function setDunningEnabled(applicationId: string, dunningEnabled: boolean): Promise<void> {
  await patchConfig(applicationId, { dunningEnabled }, 'settings', 'dunning');
}

export async function setBillingSubject(applicationId: string, billingSubject: 'user' | 'org'): Promise<void> {
  await patchConfig(applicationId, { billingSubject }, 'settings', 'subject');
}

/**
 * Whose word about a buyer's country may select a plan's local price. `any`
 * lets a buyer pick their price, so the settings page confirms it first.
 */
export async function setLocalPrices(applicationId: string, localPrices: 'trusted' | 'any'): Promise<void> {
  await patchConfig(applicationId, { localPrices }, 'settings', 'localPrices');
}

/**
 * The Application's default for a checkout whose server names a currency no
 * provider can charge. A request that names its own choice wins. The API logs
 * the change with the value before and after.
 */
export async function setOnUnavailableCurrency(applicationId: string, onUnavailableCurrency: 'fallback' | 'refuse'): Promise<void> {
  await patchConfig(applicationId, { onUnavailableCurrency }, 'settings', 'unavailableCurrency');
}

/** Whether Stripe works out the tax inside the price at checkouts opened from now on. */
export async function setStripeTax(applicationId: string, stripeTax: 'off' | 'inclusive'): Promise<void> {
  await patchConfig(applicationId, { stripeTax }, 'settings', 'stripeTax');
}

/** Whether a one-time licence can be bought without signing in first. */
export async function setGuestCheckout(applicationId: string, guestCheckout: boolean): Promise<void> {
  await patchConfig(applicationId, { guestCheckout }, 'settings', 'guestCheckout');
}

/**
 * How long a subscription keeps access after its payment fails. Empty is no
 * limit.
 */
export async function setPastDueGrace(applicationId: string, formData: FormData): Promise<void> {
  const text = String(formData.get('pastDueGraceDays') ?? '').trim();
  if (text !== '' && (!/^\d{1,3}$/.test(text) || Number(text) > 365)) {
    redirect(`${tab(applicationId, 'settings')}?error=pastDueGraceDays`);
  }
  await patchConfig(applicationId, { pastDueGraceDays: text === '' ? null : Number(text) }, 'settings', 'pastDueGrace');
}

/**
 * How long an externally billed subscription keeps access after the period end
 * its billing system last sent. Empty clears it: such a subscription then
 * never lapses on its own.
 */
export async function setExternalExpiryGrace(applicationId: string, formData: FormData): Promise<void> {
  const text = String(formData.get('externalExpiryGraceDays') ?? '').trim();
  if (text !== '' && (!/^\d{1,3}$/.test(text) || Number(text) > 365)) {
    redirect(`${tab(applicationId, 'settings')}?error=externalExpiryGraceDays`);
  }
  await patchConfig(
    applicationId,
    { externalExpiryGraceDays: text === '' ? null : Number(text) },
    'settings',
    'externalExpiryGrace',
  );
}

/**
 * The currency this Application's figures lead with. Nothing is converted and
 * no price changes. The API holds the code to the currencies a plan can be
 * priced in and logs the change with the value before and after.
 */
export async function setReportingCurrency(applicationId: string, formData: FormData): Promise<void> {
  const reportingCurrency = parsePriceCurrency(String(formData.get('reportingCurrency') ?? ''));
  if (reportingCurrency === null) redirect(`${tab(applicationId, 'settings')}?error=reportingCurrency`);
  try {
    await api({
      method: 'PUT',
      path: `/api/v1/tenant/applications/${encodeURIComponent(applicationId)}/billing/reporting-currency`,
      body: { reportingCurrency },
    });
  } catch (err) {
    if (err instanceof PanelApiError) {
      redirect(`${tab(applicationId, 'settings')}?${await errorQuery(err)}`);
    }
    throw err;
  }
  redirect(`${tab(applicationId, 'settings')}?saved=reportingCurrency`);
}

function parseCountries(raw: FormDataEntryValue | null): string[] {
  if (typeof raw !== 'string') return [];
  return raw
    .split(/[,\s]+/)
    .map((c) => c.trim().toUpperCase())
    .filter((c) => c.length === 2);
}

function parsePriority(raw: FormDataEntryValue | null): number {
  if (typeof raw !== 'string' || raw === '') return 100;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0 || n > 1000) return 100;
  return Math.round(n);
}

function parseMode(raw: FormDataEntryValue | null): 'test' | 'live' {
  return raw === 'live' ? 'live' : 'test';
}
