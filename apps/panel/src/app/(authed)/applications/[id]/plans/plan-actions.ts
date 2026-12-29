'use server';

/**
 * Server actions that create and edit a plan.
 *
 * Each one redirects back to the plans page. The redirect is what re-renders
 * the page with the saved values; do not replace it with a revalidation (see
 * the panel AGENTS.md on redirect after revalidatePath).
 */

import { redirect } from 'next/navigation';
import { api, errorQuery, PanelApiError } from '@/lib/api';
import { readTypedPlanAmount } from '@/lib/money-input';

/**
 * Create a plan. Every amount is typed the way it is written in the plan's
 * currency (19.99) and sent as the whole number of minor units the API stores.
 */
export async function createPlan(applicationId: string, formData: FormData): Promise<void> {
  const slug = String(formData.get('slug') ?? '').trim();
  const name = String(formData.get('name') ?? '').trim();
  const currency = String(formData.get('currency') ?? '').trim().toUpperCase();
  const typedAmount = readTypedPlanAmount(String(formData.get('amount') ?? ''), currency);
  const interval = String(formData.get('interval') ?? 'MONTH');
  const kind = String(formData.get('kind') ?? 'SUBSCRIPTION') as 'SUBSCRIPTION' | 'LICENSE' | 'USAGE' | 'CREDIT';
  const licenseKind = String(formData.get('licenseKind') ?? '');
  const licenseDurationDays = Number(formData.get('licenseDurationDays') ?? 0);
  const licenseSeatsAllowed = Number(formData.get('licenseSeatsAllowed') ?? 0);
  const licenseUpdateDays = Math.floor(Number(formData.get('licenseUpdateDays') ?? 0));
  const licenseTrialDays = Number(formData.get('licenseTrialDays') ?? 0);
  const meterSlug = String(formData.get('meterSlug') ?? '').trim();
  const creditsAmount = Number(formData.get('creditsAmount') ?? 0);
  const priorityText = String(formData.get('priority') ?? '').trim();
  const priorityOk = priorityText === '' || (/^\d{1,7}$/.test(priorityText) && Number(priorityText) <= 1_000_000);

  if (!slug || !name || !typedAmount.ok || !priorityOk) {
    redirect(`/applications/${applicationId}/plans?error=missing&newPlan=1`);
  }
  // An amount of zero is a plan with no flat price: free, or usage with no base fee.
  const body: Record<string, unknown> = { slug, name, interval, kind };
  if (typedAmount.minor > 0) body.price = { currency, amount: typedAmount.minor };
  // Only the kinds that can be ranked; the form hides the field for the others.
  if (priorityText !== '' && (kind === 'SUBSCRIPTION' || kind === 'USAGE')) body.priority = Number(priorityText);
  const requiresPlan = String(formData.get('requiresPlan') ?? '');
  if (requiresPlan !== '') body.requiresPlan = requiresPlan;
  if (kind === 'LICENSE') {
    if (licenseKind) body.licenseKind = licenseKind;
    if (licenseKind === 'TIMED' && licenseDurationDays > 0) body.licenseDurationDays = licenseDurationDays;
    if (licenseKind === 'SEATS' && licenseSeatsAllowed > 0) body.licenseSeatsAllowed = licenseSeatsAllowed;
    if (licenseKind !== 'TIMED' && licenseUpdateDays > 0) body.licenseUpdateDays = licenseUpdateDays;
    if (licenseTrialDays > 0) body.licenseTrialDays = licenseTrialDays;
  }
  if (kind === 'USAGE') {
    if (meterSlug) body.meterSlug = meterSlug;
  }
  if (kind === 'CREDIT') {
    if (Number.isInteger(creditsAmount) && creditsAmount > 0) body.creditsAmount = creditsAmount;
  }

  try {
    await api({
      method: 'POST',
      path: `/api/v1/tenant/applications/${encodeURIComponent(applicationId)}/plans`,
      body,
    });
  } catch (err) {
    if (err instanceof PanelApiError) {
      redirect(`/applications/${applicationId}/plans?${await errorQuery(err, { newPlan: '1' })}`);
    }
    throw err;
  }

  // Apply bundle add-ons (one PUT per entitlement). The plan already exists, so
  // a per-entitlement failure surfaces an error but keeps the `created` flag,
  // the operator sees the plan and can fix the bundle in the Entitlements modal.
  const entitlementsRaw = String(formData.get('entitlements') ?? '[]');
  let entitlements: Array<Record<string, unknown>> = [];
  try {
    const parsed: unknown = JSON.parse(entitlementsRaw);
    if (Array.isArray(parsed)) entitlements = parsed as Array<Record<string, unknown>>;
  } catch {
    // Ignore a malformed payload, the plan is still created without add-ons.
  }
  for (const ent of entitlements) {
    try {
      await api({
        method: 'PUT',
        path: `/api/v1/tenant/applications/${encodeURIComponent(applicationId)}/plans/${encodeURIComponent(slug)}/entitlements`,
        body: ent,
      });
    } catch (err) {
      if (err instanceof PanelApiError) {
        redirect(`/applications/${applicationId}/plans?${await errorQuery(err, { created: slug, entError: err.code })}`);
      }
      throw err;
    }
  }
  redirect(`/applications/${applicationId}/plans?created=${slug}&e=plan_created`);
}

/**
 * Edit an existing plan's name, and its price while no provider price exists.
 *
 * The API refuses `price` and `interval` on a registered plan with
 * `PLAN_PRICE_IMMUTABLE`, so the form hides those inputs there rather than
 * offering an edit that cannot succeed. Only the fields actually submitted are
 * sent, so a name-only edit never touches the price. An amount of zero is sent
 * as `price: null`, which makes the plan free.
 *
 * The amount is typed as it is written in the plan's currency (19.99), as on
 * every other money field, and converted to minor units here.
 */
export async function editPlan(
  applicationId: string,
  /**
   * `currency` is the default price's, or the reporting currency for a plan with no flat price.
   * `paid` says it has a flat price now, so a zero needs `confirmFree` in the submission.
   */
  plan: { slug: string; currency: string; paid: boolean },
  formData: FormData,
): Promise<void> {
  const { slug } = plan;
  const back = (editError: string): string =>
    `/applications/${applicationId}/plans?editError=${editError}&editSlug=${encodeURIComponent(slug)}`;
  const name = String(formData.get('name') ?? '').trim();
  if (!name) redirect(back('missing'));

  const amountRaw = String(formData.get('amount') ?? '').trim();
  const currencyRaw = String(formData.get('currency') ?? '').trim().toUpperCase();
  const intervalRaw = String(formData.get('interval') ?? '').trim();
  const currency = currencyRaw || plan.currency.toUpperCase();
  const body: Record<string, unknown> = { name };
  if (amountRaw !== '') {
    const typed = readTypedPlanAmount(amountRaw, currency);
    if (!typed.ok) redirect(back('amount'));
    // The browser asks first, but a form sent before its script loaded skips that question.
    if (typed.minor === 0 && plan.paid && formData.get('confirmFree') !== '1') redirect(back('confirmFree'));
    body.price = typed.minor === 0 ? null : { currency, amount: typed.minor };
  } else if (currency !== plan.currency.toUpperCase()) {
    // The stored integer means something else in another currency: 1999 is
    // 19.99 dollars and 1,999 yen. A new currency needs its amount typed.
    redirect(back('amount'));
  }
  if (intervalRaw) body.interval = intervalRaw;
  // Empty is a value here: it takes the plan out of the ranking.
  const priorityRaw = formData.get('priority');
  if (priorityRaw !== null) {
    const text = String(priorityRaw).trim();
    if (text !== '' && (!/^\d{1,7}$/.test(text) || Number(text) > 1_000_000)) redirect(back('priority'));
    body.priority = text === '' ? null : Number(text);
  }
  // Empty is a value here too: "Any time" clears the requirement.
  const requiresPlan = formData.get('requiresPlan');
  if (requiresPlan !== null) body.requiresPlan = String(requiresPlan) === '' ? null : String(requiresPlan);
  // And here: it stops new trials. Only a licence plan's form has the field.
  const trialDays = formData.get('licenseTrialDays');
  if (trialDays !== null) {
    const text = String(trialDays).trim();
    if (text !== '' && (!/^\d{1,3}$/.test(text) || Number(text) < 1 || Number(text) > 365)) redirect(back('trialDays'));
    body.licenseTrialDays = text === '' ? null : Number(text);
  }

  try {
    await api({
      method: 'PATCH',
      path: `/api/v1/tenant/applications/${encodeURIComponent(applicationId)}/plans/${encodeURIComponent(slug)}`,
      body,
    });
  } catch (err) {
    if (err instanceof PanelApiError) {
      redirect(
        `/applications/${applicationId}/plans?${await errorQuery(err, {
          editError: err.code,
          editSlug: slug,
        })}`,
      );
    }
    throw err;
  }
  redirect(`/applications/${applicationId}/plans?planSaved=${encodeURIComponent(slug)}`);
}

/**
 * Register a plan with the payment provider. Registration reaches the
 * provider, so it fails for reasons the operator can act on (no credentials,
 * credentials the provider rejected, a provider that is down), and each comes
 * back as a banner on the plans page.
 */
export async function registerPlan(applicationId: string, slug: string): Promise<void> {
  try {
    await api({
      method: 'POST',
      path: `/api/v1/tenant/applications/${encodeURIComponent(applicationId)}/plans/${encodeURIComponent(slug)}/register`,
    });
  } catch (err) {
    if (err instanceof PanelApiError) {
      redirect(`/applications/${applicationId}/plans?${await errorQuery(err)}`);
    }
    throw err;
  }
  redirect(`/applications/${applicationId}/plans`);
}

/** Issues the licences that purchases of a licence plan are missing, and reports how many on the plans page. */
export async function issueMissingLicences(applicationId: string, slug: string): Promise<void> {
  let issued: number;
  try {
    ({ issued } = await api<{ issued: number }>({
      method: 'POST',
      path: `/api/v1/tenant/applications/${encodeURIComponent(applicationId)}/plans/${encodeURIComponent(slug)}/issue-missing-licenses`,
    }));
  } catch (err) {
    if (err instanceof PanelApiError) redirect(`/applications/${applicationId}/plans?${await errorQuery(err)}`);
    throw err;
  }
  redirect(`/applications/${applicationId}/plans?licencesIssued=${issued}`);
}

export async function setPlanActive(applicationId: string, slug: string, active: boolean): Promise<void> {
  await api({
    method: 'PATCH',
    path: `/api/v1/tenant/applications/${encodeURIComponent(applicationId)}/plans/${encodeURIComponent(slug)}`,
    body: { active },
  });
  redirect(`/applications/${applicationId}/plans`);
}
